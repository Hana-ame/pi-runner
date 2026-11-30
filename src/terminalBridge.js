/**
 * @file src/terminalBridge.js
 * @description Pure Node.js Terminal Passthrough Mode (`protocol: "terminal"`) for any Coding Agent CLI.
 *
 * - Zero Python dependency: uses optional `node-pty` when installed for a real PTY
 *   (`isatty() === true`, ANSI colors, cursor control, dynamic `resize(cols, rows)`).
 * - Falls back transparently to Node `child_process.spawn` stdio pipes when `node-pty`
 *   is not installed, exposing `ptyActive: false` and `ptyBackend: 'pipe'` to callers/UI.
 * - Preserves trunk reliability hardening: stdin error listener, try/catch on resize,
 *   graceful shutdown with SIGKILL fallback, plus `new_session` and `sendUiResponse` support.
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { IS_WINDOWS, resolveCrossPlatformSpawn, safeKillChild } from './platform.js';

const require = createRequire(import.meta.url);

let cachedNodePty = undefined;

function loadNodePty() {
  if (cachedNodePty !== undefined) return cachedNodePty;
  try {
    const mod = require('node-pty');
    cachedNodePty = mod && typeof mod.spawn === 'function' ? mod : null;
  } catch {
    cachedNodePty = null;
  }
  return cachedNodePty;
}

export function isNodePtyAvailable() {
  return Boolean(loadNodePty());
}

export function getTerminalPtyBackend() {
  return isNodePtyAvailable() ? 'node-pty' : 'pipe';
}

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*\x07)/g;

export function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '');
}

/**
 * Interactive Terminal Passthrough process adapter (`protocol === 'terminal'`).
 * Implements the same lifecycle contract as `PiRpcProcess` plus `writeRaw(data)` and `resize(cols, rows)`.
 */
export class TerminalPassthroughProcess {
  constructor({
    backend = 'pi',
    binPath,
    extraArgs = [],
    cwd,
    env,
    usePty = true,
    cols = 120,
    rows = 32,
    isolated = 'direct',
    onEvent,
    onExit,
  }) {
    this.backend = backend;
    this.protocol = 'terminal';
    this.binPath = binPath || backend;
    this.extraArgs = Array.isArray(extraArgs) ? extraArgs : [];
    this.cwd = cwd;
    this.env = env;
    this.usePty = Boolean(usePty);
    this.cols = Math.max(20, Math.min(400, Number(cols) || 120));
    this.rows = Math.max(5, Math.min(200, Number(rows) || 32));
    this.isolated = isolated;
    this.onEvent = onEvent || (() => {});
    this.onExit = onExit || (() => {});

    this.child = null;
    this.ptyProc = null;
    this.closed = false;
    this.ptyActive = false;
    this.ptyBackend = 'pipe';
    this.startedAt = Date.now();
    this.lastActivityAt = this.startedAt;
    this.stderrLines = [];
  }

