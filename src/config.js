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
    piPath: String(env.PI_PATH || 'pi').trim(),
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
