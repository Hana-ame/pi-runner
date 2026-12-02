import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { resolveFnExecMode, SingleWorkerPool, FnWorkerPoolManager } from '../src/fnWorkerPool.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig } from '../src/config.js';
import { compileStopRegex, createPiRunnerServer, isUnsafeStopRegexPattern } from '../src/server.js';
import { buildFnWorkerEnv } from '../src/fnWorkerPool.js';
import { buildSanitizedChildEnv, buildPiSpawnSpec, PI_OWN_SECRET_KEYS } from '../src/sandbox.js';
import { getClientIp } from '../src/auth.js';
import { inspectWorkspaceGit, writeWorkspaceFile } from '../src/workspaceTools.js';

function createFakePiRpcScript(dir) {
  const scriptPath = path.join(dir, 'fake-pi-sec.mjs');
  fs.writeFileSync(
    scriptPath,
    `
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const cmd = JSON.parse(line);
        if (cmd.type === 'prompt') {
          process.stdout.write(JSON.stringify({ type: 'response', id: cmd.id, command: 'prompt', success: true, data: { ok: true } }) + '\\n');
          process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'echo:' + cmd.message } }) + '\\n');
          process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
        } else if (cmd.type === 'get_state') {
          process.stdout.write(JSON.stringify({ type: 'response', id: cmd.id, command: 'get_state', success: true, data: { status: 'idle' } }) + '\\n');
        } else if (cmd.type === 'abort') {
          process.stdout.write(JSON.stringify({ type: 'response', id: cmd.id, command: 'abort', success: true, data: {} }) + '\\n');
        }
      });
    `,
    'utf8'
  );
  return scriptPath;
}