  start() {
    if ((this.child || this.ptyProc) && !this.closed) return;
    this.closed = false;

    const baseSpec = resolveCrossPlatformSpawn(this.binPath, this.extraArgs);
    const childEnv = {
      ...this.env,
      TERM: this.env?.TERM || 'xterm-256color',
      FORCE_COLOR: '1',
    };

    const emitChunk = (stream, raw) => {
      if (!raw) return;
      this.lastActivityAt = Date.now();
      this.onEvent({
        type: 'terminal_data',
        backend: this.backend,
        protocol: 'terminal',
        stream,
        pty: this.ptyActive,
        ptyBackend: this.ptyBackend,
        data: raw,
      });
      const clean = stripAnsi(raw);
      if (clean) {
        this.onEvent({
          type: 'message_update',
          backend: this.backend,
          protocol: 'terminal',
          assistantMessageEvent: { type: 'text_delta', delta: clean },
        });
      }
    };

    const nodePty = this.usePty ? loadNodePty() : null;
    if (nodePty && !baseSpec.shell) {
      try {
        const ptyProc = nodePty.spawn(baseSpec.cmd, baseSpec.args, {
          name: 'xterm-256color',
          cols: this.cols,
          rows: this.rows,
          cwd: this.cwd,
          env: childEnv,
        });
        this.ptyProc = ptyProc;
        this.ptyActive = true;
        this.ptyBackend = 'node-pty';

        ptyProc.onData((data) => emitChunk('stdout', String(data)));
        ptyProc.onExit(({ exitCode, signal }) => {
          this.ptyProc = null;
          this.closed = true;
          this.onExit({ code: exitCode, signal, stderr: this.stderrLines.slice(-5).join('\n') });
        });
        return;
      } catch (err) {
        this.onEvent({
          type: 'runner_error',
          backend: this.backend,
          protocol: 'terminal',
          error: `node-pty spawn failed, falling back to stdio pipe: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    // Pure Node.js stdio pipe fallback (zero Python dependency)
    this.ptyActive = false;
    this.ptyBackend = 'pipe';
    const child = spawn(baseSpec.cmd, baseSpec.args, {
      cwd: this.cwd,
      env: childEnv,
      shell: baseSpec.shell,
      windowsHide: baseSpec.windowsHide,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdin?.on('error', () => {});

    child.stdout.on('data', (chunk) => emitChunk('stdout', chunk.toString('utf8')));
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (text.trim()) {
        this.stderrLines.push(text.trim().slice(0, 500));
        if (this.stderrLines.length > 30) this.stderrLines.shift();
      }
      emitChunk('stderr', text);
    });

    child.on('error', (err) => {
      this.onEvent({ type: 'runner_error', backend: this.backend, protocol: 'terminal', error: err.message });
    });

    child.on('exit', (code, signal) => {
      this.child = null;
      this.closed = true;
      this.onExit({ code, signal, stderr: this.stderrLines.slice(-5).join('\n') });
    });
  }

  resize(cols, rows) {
    const c = Math.max(20, Math.min(400, Math.floor(Number(cols) || this.cols)));
    const r = Math.max(5, Math.min(200, Math.floor(Number(rows) || this.rows)));
    this.cols = c;
    this.rows = r;
    if (this.ptyProc && !this.closed && typeof this.ptyProc.resize === 'function') {
      try {
        this.ptyProc.resize(c, r);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  writeRaw(data) {
    if (this.closed) {
      throw new Error(`${this.backend} terminal process is not running`);
    }
    this.lastActivityAt = Date.now();
    if (this.ptyProc) {
      this.ptyProc.write(String(data));
      return;
    }
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error(`${this.backend} terminal process is not running`);
    }
    this.child.stdin.write(String(data), 'utf8');
  }

  async sendCommand(commandObj) {
    if (this.closed) {
      throw new Error(`${this.backend} terminal process is closed`);
    }
    this.lastActivityAt = Date.now();
    const type = String(commandObj?.type || '');

    if (type === 'get_state') {
      return {
        type: 'response',
        command: 'get_state',
        success: true,
        data: {
          backend: this.backend,
          protocol: 'terminal',
          pty: this.ptyActive,
          ptyBackend: this.ptyBackend,
          cols: this.cols,
          rows: this.rows,
          pid: this.ptyProc?.pid || this.child?.pid || null,
        },
      };
    }

    if (type === 'resize') {
      const resized = this.resize(commandObj.cols, commandObj.rows);
      return {
        type: 'response',
        command: 'resize',
        success: true,
        data: { resized, cols: this.cols, rows: this.rows, pty: this.ptyActive, ptyBackend: this.ptyBackend },
      };
    }

    if (type === 'prompt' || type === 'follow_up' || type === 'steer') {
      const message = String(commandObj.message ?? '');
      const eol = this.ptyActive ? '\r' : IS_WINDOWS ? '\r\n' : '\n';
      this.writeRaw(`${message}${eol}`);
      return {
        type: 'response',
        command: type,
        success: true,
        data: { accepted: true, backend: this.backend, protocol: 'terminal', pty: this.ptyActive, ptyBackend: this.ptyBackend },
      };
    }

    if (type === 'abort') {
      try {
        this.writeRaw('\x03');
      } catch {
        if (this.ptyProc) {
          try { this.ptyProc.kill('SIGINT'); } catch { /* ignore */ }
        } else {
          safeKillChild(this.child, 'SIGINT');
        }
      }
      return {
        type: 'response',
        command: 'abort',
        success: true,
        data: { backend: this.backend, protocol: 'terminal', sentCtrlC: true, aborted: true },
      };
    }

    if (type === 'new_session') {
      await this.shutdown(1500);
      this.closed = false;
      this.start();
      return {
        type: 'response',
        command: 'new_session',
        success: true,
        data: { backend: this.backend, protocol: 'terminal', restarted: true },
      };
    }

    return {
      type: 'response',
      command: type,
      success: true,
      data: { backend: this.backend, protocol: 'terminal', ignored: true },
    };
  }

  sendUiResponse(responseObj) {
    const answer = responseObj?.confirmed ? 'y' : 'n';
    const eol = this.ptyActive ? '\r' : IS_WINDOWS ? '\r\n' : '\n';
    this.writeRaw(`${answer}${eol}`);
  }

  async shutdown(graceMs = 3000) {
    if ((!this.child && !this.ptyProc) || this.closed) {
      this.closed = true;
      return;
    }
    this.closed = true;

    if (this.ptyProc) {
      const ptyProc = this.ptyProc;
      this.ptyProc = null;
      return new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(killTimer);
          resolve();
        };
        try {
          if (typeof ptyProc.onExit === 'function') {
            ptyProc.onExit(done);
          }
        } catch {
          // ignore
        }
        const killTimer = setTimeout(() => {
          try { ptyProc.kill('SIGKILL'); } catch { /* ignore */ }
          done();
        }, graceMs);
        killTimer.unref?.();
        try {
          ptyProc.kill('SIGTERM');
        } catch {
          done();
        }
      });
    }

    const child = this.child;
    this.child = null;
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.once('exit', done);
      const killTimer = setTimeout(() => {
        safeKillChild(child, 'SIGKILL');
        done();
      }, graceMs);
      killTimer.unref?.();
      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      safeKillChild(child, 'SIGTERM');
    });
  }
}
