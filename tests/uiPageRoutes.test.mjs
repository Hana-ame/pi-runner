import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUiPageRouteHandler } from '../src/uiPageRoutes.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeMockRes() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers || {};
    },
    end(payload = '') {
      this.body = Buffer.isBuffer(payload) ? payload.toString('utf8') : String(payload);
    },
  };
}

function makeHandler() {
  const calls = [];
  const handler = createUiPageRouteHandler({
    config: {
      corsOrigin: 'https://canvas.example',
      frameAncestors: "'self'",
      monacoBaseUrl: 'https://cdn.example/monaco',
      vscodeRemoteHost: 'ssh-remote+box',
    },
    sanitizeIdentifier: (raw, allowSlash) => {
      if (!raw || raw.includes('..') || raw.includes('bad!')) return null;
      return allowSlash ? raw : raw.replace(/\//g, '');
    },
    sendJson: (res, status, obj, cors) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': cors });
      res.end(JSON.stringify(obj));
    },
    buildUiCsp: (ancestors, opts = {}) =>
      `default-src 'none'; script-src 'nonce-${opts.nonce}'; frame-ancestors ${ancestors}${opts.monacoBaseUrl ? `; connect-src ${opts.monacoBaseUrl}` : ''}`,
    generateCspNonce: () => 'fixed-nonce-123',
    applyCspNonce: (html, nonce) => html.replace('__NONCE__', nonce),
    renderOverviewHtml: (opts) => {
      calls.push(['overview', opts]);
      return `<html><script nonce="__NONCE__"></script>overview:${opts.room || 'all'}</html>`;
    },
    renderAdminDashboardHtml: () => {
      calls.push(['admin']);
      return '<html><script nonce="__NONCE__"></script>admin</html>';
    },
    renderTerminalHtml: (opts) => {
      calls.push(['terminal', opts]);
      return `<html><script nonce="__NONCE__"></script>term:${opts.room}/${opts.nodeId}</html>`;
    },
    renderStandaloneEditorHtml: (opts) => {
      calls.push(['editor', opts]);
      return `<html><script nonce="__NONCE__"></script>editor:${opts.room}/${opts.nodeId}</html>`;
    },
    renderSingleSessionHtml: (opts) => {
      calls.push(['session', opts]);
      return `<html><script nonce="__NONCE__"></script>session:${opts.room}/${opts.nodeId}</html>`;
    },
  });
  return { handler, calls };
}

test('non-GET requests and non-UI paths pass through returning false', () => {
  const { handler } = makeHandler();
  assert.equal(handler({}, makeMockRes(), '/pi/overview', 'POST'), false);
  assert.equal(handler({}, makeMockRes(), '/api/health', 'GET'), false);
  assert.equal(handler({}, makeMockRes(), '/fn/list', 'GET'), false);
});

test('overview static assets serve whitelisted files and reject unknown or traversal names with 404', () => {
  const { handler } = makeHandler();
  const okRes = makeMockRes();
  assert.equal(handler({}, okRes, '/pi/overview/assets/overview.css', 'GET'), true);
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.headers['Content-Type'], 'text/css; charset=utf-8');
  assert.equal(okRes.headers['X-Content-Type-Options'], 'nosniff');
  assert.ok(okRes.body.length > 0);

  const badRes = makeMockRes();
  assert.equal(handler({}, badRes, '/pi/overview/assets/../package.json', 'GET'), true);
  assert.equal(badRes.statusCode, 404);
  assert.equal(JSON.parse(badRes.body).error, 'Unknown overview asset');
});

test('HTML UI routes apply nonce CSP, no-store, nosniff and validate room/nodeId', () => {
  const { handler, calls } = makeHandler();

  for (const p of ['/pi/overview', '/pi/timeline/', '/pi/traces']) {
    const res = makeMockRes();
    assert.equal(handler({}, res, p, 'GET'), true);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
    assert.ok(res.headers['Content-Security-Policy'].includes("nonce-fixed-nonce-123"));
    assert.ok(res.body.includes('nonce="fixed-nonce-123"'));
  }

  const roomRes = makeMockRes();
  assert.equal(handler({}, roomRes, '/pi/room/team/alpha', 'GET'), true);
  assert.equal(roomRes.statusCode, 200);
  assert.ok(roomRes.body.includes('overview:team/alpha'));

  const badRoomRes = makeMockRes();
  assert.equal(handler({}, badRoomRes, '/room/bad!', 'GET'), true);
  assert.equal(badRoomRes.statusCode, 400);

  const adminRes = makeMockRes();
  assert.equal(handler({}, adminRes, '/pi/backends', 'GET'), true);
  assert.equal(adminRes.statusCode, 200);
  assert.ok(adminRes.body.includes('admin'));

  const termRes = makeMockRes();
  assert.equal(handler({}, termRes, '/pi/terminal/r1/n1', 'GET'), true);
  assert.equal(termRes.statusCode, 200);
  assert.ok(termRes.body.includes('term:r1/n1'));

  const editorRes = makeMockRes();
  assert.equal(handler({}, editorRes, '/pi/editor/r1/n1', 'GET'), true);
  assert.equal(editorRes.statusCode, 200);
  assert.ok(editorRes.headers['Content-Security-Policy'].includes('https://cdn.example/monaco'));
  assert.ok(editorRes.body.includes('editor:r1/n1'));

  const sessionRes = makeMockRes();
  assert.equal(handler({}, sessionRes, '/pi/session/r1/n1', 'GET'), true);
  assert.equal(sessionRes.statusCode, 200);
  assert.ok(sessionRes.body.includes('session:r1/n1'));

  const badTermRes = makeMockRes();
  assert.equal(handler({}, badTermRes, '/pi/terminal/r1/bad!', 'GET'), true);
  assert.equal(badTermRes.statusCode, 400);

  assert.ok(calls.length >= 7);
});

test('uiPageRoutes stays a zero-internal-import leaf and server.js stays <= 1200 lines', () => {
  const routesSrc = fs.readFileSync(path.join(ROOT, 'src/uiPageRoutes.js'), 'utf8');
  const relativeImports = routesSrc
    .split('\n')
    .filter((line) => /^\s*import\s+.*from\s+['"]\./.test(line));
  assert.deepEqual(relativeImports, []);

  const serverSrc = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  const serverLines = serverSrc.split('\n').length;
  assert.ok(serverLines <= 1200, `src/server.js line count (${serverLines}) exceeded 1200 soft cap`);
  assert.ok(serverSrc.includes("from './uiPageRoutes.js'"));
});