test('ENV unification: PI_* prefix defaults, legacy env deprecation, and PI_LLM_* CLI mapping only', () => {
  const def = loadConfig({});
  assert.equal(def.host, '0.0.0.0');
  assert.equal(def.port, 4000);
  assert.equal(def.noAuth, false);
  assert.equal(def.publicEnabled, false);
  assert.equal(def.trustXRealIp, false);
  assert.deepEqual(def.allowedWorkdirRoots, [def.workspacesDir]);

  // Legacy env vars must be completely ignored
  const legacy = loadConfig({
    BIND_ADDR: '127.0.0.1:9999',
    PI_RUNNER_ADDR: '127.0.0.1:9998',
    ELYFN_ADMIN_KEY: 'legacy-elyfn-admin-secret-1234',
    ELYFN_EXEC_KEY: 'legacy-elyfn-exec-secret-1234',
    AGENT_API_KEY: 'legacy-agent-key',
    ATLAS_BASE_URL: 'http://legacy-atlas:8787',
    PI_FN_PI_ADMIN_KEY: 'legacy-trigger-key',
    PI_ADMIN_KEY: 'primary-admin-secret-123456',
  });
  assert.equal(legacy.host, '0.0.0.0');
  assert.equal(legacy.port, 4000);
  assert.equal(legacy.fnAdminKey, '', 'PI_FN_ADMIN_KEY must NEVER fall back to PI_ADMIN_KEY or ELYFN_ADMIN_KEY');
  assert.equal(legacy.fnExecKey, '');
  assert.equal(legacy.fnTriggerKey, '');
  assert.equal(legacy.atlasAgentApiKey, '');
  assert.equal(legacy.atlasBaseUrl, 'http://127.0.0.1:8787');

  // Unified PI_* env vars
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-env-test-'));
  const customRoot = path.join(tmpDir, 'allowed-root');
  const unified = loadConfig({
    PI_BIND_ADDR: '127.0.0.1:4321',
    PI_DATA_DIR: tmpDir,
    PI_WORKSPACES_DIR: path.join(tmpDir, 'ws'),
    PI_ALLOWED_WORKDIR_ROOTS: customRoot,
    PI_NO_AUTH: '1',
    PI_ADMIN_KEY: 'admin-key-1234567890',
    PI_ATLAS_BASE_URL: 'http://atlas.internal:8787/',
    PI_ATLAS_AGENT_API_KEY: 'atlas-agent-secret',
    PI_TRUST_X_REAL_IP: 'true',
    PI_BIN_PATH: '/usr/local/bin/pi',
    PI_MCP_CMD: '/usr/bin/node',
    PI_MCP_ARGS: '/opt/mcp/server.mjs --stdio',
    PI_FN_ADMIN_KEY: 'fn-admin-key-1234567890',
    PI_FN_EXEC_KEY: 'fn-exec-key-1234567890',
    PI_FN_TRIGGER_KEY: 'fn-trigger-key-1234567890',
    PI_FN_ATLAS_URL: 'http://atlas:8787',
    PI_FN_GITGW_URL: 'http://gitgw:8080',
    PI_FN_SELF_URL: 'http://127.0.0.1:4321',
    PI_LLM_OPENAI_API_KEY: 'sk-openai-test',
    PI_LLM_ANTHROPIC_API_KEY: 'sk-ant-test',
    PI_LLM_DEEPSEEK_API_KEY: 'sk-ds-test',
    PI_LLM_GEMINI_API_KEY: 'sk-gem-test',
    PI_LLM_OPENROUTER_API_KEY: 'sk-or-test',
  });
  assert.equal(unified.host, '127.0.0.1');
  assert.equal(unified.port, 4321);
  assert.equal(unified.noAuth, true);
  assert.equal(unified.trustXRealIp, true);
  assert.equal(unified.atlasBaseUrl, 'http://atlas.internal:8787');
  assert.equal(unified.atlasAgentApiKey, 'atlas-agent-secret');
  assert.equal(unified.piPath, '/usr/local/bin/pi');
  assert.equal(unified.atlasMcpCmd, '/usr/bin/node');
  assert.deepEqual(unified.atlasMcpArgs, ['/opt/mcp/server.mjs', '--stdio']);
  assert.deepEqual(unified.allowedWorkdirRoots, [path.resolve(customRoot)]);
  assert.equal(unified.fnTriggerKey, 'fn-trigger-key-1234567890');
  assert.equal(unified.fnGitgwUrl, 'http://gitgw:8080');
  assert.equal(unified.fnSelfUrl, 'http://127.0.0.1:4321');

  // Agent CLI receives mapped standard LLM keys, NOT raw PI_LLM_* or deprecated raw OPENAI_API_KEY
  const cliEnv = buildSanitizedChildEnv(
    {
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'legacy-should-be-dropped',
      PI_LLM_OPENAI_API_KEY: 'sk-openai-mapped',
      PI_LLM_ANTHROPIC_API_KEY: 'sk-ant-mapped',
      PI_LLM_DEEPSEEK_API_KEY: 'sk-ds-mapped',
      PI_LLM_GEMINI_API_KEY: 'sk-gem-mapped',
      PI_LLM_OPENROUTER_API_KEY: 'sk-or-mapped',
      PI_ATLAS_AGENT_API_KEY: 'atlas-secret',
    },
    tmpDir
  );
  assert.equal(cliEnv.OPENAI_API_KEY, 'sk-openai-mapped');
  assert.equal(cliEnv.ANTHROPIC_API_KEY, 'sk-ant-mapped');
  assert.equal(cliEnv.DEEPSEEK_API_KEY, 'sk-ds-mapped');
  assert.equal(cliEnv.GEMINI_API_KEY, 'sk-gem-mapped');
  assert.equal(cliEnv.OPENROUTER_API_KEY, 'sk-or-mapped');
  assert.equal(cliEnv.PI_LLM_OPENAI_API_KEY, undefined);
  assert.equal(cliEnv.PI_ATLAS_AGENT_API_KEY, undefined);

  // Fail-closed validation of PI_FN_ADMIN_KEY when set to placeholder or < 16 chars
  assert.throws(
    () => createPiRunnerServer(loadConfig({ PI_DATA_DIR: tmpDir, PI_ADMIN_KEY: 'valid-admin-key-123456', PI_FN_ADMIN_KEY: 'short' })),
    /PI_FN_ADMIN_KEY/
  );
  assert.throws(
    () => createPiRunnerServer(loadConfig({ PI_DATA_DIR: tmpDir, PI_ADMIN_KEY: 'valid-admin-key-123456', PI_FN_ADMIN_KEY: 'change-me-fn-admin-key' })),
    /PI_FN_ADMIN_KEY/
  );

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('PI_NO_AUTH explicit mode: logs warning, exposes no_auth:true, bypasses auth, keeps workdir/sandbox/env guards', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-noauth-test-'));
  const fakePi = createFakePiRpcScript(tmpDir);
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));

  let srv;
  try {
    const cfg = loadConfig({
      PI_DATA_DIR: tmpDir,
      PI_NO_AUTH: 'true',
      PI_SANDBOX_MODE: 'direct',
    });
    srv = createPiRunnerServer(cfg, {
      buildSpawnSpec: ({ workspaceDir, sessionDir }) => {
        fs.mkdirSync(workspaceDir, { recursive: true });
        if (sessionDir) fs.mkdirSync(sessionDir, { recursive: true });
        return { cmd: process.execPath, args: [fakePi], cwd: workspaceDir, env: process.env, isolated: 'direct' };
      },
    });
  } finally {
    console.warn = origWarn;
  }

  assert.ok(
    warnings.some((w) => w.includes('WARN: [pi-runner] RUNNING IN EXPLICIT NO-AUTH MODE (CI/SELF-TEST ONLY)')),
    'must print prominent NO-AUTH warning'
  );

  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  try {
    const piHealth = await fetch(`${base}/pi/health`).then((r) => r.json());
    assert.equal(piHealth.no_auth, true);

    const fnHealth = await fetch(`${base}/fn/health`).then((r) => r.json());
    assert.equal(fnHealth.no_auth, true);

    // /pi/admin/* and /fn/* work without keys in PI_NO_AUTH mode
    const sessRes = await fetch(`${base}/pi/admin/sessions`);
    assert.equal(sessRes.status, 200);

    const fnListRes = await fetch(`${base}/fn/manage/list`);
    assert.equal(fnListRes.status, 200);

    const fnCatalogRes = await fetch(`${base}/fn/catalog`);
    assert.equal(fnCatalogRes.status, 200);

    // PI_ALLOWED_WORKDIR_ROOTS is STILL enforced even in PI_NO_AUTH mode
    const badWorkdirRes = await fetch(`${base}/pi/admin/r1/n1/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi', workdir: os.tmpdir() }),
    });
    assert.equal(badWorkdirRes.status, 403);
  } finally {
    await srv.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PI-P0-1 & PI-P0-5: scoped PI_FN_TRIGGER_KEY cannot create sessions or set high-risk params; workdir bounded by PI_ALLOWED_WORKDIR_ROOTS', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-p01-p05-test-'));
  const fakePi = createFakePiRpcScript(tmpDir);
  const adminKey = 'admin-super-secret-key-123456';
  const triggerKey = 'scoped-trigger-secret-123456';

  const cfg = loadConfig({
    PI_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: adminKey,
    PI_FN_TRIGGER_KEY: triggerKey,
    PI_SANDBOX_MODE: 'direct',
  });
  const srv = createPiRunnerServer(cfg, {
    buildSpawnSpec: ({ workspaceDir, sessionDir }) => {
      fs.mkdirSync(workspaceDir, { recursive: true });
      if (sessionDir) fs.mkdirSync(sessionDir, { recursive: true });
      return { cmd: process.execPath, args: [fakePi], cwd: workspaceDir, env: process.env, isolated: 'direct' };
    },
  });
  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  const adminHdrs = { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': adminKey };
  const triggerHdrs = { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': triggerKey };

  try {
    // PI-P0-1a: scoped trigger key CANNOT create a new session
    const createAttempt = await fetch(`${base}/pi/admin/room1/node1/prompt`, {
      method: 'POST',
      headers: triggerHdrs,
      body: JSON.stringify({ message: 'try create' }),
    });
    assert.equal(createAttempt.status, 403);

    // PI-P0-5: Admin body.workdir outside PI_ALLOWED_WORKDIR_ROOTS is rejected with 403
    const outsideWorkdir = await fetch(`${base}/pi/admin/room1/node1/prompt`, {
      method: 'POST',
      headers: adminHdrs,
      body: JSON.stringify({ message: 'hi', workdir: '/etc' }),
    });
    assert.equal(outsideWorkdir.status, 403);

    const outsideMcp = await fetch(`${base}/pi/admin/room1/node1/mcp`, {
      method: 'POST',
      headers: adminHdrs,
      body: JSON.stringify({ enable: true, workdir: os.tmpdir() }),
    });
    assert.equal(outsideMcp.status, 403);

    // Full admin creates session inside allowed root
    const validWorkdir = path.join(cfg.workspacesDir, 'custom-sub');
    const created = await fetch(`${base}/pi/admin/room1/node1/prompt`, {
      method: 'POST',
      headers: adminHdrs,
      body: JSON.stringify({ message: 'init', workdir: validWorkdir }),
    });
    assert.equal(created.status, 200);

    // PI-P0-1b: scoped trigger key on EXISTING session must reject every high-risk parameter
    for (const [k, v] of [
      ['workdir', validWorkdir],
      ['backend', 'agy'],
      ['protocol', 'terminal'],
      ['dangerouslySkipPermissions', true],
      ['toolProfile', 'full'],
      ['stopCondition', { maxTurns: 1 }],
      ['runtimeLlmOverride', { apiKey: 'sk-evil' }],
      ['llmApiKey', 'sk-evil'],
    ]) {
      const r = await fetch(`${base}/pi/admin/room1/node1/prompt`, {
        method: 'POST',
        headers: triggerHdrs,
        body: JSON.stringify({ message: 'escalate', [k]: v }),
      });
      assert.equal(r.status, 403, `scoped trigger key must reject high-risk param '${k}'`);
    }

    // PI-P0-1c: scoped trigger key on EXISTING session with plain message succeeds
    const okTrigger = await fetch(`${base}/pi/admin/room1/node1/prompt`, {
      method: 'POST',
      headers: triggerHdrs,
      body: JSON.stringify({ message: 'hello from fn' }),
    });
    assert.equal(okTrigger.status, 200);
  } finally {
    await srv.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PI-P0-2: buildFnWorkerEnv enforces PI_OWN_SECRET_KEYS above any allowlist and blocks PI_LLM_*', () => {
  assert.ok(PI_OWN_SECRET_KEYS.has('PI_ATLAS_AGENT_API_KEY'));
  assert.ok(PI_OWN_SECRET_KEYS.has('PI_ADMIN_KEY'));

  const env = buildFnWorkerEnv(
    {
      PATH: '/usr/bin',
      PI_ADMIN_KEY: 'secret-admin',
      PI_FN_ADMIN_KEY: 'secret-fn-admin',
      PI_FN_EXEC_KEY: 'secret-fn-exec',
      PI_ATLAS_AGENT_API_KEY: 'secret-atlas',
      PI_LLM_OPENAI_API_KEY: 'sk-openai',
      PI_LLM_CUSTOM_KEY: 'sk-custom',
      OPENAI_API_KEY: 'sk-raw-openai',
      GITGW_GH_TOKEN: 'ghp-secret',
      PI_FN_ATLAS_URL: 'http://atlas:8787',
      PI_FN_GITGW_URL: 'http://gitgw:8080',
      PI_FN_SELF_URL: 'http://127.0.0.1:4000',
      PI_FN_TRIGGER_KEY: 'trigger-ok',
      PI_FN_USER_FOO: 'bar',
      ELYFN_FN_LEGACY: 'should-not-pass',
      CUSTOM_SAFE: 'allowed-val',
    },
    // Attempt to smuggle sensitive keys via allowList — blacklist MUST win!
    [
      'PI_ADMIN_KEY',
      'PI_FN_ADMIN_KEY',
      'PI_FN_EXEC_KEY',
      'PI_ATLAS_AGENT_API_KEY',
      'PI_LLM_OPENAI_API_KEY',
      'PI_LLM_CUSTOM_KEY',
      'OPENAI_API_KEY',
      'GH_TOKEN',
      'CUSTOM_SAFE',
    ]
  );

  assert.equal(env.PI_ADMIN_KEY, undefined);
  assert.equal(env.PI_FN_ADMIN_KEY, undefined);
  assert.equal(env.PI_FN_EXEC_KEY, undefined);
  assert.equal(env.PI_ATLAS_AGENT_API_KEY, undefined);
  assert.equal(env.PI_LLM_OPENAI_API_KEY, undefined);
  assert.equal(env.PI_LLM_CUSTOM_KEY, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.GITGW_GH_TOKEN, undefined);
  assert.equal(env.ELYFN_FN_LEGACY, undefined);

  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.PI_FN_ATLAS_URL, 'http://atlas:8787');
  assert.equal(env.PI_FN_GITGW_URL, 'http://gitgw:8080');
  assert.equal(env.PI_FN_SELF_URL, 'http://127.0.0.1:4000');
  assert.equal(env.PI_FN_TRIGGER_KEY, 'trigger-ok');
  assert.equal(env.PI_FN_USER_FOO, 'bar');
  assert.equal(env.CUSTOM_SAFE, 'allowed-val');
});

test('PI-P0-3: /fn/* exec rejects PI_ADMIN_KEY/PI_FN_ADMIN_KEY, denies when unset, and locks out brute-force IP (429)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-p03-test-'));

  // 1) When PI_FN_EXEC_KEY and PI_FN_ADMIN_KEY are unset, /fn/catalog and /fn/manage/list default-deny (403)
  const cfgUnset = loadConfig({
    PI_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'main-admin-secret-123456',
  });
  const srvUnset = createPiRunnerServer(cfgUnset);
  await new Promise((resolve) => srvUnset.server.listen(0, '127.0.0.1', resolve));
  const baseUnset = `http://127.0.0.1:${srvUnset.server.address().port}`;
  try {
    const rCat = await fetch(`${baseUnset}/fn/catalog`);
    assert.equal(rCat.status, 403, 'unset PI_FN_EXEC_KEY must fail-closed');
    const rManage = await fetch(`${baseUnset}/fn/manage/list`, {
      headers: { 'X-Pi-Admin-Key': 'main-admin-secret-123456' },
    });
    assert.equal(rManage.status, 403, 'unset PI_FN_ADMIN_KEY must NOT fall back to PI_ADMIN_KEY');
  } finally {
    await srvUnset.closeAll();
  }

  // 2) When PI_FN_EXEC_KEY is set, PI_ADMIN_KEY is rejected and repeated failures trigger 429 lockout
  const cfg = loadConfig({
    PI_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'main-admin-secret-123456',
    PI_FN_ADMIN_KEY: 'fn-admin-secret-123456',
    PI_FN_EXEC_KEY: 'fn-exec-secret-123456',
  });
  const srv = createPiRunnerServer(cfg);
  await new Promise((resolve) => srv.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${srv.server.address().port}`;
  try {
    // 3 wrong attempts (including trying PI_ADMIN_KEY and PI_FN_ADMIN_KEY) -> 401
    for (const badKey of ['main-admin-secret-123456', 'fn-admin-secret-123456', 'wrong-key']) {
      const r = await fetch(`${base}/fn/catalog`, { headers: { Authorization: `Bearer ${badKey}` } });
      assert.equal(r.status, 401);
    }
    // 4th failure locks out IP -> 429 + Retry-After
    const r4 = await fetch(`${base}/fn/catalog`, { headers: { Authorization: 'Bearer wrong-again' } });
    assert.equal(r4.status, 429);
    assert.ok(Number(r4.headers.get('retry-after')) >= 1);

    // Even valid exec key is blocked while IP is locked
    const r5 = await fetch(`${base}/fn/catalog`, { headers: { Authorization: 'Bearer fn-exec-secret-123456' } });
    assert.equal(r5.status, 429);
  } finally {
    await srv.closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PI-P0-4: bwrapArgs includes --unshare-ipc, --unshare-uts, and optional --unshare-net', () => {
  // Static verification of sandbox.js bwrapArgs construction plus runtime check when bwrap is available
  const sandboxSrc = fs.readFileSync(path.resolve('src/sandbox.js'), 'utf8');
  assert.ok(sandboxSrc.includes("'--unshare-ipc'"), 'bwrapArgs must include --unshare-ipc');
  assert.ok(sandboxSrc.includes("'--unshare-uts'"), 'bwrapArgs must include --unshare-uts');
  assert.ok(sandboxSrc.includes("'--unshare-net'"), 'bwrapArgs must support --unshare-net');

  const cfgNet = loadConfig({ PI_SANDBOX_UNSHARE_NET: 'true' });
  assert.equal(cfgNet.sandboxUnshareNet, true);
  const cfgNoNet = loadConfig({});
  assert.equal(cfgNoNet.sandboxUnshareNet, false);

  // If bwrap is installed on this host, verify live buildPiSpawnSpec output
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-p04-test-'));
  try {
    const spec = buildPiSpawnSpec({
      config: { ...cfgNet, sandboxMode: 'auto' },
      mode: 'public',
      workspaceDir: tmpDir,
      toolProfile: 'readonly',
    });
    if (spec.isolated === 'bwrap') {
      assert.ok(spec.args.includes('--unshare-pid'));
      assert.ok(spec.args.includes('--unshare-ipc'));
      assert.ok(spec.args.includes('--unshare-uts'));
      assert.ok(spec.args.includes('--unshare-net'));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P1 fixes: X-Real-IP opt-in, compileStopRegex ReDoS rejection, and workspaceTools temp collision + git diff', async () => {
  // 1) X-Real-IP ignored unless trustXRealIp: true
  const req = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-real-ip': '198.51.100.77', 'x-forwarded-for': '1.2.3.4, 203.0.113.88' },
  };
  assert.equal(getClientIp(req, { trustProxyHops: 1 }), '203.0.113.88');
  assert.equal(getClientIp(req, { trustProxyHops: 1, trustXRealIp: true }), '198.51.100.77');

  // 2) compileStopRegex rejects ReDoS patterns & overlong patterns, accepts safe patterns
  for (const evil of ['(a+)+$', '([a-zA-Z]+)*', '(a|aa)+', '(.*a){2,}', '(foo)\\1+', 'a'.repeat(101)]) {
    assert.equal(isUnsafeStopRegexPattern(evil), true, `should reject unsafe regex: ${evil}`);
    assert.equal(compileStopRegex(evil), null, `compileStopRegex should return null for: ${evil}`);
  }
  const safeRe = compileStopRegex('TASK_DONE|ALL_GREEN');
  assert.ok(safeRe instanceof RegExp);
  assert.equal(safeRe.test('build TASK_DONE now'), true);

  // 3) workspaceTools concurrent writeWorkspaceFile + normalized relative git diff
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-p1-ws-test-'));
  try {
    execFileSync('git', ['init'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir, stdio: 'ignore' });

    const r1 = writeWorkspaceFile(tmpDir, 'sub/hello.txt', 'v1\n', { force: true });
    assert.equal(r1.ok, true);
    execFileSync('git', ['add', '.'], { cwd: tmpDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir, stdio: 'ignore' });

    // Rapid same-ms writes must not collide
    for (let i = 0; i < 10; i++) {
      const r = writeWorkspaceFile(tmpDir, 'sub/hello.txt', `v2-${i}\n`, { force: true });
      assert.equal(r.ok, true);
    }

    // Passing unnormalized relative path `./sub/../sub/hello.txt` should produce clean diff
    const gitRes = await inspectWorkspaceGit(tmpDir, './sub/../sub/hello.txt');
    assert.equal(gitRes.ok, true);
    assert.equal(gitRes.isGitRepo, true);
    assert.ok(gitRes.diff.includes('+v2-9'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

import { FOREIGN_CONTAINER_PREFIXES } from '../src/sandbox.js';
import { runWorkspaceCommand } from '../src/workspaceTools.js';

test('PI-LOCK: PI_OWN_SECRET_KEYS contains ONLY PI_* secrets and rejects all foreign container prefixes', () => {
  for (const key of PI_OWN_SECRET_KEYS) {
    assert.ok(key.startsWith('PI_'), `non-PI key leaked into PI_OWN_SECRET_KEYS: ${key}`);
  }
  assert.deepEqual(FOREIGN_CONTAINER_PREFIXES, ['NGINX_', 'ATLAS_', 'S3_', 'GITGW_', 'SANDBOX_']);

  const mixedHostEnv = {
    PATH: process.env.PATH,
    PI_ADMIN_KEY: 'pi-admin-secret-123456',
    PI_FN_ADMIN_KEY: 'pi-fn-admin-secret-123456',
    PI_FN_EXEC_KEY: 'pi-fn-exec-secret-123456',
    PI_LLM_OPENAI_API_KEY: 'sk-test-123456',
    PI_FN_SELF_URL: 'http://127.0.0.1:4000',
    PI_FN_TRIGGER_KEY: 'scoped-trigger-123456',
    NGINX_GIT_OWNER: 'Hana-ame',
    ATLAS_SESSION_SECRET: 'atlas-secret-123456',
    S3_SECRET_KEY: 's3-secret-123456',
    GITGW_ADMIN_TOKEN: 'gitgw-secret-123456',
    SANDBOX_PI_RUNNER_PORT: '4000',
  };

  // Even if someone passes foreign keys in allowlist, both sandbox & fnWorkerPool must drop them
  const foreignAllow = ['NGINX_GIT_OWNER', 'ATLAS_SESSION_SECRET', 'S3_SECRET_KEY', 'GITGW_ADMIN_TOKEN', 'SANDBOX_PI_RUNNER_PORT', 'PI_ADMIN_KEY', 'PI_LLM_OPENAI_API_KEY'];
  const childEnv = buildSanitizedChildEnv(mixedHostEnv, os.tmpdir(), foreignAllow);
  for (const k of ['NGINX_GIT_OWNER', 'ATLAS_SESSION_SECRET', 'S3_SECRET_KEY', 'GITGW_ADMIN_TOKEN', 'SANDBOX_PI_RUNNER_PORT', 'PI_ADMIN_KEY', 'PI_FN_ADMIN_KEY', 'PI_LLM_OPENAI_API_KEY']) {
    assert.equal(childEnv[k], undefined, `buildSanitizedChildEnv must drop ${k}`);
  }

  const workerEnv = buildFnWorkerEnv(mixedHostEnv, foreignAllow);
  for (const k of ['NGINX_GIT_OWNER', 'ATLAS_SESSION_SECRET', 'S3_SECRET_KEY', 'GITGW_ADMIN_TOKEN', 'SANDBOX_PI_RUNNER_PORT', 'PI_ADMIN_KEY', 'PI_FN_ADMIN_KEY', 'PI_FN_EXEC_KEY', 'PI_LLM_OPENAI_API_KEY']) {
    assert.equal(workerEnv[k], undefined, `buildFnWorkerEnv must drop ${k}`);
  }
  assert.equal(workerEnv.PI_FN_SELF_URL, 'http://127.0.0.1:4000');
  assert.equal(workerEnv.PI_FN_TRIGGER_KEY, 'scoped-trigger-123456');
});

test('PI-LOCK: workspaceTools timeout kills process group cleanly without hanging on grandchildren', async () => {
  if (process.platform === 'win32') return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-pgkill-test-'));
  try {
    const t0 = Date.now();
    const res = await runWorkspaceCommand(tmpDir, 'sleep 30 & wait', 1000);
    const elapsed = Date.now() - t0;
    assert.equal(res.ok, false);
    assert.match(String(res.error || ''), /timed out/i);
    assert.ok(elapsed < 5000, `process group kill took too long (${elapsed}ms), grandchild may have leaked`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

import { buildFnWorkerSandboxSpec } from '../src/fnWorkerPool.js';
import { FnJobStore, boundJobResult } from '../src/fnJobStore.js';

test('PI-V6-LOCK: fnWorkerSandboxSpec enforces bwrap PID/IPC/UTS isolation & fnJobStore UTF-8 safe truncation + maxJobs cap', () => {
  const spec = buildFnWorkerSandboxSpec('/tmp/fn-test', { unshareNet: true });
  assert.equal(spec.cmd, 'bwrap');
  assert.ok(spec.args.includes('--unshare-pid'));
  assert.ok(spec.args.includes('--unshare-ipc'));
  assert.ok(spec.args.includes('--unshare-uts'));
  assert.ok(spec.args.includes('--unshare-net'));

  // UTF-8 safe truncation: Chinese 3-byte chars never produce U+FFFD
  const zh = '你好世界'.repeat(50);
  const tr = boundJobResult(zh, 10);
  assert.equal(tr.truncated, true);
  assert.equal(tr.preview.includes('\uFFFD'), false, 'truncated UTF-8 preview must not contain replacement char');

  // Hard maxJobs cap when all jobs are running
  const js = new FnJobStore({ maxJobs: 2, ttlMs: 60_000 });
  try {
    js.create({ folder: 'a', name: 'f1' });
    js.create({ folder: 'a', name: 'f2' });
    assert.throws(() => js.create({ folder: 'a', name: 'f3' }), /Async job store full/);
  } finally {
    js.dispose();
  }
});

import { JsonRpcStdioProcess } from '../src/acpBridge.js';

test('PI-V7-LOCK: acpBridge returns JSON-RPC -32601 Method not found for unrecognized server RPCs', () => {
  const written = [];
  const fakeBridge = Object.create(JsonRpcStdioProcess.prototype);
  fakeBridge.backend = 'test-acp';
  fakeBridge._rpcWrite = (obj) => written.push(obj);
  fakeBridge._rpcRespond = () => { throw new Error('must not send empty success {} for unknown RPC'); };

  fakeBridge._handleServerRequest({ id: 99, method: 'unknown/custom_rpc', params: {} });
  assert.equal(written.length, 1);
  assert.equal(written[0].id, 99);
  assert.equal(written[0].error?.code, -32601);
  assert.match(written[0].error?.message || '', /Method not found/);
});

test('PI_FN_EXEC_MODE defaults to fork, allows bwrap, and rejects invalid modes fail-closed', () => {
  assert.equal(resolveFnExecMode(undefined), 'fork');
  assert.equal(resolveFnExecMode(''), 'fork');
  assert.equal(resolveFnExecMode('FORK'), 'fork');
  assert.equal(resolveFnExecMode('bwrap'), 'bwrap');
  assert.throws(() => resolveFnExecMode('docker'), /Invalid PI_FN_EXEC_MODE/);
});

test('FnWorkerPoolManager wires execMode=fork (default) and execMode=bwrap into real _spawnWorker dispatch', async () => {
  const defaultMgr = new FnWorkerPoolManager({ fnMinWorkers: 0, fnBaseDir: '/tmp/fn-test' });
  assert.equal(defaultMgr.stats().execMode, 'fork');
  assert.equal(defaultMgr.stats().execute.execMode, 'fork');
  await defaultMgr.shutdown();

  const spawnCalls = [];
  const fakeSpawn = (cmd, args, opts) => {
    spawnCalls.push({ cmd, args, opts });
    const fakeChild = new EventEmitter();
    fakeChild.stderr = new EventEmitter();
    fakeChild.stderr.resume = () => {};
    fakeChild.connected = false;
    fakeChild.kill = () => { fakeChild.emit('exit', 0, null); };
    return fakeChild;
  };
  const bwrapPool = new SingleWorkerPool({
    name: 'bwrap-test',
    minWorkers: 0,
    maxWorkers: 1,
    execMode: 'bwrap',
    fnBaseDir: '/tmp/fn-bwrap-dir',
    bwrapPath: '/usr/bin/bwrap',
    unshareNet: false,
    maxMemMb: 96,
    spawnImpl: fakeSpawn,
  });
  bwrapPool._spawnWorker();
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].cmd, '/usr/bin/bwrap');
  assert.ok(spawnCalls[0].args.includes('--unshare-pid'));
  assert.ok(spawnCalls[0].args.includes('--die-with-parent'));
  assert.ok(!spawnCalls[0].args.includes('--unshare-net'), 'default bwrap must keep external network');
  assert.ok(spawnCalls[0].args.includes('--max-old-space-size=96'));
  assert.deepEqual(spawnCalls[0].opts.stdio, ['ignore', 'ignore', 'pipe', 'ipc']);
  assert.equal(bwrapPool.stats().execMode, 'bwrap');
  await bwrapPool.shutdown();
});

test('PI_FN_EXEC_MODE rejects bwrap on Windows/macOS and supports runtime setExecMode() toggle inside pi-runner', async () => {
  assert.equal(resolveFnExecMode(undefined, { platform: 'win32' }), 'fork');
  assert.throws(
    () => resolveFnExecMode('bwrap', { platform: 'win32' }),
    /only supported on Linux.*win32/
  );
  assert.throws(
    () => resolveFnExecMode('bwrap', { platform: 'linux', bwrapAvailable: false }),
    /bwrap binary is not available/
  );

  // Windows host manager: default fork, switching to bwrap fails cleanly
  const winMgr = new FnWorkerPoolManager({ fnMinWorkers: 0, fnBaseDir: '/tmp/fn-win', platform: 'win32' });
  assert.equal(winMgr.getExecModeInfo().execMode, 'fork');
  assert.equal(winMgr.getExecModeInfo().bwrapSupported, false);
  assert.deepEqual(winMgr.getExecModeInfo().availableModes, ['fork']);
  assert.throws(() => winMgr.setExecMode('bwrap'), /only supported on Linux/);
  await winMgr.shutdown();

  // Linux host manager with bwrap available: runtime switch fork <-> bwrap succeeds
  const linuxMgr = new FnWorkerPoolManager({
    fnMinWorkers: 0,
    fnBaseDir: '/tmp/fn-linux',
    platform: 'linux',
    bwrapAvailable: true,
  });
  assert.equal(linuxMgr.getExecModeInfo().execMode, 'fork');
  assert.deepEqual(linuxMgr.getExecModeInfo().availableModes, ['fork', 'bwrap']);
  const switched = linuxMgr.setExecMode('bwrap');
  assert.equal(switched.execMode, 'bwrap');
  assert.equal(linuxMgr.stats().execute.execMode, 'bwrap');
  assert.equal(linuxMgr.setExecMode('fork').execMode, 'fork');
  await linuxMgr.shutdown();
});
