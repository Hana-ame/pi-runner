import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { StrictLfJsonlDecoder, encodeJsonlFrame } from '../src/jsonlFramer.js';
import { sanitizeIdentifier, timingSafeSecretEqual } from '../src/auth.js';
import { buildSanitizedChildEnv } from '../src/sandbox.js';
import { createPiRunnerServer } from '../src/server.js';

function createFakePiScript(dir) {
  const scriptPath = path.join(dir, 'fake-pi.mjs');
  fs.writeFileSync(
    scriptPath,
    `
import { StrictLfJsonlDecoder, encodeJsonlFrame } from ${JSON.stringify(path.resolve('src/jsonlFramer.js'))};

const state = { prompts: [], steers: [], uiResponses: [], aborted: false };
const decoder = new StrictLfJsonlDecoder((cmd) => {
  if (cmd.type === 'get_state') {
    process.stdout.write(encodeJsonlFrame({ type: 'response', id: cmd.id, command: 'get_state', success: true, data: state }));
    return;
  }
  if (cmd.type === 'prompt') {
    state.prompts.push(cmd.message);
    process.stdout.write(encodeJsonlFrame({ type: 'response', id: cmd.id, command: 'prompt', success: true, data: { disposition: 'started' } }));
    if (cmd.message.includes('NEED_APPROVAL')) {
      process.stdout.write(encodeJsonlFrame({ type: 'extension_ui_request', id: 'ui-1', method: 'confirm', title: 'Run bash?', message: 'Allow echo hi' }));
      return;
    }
    process.stdout.write(encodeJsonlFrame({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Echo: ' + cmd.message } }));
    process.stdout.write(encodeJsonlFrame({ type: 'agent_settled' }));
    return;
  }
  if (cmd.type === 'steer') {
    state.steers.push(cmd.message);
    process.stdout.write(encodeJsonlFrame({ type: 'response', id: cmd.id, command: 'steer', success: true, data: { queued: true } }));
    return;
  }
  if (cmd.type === 'abort') {
    state.aborted = true;
    process.stdout.write(encodeJsonlFrame({ type: 'response', id: cmd.id, command: 'abort', success: true }));
    process.stdout.write(encodeJsonlFrame({ type: 'agent_settled' }));
    return;
  }
  if (cmd.type === 'extension_ui_response') {
    state.uiResponses.push(cmd);
    process.stdout.write(encodeJsonlFrame({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Approved!' } }));
    process.stdout.write(encodeJsonlFrame({ type: 'agent_settled' }));
    return;
  }
});

process.stdin.on('data', (c) => decoder.push(c));
process.stdin.on('end', () => {
  decoder.flush();
  process.exit(0);
});
`,
    'utf8'
  );
  return scriptPath;
}

test('StrictLfJsonlDecoder preserves U+2028/U+2029 inside JSON strings and splits only on LF', () => {
  const records = [];
  const errors = [];
  const dec = new StrictLfJsonlDecoder(
    (r) => records.push(r),
    (e) => errors.push(e)
  );
  const raw = `{"text":"hello\u2028world\u2029ok"}\r\n{"n":2}\n`;
  dec.push(raw.slice(0, 12));
  dec.push(raw.slice(12));
  dec.flush();
  assert.equal(errors.length, 0);
  assert.equal(records.length, 2);
  assert.equal(records[0].text, 'hello\u2028world\u2029ok');
  assert.equal(records[1].n, 2);
});

test('auth & sandbox helpers enforce constant-time comparison, safe IDs, and secret stripping', () => {
  assert.equal(timingSafeSecretEqual('secret-1', 'secret-1'), true);
  assert.equal(timingSafeSecretEqual('secret-1', 'secret-2'), false);
  assert.equal(timingSafeSecretEqual('', ''), false);

  assert.equal(sanitizeIdentifier('team/design', true), 'team/design');
  assert.equal(sanitizeIdentifier('../etc/passwd', true), null);
  assert.equal(sanitizeIdentifier('node-1', false), 'node-1');
  assert.equal(sanitizeIdentifier('node/1', false), null);

  const env = buildSanitizedChildEnv(
    {
      PATH: '/usr/bin',
      PI_ADMIN_KEY: 'top-secret',
      GH_TOKEN: 'ghp_secret',
      PI_LLM_OPENAI_API_KEY: 'sk-test',
    },
    '/tmp/ws-1'
  );
  assert.equal(env.PI_ADMIN_KEY, undefined);
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.OPENAI_API_KEY, 'sk-test');
  assert.equal(env.PI_LLM_OPENAI_API_KEY, undefined);
  assert.equal(env.HOME, '/tmp/ws-1');
});

