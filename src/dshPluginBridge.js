/**
 * @file src/dshPluginBridge.js
 * @description Orthogonal module for managing local `dsh` Cordis plugins and proxying `/dsh/api/*`
 * (also reachable via Nginx `/pi/dsh/*` without modifying nginx.conf).
 *
 * Security & Architecture Invariants:
 * - Zero sibling imports under `src/server.js` (only imports leaf primitives: `./auth.js`, `./platform.js`, `./sandbox.js`).
 * - Disabled by default (`PI_DSH_BRIDGE_ENABLED=false`): returns 503 and never spawns any child process.
 * - All management endpoints (`/dsh/plugins*`) and API proxy (`/dsh/api/*`) require `PI_ADMIN_KEY` +
 *   `adminAuthGuard` brute-force lockout (bypassed only when `PI_NO_AUTH=true`).
 * - Strict allowlist validation on plugin specs & names; always spawns with argv array (`shell: false`
 *   via `resolveCrossPlatformSpawn`, Windows & Linux compatible) to prevent command injection.
 * - Child environment strips all `PI_OWN_SECRET_KEYS` and `FOREIGN_CONTAINER_PREFIXES`.
 * - Binds `dsh web` strictly to `127.0.0.1:${PI_DSH_WEB_PORT}` with isolated `PI_DSH_HOME`.
 * - Proxy strips sensitive `cookie`, `authorization`, and `x-pi-admin-key` headers, rewrites `Host`,
 *   and disables response buffering.
 * - Clean `shutdown()` wired into both `closeAll()` and `server.on('close')` to prevent orphan processes.
 */

import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import {
  createAuthFailureGuard,
  getClientIp,
  isAuthorizedAdmin,
} from './auth.js';
import { resolveCrossPlatformSpawn, safeKillChild } from './platform.js';
import {
  isForeignContainerEnvKey,
  PI_OWN_SECRET_KEYS,
} from './sandbox.js';

// npm package spec (optional scope + optional @version) OR github:owner/repo(#ref)
const NPM_PLUGIN_SPEC_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}(?:@[a-zA-Z0-9._+-]{1,64})?$/;
const GITHUB_PLUGIN_SPEC_RE = /^github:[a-zA-Z0-9_.-]{1,64}\/[a-zA-Z0-9_.-]{1,100}(?:#[a-zA-Z0-9._/-]{1,64})?$/;
const PLUGIN_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;

const STRIPPED_PROXY_REQ_HEADERS = new Set([
  'cookie',
  'authorization',
  'x-pi-admin-key',
  'x-pi-fn-admin-key',
  'x-pi-fn-exec-key',
  'x-pi-fn-trigger-key',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
]);

/**
 * Validates a plugin install spec (npm package or `github:owner/repo`).
 * Rejects flags, path traversal (`..`), whitespace, and shell metacharacters.
 */
export function validateDshPluginSpec(rawSpec) {
  if (typeof rawSpec !== 'string') return { ok: false, error: 'Plugin spec must be a string' };
  const spec = rawSpec.trim();
  if (!spec || spec.length > 200) {
    return { ok: false, error: 'Plugin spec must be 1-200 characters' };
  }
  if (spec.startsWith('-') || spec.includes('..') || /[\s;&|`$<>\\'"\r\n\0]/.test(spec)) {
    return { ok: false, error: 'Plugin spec contains forbidden characters or flags' };
  }
  if (NPM_PLUGIN_SPEC_RE.test(spec) || GITHUB_PLUGIN_SPEC_RE.test(spec)) {
    return { ok: true, spec };
  }
  return { ok: false, error: 'Plugin spec must be a valid npm package or github:owner/repo' };
}

/**
 * Validates a plugin name for removal (`DELETE /dsh/plugins/:name`).
 */
export function validateDshPluginName(rawName) {
  if (typeof rawName !== 'string') return { ok: false, error: 'Plugin name must be a string' };
  const name = rawName.trim();
  if (!name || name.length > 160) {
    return { ok: false, error: 'Plugin name must be 1-160 characters' };
  }
  if (name.startsWith('-') || name.includes('..') || /[\s;&|`$<>\\'"\r\n\0]/.test(name)) {
    return { ok: false, error: 'Plugin name contains forbidden characters' };
  }
  if (!PLUGIN_NAME_RE.test(name)) {
    return { ok: false, error: 'Plugin name does not match allowed format' };
  }
  return { ok: true, name };
}

/**
 * Builds an isolated environment for managed `dsh` child processes:
 * strips all `PI_OWN_SECRET_KEYS`, `PI_*` control secrets, and foreign container prefixes.
 */
const SAFE_DSH_ENV_UPPER = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP',
  'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM', 'NODE_ENV',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
]);

