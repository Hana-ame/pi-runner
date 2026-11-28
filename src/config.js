/**
 * @file src/config.js
 * @description Runtime configuration loader for pi-runner v0.4.0 (zero external dependencies).
 *
 * Key separation invariant:
 * - `PI_ADMIN_KEY` controls high-privilege admin access to pi-runner (`/pi/admin/*`).
 * - `ATLAS_AGENT_API_KEY` (or `AGENT_API_KEY`) is strictly scoped to reading Atlas blueprints
 *   and injecting into manual Atlas MCP sessions. It NEVER grants `PI_ADMIN_KEY` privileges.
 */

import os from 'node:os';
import path from 'node:path';

function parsePositiveInt(raw, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.PI_RUNNER_DATA_DIR || './data/pi-runner');
  const sandboxModeRaw = String(env.PI_SANDBOX_MODE || 'auto').trim().toLowerCase();
  const sandboxMode = ['auto', 'bwrap', 'direct'].includes(sandboxModeRaw) ? sandboxModeRaw : 'auto';

  const atlasMcpArgsRaw = String(env.ATLAS_MCP_ARGS || '/app/atlas/dist-server/mcp-server.mjs').trim();
  const atlasMcpArgs = atlasMcpArgsRaw ? atlasMcpArgsRaw.split(/\s+/).filter(Boolean) : [];

  const useHostSessions =
    env.PI_USE_HOST_SESSIONS === 'true' || env.PI_USE_HOST_SESSIONS === '1';
  const piCodingAgentDir = path.resolve(
    env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent')
  );

  return {
    host: String(env.PI_RUNNER_HOST || '127.0.0.1').trim(),
    port: parsePositiveInt(env.PI_RUNNER_PORT || env.PORT, 4000, 1, 65535),
    dataDir,
    sessionsDir: useHostSessions ? path.join(piCodingAgentDir, 'sessions') : path.join(dataDir, 'sessions'),
    piCodingAgentDir,
    useHostSessions,
    workspacesDir: path.join(dataDir, 'workspaces'),
    // Strictly separated: PI_ADMIN_KEY never falls back to AGENT_API_KEY
    adminKey: String(env.PI_ADMIN_KEY || '').trim(),
    atlasBaseUrl: String(env.ATLAS_BASE_URL || 'http://127.0.0.1:8787').trim().replace(/\/+$/, ''),
    atlasAgentApiKey: String(env.ATLAS_AGENT_API_KEY || env.AGENT_API_KEY || '').trim(),
    atlasMcpCmd: String(env.ATLAS_MCP_CMD || 'node').trim(),
    atlasMcpArgs,
    elyfnInstallPath: String(env.ELYFN_INSTALL_PI_PATH || '/setup/install-pi?async=1').trim(),
    defaultBackend: ['pi', 'agy', 'codebuddy', 'qoder', 'zcode', 'dsh'].includes(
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
    bwrapPath: String(env.BWRAP_PATH || 'bwrap').trim(),
    sandboxMode,
    corsOrigin: String(env.PI_RUNNER_CORS_ORIGIN || '*').trim(),
    // Security headers inspired by agegr/pi-web
    allowedHosts: String(env.PI_ALLOWED_HOSTS || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    frameAncestors: String(env.PI_FRAME_ANCESTORS || "'self'").trim(),
    monacoBaseUrl: String(env.PI_MONACO_BASE_URL || 'https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs').trim().replace(/\/+$/, ''),
    vscodeRemoteHost: String(env.PI_VSCODE_SSH_HOST || '').trim(),
    publicRateLimitPerMin: parsePositiveInt(env.PI_PUBLIC_RATE_LIMIT_PER_MIN, 15, 1, 600),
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
