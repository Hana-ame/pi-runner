/**
 * @file src/platform.js
 * @description Cross-platform process spawning and signal helpers for Linux, macOS, and native Windows.
 *
 * On Windows, `npm install -g` creates `.cmd` / `.bat` wrappers (`pi.cmd`, `claude.cmd`, `codex.cmd`, etc.)
 * which require `shell: true` (or explicit Node script execution) on Node >= 18.20 / 20.12+.
 */

export const IS_WINDOWS = process.platform === 'win32';

/**
 * Safely quotes a single argument for Windows `cmd.exe` when `shell: true` is used.
 */
function quoteWinArg(arg) {
  const s = String(arg);
  if (s === '') return '""';
  if (!/[\s"&|<>^()%!]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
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

  // On Windows, bare command names (`pi`, `claude`, `codex`, `agy`, etc.) or `.cmd`/`.bat` shims
  // must run through cmd.exe (`shell: true`) so `.cmd` wrappers resolve via PATHEXT without EINVAL/ENOENT.
  const isNativeExe = /\.exe$/i.test(rawBin);
  if (isNativeExe) {
    return {
      cmd: rawBin,
      args: list,
      shell: false,
      windowsHide: true,
    };
  }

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
