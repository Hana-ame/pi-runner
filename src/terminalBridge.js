/**
 * @file src/terminalBridge.js
 * @description Zero-dependency Terminal Passthrough Mode (`protocol: "terminal"`) for any Coding Agent CLI.
 *
 * - On POSIX (Linux/macOS): uses Python 3 stdlib `pty` wrapper when available so interactive CLIs
 *   receive a real TTY (`isatty() === true`, ANSI colors, prompt echo); falls back to stdio pipe otherwise.
 * - On native Windows: spawns cleanly via stdio pipe (`windowsHide: true`, `.cmd` shim resolution).
 * - Streams raw ANSI chunks as `terminal_data` events AND stripped text as `message_update` so
 *   both `/pi/terminal/:room/:nodeId` and Canvas cards receive live output.
 */

import { spawn, spawnSync } from 'node:child_process';
import { IS_WINDOWS, resolveCrossPlatformSpawn, safeKillChild } from './platform.js';

let cachedPython3Available = null;

function isPython3PtyAvailable() {
  if (IS_WINDOWS) return false;
  if (cachedPython3Available !== null) return cachedPython3Available;
  try {
    const res = spawnSync('python3', ['-c', 'import pty, select, os'], {
      stdio: 'ignore',
      timeout: 1500,
    });
    cachedPython3Available = res.status === 0;
  } catch {
    cachedPython3Available = false;
  }
  return cachedPython3Available;
}

// Inline zero-dependency PTY bridge for POSIX hosts with SIGTERM/SIGHUP process-group cleanup
const PY_PTY_BRIDGE = `
import os, pty, select, sys, signal
argv = sys.argv[1:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(argv[0], argv)

stop_requested = False

def _kill_child_group(sig):
    try:
        os.killpg(pid, sig)
    except OSError:
        try:
            os.kill(pid, sig)
        except OSError:
            pass

def _on_signal(signum, _frame):
    global stop_requested
    stop_requested = True
    _kill_child_group(signum)

signal.signal(signal.SIGTERM, _on_signal)
signal.signal(signal.SIGHUP, _on_signal)
signal.signal(signal.SIGINT, _on_signal)

stdin_fd = sys.stdin.fileno()
stdout_fd = sys.stdout.fileno()
try:
    while not stop_requested:
        rlist = [fd]
        if stdin_fd is not None:
            rlist.append(stdin_fd)
        try:
            r, _, _ = select.select(rlist, [], [], 0.2)
        except InterruptedError:
            continue
        if fd in r:
            try:
                data = os.read(fd, 4096)
            except OSError:
                break
            if not data:
                break
            os.write(stdout_fd, data)
        if stdin_fd is not None and stdin_fd in r:
            try:
                inp = os.read(stdin_fd, 4096)
            except OSError:
                inp = b""
            if not inp:
                stdin_fd = None
                _kill_child_group(signal.SIGTERM)
            else:
                os.write(fd, inp)
finally:
    _kill_child_group(signal.SIGTERM)
    try:
        os.close(fd)
    except OSError:
        pass
    try:
        _, status = os.waitpid(pid, 0)
        code = os.waitstatus_to_exitcode(status) if hasattr(os, "waitstatus_to_exitcode") else 0
    except Exception:
        code = 0
    sys.exit(code)
`.trim();

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07]*\x07)/g;

export function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '');
}

/**
 * Interactive Terminal Passthrough process adapter (`protocol === 'terminal'`).
 * Implements the same lifecycle contract as `PiRpcProcess` plus `writeRaw(data)`.
 */
export class TerminalPassthroughProcess {
  constructor({
    backend = 'pi',
    binPath,
    extraArgs = [],
    cwd,
    env,
    usePty = true,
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
    this.isolated = isolated;
    this.onEvent = onEvent || (() => {});
    this.onExit = onExit || (() => {});

    this.child = null;
    this.closed = false;
    this.ptyActive = false;
    this.startedAt = Date.now();
    this.lastActivityAt = this.startedAt;
    this.stderrLines = [];
  }

  start() {
    if (this.child && !this.closed) return;
    this.closed = false;

    const baseSpec = resolveCrossPlatformSpawn(this.binPath, this.extraArgs);
    const childEnv = {
      ...this.env,
      TERM: this.env?.TERM || 'xterm-256color',
      FORCE_COLOR: '1',
    };

    let child;
    if (!IS_WINDOWS && this.usePty && !baseSpec.shell && isPython3PtyAvailable()) {
      this.ptyActive = true;
      child = spawn('python3', ['-u', '-c', PY_PTY_BRIDGE, baseSpec.cmd, ...baseSpec.args], {
        cwd: this.cwd,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else {
      this.ptyActive = false;
      child = spawn(baseSpec.cmd, baseSpec.args, {
        cwd: this.cwd,
        env: childEnv,
        shell: baseSpec.shell,
        windowsHide: baseSpec.windowsHide,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }
    this.child = child;
    child.stdin?.on('error', () => {});

    const emitChunk = (stream, buf) => {
      const raw = buf.toString('utf8');
      if (!raw) return;
      this.lastActivityAt = Date.now();
      this.onEvent({
        type: 'terminal_data',
        backend: this.backend,
        protocol: 'terminal',
        stream,
        pty: this.ptyActive,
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

    child.stdout.on('data', (chunk) => emitChunk('stdout', chunk));
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (text.trim()) {
        this.stderrLines.push(text.trim().slice(0, 500));
        if (this.stderrLines.length > 30) this.stderrLines.shift();
      }
      emitChunk('stderr', chunk);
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

  writeRaw(data) {
    if (!this.child || this.closed || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error(`${this.backend} terminal process is not running`);
    }
    this.lastActivityAt = Date.now();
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
          pid: this.child?.pid || null,
        },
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
        data: { accepted: true, backend: this.backend, protocol: 'terminal', pty: this.ptyActive },
      };
    }

    if (type === 'abort') {
      // Send Ctrl+C to interactive terminal
      try {
        this.writeRaw('\x03');
      } catch {
        safeKillChild(this.child, 'SIGINT');
      }
      return {
        type: 'response',
        command: 'abort',
        success: true,
        data: { backend: this.backend, protocol: 'terminal', sentCtrlC: true },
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
    if (!this.child || this.closed) {
      this.closed = true;
      return;
    }
    this.closed = true;
    const child = this.child;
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
