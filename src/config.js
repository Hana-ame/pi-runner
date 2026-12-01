/**
 * @file src/config.js
 * @description Runtime configuration loader for pi-runner (zero external dependencies).
 *
 * Key separation & fail-closed startup invariants:
 * - `PI_ADMIN_KEY` is MANDATORY (non-empty, non-placeholder, length >= 16) to start pi-runner.
 * - `PI_PUBLIC_ENABLED` defaults to `false` (unauthenticated guest runs disabled by default).
 * - `ATLAS_AGENT_API_KEY` (or `AGENT_API_KEY`) is strictly scoped to reading Atlas blueprints
 *   and injecting into manual Atlas MCP sessions. It NEVER grants `PI_ADMIN_KEY` privileges.
 */

import os from 'node:os';
import path from 'node:path';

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
 * Validates that `PI_ADMIN_KEY` is non-empty, not a placeholder (e.g. `change-me-*`),
 * and at least 16 characters long.
 * @param {unknown} rawKey
 * @returns {{ ok: boolean, error?: string }}
 */
export function validateAdminKey(rawKey) {
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!key) {
    return {
      ok: false,
      error: 'PI_ADMIN_KEY is required and must be non-empty (fail-closed startup).',
    };
  }
  for (const re of PLACEHOLDER_KEY_PATTERNS) {
    if (re.test(key)) {
      return {
        ok: false,
        error: `PI_ADMIN_KEY must not use a placeholder value (matched ${re}); generate a strong secret (>= ${MIN_ADMIN_KEY_LENGTH} chars).`,
      };
    }
  }
  if (key.length < MIN_ADMIN_KEY_LENGTH) {
    return {
      ok: false,
      error: `PI_ADMIN_KEY must be at least ${MIN_ADMIN_KEY_LENGTH} characters long (got ${key.length}).`,
    };
  }
  return { ok: true };
}

function parsePositiveInt(raw, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function parseNonNegativeInt(raw, fallback, max = Number.MAX_SAFE_INTEGER) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(max, Math.floor(n));
}

