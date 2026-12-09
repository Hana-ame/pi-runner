/**
 * @file src/sandbox.js
 * @description Process launcher, host `pi` binary detector, guest tool allowlist, and manual Atlas MCP config manager.
 *
 * Security invariants:
 * - Admin mode (`mode === 'admin'`) is intentionally high-privilege (unrestricted tools/workdir by default;
 *   admins may optionally attach stop conditions, tool profiles, or runtime LLM API keys).
 * - Guest / Public Restricted mode (`mode === 'public'`) is strictly restricted:
 *   - When running under `bwrap`, tool profile is clamped to an explicit allowlist (`none` or `readonly`).
 *   - When `bwrap` is unavailable (`sandboxMode=auto` degraded to `direct`, or `direct`), guest `toolProfile`
 *     is ALWAYS forced to `'none'` (never falls back to `readonly` `read,grep,find,ls` on the host filesystem).
 *   - Always runs in an ephemeral isolated workspace with `--no-session`.
 *   - Strips pi-runner's own PI_* secrets and rejects any foreign container prefix (NGINX_/ATLAS_/S3_/GITGW_/SANDBOX_).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { IS_WINDOWS, resolveCrossPlatformSpawn } from './platform.js';

// Strictly per-container isolation: pi-runner ONLY owns PI_* secrets.
// Foreign container prefixes are dropped by rule (never maintain a mixed legacy/cross-container denylist).
export const PI_OWN_SECRET_KEYS = new Set([
  'PI_ADMIN_KEY',
  'PI_ATLAS_AGENT_API_KEY',
  'PI_FN_ADMIN_KEY',
  'PI_FN_EXEC_KEY',
  'PI_FN_TRIGGER_KEY',
]);

export const FOREIGN_CONTAINER_PREFIXES = [
  'NGINX_',
  'ATLAS_',
  'S3_',
  'GITGW_',
  'SANDBOX_',
];

export function isForeignContainerEnvKey(key) {
  const ku = String(key || '').toUpperCase();
  return FOREIGN_CONTAINER_PREFIXES.some((prefix) => ku.startsWith(prefix));
}

export const PI_LLM_ENV_MAPPING = [
  ['PI_LLM_OPENAI_API_KEY', 'OPENAI_API_KEY'],
  ['PI_LLM_ANTHROPIC_API_KEY', 'ANTHROPIC_API_KEY'],
  ['PI_LLM_DEEPSEEK_API_KEY', 'DEEPSEEK_API_KEY'],
  ['PI_LLM_GEMINI_API_KEY', 'GEMINI_API_KEY'],
  ['PI_LLM_GOOGLE_API_KEY', 'GOOGLE_API_KEY'],
  ['PI_LLM_OPENROUTER_API_KEY', 'OPENROUTER_API_KEY'],
];

const BASE_SAFE_ENV_KEYS = [
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'TEMP',
  'TMP',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMDATA',
  'OS',
  'LANG',
  'LC_ALL',
  'TERM',
  'TZ',
  'NODE_ENV',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
];

const ALLOWED_LLM_KEY_ENV_NAMES = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
]);

const cachedBwrapByPath = new Map();

export function isBwrapAvailable(bwrapPath = 'bwrap') {
  if (IS_WINDOWS) return false;
  const key = String(bwrapPath || 'bwrap');
  if (cachedBwrapByPath.has(key)) return cachedBwrapByPath.get(key);
  let available = false;
  try {
    const trueBin = fs.existsSync('/bin/true') ? '/bin/true' : '/usr/bin/true';
    const res = spawnSync(key, ['--unshare-pid', '--ro-bind', '/', '/', '--', trueBin], {
      stdio: 'ignore',
      timeout: 2000,
      env: buildHostCliChildEnv(process.env, os.tmpdir()),
    });
    available = !res.error && res.status === 0;
  } catch {
    available = false;
  }
  cachedBwrapByPath.set(key, available);
  return available;
}

/**
 * Probes whether the host `pi` CLI binary is installed and executable.
 */