test('Public Restricted Mode enforces authoritative blueprint policy, input whitelist, and SSE streaming', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-test-'));
  const fakePi = createFakePiScript(tmpDir);

  const mockBlueprint = {
    nodes: {
      'node-public': {
        id: 'node-public',
        title: 'Public Translator',
        defaultVars: {
          piPublicEnabled: true,
          piAllowedInputPorts: ['text', 'lang'],
          piPromptTemplate: 'Translate to {{lang}}: {{text}}',
          piToolProfile: 'readonly',
        },
      },
      'node-private': {
        id: 'node-private',
        title: 'Private Admin Agent',
        defaultVars: {
          piPublicEnabled: false,
        },
      },
    },
  };

  const cfg = loadConfig({
    PI_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'admin-secret-key',
    PI_PUBLIC_ENABLED: 'true',
    PI_SANDBOX_MODE: 'direct',
    PI_ATLAS_BASE_URL: 'http://atlas.local',
  });

  const { server, closeAll } = createPiRunnerServer(cfg, {
    fetcher: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, blueprint: mockBlueprint }),
    }),
    buildSpawnSpec: ({ workspaceDir }) => {
      fs.mkdirSync(workspaceDir, { recursive: true });
      return { cmd: process.execPath, args: [fakePi], cwd: workspaceDir, env: process.env, isolated: 'direct' };
    },
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Health check
    const health = await fetch(`${base}/pi/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.service, 'pi-runner');

    // 2. Private node rejected in Public Restricted Mode
    const deniedNode = await fetch(`${base}/pi/public/atlas-main/node-private/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: { prompt: 'hi' } }),
    });
    assert.equal(deniedNode.status, 403);

    // 3. Unauthorized input port rejected
    const deniedPort = await fetch(`${base}/pi/public/atlas-main/node-public/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: { text: 'hello', evilPort: 'rm -rf' } }),
    });
    assert.equal(deniedPort.status, 403);

    // 4. Permitted input ports succeed & render authoritative template
    const accepted = await fetch(`${base}/pi/public/atlas-main/node-public/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: { text: 'hello', lang: 'zh' } }),
    });
    assert.equal(accepted.status, 202);
    const runInfo = await accepted.json();
    assert.equal(runInfo.ok, true);
    assert.ok(runInfo.runId.startsWith('pub-'));

    // 5. Consume SSE stream until done
    const sseText = await fetch(`${base}${runInfo.streamUrl}`).then((r) => r.text());
    assert.ok(sseText.includes('event: pi_event'));
    assert.ok(sseText.includes('Translate to zh: hello'));
    assert.ok(sseText.includes('event: done'));

    // 6. Snapshot reports completed output
    const snap = await fetch(`${base}/pi/runs/${runInfo.runId}`).then((r) => r.json());
    assert.equal(snap.status, 'completed');
    assert.equal(snap.outputText, 'Echo: Translate to zh: hello');
  } finally {
    await closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Full Admin Mode requires X-Pi-Admin-Key and supports prompt, steer, ui-response, abort, and reset', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-admin-'));
  const fakePi = createFakePiScript(tmpDir);

  const cfg = loadConfig({
    PI_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'super-admin-token',
    PI_SANDBOX_MODE: 'direct',
  });

  const { server, closeAll } = createPiRunnerServer(cfg, {
    buildSpawnSpec: ({ workspaceDir }) => {
      fs.mkdirSync(workspaceDir, { recursive: true });
      return { cmd: process.execPath, args: [fakePi], cwd: workspaceDir, env: process.env, isolated: 'direct' };
    },
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const adminHeaders = {
    'Content-Type': 'application/json',
    'X-Pi-Admin-Key': 'super-admin-token',
  };

  try {
    // 1. Reject missing/wrong key
    const unauth = await fetch(`${base}/pi/admin/sessions`);
    assert.equal(unauth.status, 401);

    // 2. Prompt that triggers extension_ui_request approval
    const pResp = await fetch(`${base}/pi/admin/team/dev/agent-1/prompt`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ message: 'NEED_APPROVAL task', stopCondition: { autoApproveUi: false } }),
    });
    assert.equal(pResp.status, 200);

    // Give fake-pi a brief tick to emit extension_ui_request
    await new Promise((r) => setTimeout(r, 60));

    const stResp = await fetch(`${base}/pi/admin/team/dev/agent-1/state`, {
      headers: { 'X-Pi-Admin-Key': 'super-admin-token' },
    }).then((r) => r.json());
    assert.equal(stResp.active, true);
    assert.equal(stResp.pendingUiRequests.length, 1);
    assert.equal(stResp.pendingUiRequests[0].id, 'ui-1');

    // 3. Steer & approve UI request
    const steerResp = await fetch(`${base}/pi/admin/team/dev/agent-1/steer`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ message: 'Focus on tests' }),
    });
    assert.equal(steerResp.status, 200);

    const uiResp = await fetch(`${base}/pi/admin/team/dev/agent-1/ui-response`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: 'ui-1', confirmed: true }),
    });
    assert.equal(uiResp.status, 200);

    await new Promise((r) => setTimeout(r, 60));

    // 4. Abort & Reset
    const abortResp = await fetch(`${base}/pi/admin/team/dev/agent-1/abort`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    assert.equal(abortResp.status, 200);

    const resetResp = await fetch(`${base}/pi/admin/team/dev/agent-1/reset`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ clearHistory: true }),
    });
    assert.equal(resetResp.status, 200);
    const resetData = await resetResp.json();
    assert.equal(resetData.clearedHistory, true);
  } finally {
    await closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('v0.2.0: key separation, guest tool allowlist, manual MCP injection, unattended stopCondition & extended RPC', async () => {
  const { loadConfig } = await import('../src/config.js');
  const { resolveGuestToolsArg, hasWorkspaceMcpConfig, getWorkspaceMcpConfigPath } = await import('../src/sandbox.js');
  const { extractTextDelta, extractThinkingDelta } = await import('../src/server.js');

  // 1. Key separation: PI_ADMIN_KEY must NOT fall back to PI_ATLAS_AGENT_API_KEY (and legacy AGENT_API_KEY is deprecated)
  const cfgNoAdmin = loadConfig({ PI_ATLAS_AGENT_API_KEY: 'atlas-only-key' });
  assert.equal(cfgNoAdmin.adminKey, '');
  assert.equal(cfgNoAdmin.atlasAgentApiKey, 'atlas-only-key');
  assert.equal(loadConfig({ AGENT_API_KEY: 'legacy-only' }).atlasAgentApiKey, '');

  // 2. Guest tool allowlist strictly clamps unknown/bash profiles to readonly
  assert.equal(resolveGuestToolsArg('none'), '');
  assert.equal(resolveGuestToolsArg('readonly'), 'read,grep,find,ls');
  assert.equal(resolveGuestToolsArg('bash'), 'read,grep,find,ls');
  assert.equal(resolveGuestToolsArg('full'), 'read,grep,find,ls');

  // 3. Strict text vs thinking delta separation
  assert.equal(extractTextDelta({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hi' } }), 'hi');
  assert.equal(extractTextDelta({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'secret' } }), '');
  assert.equal(extractThinkingDelta({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'hmm' } }), 'hmm');

  // 4. Live E2E for manual MCP injection, unattended stopRegex + autoApproveUi, and extended RPC commands
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-v020-'));
  const fakePi = path.join(tmpDir, 'fake-pi-v020.mjs');
  fs.writeFileSync(
    fakePi,
    `
      let buf = '';
      process.stdin.on('data', (c) => {
        buf += c.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.type === 'prompt') {
            process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'prompt', success: true, data: { disposition: 'queued' } }) + '\\n');
            process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id: 'auto-ui-1', method: 'confirm', title: 'Run cmd', message: 'Allow?' }) + '\\n');
            setTimeout(() => {
              process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Working... STOP_NOW' } }) + '\\n');
            }, 30);
          } else if (msg.type === 'extension_ui_response') {
            process.stdout.write(JSON.stringify({ type: 'ui_ack', id: msg.id, confirmed: msg.confirmed }) + '\\n');
          } else if (msg.type === 'abort') {
            process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'abort', success: true }) + '\\n');
            process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
          } else if (['follow_up', 'compact', 'get_messages', 'get_session_stats', 'get_tree', 'fork', 'set_session_name', 'export_html', 'get_available_models', 'set_model', 'set_thinking_level', 'get_state'].includes(msg.type)) {
            process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: msg.type, success: true, data: { ok: true, echoed: msg.type } }) + '\\n');
          }
        }
      });
    `,
    'utf8'
  );

  const config = loadConfig({
    PI_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'strict-pi-admin-key-020',
    PI_ATLAS_AGENT_API_KEY: 'separate-atlas-key',
    PI_ATLAS_BASE_URL: 'http://127.0.0.1:8787',
    PI_SANDBOX_MODE: 'direct',
  });

  const { server, closeAll } = createPiRunnerServer(config, {
    probePiBinary: () => ({ installed: false, version: null, path: 'pi', installHint: 'Please install pi' }),
    buildSpawnSpec: ({ workspaceDir, sessionDir }) => {
      fs.mkdirSync(workspaceDir, { recursive: true });
      if (sessionDir) fs.mkdirSync(sessionDir, { recursive: true });
      return { cmd: process.execPath, args: [fakePi], cwd: workspaceDir, env: process.env, isolated: 'direct' };
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': 'strict-pi-admin-key-020' };

  try {
    // Health returns minimal status only (P1-6); detailed probe is behind /pi/admin/backends
    const health = await fetch(`${base}/pi/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.service, 'pi-runner');
    assert.equal(health.piPath, undefined);
    assert.equal(health.version, undefined);
    const be = await fetch(`${base}/pi/admin/backends`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(be.ok, true);
    assert.equal(be.backends.pi.installed, false);

    // Manual MCP injection writes .pi/mcp.json with AGENT_API_KEY only (no PI_ADMIN_KEY)
    const mcpOn = await fetch(`${base}/pi/admin/main/node-mcp/mcp`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ enable: true }),
    }).then((r) => r.json());
    assert.equal(mcpOn.ok, true);
    assert.equal(mcpOn.atlasMcpInjected, true);
    const mcpRaw = JSON.parse(fs.readFileSync(mcpOn.mcpPath, 'utf8'));
    assert.equal(mcpRaw.mcpServers.atlas.env.ATLAS_AGENT_API_KEY, 'separate-atlas-key');
    assert.equal(mcpRaw.mcpServers.atlas.env.PI_ADMIN_KEY, undefined);

    // Unattended prompt with stopRegex triggers auto-approve + stop_condition_triggered
    const pResp = await fetch(`${base}/pi/admin/main/node-mcp/prompt`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        message: 'run unattended',
        stopCondition: { stopRegex: 'STOP_NOW', autoApproveUi: true },
      }),
    });
    assert.equal(pResp.status, 200);
    await new Promise((r) => setTimeout(r, 120));

    const st = await fetch(`${base}/pi/admin/main/node-mcp/state`, {
      headers: { 'X-Pi-Admin-Key': 'strict-pi-admin-key-020' },
    }).then((r) => r.json());
    assert.equal(st.atlasMcpInjected, true);
    assert.equal(st.pendingUiRequests.length, 0);
    assert.match(st.lastStopReason, /STOP_NOW/);

    // Single-session Harness HTML UI (zero embedded secrets)
    const uiResp = await fetch(`${base}/pi/ui/main/node-mcp`);
    assert.equal(uiResp.status, 200);
    assert.match(uiResp.headers.get('content-type') || '', /text\/html/);
    const uiHtml = await uiResp.text();
    assert.match(uiHtml, /Pi Session/);
    assert.equal(uiHtml.includes('strict-pi-admin-key-020'), false);

    const msgs = await fetch(`${base}/pi/admin/main/node-mcp/messages`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(msgs.ok, true);
    assert.equal(msgs.data.echoed, 'get_messages');

    // Extended Pi RPC endpoints
    const stats = await fetch(`${base}/pi/admin/main/node-mcp/stats`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(stats.ok, true);
    assert.equal(stats.data.echoed, 'get_session_stats');

    const tree = await fetch(`${base}/pi/admin/main/node-mcp/tree`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(tree.data.echoed, 'get_tree');

    const compact = await fetch(`${base}/pi/admin/main/node-mcp/compact`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ instructions: 'keep decisions' }),
    }).then((r) => r.json());
    assert.equal(compact.ok, true);

    const fork = await fetch(`${base}/pi/admin/main/node-mcp/fork`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ entryId: 'e-1' }),
    }).then((r) => r.json());
    assert.equal(fork.ok, true);

    const fu = await fetch(`${base}/pi/admin/main/node-mcp/follow-up`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ message: 'next step' }),
    }).then((r) => r.json());
    assert.equal(fu.ok, true);

    const mdl = await fetch(`${base}/pi/admin/main/node-mcp/model`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ provider: 'deepseek', modelId: 'deepseek-reasoner', thinkingLevel: 'high' }),
    }).then((r) => r.json());
    assert.equal(mdl.ok, true);

    // Manual MCP removal
    const mcpOff = await fetch(`${base}/pi/admin/main/node-mcp/mcp`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ enable: false }),
    }).then((r) => r.json());
    assert.equal(mcpOff.atlasMcpInjected, false);
  } finally {
    await closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('v0.4.0: workspace files/preview/git, host-sessions, rename/export, Last-Event-ID resume & CSP frame-ancestors', async () => {
  const { loadConfig } = await import('../src/config.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-v040-'));
  const hostPiDir = path.join(tmpDir, 'host-pi-agent');
  fs.mkdirSync(path.join(hostPiDir, 'sessions', 'proj-a'), { recursive: true });
  fs.writeFileSync(path.join(hostPiDir, 'sessions', 'proj-a', '2026-11-28_abc.jsonl'), '{"type":"session"}\n', 'utf8');

  const fakePi = path.join(tmpDir, 'fake-pi-v040.mjs');
  fs.writeFileSync(
    fakePi,
    `
      let buf = '';
      process.stdin.on('data', (c) => {
        buf += c.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.type === 'prompt') {
            process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: 'prompt', success: true, data: { disposition: 'queued' } }) + '\\n');
            process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ECHO:' + msg.message } }) + '\\n');
            process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
          } else {
            process.stdout.write(JSON.stringify({ type: 'response', id: msg.id, command: msg.type, success: true, data: { ok: true, echoed: msg.type, name: msg.name || null } }) + '\\n');
          }
        }
      });
    `,
    'utf8'
  );

  const config = loadConfig({
    PI_DATA_DIR: tmpDir,
    PI_CODING_AGENT_DIR: hostPiDir,
    PI_ADMIN_KEY: 'v040-admin-key-12345',
    PI_FRAME_ANCESTORS: "'self' http://localhost:8080",
    PI_SANDBOX_MODE: 'direct',
  });

  const { server, closeAll } = createPiRunnerServer(config, {
    buildSpawnSpec: ({ workspaceDir, sessionDir }) => {
      fs.mkdirSync(workspaceDir, { recursive: true });
      if (sessionDir) fs.mkdirSync(sessionDir, { recursive: true });
      return { cmd: process.execPath, args: [fakePi], cwd: workspaceDir, env: process.env, isolated: 'direct' };
    },
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': 'v040-admin-key-12345' };

  try {
    // 1. Single-session HTML includes CSP frame-ancestors header
    const uiResp = await fetch(`${base}/pi/ui/main/n1`);
    assert.equal(uiResp.status, 200);
    assert.match(uiResp.headers.get('content-security-policy') || '', /frame-ancestors 'self' http:\/\/localhost:8080/);

    // 2. Host ~/.pi/agent/sessions discovery
    const hostSess = await fetch(`${base}/pi/admin/host-sessions`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(hostSess.ok, true);
    assert.equal(hostSess.sessions.length, 1);
    assert.equal(hostSess.sessions[0].file, 'proj-a/2026-11-28_abc.jsonl');

    // 3. Workspace files, preview, path traversal defense & git status
    const wsDir = path.join(tmpDir, 'workspaces', 'admin', 'main', 'n1');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'hello.md'), '# Hello Pi\n', 'utf8');

    const filesRes = await fetch(`${base}/pi/admin/main/n1/files`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(filesRes.ok, true);
    assert.ok(filesRes.entries.some((e) => e.name === 'hello.md'));

    const fileRes = await fetch(`${base}/pi/admin/main/n1/file?path=hello.md`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(fileRes.ok, true);
    assert.equal(fileRes.content, '# Hello Pi\n');

    const escapeRes = await fetch(`${base}/pi/admin/main/n1/file?path=../../etc/passwd`, { headers: adminHeaders });
    assert.equal(escapeRes.status, 403);

    const gitRes = await fetch(`${base}/pi/admin/main/n1/git`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(gitRes.ok, true);
    assert.equal(gitRes.isGitRepo, false);

    // 4. Rename, export & cross-session reference
    await fetch(`${base}/pi/admin/main/n1/prompt`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ message: 'first-session-fact' }),
    });
    await new Promise((r) => setTimeout(r, 80));

    const renameRes = await fetch(`${base}/pi/admin/main/n1/rename`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ name: 'Bugfix #42' }),
    }).then((r) => r.json());
    assert.equal(renameRes.ok, true);
    assert.equal(renameRes.response.data.name, 'Bugfix #42');

    const exportRes = await fetch(`${base}/pi/admin/main/n1/export`, {
      method: 'POST',
      headers: adminHeaders,
      body: '{}',
    }).then((r) => r.json());
    assert.equal(exportRes.ok, true);
    assert.equal(exportRes.response.data.echoed, 'export_html');

    // Second session references first session
    const refPrompt = await fetch(`${base}/pi/admin/main/n2/prompt`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ message: 'summarize', referenceSessions: [{ room: 'main', nodeId: 'n1' }] }),
    });
    assert.equal(refPrompt.status, 200);
    await new Promise((r) => setTimeout(r, 80));

    const st2 = await fetch(`${base}/pi/admin/main/n2/state`, { headers: adminHeaders }).then((r) => r.json());
    assert.ok(st2.lastEventSeq >= 2);
  } finally {
    await closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('v0.5.0: standalone editor site (/pi/editor), file create/save/409 conflict/delete & workspace exec', async () => {
  const { loadConfig } = await import('../src/config.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-v050-'));
  const config = loadConfig({
    PI_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'v050-admin-key-12345',
    PI_SANDBOX_MODE: 'direct',
  });
  const { server, closeAll } = createPiRunnerServer(config);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': 'v050-admin-key-12345' };

  try {
    // 1. Standalone editor HTML served at separate path /pi/editor/:room/:nodeId
    const edResp = await fetch(`${base}/pi/editor/main/agent-ed`);
    assert.equal(edResp.status, 200);
    assert.match(edResp.headers.get('content-type') || '', /text\/html/);
    const edHtml = await edResp.text();
    assert.match(edHtml, /Workspace Editor/);
    assert.match(edHtml, /monaco-editor/);
    assert.match(edHtml, /vscode:\/\//);
    assert.equal(edHtml.includes('v050-admin-key-12345'), false);

    // 2. Create, read, update with ETag, trigger 409 conflict, force save, delete
    const created = await fetch(`${base}/pi/admin/main/agent-ed/file/create`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ path: 'src/app.txt', content: 'v1\n' }),
    }).then((r) => r.json());
    assert.equal(created.ok, true);
    assert.ok(created.etag);

    const saved = await fetch(`${base}/pi/admin/main/agent-ed/file`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ path: 'src/app.txt', content: 'v2\n', expectedEtag: created.etag }),
    }).then((r) => r.json());
    assert.equal(saved.ok, true);
    assert.notEqual(saved.etag, created.etag);

    // Stale ETag must return 409 Conflict
    const conflict = await fetch(`${base}/pi/admin/main/agent-ed/file`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ path: 'src/app.txt', content: 'stale\n', expectedEtag: created.etag }),
    });
    assert.equal(conflict.status, 409);

    // Force overwrite succeeds
    const forced = await fetch(`${base}/pi/admin/main/agent-ed/file`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ path: 'src/app.txt', content: 'v3\n', expectedEtag: created.etag, force: true }),
    }).then((r) => r.json());
    assert.equal(forced.ok, true);

    // Bounded workspace exec
    const ex = await fetch(`${base}/pi/admin/main/agent-ed/exec`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ command: 'echo hello-ws' }),
    }).then((r) => r.json());
    assert.equal(ex.ok, true);
    assert.match(ex.stdout, /hello-ws/);

    // Delete file
    const del = await fetch(`${base}/pi/admin/main/agent-ed/file?path=src/app.txt`, {
      method: 'DELETE',
      headers: { 'X-Pi-Admin-Key': 'v050-admin-key-12345' },
    }).then((r) => r.json());
    assert.equal(del.ok, true);
    assert.equal(del.deleted, true);
  } finally {
    await closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('v0.7.1: SMS-OTP-style progressive IP lockout on repeated failed admin auth', async () => {
  const { createAuthFailureGuard } = await import('../src/auth.js');
  const guard = createAuthFailureGuard({ maxFreeAttempts: 3, lockoutScheduleSec: [60, 300, 900] });
  const t0 = 1_700_000_000_000;

  assert.equal(guard.recordFailure('1.2.3.4', t0).locked, false);
  assert.equal(guard.recordFailure('1.2.3.4', t0 + 1000).locked, false);
  assert.equal(guard.recordFailure('1.2.3.4', t0 + 2000).remainingAttempts, 0);

  const f4 = guard.recordFailure('1.2.3.4', t0 + 3000);
  assert.equal(f4.locked, true);
  assert.equal(f4.retryAfterSec, 60);
  assert.equal(guard.checkLocked('1.2.3.4', t0 + 10_000).locked, true);

  // After 60s expires, 5th failure locks for 300s
  const f5 = guard.recordFailure('1.2.3.4', t0 + 70_000);
  assert.equal(f5.locked, true);
  assert.equal(f5.retryAfterSec, 300);

  // Successful login resets counter
  guard.recordSuccess('1.2.3.4');
  assert.equal(guard.checkLocked('1.2.3.4', t0 + 71_000).locked, false);
});

test('SECURITY: X-Forwarded-For & X-Real-IP spoofing must not bypass the IP lockout (P1-3)', async () => {
  const { getClientIp, createAuthFailureGuard } = await import('../src/auth.js');
  const req = (headers, socketIp = '127.0.0.1') => ({ headers, socket: { remoteAddress: socketIp } });

  // --- Untrusted peer or trustProxyHops=0 must ignore BOTH X-Real-IP and XFF ---
  assert.equal(
    getClientIp(req({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '1.1.1.1' }, '10.0.0.5'), { trustProxyHops: 1 }),
    '10.0.0.5',
    'untrusted socket peer must ignore X-Real-IP and XFF'
  );
  assert.equal(
    getClientIp(req({ 'x-real-ip': '203.0.113.7', 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, '127.0.0.1'), { trustProxyHops: 0 }),
    '127.0.0.1',
    'trustProxyHops=0 must ignore X-Real-IP and XFF even from loopback'
  );

  // --- 环回默认不再可信：本机进程同样能伪造转发头 ---
  assert.equal(
    getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, '127.0.0.1'), { trustProxyHops: 1 }),
    '127.0.0.1',
    'loopback peer must not be trusted without an explicit allowlist entry'
  );

  // --- Trusted proxy（必须显式列进 trustedProxies）+ trustProxyHops > 0 ---
  const LOCAL = { trustProxyHops: 1, trustedProxies: ['127.0.0.1'] };
  // By default (trustXRealIp: false), X-Real-IP is NOT trusted blindly; XFF right-to-left is used.
  assert.equal(
    getClientIp(req({ 'x-real-ip': '203.0.113.7' }, '127.0.0.1'), LOCAL),
    '127.0.0.1',
    'X-Real-IP must be ignored by default unless trustXRealIp is explicitly enabled'
  );
  assert.equal(
    getClientIp(req({ 'x-real-ip': '203.0.113.7' }, '127.0.0.1'), { ...LOCAL, trustXRealIp: true }),
    '203.0.113.7',
    'X-Real-IP must be trusted from an allowlisted proxy when trustXRealIp=true and trustProxyHops > 0'
  );
  assert.equal(
    getClientIp(req({ 'x-real-ip': '203.0.113.7' }, '10.0.0.5'), { trustProxyHops: 1, trustedProxies: ['10.0.0.5'], trustXRealIp: true }),
    '203.0.113.7',
    'X-Real-IP must be trusted from explicitly allowlisted proxy IP when trustXRealIp=true'
  );
  // CF-Connecting-IP 是权威单值头，优先于 XFF / X-Real-IP
  assert.equal(
    getClientIp(
      req({ 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '1.1.1.1, 203.0.113.7', 'x-real-ip': '198.51.100.1' }, '127.0.0.1'),
      { ...LOCAL, trustCfConnectingIp: true }
    ),
    '203.0.113.9',
    'CF-Connecting-IP must win over XFF and X-Real-IP'
  );
  assert.equal(
    getClientIp(req({ 'cf-connecting-ip': 'evil.example.com', 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, '127.0.0.1'), LOCAL),
    '203.0.113.7',
    'non-IP CF-Connecting-IP must be ignored'
  );
  assert.equal(
    getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7', 'x-real-ip': '198.51.100.1' }, '127.0.0.1'), LOCAL),
    '203.0.113.7',
    'forged XFF leftmost entry and untrusted X-Real-IP must not beat rightmost XFF hop'
  );
  assert.equal(
    getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, '127.0.0.1'), LOCAL),
    '203.0.113.7',
    'hops=1 must take the rightmost entry'
  );
  assert.equal(
    getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7, 198.51.100.9' }, '127.0.0.1'), { ...LOCAL, trustProxyHops: 2 }),
    '203.0.113.7',
    'hops=2 must take the 2nd-from-right entry'
  );

  // --- 回退分支同样必须是合法字面量：垃圾值不能各自成为一个锁定桶 ---
  for (const bad of ['garbage', '203.0.113.7:443', 'evil.example.com']) {
    assert.equal(
      getClientIp(req({ 'x-forwarded-for': `1.1.1.1, ${bad}` }, '127.0.0.1'), LOCAL),
      '127.0.0.1',
      `non-IP XFF hop must not become a lockout key: ${bad}`
    );
    assert.equal(
      getClientIp(req({ 'x-real-ip': bad }, '127.0.0.1'), { ...LOCAL, trustXRealIp: true }),
      '127.0.0.1',
      `non-IP X-Real-IP must not become a lockout key: ${bad}`
    );
  }

  // --- IPv4-mapped IPv6 must share a bucket with plain IPv4 ---
  assert.equal(
    getClientIp(req({}, '::ffff:1.2.3.4')),
    '1.2.3.4',
    'IPv4-mapped IPv6 must be normalized so a dual-stack client cannot double its free attempts'
  );

  // --- Regression: rotating XFF index 0 per attempt still hits lockout ---
  const guard = createAuthFailureGuard({ maxFreeAttempts: 3 });
  let lockedCount = 0;
  for (let i = 1; i <= 10; i += 1) {
    const ip = getClientIp(
      req({ 'x-forwarded-for': `1.1.1.${i}, 203.0.113.7`, 'x-real-ip': '203.0.113.7' }, '127.0.0.1'),
      LOCAL
    );
    const state = guard.checkLocked(ip);
    if (!state.locked) guard.recordFailure(ip);
    if (state.locked) lockedCount += 1;
  }
  assert.equal(
    lockedCount,
    6,
    'forged XFF rotation must still hit the lockout (attempts 5..10 locked)'
  );
});

test('SECURITY: trustedProxies 支持 IPv6 CIDR，按 128 位前缀而非 32 位截断', async () => {
  const { getClientIp } = await import('../src/auth.js');
  const req = (socketIp) => ({ headers: { 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, socket: { remoteAddress: socketIp } });
  const proxies = (list) => ({ trustProxyHops: 1, trustedProxies: list });

  // /64 是容器与主机最常见的一档。旧的 `prefix > 32 → false` 让 IPv6 白名单永远不命中，
  // 于是一旦按 IPv6 部署，代理对端就不再被信任，转发头整条被丢弃。
  assert.equal(
    getClientIp(req('2001:db8:1:2::5'), proxies(['2001:db8:1:2::/64'])),
    '203.0.113.7',
    'peer inside the allowlisted /64 must be trusted'
  );
  assert.equal(
    getClientIp(req('2001:db8:1:3::5'), proxies(['2001:db8:1:2::/64'])),
    '2001:db8:1:3::5',
    'peer outside the allowlisted /64 must fall back to the socket IP'
  );
  // 压缩与非压缩写法等价
  assert.equal(
    getClientIp(req('2001:0db8:0000:0000:0000:0000:0000:0005'), proxies(['2001:db8::/32'])),
    '203.0.113.7'
  );
  // 非 8 对齐的前缀（ULA /7）
  assert.equal(getClientIp(req('fd12:3456::1'), proxies(['fc00::/7'])), '203.0.113.7');
  assert.equal(getClientIp(req('fec0::1'), proxies(['fc00::/7'])), 'fec0::1');
  // 地址族不相通：任何一侧的「全零前缀」都不能跨族放行
  assert.equal(getClientIp(req('2001:db8::1'), proxies(['0.0.0.0/0'])), '2001:db8::1');
  assert.equal(getClientIp(req('10.0.0.5'), proxies(['::/0'])), '10.0.0.5');
  // 跨族前缀与越界前缀按非法配置丢弃
  assert.equal(getClientIp(req('10.0.0.5'), proxies(['10.0.0.0/64'])), '10.0.0.5');
  assert.equal(getClientIp(req('2001:db8::1'), proxies(['2001:db8::/129'])), '2001:db8::1');
  // IPv4-mapped 的十六进制形态必须折叠回 IPv4，否则 ::ffff:ac12:5 与 172.18.0.5 各有各的规则
  assert.equal(getClientIp(req('::ffff:ac12:5'), proxies(['172.16.0.0/12'])), '203.0.113.7');
  assert.equal(getClientIp(req('::ffff:172.18.0.5'), proxies(['172.16.0.0/12'])), '203.0.113.7');
  // 身份：这不是「环回隐式可信」，白名单里没有的环回仍然不放水
  assert.equal(getClientIp(req('::1'), proxies(['fd00::/8'])), '::1');
});

test('SECURITY: 白名单写错在启动期就被点名，而不是运行期静默', async () => {
  const { auditTrustedProxies } = await import('../src/auth.js');
  const { loadConfig } = await import('../src/config.js');
  const { createPiRunnerServer } = await import('../src/server.js');

  const audit = auditTrustedProxies([
    '172.16.0.0/12',
    ' 2001:db8::/32 ',
    '127.0.0.1',
    'localhost', // 域名不是 IP 字面量
    '10.0.0.0/64', // IPv4 写了 IPv6 的前缀长度
    'fd00::/129', // 前缀越界
    '1.2.3.256/24', // 非法八位组
    '::ffff:1.2.3.4/128', // 折叠成 v4 后 /128 越界
    '10.0.0.0/8x', // 前缀不是数字
    '0.0.0.0/0',
    '::/0',
    '   ',
  ]);
  assert.deepEqual(audit.valid, ['172.16.0.0/12', '2001:db8::/32', '127.0.0.1', '0.0.0.0/0', '::/0']);
  assert.deepEqual(audit.open, ['0.0.0.0/0', '::/0']);
  assert.deepEqual(
    audit.invalid.map((i) => i.rule),
    ['localhost', '10.0.0.0/64', 'fd00::/129', '1.2.3.256/24', '::ffff:1.2.3.4/128', '10.0.0.0/8x']
  );
  assert.match(audit.invalid[1].reason, /IPv4.*\/32/s);
  assert.match(audit.invalid[2].reason, /\/128/);
  assert.match(audit.invalid[4].reason, /mapped|点分/);

  // 启动侧：非法条目逐条点名；全部非法时额外说明「没有对端被授权」
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-trusted-audit-'));
  const captureWarnings = async (env) => {
    const warnings = [];
    const orig = console.warn;
    console.warn = (msg) => warnings.push(String(msg));
    try {
      const cfg = loadConfig({ PI_DATA_DIR: tmpDir, PI_NO_AUTH: 'true', PI_SANDBOX_MODE: 'direct', ...env });
      const { closeAll } = createPiRunnerServer(cfg);
      await closeAll();
      return warnings;
    } finally {
      console.warn = orig;
    }
  };

  const broken = await captureWarnings({ PI_TRUST_PROXY_HOPS: '1', PI_TRUSTED_PROXIES: 'localhost,10.0.0.0/64' });
  assert.ok(broken.some((w) => w.includes('「localhost」不会生效')), broken.join('\n'));
  assert.ok(broken.some((w) => w.includes('「10.0.0.0/64」不会生效')), broken.join('\n'));
  assert.ok(broken.some((w) => w.includes('没有对端被授权')), broken.join('\n'));

  const wide = await captureWarnings({ PI_TRUSTED_PROXIES: '0.0.0.0/0' });
  assert.ok(wide.some((w) => w.includes('匹配所有对端')), wide.join('\n'));

  // 合法配置不产生白名单噪音
  const clean = await captureWarnings({ PI_TRUST_PROXY_HOPS: '1', PI_TRUSTED_PROXIES: '172.16.0.0/12,2001:db8::/32' });
  assert.equal(clean.filter((w) => w.includes('PI_TRUSTED_PROXIES')).length, 0, clean.join('\n'));

  fs.rmSync(tmpDir, { recursive: true, force: true });
});


test('SECURITY: workspace path resolution must reject symlink escapes', async () => {
  const { resolveSafeWorkspacePath } = await import('../src/workspaceTools.js');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-escape-'));
  const ws = path.join(base, 'workspace');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(ws);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(ws, 'normal.txt'), 'ok');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET');
  fs.mkdirSync(path.join(ws, 'sub'));
  fs.writeFileSync(path.join(ws, 'sub', 'inner.txt'), 'inner');
  // Escapes: a file link and a directory link pointing outside the workspace.
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(ws, 'escape-file.txt'));
  fs.symlinkSync(outside, path.join(ws, 'escape-dir'));
  // Legitimate: a link that stays inside the workspace must still work.
  fs.symlinkSync(path.join(ws, 'sub', 'inner.txt'), path.join(ws, 'internal-link.txt'));

  const realWs = fs.realpathSync(ws);
  try {
    // --- Must still allow legitimate paths (no over-blocking) ---
    assert.equal(resolveSafeWorkspacePath(ws, 'normal.txt'), path.join(realWs, 'normal.txt'));
    assert.equal(resolveSafeWorkspacePath(ws, 'sub/inner.txt'), path.join(realWs, 'sub', 'inner.txt'));
    assert.equal(resolveSafeWorkspacePath(ws, ''), realWs);
    // New file whose final component does not exist yet must be creatable.
    assert.equal(
      resolveSafeWorkspacePath(ws, 'brand-new.txt'),
      path.join(realWs, 'brand-new.txt')
    );
    assert.equal(
      resolveSafeWorkspacePath(ws, 'newdir/deep/file.txt'),
      path.join(realWs, 'newdir', 'deep', 'file.txt')
    );
    // Symlink that resolves INSIDE the workspace is fine.
    assert.equal(
      resolveSafeWorkspacePath(ws, 'internal-link.txt'),
      fs.realpathSync(path.join(ws, 'sub', 'inner.txt'))
    );

    // --- Must block every escape ---
    // Before the fix these all returned a path that read/write would follow
    // straight out of the workspace (read secrets AND overwrite host files).
    assert.equal(resolveSafeWorkspacePath(ws, 'escape-file.txt'), null, 'file symlink escape');
    assert.equal(resolveSafeWorkspacePath(ws, 'escape-dir/secret.txt'), null, 'dir symlink escape');
    assert.equal(resolveSafeWorkspacePath(ws, 'escape-dir'), null, 'symlink dir itself');
    assert.equal(resolveSafeWorkspacePath(ws, '../outside/secret.txt'), null, 'lexical ../ escape');
    assert.equal(resolveSafeWorkspacePath(ws, 'sub/../../outside/secret.txt'), null, 'nested ../ escape');
    // A leading slash is downgraded to workspace-relative, never absolute.
    assert.equal(
      resolveSafeWorkspacePath(ws, '/etc/passwd'),
      path.join(realWs, 'etc', 'passwd'),
      'absolute input must be treated as workspace-relative'
    );
    // A root that does not exist yet is legitimate: the first `file/create`
    // of a fresh session targets exactly such a path. It must resolve inside
    // itself (canonical ancestor + re-appended tail), not be rejected.
    assert.equal(
      resolveSafeWorkspacePath(path.join(base, 'nope'), 'x'),
      path.join(base, 'nope', 'x'),
      'not-yet-created root must remain usable for the first file create'
    );
    // But it must still refuse to escape that not-yet-created root.
    assert.equal(
      resolveSafeWorkspacePath(path.join(base, 'nope'), '../outside/secret.txt'),
      null,
      'lexical escape must still be blocked when the root does not exist'
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('v0.8.1: agy persistent stream-json driver (matching pi --mode rpc) + sync /pi/admin/agy/run', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-agy-'));
  const mockAgyPath = path.join(tmpDir, 'mock-agy.mjs');
  fs.writeFileSync(
    mockAgyPath,
    `#!/usr/bin/env node
import readline from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('agy 1.5.7-mock');
  process.exit(0);
}
const getFlag = (f) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : '';
};
const convIn = getFlag('--conversation');
const model = getFlag('--model');
const effort = getFlag('--effort');
const isStream = getFlag('--input-format') === 'stream-json' && getFlag('--output-format') === 'stream-json';

if (!isStream) {
  const prompt = getFlag('-p');
  const convOut = convIn || 'conv-agy-oneshot';
  console.log(JSON.stringify({
    conversation_id: convOut,
    status: 'SUCCESS',
    response: 'AGY_SYNC:' + prompt + (convIn ? '|resumed=' + convIn : '|fresh'),
    duration_seconds: 0.1,
    num_turns: convIn ? 2 : 1,
    usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 },
  }));
  process.exit(0);
}

// Persistent bidirectional stream-json mode (matches Antigravity CLI docs)
const convId = convIn || 'conv-agy-stream-001';
let turns = 0;
console.log(JSON.stringify({
  event: 'init',
  conversation_id: convId,
  init: { cwd: process.cwd(), tools: ['run_command', 'write_to_file'], permission_mode: 'auto', model: model || 'default' },
}));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.event !== 'user') return;
  turns += 1;
  const content = typeof msg.message?.content === 'string' ? msg.message.content : '';

  // Stream tool execution (write_to_file) so server tracks modifiedFiles
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: turns * 10 + 1,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'write_to_file',
      tool_info: { name: 'write_to_file', parameters: { TargetFile: 'src/demo.ts' } },
    },
  }));
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: convId,
      step_index: turns * 10 + 1,
      state: 'DONE',
      step_type: 'tool',
      tool_name: 'write_to_file',
      duration_seconds: 0.02,
      tool_info: { name: 'write_to_file', parameters: { TargetFile: 'src/demo.ts' }, output: 'ok' },
    },
  }));

  // Stream incremental text_delta chunks
  const p1 = 'STREAM_T' + turns + ':';
  const p2 = content + (model ? '|m=' + model : '') + (effort ? '|e=' + effort : '');
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: { conversation_id: convId, step_index: turns * 10 + 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: p1 },
  }));
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: { conversation_id: convId, step_index: turns * 10 + 2, state: 'DONE', step_type: 'agent_response', text_delta: p2 },
  }));

  // Emit terminal result for this turn
  console.log(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: convId,
      status: 'SUCCESS',
      response: p1 + p2,
      duration_seconds: 0.05,
      num_turns: turns,
      usage: { input_tokens: 100 * turns, output_tokens: 20 * turns, total_tokens: 120 * turns },
    },
  }));
});
`,
    { mode: 0o755 }
  );

  const cfg = loadConfig({
    PI_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'v081-admin-key-12345',
    PI_SANDBOX_MODE: 'direct',
    AGY_PATH: mockAgyPath,
    PI_DEFAULT_BACKEND: 'pi',
  });
  const { server, closeAll } = createPiRunnerServer(cfg);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': 'v081-admin-key-12345' };

  try {
    // 1) Minimal Health check + authenticated backend probe
    const health = await fetch(`${base}/pi/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.service, 'pi-runner');
    assert.equal(health.agyPath, undefined);
    const beStatus = await fetch(`${base}/pi/admin/backends`, { headers: adminHeaders }).then((r) => r.json());
    assert.equal(beStatus.ok, true);
    assert.equal(beStatus.backends.agy.installed, true);

    // 2) Persistent stream-json session: turn 1 + turn 2 on same child process
    const p1 = await fetch(`${base}/pi/admin/sessions/demo/agy-rpc/prompt`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ backend: 'agy', message: 'first turn', model: 'gemini-3.8-flash-medium', effort: 'high' }),
    }).then((r) => r.json());
    assert.equal(p1.ok, true);
    assert.equal(p1.backend, 'agy');
    assert.equal(p1.response?.data?.protocol, 'stream-json');

    await new Promise((r) => setTimeout(r, 250));
    const st1 = await fetch(`${base}/pi/admin/sessions/demo/agy-rpc/state`, {
      headers: { 'X-Pi-Admin-Key': 'v081-admin-key-12345' },
    }).then((r) => r.json());
    assert.equal(st1.backend, 'agy');
    assert.equal(st1.status, 'idle');
    assert.equal(st1.turnCount, 1);
    assert.equal(st1.state?.protocol, 'stream-json');
    assert.equal(st1.state?.conversationId, 'conv-agy-stream-001');
    assert.ok(st1.modifiedFiles.includes('src/demo.ts'), 'write_to_file should populate modifiedFiles');

    // Turn 2 on same persistent stream-json process
    const p2 = await fetch(`${base}/pi/admin/sessions/demo/agy-rpc/prompt`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ backend: 'agy', message: 'second turn' }),
    }).then((r) => r.json());
    assert.equal(p2.ok, true);
    await new Promise((r) => setTimeout(r, 250));
    const st2 = await fetch(`${base}/pi/admin/sessions/demo/agy-rpc/state`, {
      headers: { 'X-Pi-Admin-Key': 'v081-admin-key-12345' },
    }).then((r) => r.json());
    assert.equal(st2.status, 'idle');
    assert.equal(st2.state?.conversationId, 'conv-agy-stream-001');

    // Switch model seamlessly preserves conversationId
    const mRes = await fetch(`${base}/pi/admin/sessions/demo/agy-rpc/model`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ modelId: 'gemini-4-neon-high', thinkingLevel: 'xhigh' }),
    }).then((r) => r.json());
    assert.equal(mRes.ok, true);
    assert.equal(mRes.results?.model?.data?.model, 'gemini-4-neon-high');
    assert.equal(mRes.results?.model?.data?.conversationId, 'conv-agy-stream-001');

    // 3) Sync one-shot /pi/admin/agy/run still works cleanly
    const run1 = await fetch(`${base}/pi/admin/agy/run`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ room: 'demo', nodeId: 'agy-sync', message: 'ping' }),
    }).then((r) => r.json());
    assert.equal(run1.ok, true);
    assert.equal(run1.conversationId, 'conv-agy-oneshot');
    assert.match(run1.response, /AGY_SYNC:ping\|fresh/);
  } finally {
    await closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('v0.9.0: unified 6-backend gateway (codebuddy, qoder, dsh ACP + permission UI, zcode app-server)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-v090-'));

  // Mock 1: CodeBuddy / Qoder Claude-style stream-json CLI
  const mockClaudeStyle = (name) => {
    const p = path.join(tmpDir, `mock-${name}.mjs`);
    fs.writeFileSync(
      p,
      `#!/usr/bin/env node
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('${name} 2.0.0-mock'); process.exit(0); }
const getFlag = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : ''; };
const isStream = getFlag('--input-format') === 'stream-json' && getFlag('--output-format') === 'stream-json';
const sid = getFlag('--resume') || getFlag('--session-id') || '${name}-sess-001';
if (!isStream) {
  const prompt = getFlag('-p');
  console.log(JSON.stringify({ session_id: sid, result: '${name.toUpperCase()}_SYNC:' + prompt, is_error: false, duration_ms: 42, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5 } }));
  process.exit(0);
}
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid }));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type !== 'user') return;
  const text = msg.message?.content || '';
  console.log(JSON.stringify({ type: 'assistant', session_id: sid, message: { content: [{ type: 'tool_use', id: 'tu1', name: 'edit_file', input: { file_path: 'src/${name}.ts' } }] } }));
  console.log(JSON.stringify({ type: 'user', session_id: sid, message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', name: 'edit_file', input: { file_path: 'src/${name}.ts' }, content: 'ok' }] } }));
  console.log(JSON.stringify({ type: 'stream_event', session_id: sid, event: { delta: { type: 'text_delta', text: '${name.toUpperCase()}_STREAM:' + text } } }));
  console.log(JSON.stringify({ type: 'result', session_id: sid, is_error: false, result: '${name.toUpperCase()}_STREAM:' + text, duration_ms: 30, num_turns: 1 }));
});
`
    );
    return p;
  };

  // Mock 2: DSH (`dsh --profile acp`) ACP JSON-RPC 2.0 server with interactive permission request
  const mockDshPath = path.join(tmpDir, 'mock-dsh.mjs');
  fs.writeFileSync(
    mockDshPath,
    `#!/usr/bin/env node
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('dsh 0.9.0-mock'); process.exit(0); }
const send = (o) => console.log(JSON.stringify(o));
let pendingPromptId = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
    return;
  }
  if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'dsh-acp-001' } });
    return;
  }
  if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id;
    // Ask client for permission first
    send({
      jsonrpc: '2.0',
      id: 901,
      method: 'session/request_permission',
      params: {
        sessionId: 'dsh-acp-001',
        toolCall: { title: 'Write src/dsh.ts', kind: 'edit' },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
      },
    });
    return;
  }
  // Client responded to permission request 901
  if (msg.id === 901 && pendingPromptId !== null) {
    const pid = pendingPromptId;
    pendingPromptId = null;
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'dsh-acp-001', update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'write_to_file', rawInput: { path: 'src/dsh.ts' }, status: 'in_progress' } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'dsh-acp-001', update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', title: 'write_to_file', rawInput: { path: 'src/dsh.ts' }, status: 'completed' } } });
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'dsh-acp-001', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'DSH_ACP_APPROVED_OK' } } } });
    send({ jsonrpc: '2.0', id: pid, result: { stopReason: 'end_turn' } });
  }
});
`
  );

  // Mock 3: ZCode (`zcode app-server --stdio`) native NDJSON RPC server
  const mockZcodePath = path.join(tmpDir, 'mock-zcode.mjs');
  fs.writeFileSync(
    mockZcodePath,
    `#!/usr/bin/env node
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('zcode 0.16.9-mock'); process.exit(0); }
const send = (o) => console.log(JSON.stringify(o));
// Server requests runtime preferences on startup
send({ jsonrpc: '2.0', id: 701, method: 'session/requestRuntimePreferences', params: {} });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'session/create') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'zcode-app-001' } });
    return;
  }
  if (msg.method === 'session/send') {
    const m = msg.params?.modelSelection?.modelId || 'default';
    send({ jsonrpc: '2.0', method: 'session/delta', params: { sessionId: 'zcode-app-001', delta: 'ZCODE_OK:' + msg.params?.prompt + '|m=' + m } });
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true, usage: { total_tokens: 88 } } });
  }
});
`
  );

  const mockCodebuddy = mockClaudeStyle('codebuddy');
  const mockQoder = mockClaudeStyle('qoder');

  const cfg = loadConfig({
    PI_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'v090-admin-key-12345',
    PI_SANDBOX_MODE: 'direct',
    CODEBUDDY_PATH: mockCodebuddy,
    QODER_PATH: mockQoder,
    DSH_PATH: mockDshPath,
    ZCODE_PATH: mockZcodePath,
    ZCODE_MODEL: 'glm-5.4',
  });
  const { server, closeAll } = createPiRunnerServer(cfg);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': 'v090-admin-key-12345' };

  try {
    // 1) GET /pi/admin/backends lists all 6 backends
    const bList = await fetch(`${base}/pi/admin/backends`, { headers: { 'X-Pi-Admin-Key': 'v090-admin-key-12345' } }).then((r) => r.json());
    assert.equal(bList.ok, true);
    assert.equal(bList.backends.codebuddy.installed, true);
    assert.equal(bList.backends.qoder.installed, true);
    assert.equal(bList.backends.dsh.installed, true);
    assert.equal(bList.backends.dsh.protocol, 'acp');
    assert.equal(bList.backends.zcode.installed, true);
    assert.equal(bList.backends.zcode.protocol, 'app-server');

    // 2) CodeBuddy stream-json session + unified /pi/admin/run
    const cbPrompt = await fetch(`${base}/pi/admin/sessions/demo/cb-1/prompt`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ backend: 'codebuddy', message: 'hello cb' }),
    }).then((r) => r.json());
    assert.equal(cbPrompt.ok, true);
    assert.equal(cbPrompt.backend, 'codebuddy');
    await new Promise((r) => setTimeout(r, 250));
    const cbState = await fetch(`${base}/pi/admin/sessions/demo/cb-1/state`, { headers: { 'X-Pi-Admin-Key': 'v090-admin-key-12345' } }).then((r) => r.json());
    assert.equal(cbState.backend, 'codebuddy');
    assert.equal(cbState.status, 'idle');
    assert.ok(cbState.modifiedFiles.includes('src/codebuddy.ts'));

    const cbSync = await fetch(`${base}/pi/admin/run`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ backend: 'codebuddy', message: 'sync-cb' }),
    }).then((r) => r.json());
    assert.equal(cbSync.ok, true);
    assert.equal(cbSync.backend, 'codebuddy');
    assert.match(cbSync.response, /CODEBUDDY_SYNC:sync-cb/);

    // 3) Qoder stream-json session + unified /pi/admin/run
    const qSync = await fetch(`${base}/pi/admin/run`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ backend: 'qoder', message: 'sync-qoder' }),
    }).then((r) => r.json());
    assert.equal(qSync.ok, true);
    assert.equal(qSync.backend, 'qoder');
    assert.match(qSync.response, /QODER_SYNC:sync-qoder/);

    // 4) DSH ACP session with interactive permission UI approval
    const dshPrompt = await fetch(`${base}/pi/admin/sessions/demo/dsh-1/prompt`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ backend: 'dsh', message: 'run dsh task', stopCondition: { autoApproveUi: false } }),
    }).then((r) => r.json());
    assert.equal(dshPrompt.ok, true);
    assert.equal(dshPrompt.backend, 'dsh');
    await new Promise((r) => setTimeout(r, 200));
    const dshWait = await fetch(`${base}/pi/admin/sessions/demo/dsh-1/state`, { headers: { 'X-Pi-Admin-Key': 'v090-admin-key-12345' } }).then((r) => r.json());
    assert.equal(dshWait.pendingUiRequests.length, 1);
    const permId = dshWait.pendingUiRequests[0].id;
    const uiRes = await fetch(`${base}/pi/admin/sessions/demo/dsh-1/ui-response`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ id: permId, confirmed: true }),
    }).then((r) => r.json());
    assert.equal(uiRes.ok, true);
    await new Promise((r) => setTimeout(r, 250));
    const dshDone = await fetch(`${base}/pi/admin/sessions/demo/dsh-1/state`, { headers: { 'X-Pi-Admin-Key': 'v090-admin-key-12345' } }).then((r) => r.json());
    assert.equal(dshDone.status, 'idle');
    assert.equal(dshDone.state?.sessionId, 'dsh-acp-001');
    assert.ok(dshDone.modifiedFiles.includes('src/dsh.ts'));

    // 5) ZCode app-server --stdio session
    const zPrompt = await fetch(`${base}/pi/admin/sessions/demo/zcode-1/prompt`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ backend: 'zcode', message: 'build feature' }),
    }).then((r) => r.json());
    assert.equal(zPrompt.ok, true);
    assert.equal(zPrompt.backend, 'zcode');
    await new Promise((r) => setTimeout(r, 250));
    const zDone = await fetch(`${base}/pi/admin/sessions/demo/zcode-1/state`, { headers: { 'X-Pi-Admin-Key': 'v090-admin-key-12345' } }).then((r) => r.json());
    assert.equal(zDone.backend, 'zcode');
    assert.equal(zDone.status, 'idle');
    assert.equal(zDone.state?.sessionId, 'zcode-app-001');
  } finally {
    await closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('v1.0.0: Admin Management Console (/pi/admin-ui), auto-probe & per-agent protocol switching (agy->acp, qoder->oneshot-json)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-v100-'));

  // Mock agy supporting --version, --help (stream-json + acp + -p), and `agy acp` JSON-RPC 2.0
  const mockAgy = path.join(tmpDir, 'mock-agy-multi.mjs');
  fs.writeFileSync(
    mockAgy,
    `#!/usr/bin/env node
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('agy 1.6.0-mock'); process.exit(0); }
if (args.includes('--help')) { console.log('Usage: agy [-p] [--output-format stream-json] [acp]'); process.exit(0); }
if (args[0] === 'acp') {
  const send = (o) => console.log(JSON.stringify(o));
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    if (msg.method === 'session/new') return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-acp-777' } });
    if (msg.method === 'session/prompt') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-acp-777', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'AGY_OVER_ACP_OK' } } } });
      return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
  });
}
`
  );

  // Mock qoder supporting oneshot-json (-p --output-format json)
  const mockQoder = path.join(tmpDir, 'mock-qoder-oneshot.mjs');
  fs.writeFileSync(
    mockQoder,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('qoder 2.1.0-mock'); process.exit(0); }
