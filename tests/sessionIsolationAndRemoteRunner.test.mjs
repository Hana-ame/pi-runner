/**
 * @file tests/sessionIsolationAndRemoteRunner.test.mjs
 * @description Verifies per-session persistent agent configuration (`session.json`),
 * same-room multi-agent concurrency (`pi` + `agy` + `remote-runner`),
 * per-session `remoteBackend` passthrough to a second pi-runner instance,
 * workspace proxy forwarding, hop-loop protection (508), and scoped-trigger guard (403).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPiRunnerServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';

function createMockPiScript(tmpDir, tag = 'PI') {
  const p = path.join(tmpDir, `mock-pi-${tag}.mjs`);
  fs.writeFileSync(
    p,
    `#!/usr/bin/env node
import readline from 'node:readline';
if (process.argv.includes('--version')) {
  console.log('pi 1.0.0-mock-${tag}');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const messages = [];
rl.on('line', (line) => {
  if (!line.trim()) return;
  let cmd;
  try { cmd = JSON.parse(line); } catch { return; }
  const id = cmd.id;
  if (cmd.type === 'get_state') {
    process.stdout.write(JSON.stringify({ type: 'response', id, command: 'get_state', success: true, data: { tag: '${tag}', messages: messages.length } }) + '\\n');
    return;
  }
  if (cmd.type === 'get_messages') {
    process.stdout.write(JSON.stringify({ type: 'response', id, command: 'get_messages', success: true, data: { messages } }) + '\\n');
    return;
  }
  if (cmd.type === 'prompt') {
    const reply = '${tag}_REPLY:' + String(cmd.message || '');
    messages.push({ role: 'user', content: cmd.message }, { role: 'assistant', content: reply });
    process.stdout.write(JSON.stringify({ type: 'response', id, command: 'prompt', success: true, data: { reply } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_start' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: reply } }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'turn_end' }) + '\\n');
    process.stdout.write(JSON.stringify({ type: 'agent_end' }) + '\\n');
    return;
  }
  process.stdout.write(JSON.stringify({ type: 'response', id, command: cmd.type, success: true, data: {} }) + '\\n');
});
`,
    { mode: 0o755 }
  );
  return p;
}

function createMockAgyScript(tmpDir, tag = 'AGY') {
  const p = path.join(tmpDir, `mock-agy-${tag}.mjs`);
  fs.writeFileSync(
    p,
    `#!/usr/bin/env node
import readline from 'node:readline';
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('agy 1.5.7-mock-${tag}');
  process.exit(0);
}
if (args.includes('--help')) {
  console.log('Usage: agy --input-format stream-json --output-format stream-json -p --conversation acp');
  process.exit(0);
}
const pIdx = args.indexOf('-p');
if (pIdx !== -1 && args.includes('--output-format') && args[args.indexOf('--output-format') + 1] === 'json') {
  const prompt = args[pIdx + 1] || '';
  console.log(JSON.stringify({
    conversation_id: 'conv-${tag}-oneshot',
    status: 'SUCCESS',
    response: '${tag}_ONESHOT:' + prompt,
    duration_seconds: 0.1,
    num_turns: 1,
    usage: { input_tokens: 10, output_tokens: 5 }
  }));
  process.exit(0);
}
const convIdx = args.indexOf('--conversation');
const convId = convIdx !== -1 ? args[convIdx + 1] : 'conv-${tag}-stream-1';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let obj;
  try { obj = JSON.parse(line); } catch { return; }
  const msg = typeof obj.message === 'string' ? obj.message : (obj.content || obj.prompt || '');
  const reply = '${tag}_STREAM:' + msg;
  process.stdout.write(JSON.stringify({ type: 'init', conversation_id: convId }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'message', role: 'assistant', delta: true, content: reply }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', status: 'success', conversation_id: convId, response: reply, usage: { input_tokens: 12, output_tokens: 8 } }) + '\\n');
});
`,
    { mode: 0o755 }
  );
  return p;
}

async function startServer(envOverrides = {}) {
  const config = loadConfig({
    PI_RUNNER_HOST: '127.0.0.1',
    PI_RUNNER_PORT: '0',
    PI_ADMIN_KEY: 'test-admin-key-1234567890',
    PI_FN_TRIGGER_KEY: 'test-trigger-key-1234567890',
    PI_SANDBOX_MODE: 'direct',
    ...envOverrides,
  });
  const srv = createPiRunnerServer(config, {
    probePiBinary: (bin) => ({ installed: true, version: 'pi-mock', path: bin, installHint: '' }),
    probeAgyBinary: (bin) => ({ installed: true, version: 'agy-mock', path: bin, installHint: '' }),
    probeCliBinary: (_id, bin) => ({ installed: false, version: null, path: bin, installHint: '' }),
  });
  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const addr = srv.server.address();
  return { srv, base: `http://127.0.0.1:${addr.port}`, config };
}

test('Per-session independent agent config persists across restarts and ignores global defaultBackend changes', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-sess-iso-'));
  const dataDir = path.join(tmpDir, 'data');
  const mockPi = createMockPiScript(tmpDir, 'LOCAL_PI');
  const mockAgy = createMockAgyScript(tmpDir, 'LOCAL_AGY');
  const headers = {
    Authorization: 'Bearer test-admin-key-1234567890',
    'Content-Type': 'application/json',
  };

  let s1 = await startServer({ PI_DATA_DIR: dataDir, PI_BIN_PATH: mockPi, AGY_PATH: mockAgy, PI_DEFAULT_BACKEND: 'pi' });
  try {
    // Explicitly create two independent sessions in the same room
    const cPi = await fetch(`${s1.base}/pi/admin/rooms/room-alpha/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ nodeId: 'worker-pi', backend: 'pi', protocol: 'pi-rpc' }),
    }).then((r) => r.json());
    assert.equal(cPi.ok, true);
    assert.equal(cPi.config.backend, 'pi');

    const cAgy = await fetch(`${s1.base}/pi/admin/rooms/room-alpha/sessions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ nodeId: 'worker-agy', backend: 'agy', protocol: 'stream-json' }),
    }).then((r) => r.json());
    assert.equal(cAgy.ok, true);
    assert.equal(cAgy.config.backend, 'agy');

    // Run both concurrently in the same room without passing backend in prompt
    const [p1, p2] = await Promise.all([
      fetch(`${s1.base}/pi/admin/room-alpha/worker-pi/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ message: 'hello pi' }),
      }).then((r) => r.json()),
      fetch(`${s1.base}/pi/admin/room-alpha/worker-agy/prompt`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ message: 'hello agy' }),
      }).then((r) => r.json()),
    ]);
    assert.equal(p1.ok, true);
    assert.equal(p1.backend, 'pi');
    assert.equal(p2.ok, true);
    assert.equal(p2.backend, 'agy');

    // Flip global defaultBackend to agy
    const upd = await fetch(`${s1.base}/pi/admin/backends`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ defaultBackend: 'agy' }),
    }).then((r) => r.json());
    assert.equal(upd.ok, true);
  } finally {
    await s1.srv.closeAll();
  }

  // Restart server on the same dataDir (global default is now agy)
  const s2 = await startServer({ PI_DATA_DIR: dataDir, PI_BIN_PATH: mockPi, AGY_PATH: mockAgy, PI_DEFAULT_BACKEND: 'agy' });
  try {
    // Sleeping sessions should still be listed with their persisted backends
    const listRes = await fetch(`${s2.base}/pi/admin/sessions?room=room-alpha`, { headers }).then((r) => r.json());
    assert.equal(listRes.ok, true);
    const byId = Object.fromEntries(listRes.sessions.map((x) => [x.nodeId, x]));
    assert.equal(byId['worker-pi']?.backend, 'pi');
    assert.equal(byId['worker-pi']?.status, 'sleeping');
    assert.equal(byId['worker-agy']?.backend, 'agy');

    // Waking worker-pi without passing backend MUST still use pi (not global default agy)
    const wakePi = await fetch(`${s2.base}/pi/admin/room-alpha/worker-pi/prompt`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: 'after restart' }),
    }).then((r) => r.json());
    assert.equal(wakePi.ok, true);
    assert.equal(wakePi.backend, 'pi');
  } finally {
    await s2.srv.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Federated dual-instance remote-runner: same room runs local pi, local agy, remote pi, and remote agy simultaneously', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-fed-'));
  const mockLocalPi = createMockPiScript(tmpDir, 'LOCAL_PI');
  const mockLocalAgy = createMockAgyScript(tmpDir, 'LOCAL_AGY');
  const mockRemotePi = createMockPiScript(tmpDir, 'REMOTE_PI');
  const mockRemoteAgy = createMockAgyScript(tmpDir, 'REMOTE_AGY');

  const remoteKey = 'remote-admin-key-9876543210';
  const localKey = 'local-admin-key-1234567890';
  const triggerKey = 'local-trigger-key-1234567890';

  // Start Instance B (Remote pi-runner)
  const remoteSrv = await startServer({
    PI_DATA_DIR: path.join(tmpDir, 'remote-data'),
    PI_ADMIN_KEY: remoteKey,
    PI_BIN_PATH: mockRemotePi,
    AGY_PATH: mockRemoteAgy,
    PI_DEFAULT_BACKEND: 'pi',
  });

  // Start Instance A (Local pi-runner pointing to Instance B)
  const localSrv = await startServer({
    PI_DATA_DIR: path.join(tmpDir, 'local-data'),
    PI_ADMIN_KEY: localKey,
    PI_FN_TRIGGER_KEY: triggerKey,
    PI_BIN_PATH: mockLocalPi,
    AGY_PATH: mockLocalAgy,
    PI_DEFAULT_BACKEND: 'pi',
    REMOTE_RUNNER_URL: remoteSrv.base,
    REMOTE_RUNNER_ADMIN_KEY: remoteKey,
  });

  const localHeaders = {
    Authorization: `Bearer ${localKey}`,
    'Content-Type': 'application/json',
  };

  try {
    // 1. Backend probe detects remote-runner via HTTP /pi/health and never leaks remoteAdminKey
    const beRes = await fetch(`${localSrv.base}/pi/admin/backends`, { headers: localHeaders }).then((r) => r.json());
    assert.equal(beRes.ok, true);
    assert.equal(beRes.backends['remote-runner'].installed, true);
    assert.equal(JSON.stringify(beRes).includes(remoteKey), false);

    // 2. Run 4 sessions concurrently in the SAME room: local pi, local agy, remote pi, remote agy
    const [rLocalPi, rLocalAgy, rRemotePi, rRemoteAgy] = await Promise.all([
      fetch(`${localSrv.base}/pi/admin/fed-room/s-local-pi/prompt`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ backend: 'pi', message: 'ping-lp' }),
      }).then((r) => r.json()),
      fetch(`${localSrv.base}/pi/admin/fed-room/s-local-agy/prompt`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ backend: 'agy', message: 'ping-la' }),
      }).then((r) => r.json()),
      fetch(`${localSrv.base}/pi/admin/fed-room/s-remote-pi/prompt`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ backend: 'remote-runner', remoteBackend: 'pi', message: 'ping-rp' }),
      }).then((r) => r.json()),
      fetch(`${localSrv.base}/pi/admin/fed-room/s-remote-agy/prompt`, {
        method: 'POST',
        headers: localHeaders,
        body: JSON.stringify({ backend: 'remote-runner', remoteBackend: 'agy', message: 'ping-ra' }),
      }).then((r) => r.json()),
    ]);

    assert.equal(rLocalPi.ok, true);
    assert.equal(rLocalPi.backend, 'pi');

    assert.equal(rLocalAgy.ok, true);
    assert.equal(rLocalAgy.backend, 'agy');

    assert.equal(rRemotePi.ok, true);
    assert.equal(rRemotePi.backend, 'remote-runner');
    assert.equal(rRemotePi.remoteBackend, 'pi');
    assert.equal(rRemotePi.response?.data?.remoteBackend, 'pi');

    assert.equal(rRemoteAgy.ok, true);
    assert.equal(rRemoteAgy.backend, 'remote-runner');
    assert.equal(rRemoteAgy.remoteBackend, 'agy');
    assert.equal(rRemoteAgy.response?.data?.remoteBackend, 'agy');

    // Verify Instance B actually ran BOTH pi and agy sessions in fed-room
    const remoteSessions = await fetch(`${remoteSrv.base}/pi/admin/sessions?room=fed-room`, {
      headers: { Authorization: `Bearer ${remoteKey}` },
    }).then((r) => r.json());
    const remById = Object.fromEntries(remoteSessions.sessions.map((s) => [s.nodeId, s]));
    assert.equal(remById['s-remote-pi']?.backend, 'pi');
    assert.equal(remById['s-remote-agy']?.backend, 'agy');

    // 3. Workspace proxy: create & read file through Instance A lands on Instance B
    const createFile = await fetch(`${localSrv.base}/pi/admin/fed-room/s-remote-agy/file/create`, {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({ path: 'hello.txt', kind: 'file', content: 'from-local-to-remote' }),
    }).then((r) => r.json());
    assert.equal(createFile.ok, true);

    const readFile = await fetch(`${localSrv.base}/pi/admin/fed-room/s-remote-agy/file?path=hello.txt`, {
      headers: localHeaders,
    }).then((r) => r.json());
    assert.equal(readFile.ok, true);
    assert.equal(readFile.content, 'from-local-to-remote');

    // 4. Oneshot sync /pi/admin/run forwarding with remoteBackend: 'agy'
    const runRes = await fetch(`${localSrv.base}/pi/admin/run`, {
      method: 'POST',
      headers: localHeaders,
      body: JSON.stringify({ backend: 'remote-runner', remoteBackend: 'agy', message: 'sync-test' }),
    }).then((r) => r.json());
    assert.equal(runRes.ok, true);
    assert.equal(runRes.backend, 'remote-runner');
    assert.equal(runRes.remoteBackend, 'agy');
    assert.match(runRes.response, /REMOTE_AGY_ONESHOT:sync-test/);

    // 5. Hop-loop protection returns 508
    const loopRes = await fetch(`${localSrv.base}/pi/admin/fed-room/s-remote-agy/state`, {
      headers: { ...localHeaders, 'X-Pi-Runner-Hop': '3' },
    });
    assert.equal(loopRes.status, 508);

    // 6. Scoped PI_FN_TRIGGER_KEY cannot specify remoteBackend / remoteProtocol / remotePeerId
    const forbidRes = await fetch(`${localSrv.base}/pi/admin/fed-room/s-remote-pi/prompt`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${triggerKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', remoteBackend: 'agy' }),
    });
    assert.equal(forbidRes.status, 403);
  } finally {
    await localSrv.srv.closeAll();
    await remoteSrv.srv.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
