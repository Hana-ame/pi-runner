/**
 * @file src/routes/fn.js
 * @description Pure Node.js HTTP router for pi-runner's built-in JS/TS function engine.
 *
 * Self-contained `/fn/*` router (only handles `/fn` and `/fn/*`):
 * - GET    /fn, /fn/health, /fn/stats     -> pool stats/health
 * - GET    /fn/manage, /fn/admin          -> developer console HTML UI (with optional trailing slash)
 * - GET    /fn/catalog                    -> read-only function catalog (PI_FN_EXEC_KEY ONLY; fail-closed 403 if unset)
 * - GET    /fn/jobs                       -> list async jobs (PI_FN_ADMIN_KEY ONLY; never falls back to PI_ADMIN_KEY)
 * - GET    /fn/jobs/:id                   -> get async job status/result (PI_FN_EXEC_KEY ONLY; fail-closed 403 if unset)
 * - GET    /fn/manage/list                -> admin folder/file listing (ADMIN + adminAuthGuard)
 * - DELETE /fn/manage/:folder/:file       -> admin atomic delete + empty-dir cleanup + pool invalidation
 * - PUT    /fn/:folder/:file.{js,ts}      -> admin upload, compile, test in testPool, atomic rename
 * - GET    /fn/:folder/:file.{js,ts}      -> admin streaming source download with Content-Disposition
 * - POST   /fn/:folder/:fn                -> execute via warm executePool / asyncExecutePool
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAuthFailureGuard, extractAdminKey, getClientIp, timingSafeSecretEqual } from '../auth.js';
import { compileTs } from '../fnCompiler.js';
import { FnJobStore } from '../fnJobStore.js';
import { renderManageHtml } from '../fnManageUi.js';
import { FnWorkerPoolManager } from '../fnWorkerPool.js';

const FOLDER_RE = /^[a-zA-Z0-9_-]+$/;
const SOURCE_FILE_RE = /^[a-zA-Z0-9_-]+\.(js|ts)$/;
const FUNC_NAME_RE = /^[a-zA-Z0-9_-]+(\.(js|ts))?$/;

export const INSTANCE_TMP_PREFIX = `.tmp-p${process.pid}-`;
export const DEFAULT_TMP_MAX_AGE_MS = 5 * 60 * 1000;

function getBaseName(filename) {
  return filename.replace(/\.(js|ts)$/, '');
}

function safeDecode(segment) {
  try {
    return { ok: true, value: decodeURIComponent(segment) };
  } catch {
    return { ok: false, value: '' };
  }
}

function createForbiddenPathError(message) {
  const err = new Error(message);
  err.status = 403;
  err.code = 'EPATHFORBIDDEN';
  return err;
}

export function isWithinDirectory(baseRealPath, targetRealPath) {
  const rel = path.relative(baseRealPath, targetRealPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Verify that an existing path is not a symlink and that its realpath stays strictly
 * inside `path.resolve(baseDir)`. Throws original ENOENT if missing (or returns null if allowMissing).
 */
export async function assertNoSymlinkWithinBase(
  baseDir,
  targetPath,
  { allowMissing = false, requireFile = false } = {}
) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isWithinDirectory(resolvedBase, resolvedTarget)) {
    throw createForbiddenPathError('Path escapes base directory');
  }

  let lstat;
  try {
    lstat = await fsp.lstat(resolvedTarget);
  } catch (err) {
    if (allowMissing && err.code === 'ENOENT') return null;
    throw err;
  }

  if (lstat.isSymbolicLink()) {
    throw createForbiddenPathError('Symbolic links are not allowed');
  }
  if (requireFile && !lstat.isFile()) {
    const err = new Error('Not a regular file');
    err.code = 'ENOENT';
    throw err;
  }

  const baseReal = await fsp.realpath(resolvedBase);
  const targetReal = await fsp.realpath(resolvedTarget);
  if (!isWithinDirectory(baseReal, targetReal)) {
    throw createForbiddenPathError('Resolved path escapes base directory');
  }

  return { lstat, realPath: targetReal, baseReal };
}

/**
 * Clean up leftover `.tmp-*` files under `baseDir` (from this instance or older than maxAgeMs).
 */