if (args.includes('--help')) { console.log('Usage: qoder -p --output-format stream-json --acp'); process.exit(0); }
const i = args.indexOf('-p');
const prompt = i >= 0 ? args[i + 1] : '';
console.log(JSON.stringify({ session_id: 'qoder-one-999', result: 'QODER_ONESHOT:' + prompt, is_error: false, num_turns: 1 }));
`
  );

  const cfg = loadConfig({
    PI_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'v100-admin-key-12345',
    PI_SANDBOX_MODE: 'direct',
    AGY_PATH: mockAgy,
    QODER_PATH: mockQoder,
  });
  const { server, closeAll } = createPiRunnerServer(cfg);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': 'v100-admin-key-12345' };

  try {
    // 1) Standalone Management Console HTML (zero embedded secrets)
    const uiRes = await fetch(`${base}/pi/admin-ui`);
    assert.equal(uiRes.status, 200);
    const uiHtml = await uiRes.text();
    assert.match(uiHtml, /Agent Gateway 管理台/);
    assert.ok(!uiHtml.includes('v100-admin-key-12345'), 'Admin UI HTML must never embed PI_ADMIN_KEY');

    // 2) Auto-probe detects agy & qoder + available protocols
    const probe = await fetch(`${base}/pi/admin/backends/probe`, {
      method: 'POST',
      headers: adminHeaders,
      body: '{}',
    }).then((r) => r.json());
    assert.equal(probe.ok, true);
    assert.equal(probe.backends.agy.installed, true);
    assert.ok(probe.backends.agy.detectedProtocols.includes('acp'));
    assert.ok(probe.backends.agy.detectedProtocols.includes('stream-json'));
    assert.equal(probe.backends.qoder.installed, true);

    // 3) Persist runtime protocol switch: agy -> acp, qoder -> oneshot-json
    const upd = await fetch(`${base}/pi/admin/backends`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        defaultBackend: 'agy',
        backends: {
          agy: { protocol: 'acp' },
          qoder: { protocol: 'oneshot-json' },
        },
      }),
    }).then((r) => r.json());
    assert.equal(upd.ok, true);
    assert.equal(upd.defaultBackend, 'agy');
    assert.equal(upd.backends.agy.protocol, 'acp');
    assert.equal(upd.backends.qoder.protocol, 'oneshot-json');
    assert.ok(fs.existsSync(path.join(tmpDir, 'backends.json')));

    // 4) Running default backend (agy) now uses ACP JSON-RPC 2.0
    const pAgy = await fetch(`${base}/pi/admin/sessions/mgmt/n1/prompt`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ message: 'test agy acp' }),
    }).then((r) => r.json());
    assert.equal(pAgy.ok, true);
    assert.equal(pAgy.backend, 'agy');
    assert.equal(pAgy.protocol, 'acp');
    await new Promise((r) => setTimeout(r, 250));
    const stAgy = await fetch(`${base}/pi/admin/sessions/mgmt/n1/state`, { headers: { 'X-Pi-Admin-Key': 'v100-admin-key-12345' } }).then((r) => r.json());
    assert.equal(stAgy.protocol, 'acp');
    assert.equal(stAgy.outputText, 'AGY_OVER_ACP_OK');

    // 5) Running qoder uses oneshot-json seamlessly inside unified session route
    const pQ = await fetch(`${base}/pi/admin/sessions/mgmt/n2/prompt`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ backend: 'qoder', message: 'hello-one' }),
    }).then((r) => r.json());
    assert.equal(pQ.ok, true);
    assert.equal(pQ.protocol, 'oneshot-json');
    await new Promise((r) => setTimeout(r, 250));
    const stQ = await fetch(`${base}/pi/admin/sessions/mgmt/n2/state`, { headers: { 'X-Pi-Admin-Key': 'v100-admin-key-12345' } }).then((r) => r.json());
    assert.equal(stQ.outputText, 'QODER_ONESHOT:hello-one');

    // 6) GET /pi/admin/sessions lists both active sessions with backend & protocol
    const sList = await fetch(`${base}/pi/admin/sessions`, { headers: { 'X-Pi-Admin-Key': 'v100-admin-key-12345' } }).then((r) => r.json());
    assert.equal(sList.ok, true);
    assert.equal(sList.sessions.length, 2);
  } finally {
    await closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('v1.1.0: 12-agent universal gateway (claude, codex, muse, opencode, cursor, kiro)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-v110-'));

  const makeMockAcp = (name, expectSubcmd) => {
    const p = path.join(tmpDir, `mock-${name}.mjs`);
    fs.writeFileSync(
      p,
      `#!/usr/bin/env node
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('${name} 1.0.0-mock'); process.exit(0); }
if (args.includes('--help')) { console.log('Usage: ${name} ${expectSubcmd || ''} acp exec run chat -p --output-format stream-json'); process.exit(0); }
if (args[0] === 'exec' || args[0] === 'run' || args[0] === 'chat') {
  console.log('${name.toUpperCase()}_HEADLESS:' + args[args.length - 1]);
  process.exit(0);
}
if (args[0] === 'app-server') {
  const send = (o) => console.log(JSON.stringify(o));
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'session/create') return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: '${name}-as-1' } });
    if (msg.method === 'session/send') {
      send({ jsonrpc: '2.0', method: 'session/delta', params: { delta: '${name.toUpperCase()}_APPSERVER:' + msg.params?.prompt } });
      return send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    }
  });
} else if (args[0] === 'acp') {
  const send = (o) => console.log(JSON.stringify(o));
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
    if (msg.method === 'session/new') return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: '${name}-acp-1' } });
    if (msg.method === 'session/prompt') {
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '${name.toUpperCase()}_ACP_OK' } } } });
      return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
  });
} else {
// Claude stream-json
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: '${name}-sj-1' }));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type !== 'user') return;
  console.log(JSON.stringify({ type: 'stream_event', session_id: '${name}-sj-1', event: { delta: { type: 'text_delta', text: '${name.toUpperCase()}_STREAM:' + msg.message?.content } } }));
  console.log(JSON.stringify({ type: 'result', session_id: '${name}-sj-1', is_error: false, result: '${name.toUpperCase()}_STREAM:' + msg.message?.content, num_turns: 1 }));
});
}
`
    );
    return p;
  };

  const cfg = loadConfig({
    PI_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'v110-admin-key-12345',
    PI_SANDBOX_MODE: 'direct',
    CLAUDE_PATH: makeMockAcp('claude', '-p'),
    CODEX_PATH: makeMockAcp('codex', 'app-server'),
    MUSE_PATH: makeMockAcp('muse', 'exec'),
    OPENCODE_PATH: makeMockAcp('opencode', 'acp'),
    CURSOR_PATH: makeMockAcp('cursor', 'acp'),
    KIRO_PATH: makeMockAcp('kiro', 'acp'),
  });
  const { server, closeAll } = createPiRunnerServer(cfg);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': 'v110-admin-key-12345' };

  try {
    const bList = await fetch(`${base}/pi/admin/backends`, { headers: { 'X-Pi-Admin-Key': 'v110-admin-key-12345' } }).then((r) => r.json());
    assert.equal(Object.keys(bList.backends).length, 13);
    for (const id of ['claude', 'codex', 'muse', 'opencode', 'cursor', 'kiro']) {
      assert.equal(bList.backends[id].installed, true, `${id} should be detected`);
    }

    // Smoke test all 6 new backends
    const checks = [
      { id: 'claude', expect: 'CLAUDE_STREAM:hi-claude' },
      { id: 'codex', expect: 'CODEX_APPSERVER:hi-codex' },
      { id: 'muse', expect: 'MUSE_HEADLESS:hi-muse' },
      { id: 'opencode', expect: 'OPENCODE_ACP_OK' },
      { id: 'cursor', expect: 'CURSOR_ACP_OK' },
      { id: 'kiro', expect: 'KIRO_ACP_OK' },
    ];
    for (const c of checks) {
      const pr = await fetch(`${base}/pi/admin/sessions/u12/${c.id}/prompt`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ backend: c.id, message: `hi-${c.id}` }),
      }).then((r) => r.json());
      assert.equal(pr.ok, true, `${c.id} prompt failed`);
    }
    await new Promise((r) => setTimeout(r, 350));
    for (const c of checks) {
      const st = await fetch(`${base}/pi/admin/sessions/u12/${c.id}/state`, {
        headers: { 'X-Pi-Admin-Key': 'v110-admin-key-12345' },
      }).then((r) => r.json());
      assert.equal(st.outputText, c.expect, `${c.id} output mismatch`);
    }
  } finally {
    await closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('v1.2.0: native Windows spawn/env compatibility + Terminal Passthrough Mode (/pi/terminal & /terminal-input)', async () => {
  const { resolveCrossPlatformSpawn } = await import('../src/platform.js');
  const { buildSanitizedChildEnv, buildHostCliChildEnv } = await import('../src/sandbox.js');

  const addrCfg1 = loadConfig({ PI_BIND_ADDR: '0.0.0.0:4555' });
  assert.equal(addrCfg1.host, '0.0.0.0');
  assert.equal(addrCfg1.port, 4555);
  const addrCfg2 = loadConfig({ PI_BIND_ADDR: '[::1]:4666' });
  assert.equal(addrCfg2.host, '::1');
  assert.equal(addrCfg2.port, 4666);

  // 1) Windows spawn spec: bare/cmd uses shell:true + windowsHide:true; .exe & .mjs use shell:false
  const winCmd = resolveCrossPlatformSpawn('claude', ['-p', 'hello world'], { platform: 'win32' });
  assert.equal(winCmd.shell, true);
  assert.equal(winCmd.windowsHide, true);
  assert.equal(winCmd.args[1], '"hello world"');

  const winExe = resolveCrossPlatformSpawn('C:\\tools\\agy.exe', ['--version'], { platform: 'win32' });
  assert.equal(winExe.shell, false);
  assert.equal(winExe.windowsHide, true);

  // 2) Case-insensitive Windows env preservation + secret stripping
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-v120-'));
  const fakeWinEnv = {
    Path: 'C:\\Windows\\System32',
    SystemRoot: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
    USERPROFILE: 'C:\\Users\\dev',
    APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
    PI_ADMIN_KEY: 'super-secret',
    GITHUB_TOKEN: 'ghp_secret',
  };
  const guestEnv = buildSanitizedChildEnv(fakeWinEnv, tmpDir);
  assert.equal(guestEnv.Path, 'C:\\Windows\\System32');
  assert.equal(guestEnv.SystemRoot, 'C:\\Windows');
  assert.equal(guestEnv.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(guestEnv.PI_ADMIN_KEY, undefined);
  assert.equal(guestEnv.GITHUB_TOKEN, undefined);

  const hostCliEnv = buildHostCliChildEnv(fakeWinEnv, tmpDir, [], null, true);
  assert.equal(hostCliEnv.USERPROFILE, 'C:\\Users\\dev');
  assert.equal(hostCliEnv.APPDATA, 'C:\\Users\\dev\\AppData\\Roaming');
  assert.equal(hostCliEnv.PI_ADMIN_KEY, undefined);

  // 3) Terminal Passthrough Mode live I/O + /pi/terminal HTML
  const mockTty = path.join(tmpDir, 'mock-tty.mjs');
  fs.writeFileSync(
    mockTty,
    `#!/usr/bin/env node