function parseBindAddr(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('[')) {
    const m = s.match(/^\[([^\]]+)\]:(\d+)$/);
    if (m) return { host: m[1], port: Number(m[2]) };
    return null;
  }
  const idx = s.lastIndexOf(':');
  if (idx > 0 && idx < s.length - 1) {
    const host = s.slice(0, idx).trim();
    const port = Number(s.slice(idx + 1).trim());
    if (host && Number.isFinite(port) && port >= 1 && port <= 65535) {
      return { host, port: Math.floor(port) };
    }
  }
  return null;
}

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.PI_RUNNER_DATA_DIR || './data/pi-runner');
  const sandboxModeRaw = String(env.PI_SANDBOX_MODE || 'auto').trim().toLowerCase();
  const sandboxMode = ['auto', 'bwrap', 'direct'].includes(sandboxModeRaw) ? sandboxModeRaw : 'auto';

  const atlasMcpArgsRaw = String(env.ATLAS_MCP_ARGS || '/app/atlas/dist-server/mcp-server.mjs').trim();
  const atlasMcpArgs = atlasMcpArgsRaw ? atlasMcpArgsRaw.split(/\s+/).filter(Boolean) : [];

  const useHostSessions =
    env.PI_USE_HOST_SESSIONS === 'true' || env.PI_USE_HOST_SESSIONS === '1';
  const publicEnabled =
    env.PI_PUBLIC_ENABLED === 'true' || env.PI_PUBLIC_ENABLED === '1';
  const piCodingAgentDir = path.resolve(
    env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent')
  );

  return {
    host: (parseBindAddr(env.PI_RUNNER_ADDR || env.BIND_ADDR)?.host || String(env.PI_RUNNER_HOST || env.HOST || '127.0.0.1').trim()),
    port: parsePositiveInt(parseBindAddr(env.PI_RUNNER_ADDR || env.BIND_ADDR)?.port || env.PI_RUNNER_PORT || env.PORT, 4000, 1, 65535),
    dataDir,
    sessionsDir: useHostSessions ? path.join(piCodingAgentDir, 'sessions') : path.join(dataDir, 'sessions'),
    piCodingAgentDir,
    useHostSessions,
    publicEnabled,
    workspacesDir: path.join(dataDir, 'workspaces'),
    // Strictly separated: PI_ADMIN_KEY never falls back to AGENT_API_KEY
    adminKey: String(env.PI_ADMIN_KEY || '').trim(),
    atlasBaseUrl: String(env.ATLAS_BASE_URL || 'http://127.0.0.1:8787').trim().replace(/\/+$/, ''),
    atlasAgentApiKey: String(env.ATLAS_AGENT_API_KEY || env.AGENT_API_KEY || '').trim(),
    atlasMcpCmd: String(env.ATLAS_MCP_CMD || 'node').trim(),
    atlasMcpArgs,
    elyfnInstallPath: String(env.PI_FN_INSTALL_PI_PATH || env.ELYFN_INSTALL_PI_PATH || '/fn/setup/install-pi?async=1').trim(),
    // Built-in JS/TS function engine (migrated from elyfn, backed by reusable child-process worker pools)
    // Prefer PI_FN_* and fall back to legacy ELYFN_* env vars.
    fnBaseDir: path.resolve(env.PI_FN_BASE_DIR || env.ELYFN_BASE_DIR || path.join(dataDir, 'functions')),
    // Independent function-management admin key (falls back to PI_ADMIN_KEY only when unset)
    fnAdminKey: String(env.PI_FN_ADMIN_KEY || env.ELYFN_ADMIN_KEY || env.PI_ADMIN_KEY || '').trim(),
    // Scoped trigger key passed to function workers (allows session prompt/status only, never /exec or /files)
    fnTriggerKey: String(env.PI_FN_PI_ADMIN_KEY || '').trim(),
    fnExecKey: String(env.PI_FN_EXEC_KEY || env.ELYFN_EXEC_KEY || '').trim(),
    fnMinWorkers: parseNonNegativeInt(env.PI_FN_MIN_WORKERS, 1, 16),
    fnMaxConcurrency: parsePositiveInt(env.PI_FN_MAX_CONCURRENCY || env.ELYFN_MAX_CONCURRENCY, 8, 1, 64),
    fnMaxAsyncConcurrency: parsePositiveInt(env.PI_FN_MAX_ASYNC_CONCURRENCY || env.ELYFN_MAX_ASYNC_CONCURRENCY, 4, 1, 64),
    fnMaxTestConcurrency: parsePositiveInt(env.PI_FN_MAX_TEST_CONCURRENCY || env.ELYFN_MAX_TEST_CONCURRENCY, 2, 1, 16),
    fnMaxWorkerMemMb: parsePositiveInt(env.PI_FN_MAX_WORKER_MEM_MB || env.ELYFN_MAX_WORKER_MEM_MB, 64, 16, 2048),
    fnTimeoutMs: parsePositiveInt(env.PI_FN_TIMEOUT_MS || env.ELYFN_TIMEOUT_MS, 5000, 500, 300000),
    fnAsyncTimeoutMs: parsePositiveInt(env.PI_FN_ASYNC_TIMEOUT_MS || env.ELYFN_ASYNC_TIMEOUT_MS, 300000, 1000, 3600000),
    fnQueueTimeoutMs: parsePositiveInt(env.PI_FN_QUEUE_TIMEOUT_MS || env.ELYFN_QUEUE_TIMEOUT_MS, 15000, 500, 300000),
    fnJobTtlMs: parsePositiveInt(env.PI_FN_JOB_TTL_MS || env.ELYFN_JOB_TTL_MS, 1800000, 10000, 86400000),
    fnMaxJobs: parsePositiveInt(env.PI_FN_MAX_JOBS || env.ELYFN_MAX_JOBS, 200, 10, 5000),
    fnMaxFileBytes: parsePositiveInt(env.PI_FN_MAX_FILE_SIZE || env.ELYFN_MAX_FILE_SIZE, 2 * 1024 * 1024, 1024, 20 * 1024 * 1024),
    fnWorkerEnvAllow: String(env.PI_FN_WORKER_ENV_ALLOW || env.ELYFN_WORKER_ENV_ALLOW || env.PI_WORKER_ENV_ALLOW || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    defaultBackend: ['pi', 'claude', 'codex', 'agy', 'codebuddy', 'qoder', 'zcode', 'dsh', 'muse', 'opencode', 'cursor', 'kiro'].includes(
      String(env.PI_DEFAULT_BACKEND || 'pi').trim().toLowerCase()
    )
      ? String(env.PI_DEFAULT_BACKEND || 'pi').trim().toLowerCase()
      : 'pi',
    piPath: String(env.PI_PATH || 'pi').trim(),
    agyPath: String(env.AGY_PATH || 'agy').trim(),
    agyProtocol: String(env.AGY_PROTOCOL || 'stream-json').trim().toLowerCase(),
    agyModel: String(env.AGY_MODEL || '').trim(),
    agyEffort: String(env.AGY_EFFORT || '').trim(),
    agyAgent: String(env.AGY_AGENT || '').trim(),
    agyMode: String(env.AGY_MODE || '').trim(),
    agyDangerouslySkipPermissions:
      env.AGY_DANGEROUSLY_SKIP_PERMISSIONS === 'true' || env.AGY_DANGEROUSLY_SKIP_PERMISSIONS === '1',
    agyPrintTimeout: String(env.AGY_PRINT_TIMEOUT || '10m').trim(),
    // CodeBuddy Code CLI
    codebuddyPath: String(env.CODEBUDDY_PATH || 'codebuddy').trim(),
    codebuddyProtocol: String(env.CODEBUDDY_PROTOCOL || 'stream-json').trim().toLowerCase(),
    codebuddyModel: String(env.CODEBUDDY_MODEL || '').trim(),
    codebuddyAgent: String(env.CODEBUDDY_AGENT || '').trim(),
    codebuddyPermissionMode: String(env.CODEBUDDY_PERMISSION_MODE || 'auto').trim(),
    codebuddyDangerouslySkipPermissions:
      env.CODEBUDDY_DANGEROUSLY_SKIP_PERMISSIONS === 'true' || env.CODEBUDDY_DANGEROUSLY_SKIP_PERMISSIONS === '1',
    // Qoder CLI
    qoderPath: String(env.QODER_PATH || 'qoder').trim(),
    qoderProtocol: String(env.QODER_PROTOCOL || 'stream-json').trim().toLowerCase(),
    qoderModel: String(env.QODER_MODEL || '').trim(),
    qoderPermissionMode: String(env.QODER_PERMISSION_MODE || 'accept_edits').trim(),
    qoderYolo: env.QODER_YOLO === 'true' || env.QODER_YOLO === '1',
    // ZCode CLI (Z.ai)
    zcodePath: String(env.ZCODE_PATH || 'zcode').trim(),
    zcodeProtocol: String(env.ZCODE_PROTOCOL || 'app-server').trim().toLowerCase() === 'acp' ? 'acp' : 'app-server',
    zcodeProvider: String(env.ZCODE_PROVIDER || '').trim(),
    zcodeModel: String(env.ZCODE_MODEL || '').trim(),
    zcodeAutoApprove: env.ZCODE_AUTO_APPROVE === 'true' || env.ZCODE_AUTO_APPROVE === '1',
    // DeepSeek Harness (dsh)
    dshPath: String(env.DSH_PATH || 'dsh').trim(),
    dshProtocol: String(env.DSH_PROTOCOL || 'acp').trim().toLowerCase(),
    dshModel: String(env.DSH_MODEL || '').trim(),
    dshAutoApprove: env.DSH_AUTO_APPROVE === 'true' || env.DSH_AUTO_APPROVE === '1',
    // Claude Code CLI
    claudePath: String(env.CLAUDE_PATH || 'claude').trim(),
    claudeProtocol: String(env.CLAUDE_PROTOCOL || 'stream-json').trim().toLowerCase(),
    claudeModel: String(env.CLAUDE_MODEL || '').trim(),
    claudePermissionMode: String(env.CLAUDE_PERMISSION_MODE || 'acceptEdits').trim(),
    claudeDangerouslySkipPermissions:
      env.CLAUDE_DANGEROUSLY_SKIP_PERMISSIONS === 'true' || env.CLAUDE_DANGEROUSLY_SKIP_PERMISSIONS === '1',
    // OpenAI Codex CLI
    codexPath: String(env.CODEX_PATH || 'codex').trim(),
    codexProtocol: String(env.CODEX_PROTOCOL || 'app-server').trim().toLowerCase(),
    codexModel: String(env.CODEX_MODEL || '').trim(),
    codexAutoApprove: env.CODEX_AUTO_APPROVE === 'true' || env.CODEX_AUTO_APPROVE === '1',
    // Meta Muse Code CLI
    musePath: String(env.MUSE_PATH || 'muse').trim(),
    museProtocol: String(env.MUSE_PROTOCOL || 'headless').trim().toLowerCase(),
    museModel: String(env.MUSE_MODEL || '').trim(),
    museAutoApprove: env.MUSE_AUTO_APPROVE === 'true' || env.MUSE_AUTO_APPROVE === '1',
    // OpenCode CLI
    opencodePath: String(env.OPENCODE_PATH || 'opencode').trim(),
    opencodeProtocol: String(env.OPENCODE_PROTOCOL || 'acp').trim().toLowerCase(),
    opencodeModel: String(env.OPENCODE_MODEL || '').trim(),
    opencodeAutoApprove: env.OPENCODE_AUTO_APPROVE === 'true' || env.OPENCODE_AUTO_APPROVE === '1',
    // Cursor CLI
    cursorPath: String(env.CURSOR_PATH || 'agent').trim(),
    cursorProtocol: String(env.CURSOR_PROTOCOL || 'acp').trim().toLowerCase(),
    cursorModel: String(env.CURSOR_MODEL || '').trim(),
    cursorAutoApprove: env.CURSOR_AUTO_APPROVE === 'true' || env.CURSOR_AUTO_APPROVE === '1',
    // AWS Kiro CLI
    kiroPath: String(env.KIRO_PATH || 'kiro-cli').trim(),
    kiroProtocol: String(env.KIRO_PROTOCOL || 'acp').trim().toLowerCase(),
    kiroModel: String(env.KIRO_MODEL || '').trim(),
    kiroAutoApprove: env.KIRO_AUTO_APPROVE === 'true' || env.KIRO_AUTO_APPROVE === '1',
    bwrapPath: String(env.BWRAP_PATH || 'bwrap').trim(),
    sandboxMode,
    corsOrigin: String(env.PI_RUNNER_CORS_ORIGIN ?? '').trim(),
    // Security headers inspired by agegr/pi-web
    allowedHosts: String(env.PI_ALLOWED_HOSTS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    frameAncestors: String(env.PI_FRAME_ANCESTORS || "'self'").trim(),
    monacoBaseUrl: String(env.PI_MONACO_BASE_URL || 'https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs').trim().replace(/\/+$/, ''),
    vscodeRemoteHost: String(env.PI_VSCODE_SSH_HOST || '').trim(),
    publicRateLimitPerMin: parsePositiveInt(env.PI_PUBLIC_RATE_LIMIT_PER_MIN, 15, 1, 600),
    // Number of trusted reverse proxies in front of pi-runner, used to resolve
    // the real client IP from X-Real-IP / X-Forwarded-For ONLY when the direct
    // socket peer is loopback or listed in PI_TRUSTED_PROXIES.
    trustProxyHops: parseNonNegativeInt(env.PI_TRUST_PROXY_HOPS, 0, 10),
    trustedProxies: String(env.PI_TRUSTED_PROXIES || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    publicTimeoutMs: parsePositiveInt(env.PI_PUBLIC_TIMEOUT_MS, 180_000, 5_000, 1_800_000),
    maxPublicRuns: parsePositiveInt(env.PI_MAX_PUBLIC_RUNS, 100, 5, 1000),
    maxAdminSessions: parsePositiveInt(env.PI_MAX_ADMIN_SESSIONS, 16, 1, 128),
    adminIdleMs: parsePositiveInt(env.PI_ADMIN_IDLE_MS, 1_800_000, 30_000, 86_400_000),
    maxBodyBytes: parsePositiveInt(env.PI_MAX_BODY_BYTES, 262_144, 4096, 10_485_760),
    allowEnvKeys: String(env.PI_WORKER_ENV_ALLOW || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  };
}
