/**
 * @file src/gate/config.js
 * @description Gate-only configuration & fail-closed secret validation for pi-runner.
 */

export const MIN_ADMIN_KEY_LENGTH = 16;

const PLACEHOLDER_KEY_PATTERNS = [
  /^change[-_]?me\b/i,
  /^replace[-_]?me\b/i,
  /^your[-_]?admin[-_]?key/i,
  /^placeholder/i,
  /^example[-_]?key/i,
  /^todo\b/i,
];

/**
 * Validates that a secret key env var is non-empty, not a placeholder (e.g. `change-me-*`),
 * and at least 16 characters long.
 * @param {unknown} rawKey
 * @param {string} [envName='PI_ADMIN_KEY']
 * @returns {{ ok: boolean, error?: string }}
 */
export function validateSecretKey(rawKey, envName = 'PI_ADMIN_KEY') {
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!key) {
    return {
      ok: false,
      error: `${envName} is required and must be non-empty (fail-closed startup).`,
    };
  }
  for (const re of PLACEHOLDER_KEY_PATTERNS) {
    if (re.test(key)) {
      return {
        ok: false,
        error: `${envName} must not use a placeholder value (matched ${re}); generate a strong secret (>= ${MIN_ADMIN_KEY_LENGTH} chars).`,
      };
    }
  }
  if (key.length < MIN_ADMIN_KEY_LENGTH) {
    return {
      ok: false,
      error: `${envName} must be at least ${MIN_ADMIN_KEY_LENGTH} characters long (got ${key.length}).`,
    };
  }
  return { ok: true };
}

/**
 * Validates that `PI_ADMIN_KEY` is non-empty, not a placeholder (e.g. `change-me-*`),
 * and at least 16 characters long.
 * @param {unknown} rawKey
 * @returns {{ ok: boolean, error?: string }}
 */
export function validateAdminKey(rawKey) {
  return validateSecretKey(rawKey, 'PI_ADMIN_KEY');
}


function parseBool(raw, fallback = false) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

function parseNonNegativeInt(raw, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(max, Math.floor(n));
}

export function loadPiGateConfig(env = process.env) {
  const noAuth = parseBool(env.PI_NO_AUTH);
  return {
    noAuth,
    adminKey: String(env.PI_ADMIN_KEY || '').trim(),
    fnAdminKey: String(env.PI_FN_ADMIN_KEY || '').trim(),
    fnTriggerKey: String(env.PI_FN_TRIGGER_KEY || '').trim(),
    fnExecKey: String(env.PI_FN_EXEC_KEY || '').trim(),
    trustProxyHops: parseNonNegativeInt(env.PI_TRUST_PROXY_HOPS, 0, 10),
    trustXRealIp: parseBool(env.PI_TRUST_X_REAL_IP, false),
    // 后端 binPath 只能由本地配置文件改，HTTP API 默认拒绝；显式放行才允许 PUT 改路径。
    allowHttpBinPathEdit: parseBool(env.PI_ALLOW_HTTP_BINPATH_EDIT, false),
    trustCfConnectingIp: parseBool(env.PI_TRUST_CF_CONNECTING_IP, false),
    trustedProxies: String(env.PI_TRUSTED_PROXIES || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
}
