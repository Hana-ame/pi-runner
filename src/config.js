/**
 * @file src/config.js
 * @description Runtime configuration loader for pi-runner (zero external dependencies).
 *
 * Unified `PI_*` environment variables & fail-closed startup invariants:
 * - All configuration uses the `PI_*` prefix (legacy `ELYFN_*`, `AGENT_API_KEY`, `ATLAS_BASE_URL`,
 *   `BIND_ADDR`, `OPENAI_API_KEY`, etc. are completely deprecated).
 * - In default mode (`PI_NO_AUTH` false):
 *   - `PI_ADMIN_KEY` is MANDATORY (non-empty, non-placeholder, length >= 16).
 *   - `PI_FN_ADMIN_KEY` (when set) must also be non-placeholder and >= 16 chars; it NEVER falls back
 *     to `PI_ADMIN_KEY`.
 *   - `PI_FN_EXEC_KEY` unset denies `/fn/*` execution by default (fail-closed).
 * - In explicit no-auth mode (`PI_NO_AUTH=true|1`, CI/self-test only):
 *   - Skips key startup checks and bypasses `/pi/admin/*` and `/fn/*` auth gates.
 *   - NEVER disables `PI_OWN_SECRET_KEYS` / foreign-prefix isolation, `bwrap`, `PI_ALLOWED_WORKDIR_ROOTS`, or JSONL/SSE limits.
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

function parseBool(raw) {
  return raw === 'true' || raw === '1';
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
  const dataDir = path.resolve(env.PI_DATA_DIR || './data/pi-runner');
  const workspacesDir = path.resolve(env.PI_WORKSPACES_DIR || path.join(dataDir, 'workspaces'));
  const sandboxModeRaw = String(env.PI_SANDBOX_MODE || 'auto').trim().toLowerCase();
  const sandboxMode = ['auto', 'bwrap', 'direct'].includes(sandboxModeRaw) ? sandboxModeRaw : 'auto';

  const atlasMcpArgsRaw = String(env.PI_MCP_ARGS || '/app/atlas/dist-server/mcp-server.mjs').trim();
  const atlasMcpArgs = atlasMcpArgsRaw ? atlasMcpArgsRaw.split(/\s+/).filter(Boolean) : [];

  const noAuth = parseBool(env.PI_NO_AUTH);
  const useHostSessions = parseBool(env.PI_USE_HOST_SESSIONS);
  const publicEnabled = parseBool(env.PI_PUBLIC_ENABLED);
  const trustXRealIp = parseBool(env.PI_TRUST_X_REAL_IP);
  const sandboxUnshareNet = parseBool(env.PI_SANDBOX_UNSHARE_NET);

  const piCodingAgentDir = path.resolve(
    env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent')
  );

  const bindParsed = parseBindAddr(env.PI_BIND_ADDR);
  const host = bindParsed?.host || String(env.PI_RUNNER_HOST || '0.0.0.0').trim();
  const port = parsePositiveInt(bindParsed?.port || env.PI_RUNNER_PORT, 4000, 1, 65535);

  const rawAllowedRoots = String(env.PI_ALLOWED_WORKDIR_ROOTS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((p) => path.resolve(p));
  const allowedWorkdirRoots = rawAllowedRoots.length > 0 ? rawAllowedRoots : [workspacesDir];

  return {
    host,
    port,
    dataDir,
    sessionsDir: useHostSessions ? path.join(piCodingAgentDir, 'sessions') : path.join(dataDir, 'sessions'),
    piCodingAgentDir,
    useHostSessions,
    publicEnabled,
    noAuth,
    workspacesDir,
    allowedWorkdirRoots,
    // Strictly separated: PI_ADMIN_KEY never falls back to any other key
    adminKey: String(env.PI_ADMIN_KEY || '').trim(),
    atlasBaseUrl: String(env.PI_ATLAS_BASE_URL || 'http://127.0.0.1:8787').trim().replace(/\/+$/, ''),
    atlasAgentApiKey: String(env.PI_ATLAS_AGENT_API_KEY || '').trim(),
    atlasMcpCmd: String(env.PI_MCP_CMD || 'node').trim(),
    atlasMcpArgs,
    elyfnInstallPath: String(env.PI_FN_INSTALL_PI_PATH || '/fn/setup/install-pi?async=1').trim(),
    // Built-in JS/TS function engine (strictly PI_FN_* prefix, zero ELYFN_* fallback)
    fnBaseDir: path.resolve(env.PI_FN_BASE_DIR || path.join(dataDir, 'functions')),
    fnExecMode: (() => {
      const m = String(env.PI_FN_EXEC_MODE ?? '').trim().toLowerCase();
      if (!m) return 'fork';
      if (m === 'fork' || m === 'bwrap') return m;
      throw new Error(`Invalid PI_FN_EXEC_MODE="${env.PI_FN_EXEC_MODE}": expected "fork" or "bwrap"`);
    })(),
    // Independent function-management admin key (NEVER falls back to PI_ADMIN_KEY)
    fnAdminKey: String(env.PI_FN_ADMIN_KEY || '').trim(),
    // Scoped trigger key passed to function workers (allows existing-session prompt/observe only)
    fnTriggerKey: String(env.PI_FN_TRIGGER_KEY || '').trim(),
    fnExecKey: String(env.PI_FN_EXEC_KEY || '').trim(),
    fnAtlasUrl: String(env.PI_FN_ATLAS_URL || '').trim(),
    fnGitgwUrl: String(env.PI_FN_GITGW_URL || '').trim(),
    fnSelfUrl: String(env.PI_FN_SELF_URL || '').trim(),
    fnMinWorkers: parseNonNegativeInt(env.PI_FN_MIN_WORKERS, 1, 16),
    fnMaxConcurrency: parsePositiveInt(env.PI_FN_MAX_CONCURRENCY, 8, 1, 64),
    fnMaxAsyncConcurrency: parsePositiveInt(env.PI_FN_MAX_ASYNC_CONCURRENCY, 4, 1, 64),
    fnMaxTestConcurrency: parsePositiveInt(env.PI_FN_MAX_TEST_CONCURRENCY, 2, 1, 16),
    fnMaxWorkerMemMb: parsePositiveInt(env.PI_FN_MAX_WORKER_MEM_MB, 64, 16, 2048),
    fnTimeoutMs: parsePositiveInt(env.PI_FN_TIMEOUT_MS, 5000, 500, 300000),
    fnAsyncTimeoutMs: parsePositiveInt(env.PI_FN_ASYNC_TIMEOUT_MS, 300000, 1000, 3600000),
    fnQueueTimeoutMs: parsePositiveInt(env.PI_FN_QUEUE_TIMEOUT_MS, 15000, 500, 300000),
    fnJobTtlMs: parsePositiveInt(env.PI_FN_JOB_TTL_MS, 1800000, 10000, 86400000),
    fnMaxJobs: parsePositiveInt(env.PI_FN_MAX_JOBS, 200, 10, 5000),
    fnMaxFileBytes: parsePositiveInt(env.PI_FN_MAX_FILE_SIZE, 2 * 1024 * 1024, 1024, 20 * 1024 * 1024),
    fnWorkerEnvAllow: String(env.PI_FN_WORKER_ENV_ALLOW || env.PI_WORKER_ENV_ALLOW || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    // Unified PI_LLM_* keys (mapped to standard CLI env vars only when spawning controlled Agent CLIs)
    llmKeys: {
      openai: String(env.PI_LLM_OPENAI_API_KEY || '').trim(),
      anthropic: String(env.PI_LLM_ANTHROPIC_API_KEY || '').trim(),
      deepseek: String(env.PI_LLM_DEEPSEEK_API_KEY || '').trim(),
      gemini: String(env.PI_LLM_GEMINI_API_KEY || '').trim(),
      openrouter: String(env.PI_LLM_OPENROUTER_API_KEY || '').trim(),
    },
    defaultBackend: ['pi', 'claude', 'codex', 'agy', 'codebuddy', 'qoder', 'zcode', 'dsh', 'muse', 'opencode', 'cursor', 'kiro', 'remote-runner'].includes(
      String(env.PI_DEFAULT_BACKEND || 'pi').trim().toLowerCase()
    )
      ? String(env.PI_DEFAULT_BACKEND || 'pi').trim().toLowerCase()
      : 'pi',
    piPath: String(env.PI_BIN_PATH || 'pi').trim(),
    agyPath: String(env.AGY_PATH || 'agy').trim(),
    agyProtocol: String(env.AGY_PROTOCOL || 'stream-json').trim().toLowerCase(),
    agyModel: String(env.AGY_MODEL || '').trim(),
    agyEffort: String(env.AGY_EFFORT || '').trim(),
    agyAgent: String(env.AGY_AGENT || '').trim(),
    agyMode: String(env.AGY_MODE || '').trim(),
    agyDangerouslySkipPermissions: parseBool(env.AGY_DANGEROUSLY_SKIP_PERMISSIONS),
    agyPrintTimeout: String(env.AGY_PRINT_TIMEOUT || '10m').trim(),
    // CodeBuddy Code CLI
    codebuddyPath: String(env.CODEBUDDY_PATH || 'codebuddy').trim(),
    codebuddyProtocol: String(env.CODEBUDDY_PROTOCOL || 'stream-json').trim().toLowerCase(),
    codebuddyModel: String(env.CODEBUDDY_MODEL || '').trim(),
    codebuddyAgent: String(env.CODEBUDDY_AGENT || '').trim(),
    codebuddyPermissionMode: String(env.CODEBUDDY_PERMISSION_MODE || 'auto').trim(),
    codebuddyDangerouslySkipPermissions: parseBool(env.CODEBUDDY_DANGEROUSLY_SKIP_PERMISSIONS),
    // Qoder CLI
    qoderPath: String(env.QODER_PATH || 'qoder').trim(),
    qoderProtocol: String(env.QODER_PROTOCOL || 'stream-json').trim().toLowerCase(),
    qoderModel: String(env.QODER_MODEL || '').trim(),
    qoderPermissionMode: String(env.QODER_PERMISSION_MODE || 'accept_edits').trim(),
    qoderYolo: parseBool(env.QODER_YOLO),
    // ZCode CLI (Z.ai)
    zcodePath: String(env.ZCODE_PATH || 'zcode').trim(),
    zcodeProtocol: String(env.ZCODE_PROTOCOL || 'app-server').trim().toLowerCase() === 'acp' ? 'acp' : 'app-server',
    zcodeProvider: String(env.ZCODE_PROVIDER || '').trim(),
    zcodeModel: String(env.ZCODE_MODEL || '').trim(),
    zcodeAutoApprove: parseBool(env.ZCODE_AUTO_APPROVE),
    // DeepSeek Harness (dsh)
    dshPath: String(env.DSH_PATH || 'dsh').trim(),
    dshProtocol: String(env.DSH_PROTOCOL || 'acp').trim().toLowerCase(),
    dshModel: String(env.DSH_MODEL || '').trim(),
    dshAutoApprove: parseBool(env.DSH_AUTO_APPROVE),
    // Managed dsh plugin bridge (strict PI_DSH_* prefix, disabled by default)
    dshBridgeEnabled: parseBool(env.PI_DSH_BRIDGE_ENABLED),
    dshBin: String(env.PI_DSH_BIN || env.DSH_PATH || 'dsh').trim(),
    dshHome: path.resolve(env.PI_DSH_HOME || path.join(dataDir, 'dsh')),
    dshWebPort: parsePositiveInt(env.PI_DSH_WEB_PORT, 13080, 1024, 65535),
    // Claude Code CLI
    claudePath: String(env.CLAUDE_PATH || 'claude').trim(),
    claudeProtocol: String(env.CLAUDE_PROTOCOL || 'stream-json').trim().toLowerCase(),
    claudeModel: String(env.CLAUDE_MODEL || '').trim(),
    claudePermissionMode: String(env.CLAUDE_PERMISSION_MODE || 'acceptEdits').trim(),
    claudeDangerouslySkipPermissions: parseBool(env.CLAUDE_DANGEROUSLY_SKIP_PERMISSIONS),
    // OpenAI Codex CLI
    codexPath: String(env.CODEX_PATH || 'codex').trim(),
    codexProtocol: String(env.CODEX_PROTOCOL || 'app-server').trim().toLowerCase(),
    codexModel: String(env.CODEX_MODEL || '').trim(),
    codexAutoApprove: parseBool(env.CODEX_AUTO_APPROVE),
    // Meta Muse Code CLI
    musePath: String(env.MUSE_PATH || 'muse').trim(),
    museProtocol: String(env.MUSE_PROTOCOL || 'headless').trim().toLowerCase(),
    museModel: String(env.MUSE_MODEL || '').trim(),
    museAutoApprove: parseBool(env.MUSE_AUTO_APPROVE),
    // OpenCode CLI
    opencodePath: String(env.OPENCODE_PATH || 'opencode').trim(),
    opencodeProtocol: String(env.OPENCODE_PROTOCOL || 'acp').trim().toLowerCase(),
    opencodeModel: String(env.OPENCODE_MODEL || '').trim(),
    opencodeAutoApprove: parseBool(env.OPENCODE_AUTO_APPROVE),
    // Cursor CLI
    cursorPath: String(env.CURSOR_PATH || 'agent').trim(),
    cursorProtocol: String(env.CURSOR_PROTOCOL || 'acp').trim().toLowerCase(),
    cursorModel: String(env.CURSOR_MODEL || '').trim(),
    cursorAutoApprove: parseBool(env.CURSOR_AUTO_APPROVE),
    // AWS Kiro CLI
    kiroPath: String(env.KIRO_PATH || 'kiro-cli').trim(),
    kiroProtocol: String(env.KIRO_PROTOCOL || 'acp').trim().toLowerCase(),
    kiroModel: String(env.KIRO_MODEL || '').trim(),
    kiroAutoApprove: parseBool(env.KIRO_AUTO_APPROVE),
    // Federated Remote pi-runner backend
    remoteRunnerUrl: String(env.REMOTE_RUNNER_URL || '').trim().replace(/\/+$/, ''),
    remoteRunnerAdminKey: String(env.REMOTE_RUNNER_ADMIN_KEY || '').trim(),
    remoteRunnerProtocol: String(env.REMOTE_RUNNER_PROTOCOL || 'remote-http').trim().toLowerCase(),
    remoteRunnerTargetBackend: String(env.REMOTE_RUNNER_TARGET_BACKEND || '').trim().toLowerCase(),
    remoteRunnerTargetProtocol: String(env.REMOTE_RUNNER_TARGET_PROTOCOL || '').trim().toLowerCase(),
    remoteRunnerTimeoutMs: parsePositiveInt(env.REMOTE_RUNNER_TIMEOUT_MS, 30000, 1000, 600000),
    remotePeers: (() => {
      const raw = String(env.PI_REMOTE_PEERS_JSON || '').trim();
      if (!raw) return {};
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
        const out = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (!v || typeof v !== 'object') continue;
          const id = String(k).trim();
          const url = String(v.url || '').trim().replace(/\/+$/, '');
          if (!id || !url) continue;
          out[id] = {
            url,
            adminKey: String(v.adminKey || '').trim(),
            targetBackend: String(v.targetBackend || '').trim().toLowerCase(),
            targetProtocol: String(v.targetProtocol || '').trim().toLowerCase(),
          };
        }
        return out;
      } catch {
        return {};
      }
    })(),
    bwrapPath: String(env.PI_BWRAP_PATH || 'bwrap').trim(),
    sandboxMode,
    sandboxUnshareNet,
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
    // the real client IP from X-Forwarded-For (and X-Real-IP ONLY when PI_TRUST_X_REAL_IP=true)
    // ONLY when the direct socket peer is loopback or listed in PI_TRUSTED_PROXIES.
    trustProxyHops: parseNonNegativeInt(env.PI_TRUST_PROXY_HOPS, 0, 10),
    trustedProxies: String(env.PI_TRUSTED_PROXIES || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    trustXRealIp,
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
