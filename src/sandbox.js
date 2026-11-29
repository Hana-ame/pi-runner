/**
 * @file src/sandbox.js
 * @description Process launcher, host `pi` binary detector, guest tool allowlist, and manual Atlas MCP config manager.
 *
 * Security invariants:
 * - Admin mode (`mode === 'admin'`) is intentionally high-privilege (unrestricted tools/workdir by default;
 *   admins may optionally attach stop conditions, tool profiles, or runtime LLM API keys).
 * - Guest / Public Restricted mode (`mode === 'public'`) is strictly restricted:
 *   - Tool profile is clamped to an explicit allowlist (`none` or `readonly`); never falls through to `bash`/`write`.
 *   - Always runs in an ephemeral isolated workspace with `--no-session`.
 *   - Strips Atlas/Workshop admin secrets & GitHub tokens from child env.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { IS_WINDOWS, resolveCrossPlatformSpawn } from './platform.js';

const SENSITIVE_ENV_DENY = new Set([
  'PI_ADMIN_KEY',
  'AGENT_API_KEY',
  'ATLAS_AGENT_API_KEY',
  'BLUEPRINT_SAVE_KEY',
  'ELYFN_ADMIN_KEY',
  'ELYFN_EXEC_KEY',
  'GIT_GATEWAY_ADMIN_TOKEN',
  'ADMIN_TOKEN',
  'AUTH_SESSION_SECRET',
  'PROXY_API_KEY',
  'PROXY_ACCESS_KEY',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_CONFIG_DIR',
]);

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
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
];

const ALLOWED_LLM_KEY_ENV_NAMES = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'DEEPSEEK_API_KEY',
  'OPENROUTER_API_KEY',
]);

let cachedBwrapAvailable = null;

export function isBwrapAvailable(bwrapPath = 'bwrap') {
  if (IS_WINDOWS) return false;
  if (cachedBwrapAvailable !== null) return cachedBwrapAvailable;
  try {
    const res = spawnSync(bwrapPath, ['--version'], { stdio: 'ignore', timeout: 2000 });
    cachedBwrapAvailable = res.status === 0;
  } catch {
    cachedBwrapAvailable = false;
  }
  return cachedBwrapAvailable;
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
          : '宿主机 pi CLI 执行异常，请检查 PI_PATH 或重新安装 @earendil-works/pi-coding-agent。',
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
 * Strict guest/public tool profile allowlist.
 * Never allows unknown values to fall through to unrestricted Pi tools (`bash`, `write`, `edit`).
 */
/**
 * Probes whether the host `agy` (Antigravity CLI) binary is installed and executable.
 */