export async function cleanupTmpFiles(baseDir, options = {}) {
  const maxAgeMs = typeof options.maxAgeMs === 'number' ? options.maxAgeMs : DEFAULT_TMP_MAX_AGE_MS;
  const instancePrefix = options.instancePrefix || INSTANCE_TMP_PREFIX;
  const now = Date.now();

  try {
    await fsp.mkdir(baseDir, { recursive: true });
    const entries = await fsp.readdir(baseDir, { withFileTypes: true });
    for (const dirent of entries) {
      if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
      const folderPath = path.join(baseDir, dirent.name);
      const files = await fsp.readdir(folderPath, { withFileTypes: true }).catch(() => []);
      for (const fileDirent of files) {
        if (!fileDirent.isFile() || fileDirent.isSymbolicLink()) continue;
        if (!fileDirent.name.startsWith('.tmp-')) continue;

        const filePath = path.join(folderPath, fileDirent.name);
        const isOwnInstance = fileDirent.name.startsWith(instancePrefix);
        let shouldDelete = isOwnInstance;

        if (!shouldDelete) {
          try {
            const stat = await fsp.lstat(filePath);
            if (stat.isFile() && !stat.isSymbolicLink() && now - stat.mtimeMs >= maxAgeMs) {
              shouldDelete = true;
            }
          } catch {
            continue;
          }
        }

        if (shouldDelete) {
          await fsp.unlink(filePath).catch(() => {});
        }
      }
    }
  } catch (err) {
    console.warn('[WARNING] Failed to clean up temporary files:', err.message);
  }
}

function buildCorsHeaders(corsOrigin = '') {
  const h = {
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Pi-Admin-Key, X-Elyfn-Async, Prefer',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  };
  if (corsOrigin) {
    h['Access-Control-Allow-Origin'] = corsOrigin;
  }
  return h;
}

function sendJson(res, status, payload, corsOrigin = '') {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...buildCorsHeaders(corsOrigin),
  });
  res.end(body);
}

function readRawBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;
    req.on('data', (chunk) => {
      if (failed) return;
      total += chunk.length;
      if (total > maxBytes) {
        failed = true;
        const err = new Error(`Payload too large (max ${maxBytes} bytes)`);
        err.status = 413;
        reject(err);
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!failed) reject(err);
    });
  });
}

/**
 * Extract uploaded source bytes from either `multipart/form-data` (`file` field)
 * or direct raw request body (text/javascript, text/plain, application/octet-stream).
 */
function extractUploadedCode(rawBuf, contentType = '') {
  const ct = String(contentType || '');
  const boundaryMatch = ct.match(/multipart\/form-data;.*boundary=(?:"([^"]+)"|([^\s;]+))/i);
  if (!boundaryMatch) {
    return rawBuf;
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const delim = Buffer.from(`--${boundary}`);
  let pos = rawBuf.indexOf(delim);
  while (pos >= 0) {
    pos += delim.length;
    if (rawBuf[pos] === 45 && rawBuf[pos + 1] === 45) break; // --
    if (rawBuf[pos] === 13 && rawBuf[pos + 1] === 10) pos += 2;
    const headerEnd = rawBuf.indexOf(Buffer.from('\r\n\r\n'), pos);
    if (headerEnd < 0) break;
    const headerText = rawBuf.slice(pos, headerEnd).toString('utf8');
    const bodyStart = headerEnd + 4;
    const nextDelim = rawBuf.indexOf(delim, bodyStart);
    if (nextDelim < 0) break;
    let bodyEnd = nextDelim;
    if (bodyEnd >= 2 && rawBuf[bodyEnd - 2] === 13 && rawBuf[bodyEnd - 1] === 10) {
      bodyEnd -= 2;
    }
    if (/name="file"/i.test(headerText) || /filename=/i.test(headerText)) {
      return rawBuf.slice(bodyStart, bodyEnd);
    }
    pos = nextDelim;
  }
  return null;
}

function isAsyncRequested(req, urlObj) {
  const q = urlObj.searchParams.get('async');
  if (q === '1' || q === 'true') return true;
  const hdr = String(req.headers['x-elyfn-async'] || '').toLowerCase();
  if (hdr === '1' || hdr === 'true') return true;
  const prefer = String(req.headers['prefer'] || '').toLowerCase();
  return prefer.includes('respond-async');
}

/**
 * 让函数目录里的 .js 一律按 CommonJS 解释。
 *
 * 函数源文件是 `module.exports = {...}` 的 CJS。Node 判定一个 .js 是 CJS 还是 ESM，
 * 看的是「离它最近的 package.json」的 type 字段 —— 而那个 package.json 未必属于我们：
 * 当 pi-runner 被解包到某个 `{"type":"module"}` 的仓库目录下运行（容器镜像解包到宿主机
 * 执行就是这种情形，例如 /tmp/host-services/pi-runner），函数目录的祖先 package.json
 * 就是 ESM 的，于是上传时的 testPool（fnWorkerHost 里用 require 载入）会按 ESM 求值，
 * 函数体里的 `module` 直接 ReferenceError: module is not defined，
 * 表现为 PUT /fn/<folder>/<name>.js 返回 400，而同样的镜像在容器里却是好的
 * （容器内函数目录在 /data 下，祖先没有 package.json，默认就是 CJS）。
 *
 * 在函数根目录放一个 type=commonjs 的标记，解释方式就与部署位置无关了。
 * 只改 type 字段，保留用户已有 package.json 的其它字段。
 */
export function ensureCommonJsScope(dir) {
  const marker = path.join(dir, 'package.json');
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(marker, 'utf8'));
  } catch (err) {
    if (err && err.code !== 'ENOENT') parsed = null;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (parsed.type === 'commonjs') return false;
    parsed.type = 'commonjs';
    fs.writeFileSync(marker, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    return true;
  }
  fs.writeFileSync(marker, '{\n  "type": "commonjs"\n}\n', 'utf8');
  return true;
}