export function buildSanitizedDshEnv(config, baseEnv = process.env) {
  const out = {};
  for (const [key, val] of Object.entries(baseEnv || {})) {
    if (val === undefined) continue;
    const upper = key.toUpperCase();
    if (PI_OWN_SECRET_KEYS.has(key) || PI_OWN_SECRET_KEYS.has(upper)) continue;
    if (isForeignContainerEnvKey(upper)) continue;
    if (upper.startsWith('PI_')) continue;
    if (SAFE_DSH_ENV_UPPER.has(upper) || upper.startsWith('DSH_')) {
      out[key] = String(val);
    }
  }
  out.DSH_HOME = config.dshHome;
  out.DSH_WEB_HOST = '127.0.0.1';
  out.DSH_WEB_PORT = String(config.dshWebPort);
  return out;
}

function sendJson(res, status, payload, corsOrigin = '') {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body),
  };
  if (corsOrigin) {
    headers['Access-Control-Allow-Origin'] = corsOrigin;
    headers['Vary'] = 'Origin';
  }
  res.writeHead(status, headers);
  res.end(body);
}

function readJsonBody(req, maxBytes = 65536) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        const err = new Error('Request body too large');
        err.status = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object');
          err.status = 400;
          return reject(err);
        }
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON body');
        err.status = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function normalizeDshPathname(pathname) {
  if (pathname === '/dsh' || pathname.startsWith('/dsh/')) return pathname;
  if (pathname === '/pi/dsh' || pathname.startsWith('/pi/dsh/')) return pathname.slice(3);
  return null;
}


/**
 * TCP readiness probe for managed `dsh web` cold start (bounded timeout & poll interval).
 */
export function waitForTcpReady(host, port, { timeoutMs = 3000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + Math.max(100, timeoutMs);
  const step = Math.max(10, intervalMs);

  return new Promise((resolve) => {
    function attempt() {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        resolve(false);
        return;
      }
      const socket = net.createConnection({ host, port });
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        socket.removeAllListeners();
        try { socket.destroy(); } catch { /* ignore */ }
        if (ok) {
          resolve(true);
        } else if (Date.now() < deadline) {
          const t = setTimeout(attempt, Math.min(step, Math.max(1, deadline - Date.now())));
          t.unref?.();
        } else {
          resolve(false);
        }
      };
      socket.setTimeout(Math.min(500, remaining));
      socket.once('connect', () => finish(true));
      socket.once('timeout', () => finish(false));
      socket.once('error', () => finish(false));
    }
    attempt();
  });
}

