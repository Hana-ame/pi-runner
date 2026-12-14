import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPiRunnerServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { renderOverviewHtml } from '../src/overviewUi.js';
import { renderTerminalHtml } from '../src/terminalUi.js';

function startTestServer(extraEnv = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-fn-test-'));
  const cfg = loadConfig({
    ...process.env,
    PI_RUNNER_HOST: '127.0.0.1',
    PI_RUNNER_PORT: '0',
    PI_DATA_DIR: tmpDir,
    PI_ADMIN_KEY: 'test-admin-secret-123',
    PI_FN_ADMIN_KEY: 'test-admin-secret-123',
    PI_FN_EXEC_KEY: 'test-exec-secret-456',
    PI_FN_MAX_CONCURRENCY: '2',
    PI_FN_MIN_WORKERS: '1',
    PI_FN_TIMEOUT_MS: '1500',
    ...extraEnv,
  });
  const srv = createPiRunnerServer(cfg);
  return new Promise((resolve, reject) => {
    srv.server.listen(0, '127.0.0.1', () => {
      const addr = srv.server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        tmpDir,
        cfg,
        srv,
        async close() {
          await srv.closeAll();
          fs.rmSync(tmpDir, { recursive: true, force: true });
        },
      });
    });
    srv.server.on('error', reject);
  });
}