export function probePiBinary(piPath = 'pi') {
  try {
    const spec = resolveCrossPlatformSpawn(piPath, ['--version']);
    const res = spawnSync(spec.cmd, spec.args, {
      encoding: 'utf8',
      timeout: 3000,
      shell: spec.shell,
      windowsHide: spec.windowsHide,
      env: buildHostCliChildEnv(process.env, os.tmpdir()),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.error && res.error.code === 'ENOENT') {
      return {
        installed: false,
        version: null,
        path: piPath,
        installHint:
          '宿主机未检测到 pi CLI（@earendil-works/pi-coding-agent）。请单独安装或通过 elyfn 一键安装函数执行安装。',
      };
    }
    const versionText = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || null;
    return {
      installed: res.status === 0,
      version: res.status === 0 ? versionText : null,
      path: piPath,
      installHint:
        res.status === 0
          ? ''
          : '宿主机 pi CLI 执行异常，请检查 PI_BIN_PATH 或重新安装 @earendil-works/pi-coding-agent。',
    };
  } catch {
    return {
      installed: false,
      version: null,
      path: piPath,
      installHint:
        '宿主机未检测到 pi CLI（@earendil-works/pi-coding-agent）。请单独安装或通过 elyfn 一键安装函数执行安装。',
    };
  }
}

/**
 * Probes whether the host `agy` (Antigravity CLI) binary is installed and executable.
 */
export function probeAgyBinary(agyPath = 'agy') {
  try {
    const spec = resolveCrossPlatformSpawn(agyPath, ['--version']);
    const res = spawnSync(spec.cmd, spec.args, {
      shell: spec.shell,
      windowsHide: spec.windowsHide,
      env: buildHostCliChildEnv(process.env, os.tmpdir()),
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.error && res.error.code === 'ENOENT') {
      return {
        installed: false,
        version: null,
        path: agyPath,
        installHint: '宿主机未检测到 agy CLI（Google Antigravity CLI）。如需使用 agy 后端，请在宿主机安装并完成登录。',
      };
    }
    const versionText = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || null;
    return {
      installed: res.status === 0,
      version: res.status === 0 ? versionText : null,
      path: agyPath,
      installHint: res.status === 0 ? '' : '宿主机 agy CLI 执行异常，请检查 AGY_PATH 或重新登录 agy。',
    };
  } catch {
    return {
      installed: false,
      version: null,
      path: agyPath,
      installHint: '宿主机未检测到 agy CLI（Google Antigravity CLI）。',
    };
  }
}

/**
 * Generic CLI binary probe supporting both native executables and `.js`/`.mjs` scripts.
 */
export function probeCliBinary(name, binPath, installHint = '') {
  try {
    const spec = resolveCrossPlatformSpawn(binPath, ['--version']);
    const res = spawnSync(spec.cmd, spec.args, {
      encoding: 'utf8',
      timeout: 3000,
      shell: spec.shell,
      windowsHide: spec.windowsHide,
      env: buildHostCliChildEnv(process.env, os.tmpdir()),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.error && res.error.code === 'ENOENT') {
      return {
        installed: false,
        version: null,
        path: binPath,
        installHint: installHint || `宿主机未检测到 ${name} CLI，请确认已安装并配置 PATH。`,
      };
    }
    const versionText = String(res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || null;
    return {
      installed: res.status === 0,
      version: res.status === 0 ? versionText : null,
      path: binPath,
      installHint: res.status === 0 ? '' : `宿主机 ${name} CLI 执行异常，请检查可执行文件路径与登录状态。`,
    };
  } catch {
    return {
      installed: false,
      version: null,
      path: binPath,
      installHint: installHint || `宿主机未检测到 ${name} CLI。`,
    };
  }
}

/**
 * Builds sanitized child env for host coding-agent CLIs (`agy`, `codebuddy`, `qoder`, `zcode`, `dsh`, etc.).
 * Strips workshop admin secrets while passing through safe provider auth env vars & host HOME.
 */
export function buildHostCliChildEnv(hostEnv, workspaceDir, extraAllowKeys = [], runtimeLlmOverride = null, inheritHostHome = true) {
  const env = buildSanitizedChildEnv(
    hostEnv,
    workspaceDir,
    [
      ...extraAllowKeys,
      'AGY_ADC_AUTH',
      'GOOGLE_CLOUD_PROJECT',
      'QODER_PERSONAL_ACCESS_TOKEN',
      'CODEBUDDY_API_KEY',
      'ZAI_API_KEY',
      'ZHIPU_API_KEY',
      'DEEPSEEK_BASE_URL', 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL', 'CURSOR_API_KEY', 'META_API_KEY', 'AWS_PROFILE', 'AWS_REGION',
    ],
    runtimeLlmOverride
  );
  if (inheritHostHome) {
    for (const key of ['HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'DBUS_SESSION_BUS_ADDRESS', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']) {
      if (hostEnv?.[key]) env[key] = hostEnv[key];
    }
  }
  return env;
}

export function buildAgyChildEnv(hostEnv, workspaceDir, extraAllowKeys = [], runtimeLlmOverride = null, inheritHostHome = true) {
  const env = buildSanitizedChildEnv(hostEnv, workspaceDir, [...extraAllowKeys, 'AGY_ADC_AUTH', 'GOOGLE_CLOUD_PROJECT'], runtimeLlmOverride);
  if (inheritHostHome) {
    if (hostEnv?.HOME) env.HOME = hostEnv.HOME;
    if (hostEnv?.XDG_CONFIG_HOME) env.XDG_CONFIG_HOME = hostEnv.XDG_CONFIG_HOME;
    if (hostEnv?.XDG_CACHE_HOME) env.XDG_CACHE_HOME = hostEnv.XDG_CACHE_HOME;
    if (hostEnv?.DBUS_SESSION_BUS_ADDRESS) env.DBUS_SESSION_BUS_ADDRESS = hostEnv.DBUS_SESSION_BUS_ADDRESS;
  }
  return env;
}

/**
 * Strict guest/public tool profile allowlist.
 * - When `isolated !== 'bwrap'` (i.e. degraded to `direct`), ALWAYS returns `''` (`none`)
 *   so guests can never read arbitrary host files via `read/grep/find/ls`.
 * - When `isolated === 'bwrap'`, allows `'none'` (`''`) or clamps to `'readonly'` (`read,grep,find,ls`).
 */
export function resolveGuestToolsArg(toolProfile, { isolated = 'bwrap' } = {}) {
  if (isolated !== 'bwrap') return '';
  const normalized = String(toolProfile || 'readonly').trim().toLowerCase();
  if (normalized === 'none') return '';
  // Default and any unrecognized profile in bwrap guest mode is strictly clamped to readonly
  return 'read,grep,find,ls';
}

export function buildSanitizedChildEnv(
  hostEnv,
  workspaceDir,
  extraAllowKeys = [],
  runtimeLlmOverride = null
) {
  const out = {};
  const allowSetUpper = new Set([...BASE_SAFE_ENV_KEYS, ...extraAllowKeys].map((x) => String(x).toUpperCase()));
  const ownSecretUpper = new Set(Array.from(PI_OWN_SECRET_KEYS).map((x) => x.toUpperCase()));

  const hostUpper = new Map();
  for (const [k, v] of Object.entries(hostEnv || {})) {
    if (v === undefined) continue;
    const ku = k.toUpperCase();
    hostUpper.set(ku, v);
    if (ownSecretUpper.has(ku) || ku.startsWith('PI_LLM_') || isForeignContainerEnvKey(ku)) continue;
    if (allowSetUpper.has(ku) || ku.startsWith('PI_PROVIDER_')) {
      out[k] = v;
    }
  }

  // Explicitly map unified PI_LLM_* keys to standard CLI env vars for controlled Agent CLIs only
  for (const [piKey, cliKey] of PI_LLM_ENV_MAPPING) {
    const val = hostUpper.get(piKey);
    if (typeof val === 'string' && val.trim()) {
      out[cliKey] = val.trim();
    }
  }

  // Optional per-session LLM API key supplied by Admin from Canvas (memory-only, never persisted)
  if (
    runtimeLlmOverride &&
    typeof runtimeLlmOverride.apiKey === 'string' &&
    runtimeLlmOverride.apiKey.trim()
  ) {
    const envName = String(runtimeLlmOverride.apiKeyEnv || 'DEEPSEEK_API_KEY').trim().toUpperCase();
    if (ALLOWED_LLM_KEY_ENV_NAMES.has(envName)) {
      out[envName] = runtimeLlmOverride.apiKey.trim();
    }
  }

  // Isolate HOME inside the job workspace so guest `pi` never reads host ~/.config/gh or ~/.ssh
  out.HOME = workspaceDir;
  out.XDG_CONFIG_HOME = path.join(workspaceDir, '.config');
  out.XDG_CACHE_HOME = path.join(workspaceDir, '.cache');
  return out;
}

/**
 * Atlas tool injection.
 */
export function getWorkspaceMcpConfigPath(workspaceDir) {
  return path.join(workspaceDir, '.pi', 'mcp.json');
}

export function hasWorkspaceMcpConfig(workspaceDir) {
  try {
    const p = getWorkspaceMcpConfigPath(workspaceDir);
    if (!fs.existsSync(p)) return false;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Boolean(raw?.mcpServers?.atlas);
  } catch {
    return false;
  }
}

export function writeWorkspaceMcpConfig(workspaceDir, config) {
  const mcpPath = getWorkspaceMcpConfigPath(workspaceDir);
  const piDir = path.dirname(mcpPath);
  fs.mkdirSync(piDir, { recursive: true });
  let existing = {};
  if (fs.existsSync(mcpPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) || {};
    } catch {
      existing = {};
    }
  }
  const mcpServers = existing.mcpServers && typeof existing.mcpServers === 'object' ? { ...existing.mcpServers } : {};
  // Only include explicitly scoped Atlas MCP fields; never leak PI_ADMIN_KEY or other host secrets.
  const env = {};
  if (config.atlasBaseUrl) {
    env.ATLAS_BASE_URL = String(config.atlasBaseUrl);
  }
  if (config.atlasAgentApiKey) {
    env.ATLAS_AGENT_API_KEY = String(config.atlasAgentApiKey);
  }
  mcpServers.atlas = {
    type: 'stdio',
    command: config.atlasMcpCmd || 'node',
    args: Array.isArray(config.atlasMcpArgs) ? config.atlasMcpArgs : [],
    env,
    description: 'Atlas Hybrid Canvas MCP server for inspecting and editing rooms/widgets/edges.',
  };
  const next = { ...existing, mcpServers };
  fs.writeFileSync(mcpPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });

  // Ensure `.pi/.gitignore` ignores `mcp.json` so workspace git commits do not accidentally leak keys
  try {
    const gitignorePath = path.join(piDir, '.gitignore');
    const existingIgnore = fs.existsSync(gitignorePath) ? fs.readFileSync(gitignorePath, 'utf8') : '';
    if (!existingIgnore.split(/\r?\n/).some((l) => l.trim() === 'mcp.json')) {
      const prefix = existingIgnore && !existingIgnore.endsWith('\n') ? '\n' : '';
      fs.writeFileSync(gitignorePath, `${existingIgnore}${prefix}# Auto-generated by pi-runner: do not commit MCP secrets\nmcp.json\n`, 'utf8');
    }
  } catch {
    // non-fatal if .gitignore cannot be written
  }

  return mcpPath;
}

export function removeWorkspaceMcpConfig(workspaceDir) {
  const mcpPath = getWorkspaceMcpConfigPath(workspaceDir);
  if (!fs.existsSync(mcpPath)) return false;
  try {
    const existing = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) || {};
    if (existing.mcpServers && typeof existing.mcpServers === 'object') {
      delete existing.mcpServers.atlas;
      if (Object.keys(existing.mcpServers).length === 0) {
        fs.rmSync(mcpPath, { force: true });
      } else {
        fs.writeFileSync(mcpPath, `${JSON.stringify(existing, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      }
      return true;
    }
  } catch {
    fs.rmSync(mcpPath, { force: true });
    return true;
  }
  return false;
}

/**
 * Builds the final `{ cmd, args, cwd, env, isolated }` spawn spec for `pi --mode rpc`.
 */
export function buildPiSpawnSpec({
  config,
  mode, // 'public' | 'admin'
  workspaceDir,
  sessionDir,
  sessionName,
  provider,
  model,
  toolProfile,
  extraPiArgs = [],
  runtimeLlmOverride = null,
  inheritHostHome = false,
}) {
  fs.mkdirSync(workspaceDir, { recursive: true });
  if (sessionDir) fs.mkdirSync(sessionDir, { recursive: true });

  // Determine sandbox availability FIRST so degraded direct guest runs can enforce toolProfile='none'
  const bwrapAvailable = isBwrapAvailable(config.bwrapPath);
  if (config.sandboxMode === 'bwrap' && mode === 'public' && !bwrapAvailable) {
    throw new Error(`PI_SANDBOX_MODE=bwrap requires '${config.bwrapPath}' to be installed and runnable (fail-closed)`);
  }

  const useBwrap =
    mode === 'public' &&
    (config.sandboxMode === 'bwrap' || (config.sandboxMode === 'auto' && bwrapAvailable));
  const effectiveIsolated = useBwrap && bwrapAvailable ? 'bwrap' : 'direct';

  const piArgs = ['--mode', 'rpc'];
  if (mode === 'public') {
    piArgs.push('--no-session');
    // Security hardening: public guest agents default to toolProfile='none' even under bwrap
    // so prompt-injected guests cannot use read/grep/find/ls to inspect /proc/self/environ LLM keys.
    const allowPublicReadonly = Boolean(config.allowPublicReadonlyTools);
    const guestTools = resolveGuestToolsArg(
      effectiveIsolated === 'bwrap' && allowPublicReadonly ? toolProfile : 'none',
      { isolated: effectiveIsolated }
    );
    piArgs.push('--tools', guestTools);
  } else {
    if (sessionDir) piArgs.push('--session-dir', sessionDir);
    if (sessionName) piArgs.push('--name', sessionName);
    // Admin may optionally apply a toolProfile restriction, otherwise unrestricted
    if (toolProfile === 'readonly') {
      piArgs.push('--tools', 'read,grep,find,ls');
    } else if (toolProfile === 'none') {
      piArgs.push('--tools', '');
    }
  }

  if (provider) piArgs.push('--provider', provider);
  if (model) piArgs.push('--model', model);
  if (extraPiArgs.length > 0) piArgs.push(...extraPiArgs);
  const envExtra = String(process.env.PI_EXTRA_ARGS || '').trim();
  if (envExtra) {
    piArgs.push(...envExtra.split(/\s+/).filter(Boolean));
  }

  let env;
  if (mode === 'admin' && inheritHostHome) {
    env = buildSanitizedChildEnv(process.env, workspaceDir, config.allowEnvKeys, runtimeLlmOverride);
    if (process.env.HOME) env.HOME = process.env.HOME;
    if (process.env.XDG_CONFIG_HOME) env.XDG_CONFIG_HOME = process.env.XDG_CONFIG_HOME;
    if (process.env.XDG_CACHE_HOME) env.XDG_CACHE_HOME = process.env.XDG_CACHE_HOME;
  } else {
    env = buildSanitizedChildEnv(
      process.env,
      workspaceDir,
      config.allowEnvKeys,
      mode === 'admin' ? runtimeLlmOverride : null
    );
  }

  if (useBwrap && bwrapAvailable) {
    const bwrapArgs = [
      '--unshare-pid',
      '--unshare-ipc',
      '--unshare-uts',
      ...(config.sandboxUnshareNet ? ['--unshare-net'] : []),
      '--die-with-parent',
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
    ];
    for (const roDir of ['/usr', '/bin', '/lib', '/lib64', '/etc/resolv.conf', '/etc/hosts', '/etc/ssl']) {
      if (fs.existsSync(roDir)) {
        bwrapArgs.push('--ro-bind', roDir, roDir);
      }
    }
    bwrapArgs.push('--bind', workspaceDir, '/workspace');
    bwrapArgs.push('--chdir', '/workspace', '--setenv', 'HOME', '/workspace', '--', config.piPath, ...piArgs);
    return {
      cmd: config.bwrapPath,
      args: bwrapArgs,
      cwd: workspaceDir,
      env: { ...env, HOME: '/workspace' },
      isolated: 'bwrap',
    };
  }

  return {
    cmd: config.piPath,
    args: piArgs,
    cwd: workspaceDir,
    env,
    isolated: 'direct',
  };
}
