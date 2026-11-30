/**
 * @file src/rpcBridge.js
 * @description Subprocess bridge for `pi --mode rpc` over strict LF-delimited JSONL.
 */

import { spawn } from 'node:child_process';
import { StrictLfJsonlDecoder, encodeJsonlFrame } from './jsonlFramer.js';
import { resolveCrossPlatformSpawn, safeKillChild } from './platform.js';

export class PiRpcProcess {
  constructor({ cmd, args, cwd, env, isolated = 'direct', onEvent, onExit }) {
    this.cmd = cmd;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.isolated = isolated;
    this.onEvent = onEvent || (() => {});
    this.onExit = onExit || (() => {});

    this.child = null;
    this.closed = false;
    this.nextReqId = 1;
    this.pending = new Map();
    this.stderrLines = [];
    this.startedAt = Date.now();
    this.lastActivityAt = this.startedAt;
  }

  start() {
    if (this.child) return;
    const spec = resolveCrossPlatformSpawn(this.cmd, this.args);
    const child = spawn(spec.cmd, spec.args, {
      cwd: this.cwd,
      env: this.env,
      shell: spec.shell,
      windowsHide: spec.windowsHide,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdin?.on('error', () => {});

    const decoder = new StrictLfJsonlDecoder(
      (record) => {
        this.lastActivityAt = Date.now();
        this._handleRecord(record);
      },
      (err, raw) => {
        this.onEvent({
          type: 'runner_parse_warning',
          error: err instanceof Error ? err.message : String(err),
          raw: raw.slice(0, 300),
        });
      }
    );

    child.stdout.on('data', (chunk) => decoder.push(chunk));
    child.stdout.on('end', () => decoder.flush());

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8').trim();
      if (!text) return;
      this.stderrLines.push(text.slice(0, 500));
      if (this.stderrLines.length > 30) this.stderrLines.shift();
    });

    child.on('error', (err) => {
      this._rejectAllPending(err);
      this.onEvent({ type: 'runner_error', error: err.message });
    });

    child.on('exit', (code, signal) => {
      this.closed = true;
      this._rejectAllPending(new Error(`pi process exited (code=${code}, signal=${signal})`));
      this.onExit({ code, signal, stderr: this.stderrLines.slice(-5).join('\n') });
    });
  }

  _handleRecord(record) {
    if (record && record.type === 'response' && record.id && this.pending.has(record.id)) {
      const entry = this.pending.get(record.id);
      this.pending.delete(record.id);
      clearTimeout(entry.timer);
      if (record.success === false) {
        entry.reject(new Error(record.error || `RPC command '${record.command || ''}' failed`));
      } else {
        entry.resolve(record);
      }
      return;
    }
    this.onEvent(record);
  }

  _rejectAllPending(err) {
    for (const [, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  sendCommand(commandObj, timeoutMs = 30_000) {
    if (!this.child || this.closed || !this.child.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error('pi RPC process is not running'));
    }
    this.lastActivityAt = Date.now();
    const id = commandObj.id || `req-${this.nextReqId++}`;
    const payload = { ...commandObj, id };

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC command '${commandObj.type}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.child.stdin.write(encodeJsonlFrame(payload), 'utf8');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /**
   * Sends an `extension_ui_response` (which per Pi RPC spec does NOT return a normal `response`).
   */
  sendUiResponse(responseObj) {
    if (!this.child || this.closed || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error('pi RPC process is not running');
    }
    this.lastActivityAt = Date.now();
    const payload = { ...responseObj, type: 'extension_ui_response' };
    this.child.stdin.write(encodeJsonlFrame(payload), 'utf8');
  }

  async shutdown(graceMs = 4000) {
    if (!this.child || this.closed) return;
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
        try {
          safeKillChild(child, 'SIGKILL');
        } catch {
          // ignore
        }
        done();
      }, graceMs);
      killTimer.unref?.();

      try {
        child.stdin?.end();
      } catch {
        // ignore
      }
      try {
        safeKillChild(child, 'SIGTERM');
      } catch {
        // ignore
      }
    });
  }
}