test('Built-in /fn/* engine: upload, real worker pool reuse, hot-reload invalidation, env isolation, async jobs, and timeout recovery', async () => {
  const ctx = await startTestServer();
  try {
    // 1. Health reports terminalPtyBackend and fnPools (without leaking host paths)
    const healthRes = await fetch(`${ctx.baseUrl}/pi/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.ok(['node-pty', 'pipe'].includes(health.terminalPtyBackend));
    assert.ok(health.fnPools && health.fnPools.execute && health.fnPools.asyncExecute && health.fnPools.test);
    assert.equal(health.dataDir, undefined);
    assert.equal(health.sessionsDir, undefined);

    // 2. Upload a valid JS function via PUT /fn/math/add.js
    const addV1 = `
      module.exports = {
        main(input) {
          return {
            sum: (input?.a || 0) + (input?.b || 0),
            pid: process.pid,
            leakedAdmin: Boolean(process.env.PI_ADMIN_KEY),
            version: 1,
          };
        },
        testCases: [
          { input: { a: 2, b: 3 }, expected: { sum: 5, pid: process.pid, leakedAdmin: false, version: 1 } }
        ]
      };
    `;
    const putRes = await fetch(`${ctx.baseUrl}/fn/math/add.js`, {
      method: 'PUT',
      headers: {
        'X-Pi-Admin-Key': 'test-admin-secret-123',
        'Content-Type': 'text/javascript',
      },
      body: addV1,
    });
    assert.equal(putRes.status, 201);
    const putJson = await putRes.json();
    assert.equal(putJson.success, true);
    assert.equal(putJson.endpoint, '/fn/math/add');

    // 3. Execute multiple times and verify REAL worker pool reuse (same child PID, reusedExecutions > 0)
    const pids = new Set();
    for (let i = 0; i < 4; i++) {
      const execRes = await fetch(`${ctx.baseUrl}/fn/math/add`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer test-exec-secret-456',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ a: i, b: 10 }),
      });
      assert.equal(execRes.status, 200);
      const out = await execRes.json();
      assert.equal(out.sum, i + 10);
      assert.equal(out.leakedAdmin, false);
      assert.equal(out.version, 1);
      pids.add(out.pid);
    }
    assert.ok(pids.size <= 2, `Expected pooled reuse (<=2 pids), got ${pids.size}`);

    const statsRes = await fetch(`${ctx.baseUrl}/fn/stats`, {
      headers: { Authorization: 'Bearer test-exec-secret-456' },
    });
    assert.equal(statsRes.status, 200);
    const statsJson = await statsRes.json();
    assert.ok(statsJson.pools.execute.reusedExecutions >= 2, `Expected reusedExecutions >= 2, got ${statsJson.pools.execute.reusedExecutions}`);

    // 4. Hot-reload v2 and verify warm worker invalidates cache
    const addV2 = `
      module.exports = {
        main(input) { return { sum: (input?.a || 0) + (input?.b || 0), version: 2 }; },
        testCases: [{ input: { a: 1, b: 1 }, expected: { sum: 2, version: 2 } }]
      };
    `;
    const putV2 = await fetch(`${ctx.baseUrl}/fn/math/add.js`, {
      method: 'PUT',
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123' },
      body: addV2,
    });
    assert.equal(putV2.status, 201);

    const execV2 = await fetch(`${ctx.baseUrl}/fn/math/add`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-exec-secret-456', 'Content-Type': 'application/json' },
      body: JSON.stringify({ a: 5, b: 6 }),
    });
    const outV2 = await execV2.json();
    assert.equal(outV2.version, 2);
    assert.equal(outV2.sum, 11);

    // 5. Async job execution (uses independent asyncExecutePool and returns ok + elapsedMs)
    const asyncRes = await fetch(`${ctx.baseUrl}/fn/math/add?async=1`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-exec-secret-456', 'Content-Type': 'application/json' },
      body: JSON.stringify({ a: 20, b: 22 }),
    });
    assert.equal(asyncRes.status, 202);
    const asyncJson = await asyncRes.json();
    assert.ok(asyncJson.jobId);

    let job = null;
    for (let i = 0; i < 30; i++) {
      const jr = await fetch(`${ctx.baseUrl}${asyncJson.statusUrl}`, {
        headers: { Authorization: 'Bearer test-exec-secret-456' },
      });
      job = await jr.json();
      if (job.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(job.ok, true);
    assert.equal(job.status, 'completed');
    assert.equal(typeof job.elapsedMs, 'number');
    assert.equal(job.result.sum, 42);

    // 6. Timeout kills wedged worker and pool recovers for next call
    const hangFn = `
      module.exports = {
        main(input) {
          if (input && input.hang) { while (true) {} }
          return { ok: true };
        },
        testCases: [{ input: { hang: false }, expected: { ok: true } }]
      };
    `;
    const putHang = await fetch(`${ctx.baseUrl}/fn/math/hang.js`, {
      method: 'PUT',
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123' },
      body: hangFn,
    });
    assert.equal(putHang.status, 201);

    const hangRes = await fetch(`${ctx.baseUrl}/fn/math/hang`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-exec-secret-456', 'Content-Type': 'application/json' },
      body: JSON.stringify({ hang: true }),
    });
    assert.equal(hangRes.status, 504);

    // Pool still works immediately after timeout recovery
    const afterRes = await fetch(`${ctx.baseUrl}/fn/math/hang`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-exec-secret-456', 'Content-Type': 'application/json' },
      body: JSON.stringify({ hang: false }),
    });
    assert.equal(afterRes.status, 200);
    assert.deepEqual(await afterRes.json(), { ok: true });
  } finally {
    await ctx.close();
  }
});

test('/fn/* full autonomy: /fn/admin & /fn/manage UI, CORS async headers, catalog/download/delete, and root-path 404 isolation', async () => {
  const ctx = await startTestServer();
  try {
    const fnCode = `
      exports.main = (input) => ({ doubled: (input?.n || 0) * 2 });
      exports.testCases = [{ input: { n: 4 }, expected: { doubled: 8 } }];
    `;
    // Upload via /fn/:folder/:file PUT
    const putRes = await fetch(`${ctx.baseUrl}/fn/demo/double.js`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer test-admin-secret-123' },
      body: fnCode,
    });
    assert.equal(putRes.status, 201);
    const putJson = await putRes.json();
    assert.equal(putJson.endpoint, '/fn/demo/double');

    // /fn/catalog works and returns /fn/* endpoints
    const catPrefRes = await fetch(`${ctx.baseUrl}/fn/catalog`, {
      headers: { Authorization: 'Bearer test-exec-secret-456' },
    });
    assert.equal(catPrefRes.status, 200);
    const catPref = await catPrefRes.json();
    assert.equal(catPref.success, true);
    assert.equal(catPref.count, 1);
    assert.deepEqual(catPref.functions, { demo: ['double'] });
    assert.equal(catPref.endpoints[0].endpoint, '/fn/demo/double');

    // Root-path zero-prefix aliases are completely removed and return 404
    const rootCatalog = await fetch(`${ctx.baseUrl}/catalog`, {
      headers: { Authorization: 'Bearer test-exec-secret-456' },
    });
    assert.equal(rootCatalog.status, 404);

    const rootJobs = await fetch(`${ctx.baseUrl}/jobs`, {
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123' },
    });
    assert.equal(rootJobs.status, 404);

    const rootManage = await fetch(`${ctx.baseUrl}/manage`);
    assert.equal(rootManage.status, 404);

    const rootExec = await fetch(`${ctx.baseUrl}/demo/double`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-exec-secret-456', 'Content-Type': 'application/json' },
      body: JSON.stringify({ n: 21 }),
    });
    assert.equal(rootExec.status, 404);

    // OPTIONS preflight returns X-Elyfn-Async and Prefer in Access-Control-Allow-Headers
    const optRes = await fetch(`${ctx.baseUrl}/fn/demo/double`, { method: 'OPTIONS' });
    assert.equal(optRes.status, 204);
    const allowHeaders = optRes.headers.get('access-control-allow-headers') || '';
    assert.match(allowHeaders, /X-Elyfn-Async/);
    assert.match(allowHeaders, /Prefer/);
    assert.match(allowHeaders, /X-Pi-Admin-Key/);
    assert.match(allowHeaders, /Last-Event-ID/);

    // Execute via /fn/:folder/:fn POST
    const execRes = await fetch(`${ctx.baseUrl}/fn/demo/double`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-exec-secret-456', 'Content-Type': 'application/json' },
      body: JSON.stringify({ n: 21 }),
    });
    assert.equal(execRes.status, 200);
    assert.deepEqual(await execRes.json(), { doubled: 42 });

    // Download source checks Content-Type & Content-Disposition
    const dlRes = await fetch(`${ctx.baseUrl}/fn/demo/double.js`, {
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123' },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get('content-type'), 'application/javascript; charset=utf-8');
    assert.match(dlRes.headers.get('content-disposition') || '', /attachment;\s*filename="double\.js"/);

    // Manage UI available on /fn/manage, /fn/manage/, /fn/admin, and /fn/admin/ with fixed API_BASE = '/fn'
    for (const uiPath of ['/fn/manage', '/fn/manage/', '/fn/admin', '/fn/admin/']) {
      const uiRes = await fetch(`${ctx.baseUrl}${uiPath}`);
      assert.equal(uiRes.status, 200, `Expected 200 for ${uiPath}`);
      const html = await uiRes.text();
      assert.match(html, /elyfn 开发者函数控制台/);
      assert.ok(html.includes("const API_BASE = '/fn';"), `Expected fixed API_BASE = '/fn' on ${uiPath}`);
    }

    // Delete via /fn/manage/:folder/:file cleans up empty folder
    const delRes = await fetch(`${ctx.baseUrl}/fn/manage/demo/double.js`, {
      method: 'DELETE',
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123' },
    });
    assert.equal(delRes.status, 200);
    assert.equal(fs.existsSync(path.join(ctx.cfg.fnBaseDir, 'demo')), false);
  } finally {
    await ctx.close();
  }
});

test('SECURITY regressions: withFunctionLock serialization, GET /jobs 401 admin auth, malformed URL 400, and symlink blocking', async () => {
  const ctx = await startTestServer();
  try {
    // 1. Concurrency lock serializes overlapping tasks on same key
    const order = [];
    const p1 = ctx.srv.fnEngine.withFunctionLock('demo/locktest', async () => {
      order.push('start-1');
      await new Promise((r) => setTimeout(r, 60));
      order.push('end-1');
    });
    const p2 = ctx.srv.fnEngine.withFunctionLock('demo/locktest', async () => {
      order.push('start-2');
      order.push('end-2');
    });
    await Promise.all([p1, p2]);
    assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2']);

    // 2. GET /fn/jobs requires ADMIN key (reject exec key & unauth with 401)
    const jobsNoAuth = await fetch(`${ctx.baseUrl}/fn/jobs`);
    assert.equal(jobsNoAuth.status, 401);
    const jobsExecOnly = await fetch(`${ctx.baseUrl}/fn/jobs`, {
      headers: { Authorization: 'Bearer test-exec-secret-456' },
    });
    assert.equal(jobsExecOnly.status, 401);
    const jobsAdmin = await fetch(`${ctx.baseUrl}/fn/jobs`, {
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123' },
    });
    assert.equal(jobsAdmin.status, 200);
    const jobsBody = await jobsAdmin.json();
    assert.equal(jobsBody.ok, true);
    assert.ok(Array.isArray(jobsBody.jobs));

    // 3. Malformed percent-encoding returns 400 without crashing server
    const badJob = await fetch(`${ctx.baseUrl}/fn/jobs/%E0%A4%A`, {
      headers: { Authorization: 'Bearer test-exec-secret-456' },
    });
    assert.equal(badJob.status, 400);
    const badExec = await fetch(`${ctx.baseUrl}/fn/math/%E0%A4%A`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-exec-secret-456' },
    });
    assert.equal(badExec.status, 400);
    const badDel = await fetch(`${ctx.baseUrl}/fn/manage/math/%E0%A4%A`, {
      method: 'DELETE',
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123' },
    });
    assert.equal(badDel.status, 400);

    // 4. Symlink interception across GET, POST, PUT, DELETE
    const outsideFile = path.join(ctx.tmpDir, 'outside-secret.js');
    fs.writeFileSync(outsideFile, 'exports.main = () => ({ leaked: true }); exports.testCases = [];', 'utf8');
    const symDir = path.join(ctx.cfg.fnBaseDir, 'sym');
    fs.mkdirSync(symDir, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(symDir, 'leak.js'));

    const symGet = await fetch(`${ctx.baseUrl}/fn/sym/leak.js`, {
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123' },
    });
    assert.equal(symGet.status, 403);

    const symPost = await fetch(`${ctx.baseUrl}/fn/sym/leak`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-exec-secret-456', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(symPost.status, 403);

    const symPut = await fetch(`${ctx.baseUrl}/fn/sym/leak.js`, {
      method: 'PUT',
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123' },
      body: 'exports.main = () => ({ ok: 1 }); exports.testCases = [{ input: {}, expected: { ok: 1 } }];',
    });
    assert.equal(symPut.status, 403);

    const symDel = await fetch(`${ctx.baseUrl}/fn/manage/sym/leak.js`, {
      method: 'DELETE',
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123' },
    });
    assert.equal(symDel.status, 403);
  } finally {
    await ctx.close();
  }
});

test('terminal-resize route, UI standalonePreview fix, and terminal HTML XSS/header-SSE hardening', async () => {
  // Verify UI helper fixes
  const ovHtml = renderOverviewHtml({ standalonePreview: true, room: 'room<script>' });
  assert.ok(ovHtml.includes('"standalonePreview":true'));
  assert.ok(!ovHtml.includes('room<script>'));

  const termHtml = renderTerminalHtml({ room: 'r</script>', nodeId: 'n1' });
  assert.ok(!termHtml.includes('new EventSource'));
  assert.ok(!termHtml.includes('adminKey='));
  assert.ok(termHtml.includes('X-Pi-Admin-Key'));
  assert.ok(termHtml.includes('/terminal-resize'));
  assert.ok(!termHtml.includes('r</script>'));

  // Create a lightweight mock interactive node script for terminal passthrough
  // binPath 默认禁止经 HTTP 改写（AUDIT-PI-1 的 403 门禁），本用例是在验证
  // 终端链路，所以显式打开同一道闸门的 opt-in 开关。
  const ctx = await startTestServer({
    PI_BIN_PATH: process.execPath,
    PI_ALLOW_HTTP_BINPATH_EDIT: 'true',
  });
  const mockCli = path.join(ctx.tmpDir, 'mock-term.mjs');
  fs.writeFileSync(
    mockCli,
    'process.stdin.setEncoding("utf8"); process.stdin.on("data", (d) => process.stdout.write("ECHO:" + d));\n',
    'utf8'
  );
  // Point pi backend binPath to a tiny executable wrapper script
  const wrapper = path.join(ctx.tmpDir, 'mock-term.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${mockCli}"\n`, { mode: 0o755 });

  try {
    // Configure pi backend to use wrapper
    const putCfg = await fetch(`${ctx.baseUrl}/pi/admin/backends`, {
      method: 'PUT',
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123', 'Content-Type': 'application/json' },
      body: JSON.stringify({ backends: { pi: { binPath: wrapper, enabled: true } } }),
    });
    assert.equal(putCfg.status, 200);

    // Start terminal session via terminal-input
    const inpRes = await fetch(`${ctx.baseUrl}/pi/admin/sessions/room1/node1/terminal-input`, {
      method: 'POST',
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123', 'Content-Type': 'application/json' },
      body: JSON.stringify({ backend: 'pi', data: 'hello\n' }),
    });
    assert.equal(inpRes.status, 200);

    // Resize via /pi/admin/sessions/:room/:nodeId/terminal-resize
    const r1 = await fetch(`${ctx.baseUrl}/pi/admin/sessions/room1/node1/terminal-resize`, {
      method: 'POST',
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123', 'Content-Type': 'application/json' },
      body: JSON.stringify({ cols: 100, rows: 30 }),
    });
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.equal(j1.ok, true);
    assert.equal(j1.cols, 100);
    assert.equal(j1.rows, 30);

    // Resize via /pi/admin/:room/:nodeId/terminal-resize (without sessions/ prefix)
    const r2 = await fetch(`${ctx.baseUrl}/pi/admin/room1/node1/terminal-resize`, {
      method: 'POST',
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123', 'Content-Type': 'application/json' },
      body: JSON.stringify({ cols: 132, rows: 40 }),
    });
    assert.equal(r2.status, 200);
    const j2 = await r2.json();
    assert.equal(j2.cols, 132);
    assert.equal(j2.rows, 40);

    // Invalid cols/rows rejected with 400
    const rBad = await fetch(`${ctx.baseUrl}/pi/admin/room1/node1/terminal-resize`, {
      method: 'POST',
      headers: { 'X-Pi-Admin-Key': 'test-admin-secret-123', 'Content-Type': 'application/json' },
      body: JSON.stringify({ cols: -5, rows: 0 }),
    });
    assert.equal(rBad.status, 400);
  } finally {
    await ctx.close();
  }
});

test('P0-1/P0-2: buildFnWorkerEnv passes builtin PI_FN_* URLs/key while stripping admin secrets, and default install path uses /fn prefix', async () => {
  const { buildFnWorkerEnv } = await import('../src/fnWorkerPool.js');
  const { loadConfig } = await import('../src/config.js');
  const env = buildFnWorkerEnv({
    PI_ADMIN_KEY: 'super-secret-admin',
    PI_FN_ADMIN_KEY: 'super-secret-fn-admin',
    PI_FN_EXEC_KEY: 'super-secret-exec',
    PI_FN_ATLAS_URL: 'http://workshop:8080',
    PI_FN_GITGW_URL: 'http://workshop:8080',
    PI_FN_SELF_URL: 'http://127.0.0.1:4000',
    PI_FN_TRIGGER_KEY: 'scoped-fn-key',
    PI_FN_USER_CUSTOM: 'ok',
  });
  assert.equal(env.PI_ADMIN_KEY, undefined);
  assert.equal(env.PI_FN_ADMIN_KEY, undefined);
  assert.equal(env.PI_FN_EXEC_KEY, undefined);
  assert.equal(env.PI_FN_ATLAS_URL, 'http://workshop:8080');
  assert.equal(env.PI_FN_GITGW_URL, 'http://workshop:8080');
  assert.equal(env.PI_FN_SELF_URL, 'http://127.0.0.1:4000');
  assert.equal(env.PI_FN_TRIGGER_KEY, 'scoped-fn-key');
  assert.equal(env.PI_FN_USER_CUSTOM, 'ok');
  const cfg = loadConfig({});
  assert.equal(cfg.elyfnInstallPath, '/fn/setup/install-pi?async=1');
});


test('auth: getClientIp matches IPv4 CIDR in trustedProxies (e.g. Docker 172.16.0.0/12)', async () => {
  const { getClientIp } = await import('../src/auth.js');
  const ip = getClientIp(
    {
      socket: { remoteAddress: '::ffff:172.18.0.2' },
      headers: { 'x-forwarded-for': '9.9.9.9, 203.0.113.55' },
    },
    { trustProxyHops: 1, trustedProxies: ['172.16.0.0/12'] }
  );
  assert.equal(ip, '203.0.113.55');
});

test('config: loadConfig reads independent fnAdminKey and scoped fnTriggerKey', async () => {
  const { loadConfig } = await import('../src/config.js');
  const cfg = loadConfig({
    PI_ADMIN_KEY: 'global-admin-secret-123456',
    PI_FN_ADMIN_KEY: 'fn-only-admin-secret-123456',
    PI_FN_TRIGGER_KEY: 'scoped-trigger-secret-123456',
  });
  assert.equal(cfg.fnAdminKey, 'fn-only-admin-secret-123456');
  assert.equal(cfg.fnTriggerKey, 'scoped-trigger-secret-123456');
});
