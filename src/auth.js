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

/** `::ffff:7f00:1` 这种十六进制写法的 IPv4-mapped 地址（Node 在某些路径上会给）。 */
const HEX_MAPPED_IPV6_RE = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i;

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

/**
 * IPv6 字面量 → 128-bit 大整数。
 *
 * 严格解析：只接受 `net.isIP()` 认可的形态；`::` 压缩与末尾内嵌 IPv4 都支持，
 * 其余（空组、超长组、`:::`）一律 null。IPv6 不能用 32 位 Number 掩码比较 ——
 * /64 以上会直接丢掉高位，所以整条路径走 BigInt。
 */
function ipv6ToBigInt(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  const pct = s.indexOf('%');
  if (pct >= 0) s = s.slice(0, pct);
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  if (net.isIP(s) !== 6) return null;
  // 末尾内嵌 IPv4（::ffff:1.2.3.4 / 64:ff9b::1.2.3.4）先折成两个 16 位组，
  // 后面统一按十六进制组展开，避免两套分支。
  const lastColon = s.lastIndexOf(':');
  if (lastColon !== -1 && s.slice(lastColon + 1).includes('.')) {
    const v4 = ipv4ToUint32(s.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  // 没有 `::` 时必须正好 8 组；有 `::` 时它至少替一组零
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = halves.length === 2
    ? [...left, ...Array(missing).fill('0'), ...right]
    : left;
  let acc = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    acc = (acc << 16n) | BigInt(parseInt(g, 16));
  }
  return acc;
}

/**
 * @returns {{family: 4, v4: number} | {family: 6, v6: bigint} | null}
 */
function parseIpAddress(raw) {
  const n = normalizeIpCandidate(raw);
  if (n === 'unknown') return null;
  const v4 = ipv4ToUint32(n);
  if (v4 !== null) return { family: 4, v4 };
  const v6 = ipv6ToBigInt(n);
  if (v6 === null) return null;
  // 任何写法的 IPv4-mapped（::ffff:127.0.0.1 / ::ffff:7f00:1 / ::FFFF:...）都折叠成
  // IPv4：同一台机器只因书写形态不同就落到不同白名单规则上，是最容易被忽略的绕过口。
  if (v6 >> 32n === 0xffffn) return { family: 4, v4: Number(v6 & 0xffffffffn) };
  return { family: 6, v6 };
}

/**
 * CIDR / 单 IP 匹配，IPv4 与 IPv6 各自按自身位宽比较（32 / 128）。
 *
 * 地址族必须一致：`0.0.0.0/0` 不匹配任何 IPv6 地址，`::/0` 也不匹配 IPv4。
 * 前缀长度按族校验，`1.2.3.4/64` 这种跨族前缀视为非法配置而不是当成 /32。
 */
function ipMatchesCidr(ip, rule) {
  const raw = String(rule || '').trim();
  if (!raw) return false;
  const target = parseIpAddress(ip);
  if (!target) return false;
  const slash = raw.indexOf('/');
  const net = parseIpAddress(slash === -1 ? raw : raw.slice(0, slash));
  if (!net || net.family !== target.family) return false;
  if (slash === -1) {
    if (target.family === 4 && net.family === 4) return target.v4 === net.v4;
    if (target.family === 6 && net.family === 6) return target.v6 === net.v6;
    return false;
  }
  const prefix = Number(raw.slice(slash + 1));
  const bits = target.family === 4 ? 32 : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) return false;
  if (prefix === 0) return true;
  if (target.family === 4 && net.family === 4) {
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    return (target.v4 & mask) === (net.v4 & mask);
  }
  if (target.family === 6 && net.family === 6) {
    const shift = BigInt(128 - prefix);
    return target.v6 >> shift === net.v6 >> shift;
  }
  return false;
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
  // IPv6 zone id（fe80::1%eth0）不参与匹配
  const pct = safe.indexOf('%');
  const bare = pct >= 0 ? safe.slice(0, pct) : safe;
  if (!bare) return 'unknown';
  // `::ffff:` 后面是十六进制而不是点分时，直接切 7 个字符只会得到 `7f00:1` 这种
  // 半截值 —— 既不是合法 IPv4 也不是合法 IPv6，白名单与限流桶会一起静默失效。
  const mapped = HEX_MAPPED_IPV6_RE.exec(bare);
  if (mapped) {
    const hi = parseInt(mapped[1], 16);
    const lo = parseInt(mapped[2], 16);
    return `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;
  }
  if (bare.startsWith('::ffff:')) {
    const rest = bare.slice(7);
    if (net.isIP(rest) === 4) return rest;
  }
  return bare;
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
