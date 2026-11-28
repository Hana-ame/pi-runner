import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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
      OPENAI_API_KEY: 'sk-test',
    },
    '/tmp/ws-1'
  );
  assert.equal(env.PI_ADMIN_KEY, undefined);
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.OPENAI_API_KEY, 'sk-test');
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
    PI_RUNNER_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'admin-secret-key',
    PI_SANDBOX_MODE: 'direct',
    ATLAS_BASE_URL: 'http://atlas.local',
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
    PI_RUNNER_DATA_DIR: tmpDir,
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

  // 1. Key separation: PI_ADMIN_KEY must NOT fall back to AGENT_API_KEY
  const cfgNoAdmin = loadConfig({ AGENT_API_KEY: 'atlas-only-key' });
  assert.equal(cfgNoAdmin.adminKey, '');
  assert.equal(cfgNoAdmin.atlasAgentApiKey, 'atlas-only-key');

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
    PI_RUNNER_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'strict-pi-admin',
    ATLAS_AGENT_API_KEY: 'separate-atlas-key',
    ATLAS_BASE_URL: 'http://127.0.0.1:8787',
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
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': 'strict-pi-admin' };

  try {
    // Health reports piInstalled=false & install hint
    const health = await fetch(`${base}/pi/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.piInstalled, false);
    assert.equal(health.elyfnInstallPath, '/setup/install-pi?async=1');

    // Manual MCP injection writes .pi/mcp.json with AGENT_API_KEY only (no PI_ADMIN_KEY)
    const mcpOn = await fetch(`${base}/pi/admin/main/node-mcp/mcp`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ enable: true }),
    }).then((r) => r.json());
    assert.equal(mcpOn.ok, true);
    assert.equal(mcpOn.atlasMcpInjected, true);
    const mcpRaw = JSON.parse(fs.readFileSync(mcpOn.mcpPath, 'utf8'));
    assert.equal(mcpRaw.mcpServers.atlas.env.AGENT_API_KEY, 'separate-atlas-key');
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
      headers: { 'X-Pi-Admin-Key': 'strict-pi-admin' },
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
    assert.equal(uiHtml.includes('strict-pi-admin'), false);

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
    PI_RUNNER_DATA_DIR: tmpDir,
    PI_CODING_AGENT_DIR: hostPiDir,
    PI_ADMIN_KEY: 'v040-admin-key',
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
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': 'v040-admin-key' };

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
    PI_RUNNER_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'v050-admin-key',
    PI_SANDBOX_MODE: 'direct',
  });
  const { server, closeAll } = createPiRunnerServer(config);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const adminHeaders = { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': 'v050-admin-key' };

  try {
    // 1. Standalone editor HTML served at separate path /pi/editor/:room/:nodeId
    const edResp = await fetch(`${base}/pi/editor/main/agent-ed`);
    assert.equal(edResp.status, 200);
    assert.match(edResp.headers.get('content-type') || '', /text\/html/);
    const edHtml = await edResp.text();
    assert.match(edHtml, /Workspace Editor/);
    assert.match(edHtml, /monaco-editor/);
    assert.match(edHtml, /vscode:\/\//);
    assert.equal(edHtml.includes('v050-admin-key'), false);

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
      headers: { 'X-Pi-Admin-Key': 'v050-admin-key' },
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