export function createFnEngine(config, deps = {}) {
  const baseDir = config.fnBaseDir || path.join(config.dataDir || os.tmpdir(), 'functions');
  fs.mkdirSync(baseDir, { recursive: true });
  ensureCommonJsScope(baseDir);

  // Clean up leftover .tmp-* files on startup
  void cleanupTmpFiles(baseDir);

  const pool = new FnWorkerPoolManager(config);
  const jobStore = new FnJobStore({
    ttlMs: config.fnJobTtlMs,
    maxJobs: config.fnMaxJobs,
  });
  const adminAuthGuard = deps.adminAuthGuard || createAuthFailureGuard();
  const execAuthGuard = deps.execAuthGuard || createAuthFailureGuard();
  const generateCspNonce =
    typeof deps.generateCspNonce === 'function'
      ? deps.generateCspNonce
      : () => crypto.randomBytes(16).toString('base64');
  const applyCspNonce =
    typeof deps.applyCspNonce === 'function'
      ? deps.applyCspNonce
      : (html, nonce) => String(html || '').replace(/<script\b(?![^>]*\bnonce=)([^>]*)>/gi, `<script nonce="${nonce}"$1>`);
  const buildUiCsp =
    typeof deps.buildUiCsp === 'function'
      ? deps.buildUiCsp
      : (frameAncestors, { nonce = '' } = {}) =>
          [
            "default-src 'self'",
            nonce ? `script-src 'self' 'nonce-${nonce}'` : "script-src 'self'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data:",
            "connect-src 'self'",
            "object-src 'none'",
            "base-uri 'none'",
            `frame-ancestors ${frameAncestors || "'self'"}`,
          ].join('; ');

  const fnLocks = new Map();
  function withFunctionLock(key, task) {
    const prev = fnLocks.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => task());
    fnLocks.set(key, next);
    const cleanup = () => {
      if (fnLocks.get(key) === next) fnLocks.delete(key);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  function getEffectiveFnAdminKey() {
    // Strictly separated: PI_FN_ADMIN_KEY NEVER falls back to PI_ADMIN_KEY
    return config.fnAdminKey || '';
  }

  function isAdminAuthorized(req) {
    if (config.noAuth) return true;
    const expected = getEffectiveFnAdminKey();
    if (!expected) return false;
    const provided = extractAdminKey(req);
    return timingSafeSecretEqual(provided, expected);
  }

  function requireAdminWithGuard(req, res) {
    if (config.noAuth) return true;
    if (!getEffectiveFnAdminKey()) {
      sendJson(res, 403, { error: 'Forbidden: PI_FN_ADMIN_KEY is not configured' }, config.corsOrigin);
      return false;
    }
    const clientIp = getClientIp(req, {
      trustProxyHops: config.trustProxyHops,
      trustedProxies: config.trustedProxies,
      trustXRealIp: config.trustXRealIp,
    });
    const lockState = adminAuthGuard.checkLocked(clientIp);
    if (lockState.locked) {
      res.setHeader('Retry-After', String(lockState.retryAfterSec));
      sendJson(
        res,
        429,
        {
          error: `Too many failed admin authentication attempts; IP locked for ${lockState.retryAfterSec}s`,
          retryAfterSec: lockState.retryAfterSec,
        },
        config.corsOrigin
      );
      return false;
    }
    if (!isAdminAuthorized(req)) {
      const failRes = adminAuthGuard.recordFailure(clientIp);
      if (failRes.locked) {
        res.setHeader('Retry-After', String(failRes.retryAfterSec));
        sendJson(
          res,
          429,
          {
            error: `Too many failed admin authentication attempts; IP locked for ${failRes.retryAfterSec}s`,
            retryAfterSec: failRes.retryAfterSec,
          },
          config.corsOrigin
        );
        return false;
      }
      sendJson(
        res,
        401,
        {
          error: 'Unauthorized: invalid or missing PI_FN_ADMIN_KEY',
          remainingAttempts: failRes.remainingAttempts,
        },
        config.corsOrigin
      );
      return false;
    }
    adminAuthGuard.recordSuccess(clientIp);
    return true;
  }

  function isExecAuthorized(req) {
    if (config.noAuth) return true;
    if (!config.fnExecKey) return false;
    const provided = extractAdminKey(req);
    // PI-P0-3: Strictly accept PI_FN_EXEC_KEY only (never PI_ADMIN_KEY or PI_FN_ADMIN_KEY)
    return timingSafeSecretEqual(provided, config.fnExecKey);
  }

  function requireExecWithGuard(req, res) {
    if (config.noAuth) return true;
    if (!config.fnExecKey) {
      sendJson(res, 403, { error: 'Forbidden: PI_FN_EXEC_KEY is not configured' }, config.corsOrigin);
      return false;
    }
    const clientIp = getClientIp(req, {
      trustProxyHops: config.trustProxyHops,
      trustedProxies: config.trustedProxies,
      trustXRealIp: config.trustXRealIp,
    });
    const lockState = execAuthGuard.checkLocked(clientIp);
    if (lockState.locked) {
      res.setHeader('Retry-After', String(lockState.retryAfterSec));
      sendJson(
        res,
        429,
        {
          error: `Too many failed authentication attempts; IP locked for ${lockState.retryAfterSec}s`,
          retryAfterSec: lockState.retryAfterSec,
        },
        config.corsOrigin
      );
      return false;
    }
    if (!isExecAuthorized(req)) {
      const failRes = execAuthGuard.recordFailure(clientIp);
      if (failRes.locked) {
        res.setHeader('Retry-After', String(failRes.retryAfterSec));
        sendJson(
          res,
          429,
          {
            error: `Too many failed authentication attempts; IP locked for ${failRes.retryAfterSec}s`,
            retryAfterSec: failRes.retryAfterSec,
          },
          config.corsOrigin
        );
        return false;
      }
      sendJson(
        res,
        401,
        {
          error: 'Unauthorized: invalid execute key',
          remainingAttempts: failRes.remainingAttempts,
        },
        config.corsOrigin
      );
      return false;
    }
    execAuthGuard.recordSuccess(clientIp);
    return true;
  }

  async function scanDeployedFunctions() {
    await fsp.mkdir(baseDir, { recursive: true });
    const baseReal = await fsp.realpath(path.resolve(baseDir));
    let entries;
    try {
      entries = await fsp.readdir(baseDir, { withFileTypes: true });
    } catch {
      return {};
    }
    const functions = {};
    for (const dirent of entries) {
      if (!dirent.isDirectory() || dirent.isSymbolicLink() || !FOLDER_RE.test(dirent.name)) continue;
      const folderPath = path.join(baseDir, dirent.name);
      let folderReal;
      try {
        folderReal = await fsp.realpath(folderPath);
      } catch {
        continue;
      }
      if (!isWithinDirectory(baseReal, folderReal)) continue;

      const files = await fsp.readdir(folderPath, { withFileTypes: true }).catch(() => []);
      const visible = files
        .filter((f) => f.isFile() && !f.isSymbolicLink() && !f.name.startsWith('.tmp-') && f.name.endsWith('.js'))
        .map((f) => f.name)
        .sort();
      if (visible.length > 0) {
        functions[dirent.name] = visible;
      }
    }
    return functions;
  }

  async function handleRequest(req, res, urlObj) {
    const pathname = urlObj.pathname;
    const method = (req.method || 'GET').toUpperCase();

    const isPrefixed = pathname === '/fn' || pathname.startsWith('/fn/');
    if (!isPrefixed) return false;
    const subPath = pathname.slice('/fn'.length) || '/';

    // 1. Health / Pool Stats
    if (method === 'GET' && (subPath === '/' || subPath === '/health' || subPath === '/stats')) {
      if (subPath === '/stats' && !requireExecWithGuard(req, res)) {
        return true;
      }
      sendJson(
        res,
        200,
        {
          ok: true,
          engine: 'pi-runner-fn',
          no_auth: Boolean(config.noAuth),
          pools: pool.stats(),
        },
        config.corsOrigin
      );
      return true;
    }

    // 1b. Admin-only runtime exec-mode inspection & switch (fork | bwrap; Linux-only bwrap guard for Windows compatibility)
    if (subPath === '/manage/exec-mode') {
      if (!requireAdminWithGuard(req, res)) return true;
      if (method === 'GET') {
        sendJson(res, 200, { ok: true, ...pool.getExecModeInfo() }, config.corsOrigin);
        return true;
      }
      if (method === 'PUT' || method === 'POST') {
        let body;
        try {
          const raw = await readRawBody(req, 4096);
          body = JSON.parse(raw.toString('utf8') || '{}');
        } catch (err) {
          // readRawBody 超限时抛带 status=413 的错误；之前一律回 400，客户端
          // 无法区分"JSON 写坏了"和"body 太大"，重试策略也就无从下手。
          const status = err?.status === 413 ? 413 : 400;
          sendJson(res, status, { ok: false, error: `Invalid JSON body: ${err?.message || err}` }, config.corsOrigin);
          return true;
        }
        try {
          const info = pool.setExecMode(body?.mode ?? body?.execMode);
          sendJson(res, 200, { ok: true, ...info }, config.corsOrigin);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err?.message || String(err) }, config.corsOrigin);
        }
        return true;
      }
      sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, config.corsOrigin);
      return true;
    }

    // 2. Developer Console UI (/fn/manage, /fn/manage/, /fn/admin, /fn/admin/)
    if (
      method === 'GET' &&
      (subPath === '/manage' || subPath === '/manage/' || subPath === '/admin' || subPath === '/admin/')
    ) {
      const nonce = generateCspNonce();
      const html = applyCspNonce(renderManageHtml(), nonce);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': buildUiCsp(config.frameAncestors, { nonce }),
      });
      res.end(html);
      return true;
    }

    // 3. Read-only Catalog
    if (method === 'GET' && subPath === '/catalog') {
      if (!requireExecWithGuard(req, res)) {
        return true;
      }
      const raw = await scanDeployedFunctions();
      const functions = {};
      const endpoints = [];
      const prefix = '/fn';
      for (const folder of Object.keys(raw).sort()) {
        const names = raw[folder].map((f) => getBaseName(f));
        functions[folder] = names;
        for (const name of names) {
          endpoints.push({
            folder,
            name,
            id: `${folder}/${name}`,
            endpoint: `${prefix}/${folder}/${name}`,
          });
        }
      }
      sendJson(
        res,
        200,
        {
          success: true,
          count: endpoints.length,
          functions,
          endpoints,
        },
        config.corsOrigin
      );
      return true;
    }

    // 4. Async Jobs: GET /jobs (ADMIN ONLY + adminAuthGuard)
    if (method === 'GET' && subPath === '/jobs') {
      if (!requireAdminWithGuard(req, res)) return true;
      const jobs = jobStore.list();
      sendJson(res, 200, { ok: true, count: jobs.length, jobs }, config.corsOrigin);
      return true;
    }

    // 4b. Async Job Detail: GET /jobs/:id (exec)
    const jobMatch = subPath.match(/^\/jobs\/([^/]+)$/);
    if (method === 'GET' && jobMatch) {
      if (!requireExecWithGuard(req, res)) {
        return true;
      }
      const decodedId = safeDecode(jobMatch[1]);
      if (!decodedId.ok) {
        sendJson(res, 400, { error: 'Malformed URL encoding' }, config.corsOrigin);
        return true;
      }
      const job = jobStore.get(decodedId.value);
      if (!job) {
        sendJson(res, 404, { ok: false, error: 'Job not found' }, config.corsOrigin);
        return true;
      }
      sendJson(res, 200, job, config.corsOrigin);
      return true;
    }

    // 5. Admin Management: List & Delete
    if (method === 'GET' && subPath === '/manage/list') {
      if (!requireAdminWithGuard(req, res)) return true;
      const functions = await scanDeployedFunctions();
      sendJson(res, 200, { success: true, functions }, config.corsOrigin);
      return true;
    }

    const delMatch = subPath.match(/^\/manage\/([^/]+)\/([^/]+)$/);
    if (method === 'DELETE' && delMatch) {
      if (!requireAdminWithGuard(req, res)) return true;
      const dFolder = safeDecode(delMatch[1]);
      const dFile = safeDecode(delMatch[2]);
      if (!dFolder.ok || !dFile.ok) {
        sendJson(res, 400, { error: 'Malformed URL encoding' }, config.corsOrigin);
        return true;
      }
      const folder = dFolder.value;
      const filename = dFile.value;
      if (!FOLDER_RE.test(folder) || !FUNC_NAME_RE.test(filename)) {
        sendJson(res, 400, { error: 'Invalid folder or function name' }, config.corsOrigin);
        return true;
      }
      const baseName = getBaseName(filename);
      const outcome = await withFunctionLock(`${folder}/${baseName}`, async () => {
        const folderDir = path.join(baseDir, folder);
        const jsPath = path.join(folderDir, `${baseName}.js`);
        const tsPath = path.join(folderDir, `${baseName}.ts`);
        try {
          await assertNoSymlinkWithinBase(baseDir, folderDir);
          await assertNoSymlinkWithinBase(baseDir, jsPath, { allowMissing: true });
          await assertNoSymlinkWithinBase(baseDir, tsPath, { allowMissing: true });

          let deleted = false;
          for (const p of [jsPath, tsPath]) {
            try {
              await fsp.unlink(p);
              deleted = true;
            } catch (err) {
              if (err.code !== 'ENOENT') throw err;
            }
          }
          pool.invalidate(jsPath);
          if (!deleted) {
            return { status: 404, body: { error: 'Function not found' } };
          }
          // Clean up empty folder (ignore ENOTEMPTY / ENOENT)
          try {
            await fsp.rmdir(folderDir);
          } catch (rmdirErr) {
            if (rmdirErr.code !== 'ENOTEMPTY' && rmdirErr.code !== 'ENOENT') {
              console.warn(`Failed to remove empty folder ${folder}:`, rmdirErr.message);
            }
          }
          return {
            status: 200,
            body: {
              success: true,
              deleted: true,
              function: `${folder}/${baseName}`,
              message: `Deleted ${folder}/${baseName}`,
            },
          };
        } catch (err) {
          if (err.status === 403) return { status: 403, body: { error: err.message } };
          if (err.code === 'ENOENT') return { status: 404, body: { error: 'Function not found' } };
          return { status: 500, body: { error: 'Delete failed' } };
        }
      });
      sendJson(res, outcome.status, outcome.body, config.corsOrigin);
      return true;
    }

    // 6. Function Upload (PUT), Download (GET), Execute (POST), Preflight (OPTIONS): /fn/:folder/:filename
    const fnMatch = subPath.match(/^\/([^/]+)\/([^/]+)$/);
    if (!fnMatch) {
      sendJson(res, 404, { error: 'Function endpoint not found' }, config.corsOrigin);
      return true;
    }

    const dFolder = safeDecode(fnMatch[1]);
    const dFile = safeDecode(fnMatch[2]);
    if (!dFolder.ok || !dFile.ok) {
      sendJson(res, 400, { error: 'Malformed URL encoding' }, config.corsOrigin);
      return true;
    }
    const folder = dFolder.value;
    const filename = dFile.value;

    if (method === 'OPTIONS') {
      res.writeHead(204, buildCorsHeaders(config.corsOrigin));
      res.end();
      return true;
    }

    // 6a. PUT upload (Admin + adminAuthGuard)
    if (method === 'PUT') {
      if (!requireAdminWithGuard(req, res)) return true;
      if (!FOLDER_RE.test(folder) || !SOURCE_FILE_RE.test(filename)) {
        sendJson(res, 400, { error: 'Invalid folder or filename (only .js and .ts are allowed)' }, config.corsOrigin);
        return true;
      }

      let rawBuf;
      try {
        rawBuf = await readRawBody(req, config.fnMaxFileBytes + 64 * 1024);
      } catch (err) {
        sendJson(res, err.status || 400, { error: err.message }, config.corsOrigin);
        return true;
      }

      const codeBuf = extractUploadedCode(rawBuf, req.headers['content-type']);
      if (!codeBuf || codeBuf.length === 0) {
        sendJson(res, 400, { error: 'No file provided' }, config.corsOrigin);
        return true;
      }
      if (codeBuf.length > config.fnMaxFileBytes) {
        sendJson(res, 413, { error: `File too large (max ${config.fnMaxFileBytes} bytes)` }, config.corsOrigin);
        return true;
      }

      const rawCode = codeBuf.toString('utf8');
      const isTs = filename.endsWith('.ts');
      const baseName = getBaseName(filename);

      const outcome = await withFunctionLock(`${folder}/${baseName}`, async () => {
        const folderDir = path.join(baseDir, folder);
        const finalJsPath = path.join(folderDir, `${baseName}.js`);
        const finalTsPath = path.join(folderDir, `${baseName}.ts`);
        const tmpSuffix = crypto.randomBytes(6).toString('hex');
        const tmpJsPath = path.join(folderDir, `${INSTANCE_TMP_PREFIX}${baseName}-${tmpSuffix}.js`);
        const tmpTsPath = path.join(folderDir, `${INSTANCE_TMP_PREFIX}${baseName}-${tmpSuffix}.ts`);

        try {
          await assertNoSymlinkWithinBase(baseDir, folderDir, { allowMissing: true });
          await fsp.mkdir(folderDir, { recursive: true });
          await assertNoSymlinkWithinBase(baseDir, folderDir);
          await assertNoSymlinkWithinBase(baseDir, finalJsPath, { allowMissing: true });
          await assertNoSymlinkWithinBase(baseDir, finalTsPath, { allowMissing: true });

          let runnableJs = rawCode;
          let compiler = null;
          if (isTs) {
            const compiled = await compileTs(rawCode, filename);
            runnableJs = compiled.code;
            compiler = compiled.compiler;
          }
          await fsp.writeFile(tmpJsPath, runnableJs, 'utf8');
          if (isTs) await fsp.writeFile(tmpTsPath, rawCode, 'utf8');

          const testRes = await pool.run(tmpJsPath, 'test');
          if (!testRes.passed) {
            await fsp.unlink(tmpJsPath).catch(() => {});
            await fsp.unlink(tmpTsPath).catch(() => {});
            return { status: 400, body: { error: 'Test cases failed', details: testRes.errors } };
          }

          if (isTs) await fsp.rename(tmpTsPath, finalTsPath);
          else await fsp.unlink(finalTsPath).catch(() => {});
          await fsp.rename(tmpJsPath, finalJsPath);

          // Notify warm pooled workers to drop cached module for this path
          pool.invalidate(finalJsPath);

          return {
            status: 201,
            body: {
              success: true,
              function: `${folder}/${baseName}`,
              compiledFromTs: isTs,
              compiler,
              endpoint: `/fn/${folder}/${baseName}`,
            },
          };
        } catch (err) {
          await fsp.unlink(tmpJsPath).catch(() => {});
          await fsp.unlink(tmpTsPath).catch(() => {});
          return { status: err.status || 400, body: { error: err.message } };
        }
      });

      sendJson(res, outcome.status, outcome.body, config.corsOrigin);
      return true;
    }

    // 6b. GET download source (Admin + adminAuthGuard, streaming with Content-Disposition)
    if (method === 'GET') {
      if (!requireAdminWithGuard(req, res)) return true;
      if (!FOLDER_RE.test(folder) || !SOURCE_FILE_RE.test(filename)) {
        sendJson(res, 400, { error: 'Invalid folder or filename' }, config.corsOrigin);
        return true;
      }
      const folderDir = path.join(baseDir, folder);
      const targetPath = path.join(folderDir, filename);
      let realPath;
      try {
        await assertNoSymlinkWithinBase(baseDir, folderDir);
        const checked = await assertNoSymlinkWithinBase(baseDir, targetPath, { requireFile: true });
        realPath = checked.realPath;
      } catch (err) {
        if (err.status === 403) {
          sendJson(res, 403, { error: err.message }, config.corsOrigin);
          return true;
        }
        sendJson(res, 404, { error: 'Function source not found' }, config.corsOrigin);
        return true;
      }
      const contentType = filename.endsWith('.ts')
        ? 'application/typescript; charset=utf-8'
        : 'application/javascript; charset=utf-8';
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        ...buildCorsHeaders(config.corsOrigin),
      });
      const stream = fs.createReadStream(realPath);
      stream.on('error', () => {
        if (!res.writableEnded) res.end();
      });
      stream.pipe(res);
      return true;
    }

    // 6c. POST execute (Exec)
    if (method === 'POST') {
      if (!requireExecWithGuard(req, res)) {
        return true;
      }
      if (!FOLDER_RE.test(folder) || !FUNC_NAME_RE.test(filename)) {
        sendJson(res, 400, { error: 'Invalid folder or function name' }, config.corsOrigin);
        return true;
      }
      const baseName = getBaseName(filename);
      const folderDir = path.join(baseDir, folder);
      const filePath = path.join(folderDir, `${baseName}.js`);
      let realPath;
      try {
        await assertNoSymlinkWithinBase(baseDir, folderDir);
        const checked = await assertNoSymlinkWithinBase(baseDir, filePath, { requireFile: true });
        realPath = checked.realPath;
      } catch (err) {
        if (err.status === 403) {
          sendJson(res, 403, { error: err.message }, config.corsOrigin);
          return true;
        }
        sendJson(res, 404, { error: 'Function not found' }, config.corsOrigin);
        return true;
      }

      let payload = null;
      try {
        const rawBuf = await readRawBody(req, config.maxBodyBytes || 1024 * 1024);
        const text = rawBuf.toString('utf8').trim();
        if (text) {
          const ct = String(req.headers['content-type'] || '').toLowerCase();
          if (ct.includes('application/json') || text.startsWith('{') || text.startsWith('[')) {
            payload = JSON.parse(text);
          } else {
            payload = text;
          }
        }
      } catch (err) {
        sendJson(res, err.status || 400, { error: err.message }, config.corsOrigin);
        return true;
      }

      if (isAsyncRequested(req, urlObj)) {
        if (!pool.hasCapacity('asyncExecute')) {
          sendJson(res, 429, { error: 'Too Many Requests: asyncExecute worker pool saturated' }, config.corsOrigin);
          return true;
        }
        const job = jobStore.create({ folder, name: baseName });
        pool
          .run(realPath, 'asyncExecute', payload, { timeoutMs: config.fnAsyncTimeoutMs })
          .then(({ result }) => {
            const normalized = typeof result === 'object' && result !== null ? result : { result };
            jobStore.complete(job.id, normalized);
          })
          .catch((err) => {
            jobStore.fail(job.id, err);
          });
        sendJson(
          res,
          202,
          {
            ok: true,
            async: true,
            jobId: job.id,
            status: job.status,
            statusUrl: `/fn/jobs/${job.id}`,
          },
          config.corsOrigin
        );
        return true;
      }

      try {
        const { result } = await pool.run(realPath, 'execute', payload);
        if (typeof result === 'object' && result !== null) {
          sendJson(res, 200, result, config.corsOrigin);
        } else {
          sendJson(res, 200, { result }, config.corsOrigin);
        }
      } catch (err) {
        const status = err.status || 500;
        if (status >= 500 && status !== 504) {
          sendJson(res, status, { error: 'Internal Server Error' }, config.corsOrigin);
        } else {
          sendJson(res, status, { error: err.message }, config.corsOrigin);
        }
      }
      return true;
    }

    sendJson(res, 405, { error: 'Method Not Allowed' }, config.corsOrigin);
    return true;
  }

  return {
    handleRequest,
    withFunctionLock,
    stats: () => pool.stats(),
    async shutdown() {
      jobStore.dispose();
      await pool.shutdown();
      await cleanupTmpFiles(baseDir);
    },
    pool,
    jobStore,
  };
}
