/**
 * @file src/platform.js
 * @description Cross-platform process spawning and signal helpers for Linux, macOS, and native Windows.
 *
 * On Windows, `npm install -g` creates `.cmd` / `.bat` wrappers (`pi.cmd`, `claude.cmd`, `codex.cmd`, etc.).
 * To avoid cmd.exe command-injection risks, we first try to resolve `.cmd` shims to their underlying
 * Node `.js`/`.mjs`/`.cjs` entrypoint and spawn `process.execPath` with `shell: false`.
 * Only when no direct executable or Node entrypoint can be resolved do we fall back to `shell: true`
 * with hardened `quoteWinArg` escaping.
 */

import fs from 'node:fs';
import path from 'node:path';

export const IS_WINDOWS = process.platform === 'win32';

/**
 * Safely quotes a single argument for Windows `cmd.exe` when `shell: true` is unavoidable.
 * Strips CR/LF to prevent command chaining and escapes `%` / `!` to prevent env expansion.
 */
export function quoteWinArg(arg) {
  const s = String(arg).replace(/[\r\n]+/g, ' ');
  if (s === '') return '""';
  if (!/[\s"&|<>^()%!]/.test(s)) return s;
  const escaped = s
    .replace(/(\\*)"/g, '$1$1\\"')
    .replace(/(\\+)$/, '$1$1')
    .replace(/%/g, '"^%"')
    .replace(/!/g, '"^!"');
  return `"${escaped}"`;
}

/**
 * Attempts to resolve a Windows `.cmd` npm shim (or bare command found via PATH)
 * to its underlying Node `.js`/`.mjs`/`.cjs` entrypoint so we can spawn with `shell: false`.
 */
export function resolveWinCmdToNodeEntry(binPath, env = process.env) {
  const raw = String(binPath || '').trim();
  if (!raw) return null;

  const candidates = [];
  if (/\.(?:cmd|bat)$/i.test(raw)) {
    candidates.push(raw);
  } else if (!/[\\/]/.test(raw)) {
    const pathVar = env?.PATH || env?.Path || '';
    const dirs = String(pathVar)
      .split(pathVar.includes(';') ? ';' : path.delimiter)
      .map((d) => d.trim().replace(/^"|"$/g, ''))
      .filter(Boolean);
    for (const dir of dirs) {
      candidates.push(path.join(dir, `${raw}.cmd`));
      candidates.push(path.join(dir, `${raw}.bat`));
    }
  }

  for (const cmdFile of candidates) {
    try {
      if (!fs.existsSync(cmdFile) || !fs.statSync(cmdFile).isFile()) continue;
      const content = fs.readFileSync(cmdFile, 'utf8').slice(0, 8192);
      const match = content.match(/["']?(?:%~?dp0|%dp0%)[\\/]([^"'\r\n]+?\.(?:m?js|cjs))["']?/i);
      if (match && match[1]) {
        const rel = match[1].replace(/\\/g, path.sep);
        const entryPath = path.resolve(path.dirname(cmdFile), rel);
        if (fs.existsSync(entryPath) && fs.statSync(entryPath).isFile()) {
          return entryPath;
        }
      }
    } catch {
      // ignore unreadable shim
    }
  }
  return null;
}

/**
 * Resolves `{ cmd, args, shell, windowsHide }` for spawning a CLI binary or `.mjs`/`.js` script
 * safely across POSIX and native Windows.
 */
export function resolveCrossPlatformSpawn(binPath, args = [], opts = {}) {
  const rawBin = String(binPath || '').trim();
  const list = Array.isArray(args) ? args.map((a) => String(a)) : [];

  // Direct Node execution for .mjs / .js / .cjs scripts works everywhere (even on noexec /tmp or Windows)
  if (/\.(?:m?js|cjs)$/i.test(rawBin)) {
    return {
      cmd: process.execPath,
      args: [rawBin, ...list],
      shell: false,
      windowsHide: true,
    };
  }

  const isWin = opts.platform ? opts.platform === 'win32' : IS_WINDOWS;
  if (!isWin) {
    return {
      cmd: rawBin,
      args: list,
      shell: false,
      windowsHide: true,
    };
  }

  // Native Windows .exe runs directly without cmd.exe
  if (/\.exe$/i.test(rawBin)) {
    return {
      cmd: rawBin,
      args: list,
      shell: false,
      windowsHide: true,
    };
  }

  // Prefer resolving `.cmd` shims to their underlying Node `.js`/`.mjs` entrypoint with `shell: false`
  const nodeEntry = resolveWinCmdToNodeEntry(rawBin, opts.env || process.env);
  if (nodeEntry) {
    return {
      cmd: process.execPath,
      args: [nodeEntry, ...list],
      shell: false,
      windowsHide: true,
    };
  }

  // Fallback for non-Node `.cmd`/`.bat` shims or unresolvable bare commands
  return {
    cmd: quoteWinArg(rawBin),
    args: list.map(quoteWinArg),
    shell: true,
    windowsHide: true,
  };
}

/**
 * Cross-platform child process termination helper.
 */
export function safeKillChild(child, signal = 'SIGTERM') {
  if (!child || child.killed) return false;
  try {
    if (IS_WINDOWS) {
      // Windows does not deliver POSIX SIGINT/SIGTERM cleanly to detached console children
      child.kill();
    } else {
      child.kill(signal);
    }
    return true;
  } catch {
    try {
      child.kill();
      return true;
    } catch {
      return false;
    }
  }
}
