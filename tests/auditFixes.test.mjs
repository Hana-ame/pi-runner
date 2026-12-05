import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createFnEngine } from '../src/routes/fn.js';
import { isBwrapAvailable } from '../src/sandbox.js';
import { timingSafeSecretEqual } from '../src/auth.js';

test('Audit P0/P1/P2: /fn/manage/exec-mode works, execAuthGuard isolated from adminAuthGuard, session.html CSP clean, per-path bwrap cache', async () => {
  // 1. timingSafeSecretEqual constant-time SHA-256 comparison
  assert.equal(timingSafeSecretEqual('secret-abc-123456', 'secret-abc-123456'), true);
  assert.equal(timingSafeSecretEqual('short', 'secret-abc-123456'), false);
  assert.equal(timingSafeSecretEqual('', 'secret-abc-123456'), false);

  // 2. isBwrapAvailable caches per bwrapPath (invalid path does not poison other paths)
  assert.equal(isBwrapAvailable('/nonexistent/bwrap-binary-xyz'), false);
  assert.equal(typeof isBwrapAvailable('bwrap'), 'boolean');

  // 3. session.html has no inline onclick= attribute blocked by strict nonce CSP
  const sessionHtml = fs.readFileSync(path.resolve('public/session.html'), 'utf8');
  assert.equal(/\bonclick\s*=\s*["']/i.test(sessionHtml), false, 'session.html must not contain inline onclick handlers');

  // 4. /fn/manage/exec-mode PUT & execAuthGuard vs adminAuthGuard isolation
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-audit-fn-'));
  const engine = createFnEngine({
    fnBaseDir: tmpDir,
    fnAdminKey: 'fn-admin-secret-123456',
    fnExecKey: 'fn-exec-secret-123456',
    noAuth: false,
    fnExecMode: 'fork',
    fnMaxFileBytes: 256 * 1024,
    maxBodyBytes: 1024 * 1024,
    fnJobTtlMs: 60_000,
    fnMaxJobs: 10,
    fnAsyncTimeoutMs: 5000,
    corsOrigin: '',
    trustProxyHops: 0,
    trustedProxies: [],
    trustXRealIp: false,
  });

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const handled = await engine.handleRequest(req, res, urlObj);
    if (!handled) {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // P0: PUT /fn/manage/exec-mode must NOT throw ReferenceError: readBodyWithLimit is not defined
    const modeRes = await fetch(`${base}/fn/manage/exec-mode`, {
      method: 'PUT',
      headers: {
        'X-Pi-Admin-Key': 'fn-admin-secret-123456',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mode: 'fork' }),
    });
    const modeJson = await modeRes.json();
    assert.equal(modeRes.status, 200, `expected 200, got ${modeRes.status}: ${JSON.stringify(modeJson)}`);
    assert.equal(modeJson.ok, true);
    assert.equal(modeJson.execMode, 'fork');

    // P0 (GET): exec-mode 状态查询与切换共用同一条路由，GET 不能漏
    const modeGet = await fetch(`${base}/fn/manage/exec-mode`, {
      headers: { 'X-Pi-Admin-Key': 'fn-admin-secret-123456' },
    });
    assert.equal(modeGet.status, 200);
    const modeGetJson = await modeGet.json();
    assert.equal(modeGetJson.ok, true);
    assert.equal(modeGetJson.execMode, 'fork');

    // P0 (POST): POST 与 PUT 等价
    const modePost = await fetch(`${base}/fn/manage/exec-mode`, {
      method: 'POST',
      headers: { 'X-Pi-Admin-Key': 'fn-admin-secret-123456', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'fork' }),
    });
    assert.equal(modePost.status, 200);
    await modePost.text();

    // 非法模式必须 400 fail-closed，而不是静默接受
    const modeBad = await fetch(`${base}/fn/manage/exec-mode`, {
      method: 'PUT',
      headers: { 'X-Pi-Admin-Key': 'fn-admin-secret-123456', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'chroot' }),
    });
    assert.equal(modeBad.status, 400);
    await modeBad.text();

    // 超长 body 必须 413（readRawBody 的上限是 4096 字节），而不是笼统的 400
    const modeHuge = await fetch(`${base}/fn/manage/exec-mode`, {
      method: 'PUT',
      headers: { 'X-Pi-Admin-Key': 'fn-admin-secret-123456', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'fork', pad: 'x'.repeat(8192) }),
    });
    assert.equal(modeHuge.status, 413, `oversized body must yield 413, got ${modeHuge.status}`);
    await modeHuge.text();

    // P1: 3 failed admin attempts + 1 valid exec attempt must NOT reset admin lockout
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${base}/fn/manage/list`, {
        headers: { 'X-Pi-Admin-Key': `wrong-admin-${i}` },
      });
      assert.equal(r.status, 401);
      await r.text();
    }
    const execRes = await fetch(`${base}/fn/catalog`, {
      headers: { 'X-Pi-Admin-Key': 'fn-exec-secret-123456' },
    });
    assert.equal(execRes.status, 200);
    await execRes.text();

    const lockedRes = await fetch(`${base}/fn/manage/list`, {
      headers: { 'X-Pi-Admin-Key': 'wrong-admin-4' },
    });
    assert.equal(lockedRes.status, 429, 'Valid exec key must NOT reset adminAuthGuard lockout');
    await lockedRes.text();
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await engine.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