export function createDshPluginBridge(config, opts = {}) {
  const adminAuthGuard = opts.adminAuthGuard || createAuthFailureGuard();
  const spawnImpl = opts.spawnImpl || spawn;
  const runCliImpl = opts.runCliImpl || null;
  const waitForReadyImpl = opts.waitForReadyImpl || waitForTcpReady;
  const readyTimeoutMs = Number.isFinite(opts.readyTimeoutMs) ? opts.readyTimeoutMs : 3000;
  const readyIntervalMs = Number.isFinite(opts.readyIntervalMs) ? opts.readyIntervalMs : 100;

  let webChild = null;
  let webChildPid = null;
  let lastStartedAt = null;
  let lastError = '';
  let shuttingDown = false;
  let startingPromise = null;

  function ensureDshHomeDir() {
    fs.mkdirSync(config.dshHome, { recursive: true });
  }

  function runDshCli(args, timeoutMs = 30_000) {
    if (runCliImpl) {
      return runCliImpl(args, { config, env: buildSanitizedDshEnv(config) });
    }
    ensureDshHomeDir();
    const env = buildSanitizedDshEnv(config);
    const spec = resolveCrossPlatformSpawn(config.dshBin, args, { env });
    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const child = spawnImpl(spec.cmd, spec.args, {
        cwd: config.dshHome,
        env,
        shell: spec.shell,
        windowsHide: spec.windowsHide,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        safeKillChild(child, 'SIGTERM');
        resolve({ ok: false, code: -1, stdout, stderr: `${stderr}\nCommand timed out`.trim() });
      }, timeoutMs);
      timer.unref?.();

      child.stdout?.on('data', (d) => {
        if (stdout.length < 131072) stdout += d.toString('utf8');
      });
      child.stderr?.on('data', (d) => {
        if (stderr.length < 65536) stderr += d.toString('utf8');
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, code: -1, stdout, stderr: err.message });
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: code === 0, code: code ?? -1, stdout, stderr });
      });
    });
  }

  function ensureWebProcessStarted() {
    if (!config.dshBridgeEnabled || shuttingDown) return Promise.resolve(false);
    if (startingPromise) return startingPromise;
    if (webChild && webChild.exitCode === null && !webChild.killed) return Promise.resolve(true);

    ensureDshHomeDir();
    const env = buildSanitizedDshEnv(config);
    const args = ['web', '--host', '127.0.0.1', '--port', String(config.dshWebPort)];
    const spec = resolveCrossPlatformSpawn(config.dshBin, args, { env });

    const child = spawnImpl(spec.cmd, spec.args, {
      cwd: config.dshHome,
      env,
      shell: spec.shell,
      windowsHide: spec.windowsHide,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    webChild = child;
    webChildPid = child.pid || null;
    lastStartedAt = Date.now();
    lastError = '';

    child.stderr?.on('data', (d) => {
      const msg = d.toString('utf8').trim();
      if (msg) lastError = msg.slice(-512);
    });
    child.on('error', (err) => {
      lastError = err.message;
      if (webChild === child) {
        webChild = null;
        webChildPid = null;
      }
    });
    child.on('exit', () => {
      if (webChild === child) {
        webChild = null;
        webChildPid = null;
      }
    });

    startingPromise = (async () => {
      const ready = await waitForReadyImpl('127.0.0.1', config.dshWebPort, {
        timeoutMs: readyTimeoutMs,
        intervalMs: readyIntervalMs,
      });
      if (!ready && !lastError) {
        lastError = `dsh web port ${config.dshWebPort} not ready within ${readyTimeoutMs}ms`;
      }
      return ready;
    })().finally(() => {
      startingPromise = null;
    });
    return startingPromise;
  }

  async function stopWebProcess(timeoutMs = 1500) {
    startingPromise = null;
    const child = webChild;
    webChild = null;
    webChildPid = null;
    if (!child || child.exitCode !== null) return;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const timer = setTimeout(() => {
        safeKillChild(child, 'SIGKILL');
        finish();
      }, timeoutMs);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        finish();
      });
      safeKillChild(child, 'SIGTERM');
    });
  }

  function checkAdminAuth(req, res) {
    if (config.noAuth) return true;
    const ip = getClientIp(req, config);
    const lock = adminAuthGuard.checkLocked(ip);
    if (lock.locked) {
      res.setHeader('Retry-After', String(lock.retryAfterSec));
      sendJson(res, 429, { ok: false, error: 'Too many failed auth attempts', retryAfterSec: lock.retryAfterSec }, config.corsOrigin);
      return false;
    }
    if (!isAuthorizedAdmin(req, config.adminKey)) {
      const failRes = adminAuthGuard.recordFailure(ip);
      if (failRes.locked) {
        res.setHeader('Retry-After', String(failRes.retryAfterSec));
        sendJson(res, 429, { ok: false, error: 'Too many failed auth attempts', retryAfterSec: failRes.retryAfterSec }, config.corsOrigin);
        return false;
      }
      sendJson(res, 401, { ok: false, error: 'Unauthorized: valid X-Pi-Admin-Key or Bearer token required' }, config.corsOrigin);
      return false;
    }
    adminAuthGuard.recordSuccess(ip);
    return true;
  }

  async function proxyToDshApi(req, res, upstreamPathWithQuery) {
    await ensureWebProcessStarted();
    const upstreamHeaders = {};
    for (const [key, val] of Object.entries(req.headers || {})) {
      if (val === undefined) continue;
      if (STRIPPED_PROXY_REQ_HEADERS.has(key.toLowerCase())) continue;
      upstreamHeaders[key] = val;
    }
    upstreamHeaders.host = `127.0.0.1:${config.dshWebPort}`;

    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: config.dshWebPort,
        method: req.method || 'GET',
        path: upstreamPathWithQuery,
        headers: upstreamHeaders,
      },
      (proxyRes) => {
        const respHeaders = { ...proxyRes.headers };
        delete respHeaders['set-cookie'];
        respHeaders['cache-control'] = 'no-store';
        respHeaders['x-accel-buffering'] = 'no';
        respHeaders['x-content-type-options'] = 'nosniff';
        if (config.corsOrigin) {
          respHeaders['access-control-allow-origin'] = config.corsOrigin;
          respHeaders['vary'] = 'Origin';
        }
        res.writeHead(proxyRes.statusCode || 502, respHeaders);
        proxyRes.pipe(res);
      }
    );

    proxyReq.setTimeout(30_000, () => {
      proxyReq.destroy();
      sendJson(
        res,
        504,
        { ok: false, error: 'dsh web upstream timed out', port: config.dshWebPort },
        config.corsOrigin
      );
    });

    proxyReq.on('error', () => {
      sendJson(
        res,
        502,
        { ok: false, error: 'dsh web upstream unavailable', port: config.dshWebPort },
        config.corsOrigin
      );
    });

    req.on('aborted', () => {
      proxyReq.destroy();
    });

    req.pipe(proxyReq);
  }

  async function handleRequest(req, res, urlObj) {
    const dshPath = normalizeDshPathname(urlObj.pathname);
    if (!dshPath) return false;

    const method = (req.method || 'GET').toUpperCase();

    // Default-off guard: never expose or spawn dsh unless explicitly enabled
    if (!config.dshBridgeEnabled) {
      sendJson(
        res,
        503,
        { ok: false, error: 'dsh plugin bridge is disabled (set PI_DSH_BRIDGE_ENABLED=true)' },
        config.corsOrigin
      );
      return true;
    }

    // All /dsh/* routes require admin authentication
    if (!checkAdminAuth(req, res)) {
      return true;
    }

    // GET /dsh/plugins
    if (method === 'GET' && dshPath === '/dsh/plugins') {
      const result = await runDshCli(['plugin', '--profile', 'web', 'list', '--json']);
      let plugins = [];
      if (result.ok && result.stdout.trim()) {
        try {
          const parsed = JSON.parse(result.stdout);
          plugins = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.plugins) ? parsed.plugins : [];
        } catch {
          plugins = result.stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
        }
      }
      sendJson(
        res,
        result.ok ? 200 : 502,
        {
          ok: result.ok,
          running: Boolean(webChild && webChild.exitCode === null),
          port: config.dshWebPort,
          plugins,
          ...(result.ok ? {} : { error: result.stderr || 'Failed to list dsh plugins' }),
        },
        config.corsOrigin
      );
      return true;
    }

    // POST /dsh/plugins/install
    if (method === 'POST' && dshPath === '/dsh/plugins/install') {
      let body;
      try {
        body = await readJsonBody(req, Math.min(config.maxBodyBytes || 65536, 65536));
      } catch (err) {
        sendJson(res, err.status || 400, { ok: false, error: err.message }, config.corsOrigin);
        return true;
      }
      const check = validateDshPluginSpec(body.spec ?? body.package ?? body.name);
      if (!check.ok) {
        sendJson(res, 400, { ok: false, error: check.error }, config.corsOrigin);
        return true;
      }
      const result = await runDshCli(['plugin', '--profile', 'web', 'add', check.spec]);
      sendJson(
        res,
        result.ok ? 200 : 500,
        {
          ok: result.ok,
          spec: check.spec,
          stdout: result.stdout.trim(),
          ...(result.ok ? {} : { error: result.stderr.trim() || 'Plugin install failed' }),
        },
        config.corsOrigin
      );
      return true;
    }

    // POST /dsh/plugins/restart
    if (method === 'POST' && dshPath === '/dsh/plugins/restart') {
      await stopWebProcess();
      const started = await ensureWebProcessStarted();
      sendJson(
        res,
        200,
        {
          ok: true,
          restarted: started,
          running: Boolean(webChild && webChild.exitCode === null),
          port: config.dshWebPort,
        },
        config.corsOrigin
      );
      return true;
    }

    // DELETE /dsh/plugins/:name
    if (method === 'DELETE' && dshPath.startsWith('/dsh/plugins/')) {
      const rawSeg = dshPath.slice('/dsh/plugins/'.length);
      let decoded = '';
      try {
        decoded = decodeURIComponent(rawSeg);
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid URL encoding for plugin name' }, config.corsOrigin);
        return true;
      }
      const check = validateDshPluginName(decoded);
      if (!check.ok) {
        sendJson(res, 400, { ok: false, error: check.error }, config.corsOrigin);
        return true;
      }
      const result = await runDshCli(['plugin', '--profile', 'web', 'remove', check.name]);
      sendJson(
        res,
        result.ok ? 200 : 500,
        {
          ok: result.ok,
          name: check.name,
          stdout: result.stdout.trim(),
          ...(result.ok ? {} : { error: result.stderr.trim() || 'Plugin removal failed' }),
        },
        config.corsOrigin
      );
      return true;
    }

    // ALL /dsh/api/* -> controlled reverse proxy to 127.0.0.1:${PI_DSH_WEB_PORT}/api/*
    if (dshPath === '/dsh/api' || dshPath.startsWith('/dsh/api/')) {
      const suffix = dshPath.slice('/dsh'.length); // "/api" or "/api/..."
      const upstreamPath = `${suffix}${urlObj.search || ''}`;
      proxyToDshApi(req, res, upstreamPath);
      return true;
    }

    sendJson(res, 404, { ok: false, error: 'Unknown dsh bridge route' }, config.corsOrigin);
    return true;
  }

  async function shutdown(timeoutMs = 1500) {
    shuttingDown = true;
    await stopWebProcess(timeoutMs);
  }

  function stats() {
    return {
      enabled: Boolean(config.dshBridgeEnabled),
      running: Boolean(webChild && webChild.exitCode === null),
      pid: webChildPid,
      port: config.dshWebPort,
      lastStartedAt,
      ...(lastError ? { lastError } : {}),
    };
  }

  return {
    handleRequest,
    shutdown,
    stats,
    ensureWebProcessStarted,
  };
}
