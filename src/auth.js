/**
 * @file src/auth.js
 * @description Constant-time admin key verification, safe identifier normalization,
 * sliding-window IP rate limiting, and SMS-OTP-style progressive auth failure lockout.
 */

import crypto from 'node:crypto';

export function timingSafeSecretEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function extractAdminKey(req) {
  const headerKey = req.headers['x-pi-admin-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) {
    return headerKey.trim();
  }
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

export function isAuthorizedAdmin(req, configuredAdminKey) {
  if (!configuredAdminKey) return false;
  const provided = extractAdminKey(req);
  return timingSafeSecretEqual(provided, configuredAdminKey);
}

export function getClientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
    .split(',')[0]
    .trim();
}

/**
 * SMS-OTP-style progressive IP lockout guard for failed Admin auth attempts:
 * - Attempts 1..maxFreeAttempts (default 3): allowed (returns 401 with remaining count).
 * - Failure 4: locked 60s (429 + Retry-After).
 * - Failure 5: locked 300s (5 min).
 * - Failure 6+: locked 900s (15 min).
 * - Successful authentication immediately resets the IP's failure state.
 */
export function createAuthFailureGuard({
  maxFreeAttempts = 3,
  lockoutScheduleSec = [60, 300, 900],
  resetWindowMs = 30 * 60_000,
} = {}) {
  /** @type {Map<string, { failures: number, lockedUntil: number, lastFailureAt: number }>} */
  const records = new Map();

  function pruneIfNeeded(now) {
    if (records.size <= 2000) return;
    for (const [ip, rec] of records.entries()) {
      if (now - rec.lastFailureAt > resetWindowMs && now >= rec.lockedUntil) {
        records.delete(ip);
      }
    }
  }

  return {
    checkLocked(ip, now = Date.now()) {
      const rec = records.get(ip);
      if (!rec) return { locked: false, retryAfterSec: 0, failures: 0 };
      if (now < rec.lockedUntil) {
        return {
          locked: true,
          retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000)),
          failures: rec.failures,
        };
      }
      if (now - rec.lastFailureAt > resetWindowMs) {
        records.delete(ip);
        return { locked: false, retryAfterSec: 0, failures: 0 };
      }
      return { locked: false, retryAfterSec: 0, failures: rec.failures };
    },

    recordFailure(ip, now = Date.now()) {
      pruneIfNeeded(now);
      let rec = records.get(ip);
      if (!rec || now - rec.lastFailureAt > resetWindowMs) {
        rec = { failures: 0, lockedUntil: 0, lastFailureAt: now };
        records.set(ip, rec);
      }
      rec.failures += 1;
      rec.lastFailureAt = now;
      if (rec.failures > maxFreeAttempts) {
        const tierIdx = Math.min(rec.failures - maxFreeAttempts - 1, lockoutScheduleSec.length - 1);
        const lockSec = lockoutScheduleSec[tierIdx] || 60;
        rec.lockedUntil = now + lockSec * 1000;
        return { locked: true, retryAfterSec: lockSec, failures: rec.failures, remainingAttempts: 0 };
      }
      return {
        locked: false,
        retryAfterSec: 0,
        failures: rec.failures,
        remainingAttempts: Math.max(0, maxFreeAttempts - rec.failures),
      };
    },

    recordSuccess(ip) {
      records.delete(ip);
    },
  };
}

export function sanitizeIdentifier(raw, allowSlash = false) {
  if (typeof raw !== 'string') return null;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const trimmed = decoded.trim();
  if (!trimmed || trimmed.length > 120) return null;
  const segments = allowSlash ? trimmed.split('/').filter(Boolean) : [trimmed];
  if (segments.length === 0) return null;
  for (const seg of segments) {
    if (seg === '.' || seg === '..') return null;
    if (!/^[a-zA-Z0-9._\-\u4e00-\u9fa5]+$/.test(seg)) return null;
  }
  return segments.join('/');
}

export function createRateLimiter(maxPerMinute) {
  const buckets = new Map();
  const windowMs = 60_000;

  return function checkLimit(key) {
    const now = Date.now();
    let hits = buckets.get(key);
    if (!hits) {
      hits = [];
      buckets.set(key, hits);
    }
    while (hits.length > 0 && now - hits[0] >= windowMs) {
      hits.shift();
    }
    if (hits.length >= maxPerMinute) {
      return { allowed: false, remaining: 0, retryAfterSec: Math.ceil((windowMs - (now - hits[0])) / 1000) };
    }
    hits.push(now);
    if (buckets.size > 2000) {
      for (const [k, arr] of buckets.entries()) {
        if (arr.length === 0 || now - arr[arr.length - 1] >= windowMs) {
          buckets.delete(k);
        }
      }
    }
    return { allowed: true, remaining: maxPerMinute - hits.length, retryAfterSec: 0 };
  };
}