import readline from 'node:readline';
if (process.argv.includes('--version')) { console.log('tty 1.0'); process.exit(0); }
console.log('READY>');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  console.log('ECHO:' + line.trim());
});
`
  );

  const cfg = loadConfig({
    PI_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'v120-admin-key-12345',
    PI_SANDBOX_MODE: 'direct',
    AGY_PATH: mockTty,
    AGY_PROTOCOL: 'terminal',
  });
  const { server, closeAll } = createPiRunnerServer(cfg);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': 'v120-admin-key-12345' };

  try {
    const htmlRes = await fetch(`${base}/pi/terminal/win/t1`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /Terminal 透传/);
    assert.ok(!html.includes('v120-admin-key-12345'));

    const inpRes = await fetch(`${base}/pi/admin/sessions/win/t1/terminal-input`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ backend: 'agy', data: 'hello-terminal\n' }),
    }).then((r) => r.json());
    assert.equal(inpRes.ok, true);

    await new Promise((r) => setTimeout(r, 350));
    const st = await fetch(`${base}/pi/admin/sessions/win/t1/state`, {
      headers: { 'X-Pi-Admin-Key': 'v120-admin-key-12345' },
    }).then((r) => r.json());
    assert.equal(st.protocol, 'terminal');
    assert.match(st.outputText, /READY>/);
    assert.match(st.outputText, /ECHO:hello-terminal/);
  } finally {
    await closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


test('SECURITY & RELIABILITY: fail-closed key enforcement, P0-1/P0-2/P1/P2 hardening', async () => {
  const { validateAdminKey } = await import('../src/config.js');
  const { buildPiSpawnSpec, resolveGuestToolsArg } = await import('../src/sandbox.js');
  const { quoteWinArg, resolveCrossPlatformSpawn } = await import('../src/platform.js');

  // Core: validateAdminKey rejects empty, placeholder change-me-*, and < 16 chars
  assert.equal(validateAdminKey('').ok, false);
  assert.equal(validateAdminKey('short-key-123').ok, false);
  assert.equal(validateAdminKey('change-me-1234567890').ok, false);
  assert.equal(validateAdminKey('Change-Me-Super-Secret').ok, false);
  assert.equal(validateAdminKey('strong-random-key-123456').ok, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-hardening-'));
  try {
    // Core: createPiRunnerServer fails closed without strong key unless allowTestKey: true
    assert.throws(() => createPiRunnerServer(loadConfig({ PI_DATA_DIR: tmpDir, PI_ADMIN_KEY: '' })), /PI_ADMIN_KEY/);
    assert.throws(() => createPiRunnerServer(loadConfig({ PI_DATA_DIR: tmpDir, PI_ADMIN_KEY: 'change-me-super-secret' })), /placeholder/i);
    assert.throws(() => createPiRunnerServer(loadConfig({ PI_DATA_DIR: tmpDir, PI_ADMIN_KEY: 'too-short' })), /at least 16/);

    // Core: PI_PUBLIC_ENABLED defaults to false; CORS defaults to ''
    const defaultCfg = loadConfig({ PI_DATA_DIR: tmpDir, PI_ADMIN_KEY: 'valid-strong-admin-key-1234' });
    assert.equal(defaultCfg.publicEnabled, false);
    assert.equal(defaultCfg.corsOrigin, '');

    // P0-1: degraded direct guest mode MUST force --tools '' (none), never readonly
    assert.equal(resolveGuestToolsArg('readonly', { isolated: 'direct' }), '');
    const directSpec = buildPiSpawnSpec({
      config: { ...defaultCfg, sandboxMode: 'direct', bwrapPath: '/nonexistent/bwrap' },
      mode: 'public',
      workspaceDir: path.join(tmpDir, 'ws-pub'),
      toolProfile: 'readonly',
    });
    assert.equal(directSpec.isolated, 'direct');
    const toolsIdx = directSpec.args.indexOf('--tools');
    assert.ok(toolsIdx >= 0);
    assert.equal(directSpec.args[toolsIdx + 1], '');

    // P0-2: quoteWinArg strips CR/LF and escapes % and !
    const quoted = quoteWinArg('hello\r\n%PATH%!VAR!');
    assert.ok(!quoted.includes('\r') && !quoted.includes('\n'));
    assert.ok(quoted.includes('"^%"'));
    assert.ok(quoted.includes('"^!"'));

    // P0-2: Windows .cmd shim resolves to Node entry with shell: false
    const fakeShimDir = path.join(tmpDir, 'win-bin');
    const fakePkgDir = path.join(fakeShimDir, 'node_modules', 'demo');
    fs.mkdirSync(fakePkgDir, { recursive: true });
    const fakeEntry = path.join(fakePkgDir, 'cli.mjs');
    fs.writeFileSync(fakeEntry, 'console.log("ok");\n', 'utf8');
    const fakeCmd = path.join(fakeShimDir, 'demo-cli.cmd');
    fs.writeFileSync(fakeCmd, '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\demo\\cli.mjs" %*\r\n', 'utf8');
    const resolvedWin = resolveCrossPlatformSpawn(fakeCmd, ['--version'], { platform: 'win32' });
    assert.equal(resolvedWin.shell, false);
    assert.equal(resolvedWin.cmd, process.execPath);
    assert.equal(resolvedWin.args[0], fakeEntry);

    // P1-11: StrictLfJsonlDecoder enforces maxLineBytes limit
    const parseErrs = [];
    const dec = new StrictLfJsonlDecoder(() => {}, (err) => parseErrs.push(err), { maxLineBytes: 32 });
    dec.push('{"big":"' + 'a'.repeat(100) + '"}\n{"ok":true}\n');
    assert.equal(parseErrs.length, 1);
    assert.match(parseErrs[0].message, /maxLineBytes/);

    // P1-1, P1-2, P1-5, P1-6, P2: Live server checks
    const srvCfg = loadConfig({
      PI_DATA_DIR: tmpDir,
      PI_ADMIN_KEY: 'valid-strong-admin-key-1234',
      PI_ALLOWED_HOSTS: 'example.com,2001:db8::1',
    });
    const { server, closeAll } = createPiRunnerServer(srvCfg);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;
    try {
      // Public run disabled by default
      const pubOff = await fetch(`${base}/pi/public/r1/n1/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ inputs: { prompt: 'hi' } }),
      });
      assert.equal(pubOff.status, 403);

      // Strict CSP on HTML UIs + no adminKey in terminalUi URL
      const termResp = await fetch(`${base}/pi/terminal/r1/n1`);
      assert.equal(termResp.status, 200);
      const csp = termResp.headers.get('content-security-policy') || '';
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /object-src 'none'/);
      assert.match(csp, /base-uri 'none'/);
      assert.equal(termResp.headers.get('x-content-type-options'), 'nosniff');
      const termHtml = await termResp.text();
      assert.ok(!termHtml.includes('adminKey='), 'terminalUi must never pass adminKey in URL');
      assert.ok(termHtml.includes('atlas-pi-admin-key'));

      // Default CORS is empty (no Access-Control-Allow-Origin: *)
      const healthResp = await fetch(`${base}/pi/health`);
      assert.equal(healthResp.headers.get('access-control-allow-origin'), null);

      // P1-5: Host allowlist must be enforced against the raw Host header.
      // fetch/undici derives Host from the URL and silently ignores an explicit
      // Host header, so a raw http.request is required to actually exercise it.
      const rawHostGet = (hostValue) =>
        new Promise((resolve, reject) => {
          const req = http.request(
            { host: '127.0.0.1', port, path: '/pi/health', method: 'GET', headers: { Host: hostValue } },
            (res) => {
              res.resume();
              res.on('end', () => resolve(res.statusCode));
            }
          );
          req.on('error', reject);
          req.end();
        });
      assert.equal(await rawHostGet('[2001:db8::1]:4000'), 200);
      assert.equal(await rawHostGet('evil.attacker.com'), 403);
    } finally {
      await closeAll();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('/internal/llm/* is retired with 410 Gone (no LLM credentials inside pi-runner)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-llm-'));
  const cfg = loadConfig({
    PI_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'admin-secret-key',
  });
  const { server, closeAll } = createPiRunnerServer(cfg);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    for (const p of ['/internal/llm', '/internal/llm/openai/v1/models', '/internal/llm/anthropic/v1/messages']) {
      const res = await fetch(`${base}${p}`, { method: 'POST' });
      assert.equal(res.status, 410, `${p} must be 410 Gone`);
      const body = await res.json();
      assert.equal(body.deprecated, true);
      assert.match(body.error, /deprecated/);
    }
    // 退役拦截不能误伤健康检查
    assert.equal((await fetch(`${base}/pi/health`)).status, 200);
  } finally {
    await closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