export function probeAgyBinary(agyPath = 'agy') {
  try {
    const spec = resolveCrossPlatformSpawn(agyPath, ['--version']);
    const res = spawnSync(spec.cmd, spec.args, {
      shell: spec.shell,
      windowsHide: spec.windowsHide,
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
 * Builds sanitized child env for `agy` CLI (strips workshop admin secrets, optionally inherits host HOME for OAuth keyring).
 */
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
 * Builds sanitized child env for host coding-agent CLIs (`agy`, `codebuddy`, `qoder`, `zcode`, `dsh`).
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

export function resolveGuestToolsArg(toolProfile) {
  const normalized = String(toolProfile || 'readonly').trim().toLowerCase();
  if (normalized === 'none') return '';
  // Default and any unrecognized profile in guest mode is strictly clamped to readonly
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
  const denySetUpper = new Set(Array.from(SENSITIVE_ENV_DENY).map((x) => x.toUpperCase()));

  for (const [k, v] of Object.entries(hostEnv || {})) {
    if (v === undefined) continue;
    const ku = k.toUpperCase();
    if (denySetUpper.has(ku)) continue;
    if (allowSetUpper.has(ku) || ku.startsWith('PI_LLM_') || ku.startsWith('PI_PROVIDER_')) {
      out[k] = v;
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
 *
 * `pi` intentionally ships WITHOUT built-in MCP support (see pi docs/usage.md:
 * "It intentionally does not include built-in MCP"), so writing `.pi/mcp.json`
 * for the pi backend is a NO-OP. For pi we must materialize a pi **extension**
 * (`.pi/extensions/atlas-canvas.ts`) which registers atlas_* tools via
 * `pi.registerTool()`. Other backends that DO read `.pi/mcp.json` keep using it.
 */
export function getWorkspaceMcpConfigPath(workspaceDir) {
  return path.join(workspaceDir, '.pi', 'mcp.json');
}

/** Project-local pi extension that pi auto-discovers (requires project trust). */
export function getWorkspaceExtensionPath(workspaceDir) {
  return path.join(workspaceDir, '.pi', 'extensions', 'atlas-canvas.ts');
}

export function hasWorkspaceMcpConfig(workspaceDir) {
  try {
    // For pi the extension is the real injection artifact — count either.
    if (fs.existsSync(getWorkspaceExtensionPath(workspaceDir))) return true;
    const p = getWorkspaceMcpConfigPath(workspaceDir);
    if (!fs.existsSync(p)) return false;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Boolean(raw?.mcpServers?.atlas);
  } catch {
    return false;
  }
}

/**
 * Build the JS source of a pi extension exposing Atlas canvas tools.
 * Uses only node builtins; talks stdio JSON-RPC to the Atlas MCP server.
 * Spawn command/args come from config (atlasMcpCmd/atlasMcpArgs) so a host
 * deployment can point it at `docker exec ... node /app/.../mcp-server.mjs`.
 */
function buildAtlasPiExtensionSource(config) {
  const cmd = JSON.stringify(String(config.atlasMcpCmd || 'node'));
  const args = JSON.stringify(Array.isArray(config.atlasMcpArgs) ? config.atlasMcpArgs : []);
  const env = JSON.stringify({
    ATLAS_BASE_URL: config.atlasBaseUrl || '',
    ...(config.atlasAgentApiKey ? { AGENT_API_KEY: config.atlasAgentApiKey } : {}),
  });
  return `/**
 * Auto-generated by pi-runner. Atlas Hybrid Canvas tools for pi.
 * pi has no built-in MCP, so this extension owns a stdio JSON-RPC client
 * to the Atlas MCP server and exposes its tools via pi.registerTool().
 */
import { spawn } from "node:child_process";
import { Type } from "typebox";

const CMD = ${cmd};
const ARGS = ${args};
const ENV = ${env};

let child = null;
let buf = "";
let nextId = 1;
const pending = new Map();
let ready = null;

function start() {
  if (child) return;
  child = spawn(CMD, ARGS, { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...ENV } });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.id != null && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || "MCP error"));
          else resolve(msg.result);
        }
      } catch { /* ignore non-JSON */ }
    }
  });
  child.stderr.on("data", () => {});
}

function rpc(method, params) {
  start();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\\n");
  });
}

async function ensureReady() {
  if (!ready) {
    ready = rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "pi-atlas-extension", version: "1.0" },
    }).then(() => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\\n");
    });
  }
  return ready;
}

async function callAtlas(name, argsObj) {
  await ensureReady();
  const r = await rpc("tools/call", { name, arguments: argsObj });
  const text = (r?.content || []).map((c) => c.text || "").join("\\n");
  return text;
}

export default function (pi) {
  pi.registerTool({
    name: "atlas_inspect_room",
    label: "Inspect Atlas Room",
    description: "Read an Atlas Hybrid Canvas room: realtime revision plus all widgets/annotations/edges.",
    parameters: Type.Object({
      room: Type.String({ description: "Room path, e.g. snake-3d-frenzy" }),
    }),
    async execute(_id, params) {
      const text = await callAtlas("atlas_inspect_room", { room: params.room });
      return { content: [{ type: "text", text }] };
    },
  });

  pi.registerTool({
    name: "atlas_apply_ops",
    label: "Apply Atlas Ops",
    description: "Apply atomic ops (create/update/delete widget, connect_edge) to an Atlas canvas room.",
    parameters: Type.Object({
      room: Type.String({ description: "Room path" }),
      ops: Type.Array(Type.Object({}, { additionalProperties: true }), { description: "Ops array" }),
    }),
    async execute(_id, params) {
      const text = await callAtlas("atlas_apply_ops", { room: params.room, ops: params.ops });
      return { content: [{ type: "text", text }] };
    },
  });
}
`;
}

export function writeWorkspaceMcpConfig(workspaceDir, config) {
  const mcpPath = getWorkspaceMcpConfigPath(workspaceDir);
  fs.mkdirSync(path.dirname(mcpPath), { recursive: true });
  let existing = {};
  if (fs.existsSync(mcpPath)) {
    try {
      existing = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) || {};
    } catch {
      existing = {};
    }
  }
  const mcpServers = existing.mcpServers && typeof existing.mcpServers === 'object' ? { ...existing.mcpServers } : {};
  const env = {
    ATLAS_BASE_URL: config.atlasBaseUrl,
  };
  if (config.atlasAgentApiKey) {
    env.AGENT_API_KEY = config.atlasAgentApiKey;
  }
  mcpServers.atlas = {
    type: 'stdio',
    command: config.atlasMcpCmd || 'node',
    args: Array.isArray(config.atlasMcpArgs) ? config.atlasMcpArgs : [],
    env,
    description: 'Atlas Hybrid Canvas MCP server for inspecting and editing rooms/widgets/edges.',
  };
  const next = { ...existing, mcpServers };
  fs.writeFileSync(mcpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');

  // pi has no built-in MCP: materialize a pi extension so pi agents really get the tools.
  try {
    const extPath = getWorkspaceExtensionPath(workspaceDir);
    fs.mkdirSync(path.dirname(extPath), { recursive: true });
    fs.writeFileSync(extPath, buildAtlasPiExtensionSource(config), 'utf8');
  } catch {
    // Non-fatal: mcp.json is still written for MCP-capable backends.
  }

  return mcpPath;
}

export function removeWorkspaceMcpConfig(workspaceDir) {
  // Also drop the generated pi extension (it is an injection artifact, not user code).
  try {
    fs.rmSync(getWorkspaceExtensionPath(workspaceDir), { force: true });
  } catch {
    // ignore
  }
  const mcpPath = getWorkspaceMcpConfigPath(workspaceDir);
  if (!fs.existsSync(mcpPath)) return false;
  try {
    const existing = JSON.parse(fs.readFileSync(mcpPath, 'utf8')) || {};
    if (existing.mcpServers && typeof existing.mcpServers === 'object') {
      delete existing.mcpServers.atlas;
      if (Object.keys(existing.mcpServers).length === 0) {
        fs.rmSync(mcpPath, { force: true });
      } else {
        fs.writeFileSync(mcpPath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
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

  const piArgs = ['--mode', 'rpc'];
  if (mode === 'public') {
    piArgs.push('--no-session');
    // Strict guest allowlist: never fall through to unrestricted tools
    piArgs.push('--tools', resolveGuestToolsArg(toolProfile));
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
  // Optional: extra pi CLI args via env (e.g. PI_EXTRA_ARGS="--extension /path/to/ext.mjs").
  // Lets host deployments load custom pi extensions (e.g. Atlas canvas reflexive tools)
  // without touching pi-runner code. Parsed as a single shell-like string split on spaces.
  const envExtra = String(process.env.PI_EXTRA_ARGS || '').trim();
  if (envExtra) {
    piArgs.push(...envExtra.split(/\s+/).filter(Boolean));
  }

  let env;
  if (mode === 'admin' && inheritHostHome) {
    // Admin on host may intentionally reuse host ~/.pi auth/config while still stripping workshop admin secrets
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

  // Only enforce bwrap isolation on guest mode or when explicitly requested
  const bwrapAvailable = isBwrapAvailable(config.bwrapPath);
  if (config.sandboxMode === 'bwrap' && mode === 'public' && !bwrapAvailable) {
    throw new Error(`PI_SANDBOX_MODE=bwrap requires '${config.bwrapPath}' to be installed and runnable (fail-closed)`);
  }

  const useBwrap =
    mode === 'public' &&
    (config.sandboxMode === 'bwrap' || (config.sandboxMode === 'auto' && bwrapAvailable));

  if (useBwrap && bwrapAvailable) {
    const bwrapArgs = [
      '--unshare-pid',
      '--die-with-parent',
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
    ];
    for (const roDir of ['/usr', '/bin', '/lib', '/lib64', '/etc']) {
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
