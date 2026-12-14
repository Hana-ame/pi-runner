/**
 * @file src/gate/index.js
 * @description Decoupled access-control & progressive lockout gate for pi-runner.
 *
 * Single top-level switch: `PI_NO_AUTH=true` (`config.noAuth === true`) installs a
 * Noop gate that cleanly bypasses all key checks and IP lockout guards.
 */

import {
  createAuthFailureGuard,
  extractAdminKey,
  getClientIp,
  isAuthorizedAdmin,
  timingSafeSecretEqual,
} from './auth.js';

function defaultSendJson(res, status, payload, corsOrigin = '') {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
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

/**
 * Creates a standalone gate decoupled from business routes.
 * When `config.noAuth === true`, returns a Noop gate with zero auth/lockout overhead.
 */
export function createPiGate(config, deps = {}) {
  if (config.noAuth === true) {
    return {
      enabled: false,
      noAuth: true,
      requireAdmin() {
        return true;
      },
      requireFnAdmin() {
        return true;
      },
      requireFnExec() {
        return true;
      },
      authorizeAdminRoute() {
        return { ok: true, mode: 'no_auth', isFullAdmin: true, isScopedFnTrigger: false };
      },
      checkWorkspaceExecAllowed(env = process.env) {
        if (env.PI_ALLOW_WORKSPACE_EXEC !== 'true') {
          return {
            ok: false,
            status: 403,
            error: 'Workspace command execution is disabled when PI_NO_AUTH=true unless PI_ALLOW_WORKSPACE_EXEC=true is set',
          };
        }
        return { ok: true };
      },
      shouldEnforceScopedRestrictions() {
        return false;
      },
    };
  }

  const adminGuard = deps.adminAuthGuard || createAuthFailureGuard();
  const fnAdminGuard = deps.fnAdminAuthGuard || createAuthFailureGuard();
  const fnExecGuard = deps.fnExecAuthGuard || createAuthFailureGuard();

  const resolveClientIp = (req) =>
    getClientIp(req, {
      trustProxyHops: config.trustProxyHops,
      trustedProxies: config.trustedProxies,
      trustXRealIp: config.trustXRealIp,
      trustCfConnectingIp: config.trustCfConnectingIp,
    });

  function enforceKeyGuard(
    req,
    res,
    { expectedKey, guard, missingError, invalidError, lockedError, sendJson = defaultSendJson, includeOk = false }
  ) {
    if (!expectedKey) {
      sendJson(res, 403, includeOk ? { ok: false, error: missingError } : { error: missingError }, config.corsOrigin);
      return false;
    }
    const clientIp = resolveClientIp(req);
    const lockState = guard.checkLocked(clientIp);
    if (lockState.locked) {
      res.setHeader('Retry-After', String(lockState.retryAfterSec));
      const payload = {
        error: typeof lockedError === 'function' ? lockedError(lockState.retryAfterSec) : lockedError,
        retryAfterSec: lockState.retryAfterSec,
      };
      if (includeOk) payload.ok = false;
      sendJson(res, 429, payload, config.corsOrigin);
      return false;
    }
    const provided = extractAdminKey(req);
    if (!timingSafeSecretEqual(provided, expectedKey)) {
      const failRes = guard.recordFailure(clientIp);
      if (failRes.locked) {
        res.setHeader('Retry-After', String(failRes.retryAfterSec));
        const payload = {
          error: typeof lockedError === 'function' ? lockedError(failRes.retryAfterSec) : lockedError,
          retryAfterSec: failRes.retryAfterSec,
        };
        if (includeOk) payload.ok = false;
        sendJson(res, 429, payload, config.corsOrigin);
        return false;
      }
      const payload = { error: invalidError, remainingAttempts: failRes.remainingAttempts };
      if (includeOk) payload.ok = false;
      sendJson(res, 401, payload, config.corsOrigin);
      return false;
    }
    guard.recordSuccess(clientIp);
    return true;
  }

  return {
    enabled: true,
    noAuth: false,
    requireAdmin(req, res, sendJson = defaultSendJson) {
      const clientIp = resolveClientIp(req);
      const lock = adminGuard.checkLocked(clientIp);
      if (lock.locked) {
        res.setHeader('Retry-After', String(lock.retryAfterSec));
        sendJson(res, 429, { ok: false, error: 'Too many failed auth attempts', retryAfterSec: lock.retryAfterSec }, config.corsOrigin);
        return false;
      }
      if (!isAuthorizedAdmin(req, config.adminKey)) {
        const failRes = adminGuard.recordFailure(clientIp);
        if (failRes.locked) {
          res.setHeader('Retry-After', String(failRes.retryAfterSec));
          sendJson(res, 429, { ok: false, error: 'Too many failed auth attempts', retryAfterSec: failRes.retryAfterSec }, config.corsOrigin);
          return false;
        }
        sendJson(res, 401, { ok: false, error: 'Unauthorized: valid X-Pi-Admin-Key or Bearer token required' }, config.corsOrigin);
        return false;
      }
      adminGuard.recordSuccess(clientIp);
      return true;
    },
    requireFnAdmin(req, res, sendJson = defaultSendJson) {
      return enforceKeyGuard(req, res, {
        expectedKey: config.fnAdminKey || '',
        guard: fnAdminGuard,
        missingError: 'Forbidden: PI_FN_ADMIN_KEY is not configured',
        invalidError: 'Unauthorized: invalid or missing PI_FN_ADMIN_KEY',
        lockedError: (sec) => `Too many failed admin authentication attempts; IP locked for ${sec}s`,
        sendJson,
      });
    },
    requireFnExec(req, res, sendJson = defaultSendJson) {
      return enforceKeyGuard(req, res, {
        expectedKey: config.fnExecKey || '',
        guard: fnExecGuard,
        missingError: 'Forbidden: PI_FN_EXEC_KEY is not configured',
        invalidError: 'Unauthorized: invalid execute key',
        lockedError: (sec) => `Too many failed authentication attempts; IP locked for ${sec}s`,
        sendJson,
      });
    },
    authorizeAdminRoute(req, res, { pathname, method, sendJson = defaultSendJson }) {
      if (!config.adminKey) {
        sendJson(
          res,
          403,
          { ok: false, error: 'PI_ADMIN_KEY is not configured on server (separated from PI_ATLAS_AGENT_API_KEY)' },
          config.corsOrigin
        );
        return { ok: false, isFullAdmin: false, isScopedFnTrigger: false };
      }
      const adminIp = resolveClientIp(req);
      const lockState = adminGuard.checkLocked(adminIp);
      if (lockState.locked) {
        res.setHeader('Retry-After', String(lockState.retryAfterSec));
        sendJson(
          res,
          429,
          {
            ok: false,
            error: `Too many failed admin authentication attempts; IP locked for ${lockState.retryAfterSec}s`,
            retryAfterSec: lockState.retryAfterSec,
          },
          config.corsOrigin
        );
        return { ok: false, isFullAdmin: false, isScopedFnTrigger: false };
      }
      const isFullAdmin = isAuthorizedAdmin(req, config.adminKey);
      const isScopedFnTrigger =
        !isFullAdmin &&
        Boolean(config.fnTriggerKey) &&
        isAuthorizedAdmin(req, config.fnTriggerKey);
      if (!isFullAdmin && !isScopedFnTrigger) {
        const failRes = adminGuard.recordFailure(adminIp);
        if (failRes.locked) {
          res.setHeader('Retry-After', String(failRes.retryAfterSec));
          sendJson(
            res,
            429,
            {
              ok: false,
              error: `Too many failed admin authentication attempts; IP locked for ${failRes.retryAfterSec}s`,
              retryAfterSec: failRes.retryAfterSec,
            },
            config.corsOrigin
          );
          return { ok: false, isFullAdmin: false, isScopedFnTrigger: false };
        }
        sendJson(
          res,
          401,
          {
            ok: false,
            error: 'Unauthorized: invalid or missing X-Pi-Admin-Key',
            remainingAttempts: failRes.remainingAttempts,
          },
          config.corsOrigin
        );
        return { ok: false, isFullAdmin: false, isScopedFnTrigger: false };
      }
      adminGuard.recordSuccess(adminIp);

      if (isScopedFnTrigger) {
        const allowedScoped =
          (method === 'GET' && pathname === '/pi/admin/sessions') ||
          /^\/pi\/admin\/(?:sessions\/)?.+\/[^/]+\/(prompt|steer|follow-up|state|messages|stream|trace)$/.test(pathname);
        if (!allowedScoped) {
          sendJson(
            res,
            403,
            { ok: false, error: 'Forbidden: scoped PI_FN_TRIGGER_KEY is not permitted on this admin endpoint' },
            config.corsOrigin
          );
          return { ok: false, isFullAdmin: false, isScopedFnTrigger: true };
        }
      }
      return { ok: true, mode: isFullAdmin ? 'admin' : 'fn_trigger', isFullAdmin, isScopedFnTrigger };
    },
    checkWorkspaceExecAllowed() {
      return { ok: true };
    },
    shouldEnforceScopedRestrictions(isScopedFnTrigger) {
      return Boolean(isScopedFnTrigger);
    },
  };
}
