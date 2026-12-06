/**
 * @file src/auth.js
 * @description Constant-time admin key verification, safe identifier normalization,
 * sliding-window IP rate limiting, and SMS-OTP-style progressive auth failure lockout.
 */

import crypto from 'node:crypto';
import net from 'node:net';

export function timingSafeSecretEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (provided.length === 0 || expected.length === 0) return false;
  const ha = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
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

function isLoopbackIp(ip) {
  if (!ip) return false;
  return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
}

function ipv4ToUint32(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out = (out << 8) | n;
  }
  return out >>> 0;
}

function ipMatchesCidr(ip, rule) {
  const slash = rule.indexOf('/');
  if (slash === -1) return normalizeIpCandidate(rule) === ip;
  const netStr = normalizeIpCandidate(rule.slice(0, slash));
  const prefix = Number(rule.slice(slash + 1));
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const ipNum = ipv4ToUint32(ip);
  const netNum = ipv4ToUint32(netStr);
  if (ipNum === null || netNum === null) return false;
  if (prefix === 0) return true;
  const mask = (0xffffffff << (32 - prefix)) >>> 0;
  return (ipNum & mask) === (netNum & mask);
}

function isTrustedProxyPeer(socketIp, trustedProxies = []) {
  if (!socketIp || socketIp === 'unknown') return false;
  // 环回不再隐式可信：本机进程与远端攻击者的能力相同，都必须靠白名单显式授权。
  if (Array.isArray(trustedProxies) && trustedProxies.length > 0) {
    for (const p of trustedProxies) {
      if (typeof p === 'string' && ipMatchesCidr(socketIp, p.trim())) return true;
    }
  }
  return false;
}

/**
 * 严格解析一个 IP 字面量。
 * 头里的值来自网络，可能是域名、带端口、逗号拼接的多值，只接受 net.isIP 认可的裸地址；
 * 非法值返回 null，调用方退回 socket IP，避免垃圾字符串污染限流 key。
 */
function parseIpLiteral(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > 64) return null;
  const bare = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (net.isIP(bare) === 0) return null;
  return normalizeIpCandidate(bare);
}

/**
 * Resolve the trustworthy client IP for rate limiting and progressive lockout.
 *
 * SECURITY (X-Real-IP / X-Forwarded-For spoofing):
 * Forwarding headers (`X-Real-IP`, `X-Forwarded-For`) are ONLY trusted when BOTH:
 *   1. `trustProxyHops > 0`, AND
 *   2. `req.socket.remoteAddress` is a trusted proxy peer (explicitly listed in
 *      `trustedProxies` — loopback is NOT implicitly trusted).
 * Otherwise, we always return the direct socket peer address so direct clients cannot
 * spoof `X-Real-IP` or `X-Forwarded-For` to bypass IP lockouts or rate limits.
 *
 * @param {object} req Incoming HTTP request.
 * @param {{ trustProxyHops?: number, trustedProxies?: string[] }} [opts]
 * @returns {string} Best-effort client IP, or 'unknown'.
 */
export function getClientIp(req, opts = {}) {
  const trustProxyHops = Number.isInteger(opts.trustProxyHops) && opts.trustProxyHops >= 0
    ? opts.trustProxyHops
    : 0;
  const trustedProxies = Array.isArray(opts.trustedProxies) ? opts.trustedProxies : [];
  const trustXRealIp = opts.trustXRealIp === true;

  const rawSocketIp = req?.socket?.remoteAddress;
  const socketIp = typeof rawSocketIp === 'string' && rawSocketIp.trim()
    ? normalizeIpCandidate(rawSocketIp.trim())
    : 'unknown';

  const canTrustProxyHeaders = trustProxyHops > 0 && isTrustedProxyPeer(socketIp, trustedProxies);
  if (canTrustProxyHeaders) {
    const headers = req?.headers || {};

    // 唯一权威来源：nginx 用 `$remote_addr` 覆写的单值头（Cloudflare 的标准头名）。
    // 单值头没有 XFF "第几跳" 的歧义，也不需要按 hops 数索引。
    const fromCfHeader = parseIpLiteral(headers['cf-connecting-ip']);
    if (fromCfHeader) return fromCfHeader;

    // 兼容尚未升级的 nginx：仅在 PI_TRUST_X_REAL_IP=true 时信任 X-Real-IP；
    // 默认仍然按 trustProxyHops 从右往左取 X-Forwarded-For。
    // 两条回退分支都过 parseIpLiteral：X-Real-IP 与 XFF 同样是攻击者可达的字符串，
    // 直接拿去做锁定 key 意味着 "garbage" 也能各自占一个桶 —— 轮换垃圾值就能
    // 绕开管理员口令的渐进锁定。解析失败则落回 socketIp。
    if (trustXRealIp) {
      const fromRealIp = parseIpLiteral(headers['x-real-ip']);
      if (fromRealIp) return fromRealIp;
    }

    const xff = headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const parts = xff.split(',').map((p) => p.trim()).filter(Boolean);
      if (parts.length > 0) {
        const idx = Math.max(0, parts.length - trustProxyHops);
        const hop = parseIpLiteral(parts[idx]);
        if (hop) return hop;
      }
    }
  }

  return socketIp;
}

/**
 * Normalize an IP literal for use as a rate-limit / lockout map key.
 * Strips the IPv4-mapped IPv6 prefix so `::ffff:1.2.3.4` and `1.2.3.4`
 * share one bucket (otherwise a dual-stack client doubles its free attempts).
 * Keeps anything unexpected as-is (never throws on malformed input).
 * @param {string} raw
 * @returns {string}
 */
function normalizeIpCandidate(raw) {
  if (typeof raw !== 'string') return 'unknown';
  const trimmed = raw.trim();
  if (!trimmed) return 'unknown';
  // Defensive: an IP key must not contain separators that could collide
  // with compound keys like `${ip}:${room}:${node}`.
  const safe = trimmed.replace(/[\s,;]/g, '');
  if (!safe) return 'unknown';
  return safe.startsWith('::ffff:') ? safe.slice(7) : safe;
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
  maxEntries = 10_000,
} = {}) {
  /** @type {Map<string, { failures: number, lockedUntil: number, lastFailureAt: number }>} */
  const records = new Map();

  function pruneIfNeeded(now) {
    if (records.size < maxEntries) return;
    for (const [ip, rec] of records.entries()) {
      if (now - rec.lastFailureAt > resetWindowMs && now >= rec.lockedUntil) {
        records.delete(ip);
      }
    }
    // Hard upper bound eviction (FIFO oldest entries) to prevent unbounded memory growth
    while (records.size >= maxEntries) {
      const oldestKey = records.keys().next().value;
      if (oldestKey === undefined) break;
      records.delete(oldestKey);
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
      let rec = records.get(ip);
      if (!rec) {
        pruneIfNeeded(now);
      }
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

export function createRateLimiter(maxPerMinute, { maxEntries = 10_000 } = {}) {
  const buckets = new Map();
  const windowMs = 60_000;

  return function checkLimit(key) {
    const now = Date.now();
    let hits = buckets.get(key);
    if (!hits) {
      if (buckets.size >= maxEntries) {
        for (const [k, arr] of buckets.entries()) {
          if (arr.length === 0 || now - arr[arr.length - 1] >= windowMs) {
            buckets.delete(k);
          }
        }
        while (buckets.size >= maxEntries) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey === undefined) break;
          buckets.delete(oldestKey);
        }
      }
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
    return { allowed: true, remaining: maxPerMinute - hits.length, retryAfterSec: 0 };
  };
}
