/**
 * @file src/acpBridge.js
 * @description Persistent JSON-RPC 2.0 stdio bridge for:
 *   - `dsh`   (DeepSeek Harness: `dsh --profile acp`, standard Agent Client Protocol over stdio)
 *   - `zcode` (Z.ai ZCode: `zcode app-server --stdio`, native NDJSON JSON-RPC over stdio; or ACP if `protocol='acp'`)
 *
 * Implements the same lifecycle & event contract as `PiRpcProcess` (`pi --mode rpc`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StrictLfJsonlDecoder, encodeJsonlFrame } from './jsonlFramer.js';
import { resolveCrossPlatformSpawn, safeKillChild } from './platform.js';
import { extractToolFilePath } from './streamJsonBridge.js';

export const JSONRPC_STDIO_BACKENDS = new Set(['dsh', 'zcode']);

function resolveCliSpawn(binPath, args) {
  return resolveCrossPlatformSpawn(binPath, args);
}

function loadSavedRpcSessionId(sessionDir, backend) {
  if (!sessionDir) return '';
  try {
    const file = path.join(sessionDir, `${backend}-session.json`);
    if (!fs.existsSync(file)) return '';
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof raw?.sessionId === 'string' ? raw.sessionId.trim() : '';
  } catch {
    return '';
  }
}

function saveRpcSessionId(sessionDir, backend, sessionId, meta = {}) {
  if (!sessionDir || !sessionId) return;
  try {
    fs.mkdirSync(sessionDir, { recursive: true });
    const file = path.join(sessionDir, `${backend}-session.json`);
    fs.writeFileSync(
      file,
      `${JSON.stringify({ backend, sessionId, updatedAt: new Date().toISOString(), ...meta }, null, 2)}\n`,
      'utf8'
    );
  } catch {
    // ignore
  }
}

function clearSavedRpcSessionId(sessionDir, backend) {
  if (!sessionDir) return;
  try {
    fs.rmSync(path.join(sessionDir, `${backend}-session.json`), { force: true });
  } catch {
    // ignore
  }
}

/**
 * Persistent JSON-RPC 2.0 over stdio process adapter for `dsh` (ACP) and `zcode` (app-server / ACP).
 */
export class JsonRpcStdioProcess {
  constructor({
    backend = 'dsh', // 'dsh' | 'zcode'
    protocol = '',   // 'acp' | 'app-server'
    binPath,
    cwd,
    env,
    sessionDir = '',
    provider = '',
    model = '',
    autoApprove = false,
    extraArgs = [],
    isolated = 'direct',
    onEvent,
    onExit,
  }) {
    this.backend = backend;
    this.protocol = protocol || (backend === 'zcode' ? 'app-server' : 'acp');
    this.binPath = binPath || backend;
    this.cwd = cwd;
    this.env = env;
    this.sessionDir = sessionDir;
    this.provider = provider;
    this.model = model;
    this.autoApprove = Boolean(autoApprove);
    this.extraArgs = Array.isArray(extraArgs) ? extraArgs : [];
    this.isolated = isolated;
    this.onEvent = onEvent || (() => {});
    this.onExit = onExit || (() => {});

    this.child = null;
    this.closed = false;
    this.busy = false;
    this.initialized = false;
    this.sessionId = '';
    this.nextRpcId = 1;
    this.pending = new Map();
    this.pendingPermissions = new Map();
    this.stderrLines = [];
    this.startedAt = Date.now();
    this.lastActivityAt = this.startedAt;
    this._initPromise = null;
  }

  _buildArgs() {
    if (this.backend === 'dsh') {
      return ['--profile', 'acp', ...this.extraArgs];
    }
    if (this.backend === 'agy' || this.backend === 'opencode' || this.backend === 'cursor' || this.backend === 'kiro') {
      return ['acp', ...this.extraArgs];
    }
    if (this.backend === 'qoder' || this.backend === 'codebuddy') {
      return ['--acp', ...this.extraArgs];
    }
    if (this.backend === 'codex') {
      if (this.protocol === 'acp') {
        return [...this.extraArgs];
      }
      return ['app-server', ...this.extraArgs];
    }
    if (this.backend === 'zcode') {
      if (this.protocol === 'acp') {
        return [...this.extraArgs];
      }
      return ['app-server', '--stdio', ...this.extraArgs];
    }
    // claude-code-acp / muse-acp standalone ACP servers take no subcommand
    return [...this.extraArgs];
  }

  start() {
    if (this.child && !this.closed) return;
    this.closed = false;
    this.sessionId = loadSavedRpcSessionId(this.sessionDir, this.backend);

    const spec = resolveCliSpawn(this.binPath, this._buildArgs());
    const child = spawn(spec.cmd, spec.args, {
      cwd: this.cwd,
      env: this.env,
      shell: spec.shell,
      windowsHide: spec.windowsHide,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    child.stdin?.on('error', () => {});
    this.stderrLines = [];

    const decoder = new StrictLfJsonlDecoder(
      (record) => {
        if (this.child !== child) return;
        this.lastActivityAt = Date.now();
        this._handleRpcMessage(record);
      },
      (err, raw) => {
        if (this.child !== child) return;
        this.onEvent({
          type: 'runner_parse_warning',
          backend: this.backend,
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
      if (this.child !== child) return;
      this.pendingPermissions.clear();
      this._rejectAllPending(err);
      this.onEvent({ type: 'runner_error', backend: this.backend, error: err.message });
    });

    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.closed = true;
      this.busy = false;
      this.pendingPermissions.clear();
      this._rejectAllPending(new Error(`${this.backend} process exited (code=${code}, signal=${signal})`));
      this.onExit({ code, signal, stderr: this.stderrLines.slice(-5).join('\n') });
    });
  }

  _sendRaw(obj) {
    if (!this.child || this.closed || !this.child.stdin || this.child.stdin.destroyed) {
      throw new Error(`${this.backend} stdio process is not running`);
    }
    this.child.stdin.write(encodeJsonlFrame(obj), 'utf8');
  }

  _rpcCall(method, params = {}, timeoutMs = 30_000) {
    if (!this.child || this.closed || !this.child.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error(`${this.backend} stdio process is not running`));
    }
    const id = this.nextRpcId++;
    const payload = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.backend} RPC '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this._sendRaw(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  _rpcNotify(method, params = {}) {
    this._sendRaw({ jsonrpc: '2.0', method, params });
  }

  _rpcRespond(id, result) {
    this._sendRaw({ jsonrpc: '2.0', id, result });
  }

  _rejectAllPending(err) {
    for (const [, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  async _ensureSessionReady() {
    if (this.initialized && this.sessionId) return;
    if (this._initPromise) return this._initPromise;

    this._initPromise = (async () => {
      if (this.protocol === 'acp') {
        if (!this.initialized) {
          await this._rpcCall(
            'initialize',
            {
              protocolVersion: 1,
              clientCapabilities: {},
              clientInfo: { name: 'pi-runner', version: '0.9.0' },
            },
            20_000
          );
          this.initialized = true;
        }

        if (!this.sessionId) {
          const created = await this._rpcCall(
            'session/new',
            { cwd: this.cwd, mcpServers: [] },
            20_000
          );
          const sid = String(created?.sessionId || created?.id || '').trim();
          if (sid) {
            this.sessionId = sid;
            saveRpcSessionId(this.sessionDir, this.backend, sid, { protocol: 'acp' });
          }
        }
      } else {
        // ZCode native `app-server --stdio` handshake
        if (!this.initialized) {
          this.initialized = true;
        }
        if (!this.sessionId) {
          const created = await this._rpcCall(
            'session/create',
            {
              cwd: this.cwd,
              ...(this.model
                ? {
                    modelSelection: {
                      ...(this.provider ? { providerId: this.provider } : {}),
                      modelId: this.model,
                    },
                  }
                : {}),
            },
            20_000
          );
          const sid = String(created?.sessionId || created?.id || '').trim();
          if (sid) {
            this.sessionId = sid;
            saveRpcSessionId(this.sessionDir, this.backend, sid, { protocol: 'app-server' });
          }
        }
      }
    })();

    try {
      await this._initPromise;
    } finally {
      this._initPromise = null;
    }
  }

  _handleRpcMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    // 1) Response to an outbound request
    if (msg.id !== undefined && msg.method === undefined && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        entry.resolve(msg.result ?? {});
      }
      return;
    }

    // 2) Server -> Client request (requires response)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      this._handleServerRequest(msg);
      return;
    }

    // 3) Server -> Client notification (streaming updates)
    if (typeof msg.method === 'string') {
      this._handleNotification(msg.method, msg.params || {});
      return;
    }

    this.onEvent({ type: `${this.backend}_event`, backend: this.backend, raw: msg });
  }

  _handleServerRequest(msg) {
    const method = msg.method;
    const params = msg.params || {};

    // ZCode app-server runtime preferences handshake
    if (method === 'session/requestRuntimePreferences') {
      this._rpcRespond(msg.id, {
        cwd: this.cwd,
        approvalMode: this.autoApprove ? 'auto' : 'ask',
        ...(this.model
          ? {
              modelSelection: {
                ...(this.provider ? { providerId: this.provider } : {}),
                modelId: this.model,
              },
            }
          : {}),
      });
      return;
    }

    // ACP permission request (`session/request_permission`)
    if (method === 'session/request_permission' || method === 'permission/request') {
      const options = Array.isArray(params.options) ? params.options : [];
      const allowOpt = options.find((o) => String(o.kind || o.optionId || '').toLowerCase().includes('allow')) || options[0];
      const denyOpt = options.find((o) => String(o.kind || o.optionId || '').toLowerCase().includes('reject') || String(o.kind || '').toLowerCase().includes('deny'));

      if (this.autoApprove) {
        this._rpcRespond(msg.id, {
          outcome: allowOpt ? { outcome: 'selected', optionId: allowOpt.optionId } : { outcome: 'approved' },
        });
        this.onEvent({
          type: 'auto_approved_ui',
          backend: this.backend,
          id: String(msg.id),
          title: params.toolCall?.title || 'Permission Request',
          message: params.toolCall?.kind || '',
        });
        return;
      }

      const uiId = `rpc-perm-${msg.id}`;
      this.pendingPermissions.set(uiId, { rpcId: msg.id, allowOpt, denyOpt });
      this.onEvent({
        type: 'extension_ui_request',
        backend: this.backend,
        id: uiId,
        method: 'confirm',
        title: params.toolCall?.title || `${this.backend} permission request`,
        message: JSON.stringify(params.toolCall || params).slice(0, 400),
      });
      return;
    }

    // Standard JSON-RPC -32601 Method not found for unrecognized server requests (PI-P1-7)
    this._rpcWrite({
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }

  _handleNotification(method, params) {
    const b = this.backend;

    // ── ACP `session/update` ────────────────────────────────────────────
    if (method === 'session/update') {
      const update = params.update && typeof params.update === 'object' ? params.update : params;
      const uType = String(update.sessionUpdate || update.type || '');

      if (uType === 'agent_message_chunk' || uType === 'message_delta' || uType === 'text_delta') {
        const delta =
          typeof update.content?.text === 'string'
            ? update.content.text
            : typeof update.delta === 'string'
              ? update.delta
              : typeof update.text === 'string'
                ? update.text
                : '';
        if (delta) {
          this.onEvent({
            type: 'message_update',
            backend: b,
            assistantMessageEvent: { type: 'text_delta', delta },
          });
        }
        return;
      }

      if (uType === 'agent_thought_chunk' || uType === 'thinking_delta') {
        const delta =
          typeof update.content?.text === 'string'
            ? update.content.text
            : typeof update.delta === 'string'
              ? update.delta
              : '';
        if (delta) {
          this.onEvent({
            type: 'message_update',
            backend: b,
            assistantMessageEvent: { type: 'thinking_delta', delta },
          });
        }
        return;
      }

      if (uType === 'tool_call' || uType === 'tool_call_update') {
        const toolName = String(update.title || update.name || update.kind || 'tool');
        const rawInput = update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : update.args || {};
        const filePath =
          extractToolFilePath(rawInput) ||
          (Array.isArray(update.locations) && update.locations[0]?.path ? String(update.locations[0].path) : '');
        const normalizedArgs = filePath && !rawInput.path ? { ...rawInput, path: filePath } : rawInput;
        const status = String(update.status || '').toLowerCase();
        if (uType === 'tool_call' || status === 'in_progress' || status === 'pending') {
          this.onEvent({
            type: 'tool_execution_start',
            backend: b,
            toolCallId: update.toolCallId || '',
            toolName,
            args: normalizedArgs,
          });
        } else {
          this.onEvent({
            type: 'tool_execution_end',
            backend: b,
            toolCallId: update.toolCallId || '',
            toolName,
            args: normalizedArgs,
            output: update.rawOutput ?? update.content,
            error: status === 'failed' ? String(update.error || 'tool failed') : null,
          });
        }
        return;
      }

      this.onEvent({ type: `${b}_update`, backend: b, update });
      return;
    }

    // ── ZCode `app-server` streaming notifications ──────────────────────
    if (method === 'session/delta' || method === 'message/delta' || method === 'turn/delta') {
      const delta = String(params.delta ?? params.text ?? params.content ?? '');
      if (delta) {
        this.onEvent({
          type: 'message_update',
          backend: b,
          assistantMessageEvent: { type: 'text_delta', delta },
        });
      }
      return;
    }

    if (method === 'tool/start' || method === 'tool/end' || method === 'session/tool') {
      const toolName = String(params.toolName || params.name || 'tool');
      const rawArgs = params.args || params.input || {};
      const filePath = extractToolFilePath(rawArgs);
      const normalizedArgs = filePath && !rawArgs.path ? { ...rawArgs, path: filePath } : rawArgs;
      const isEnd = method === 'tool/end' || params.status === 'done' || params.status === 'completed' || params.status === 'error';
      this.onEvent({
        type: isEnd ? 'tool_execution_end' : 'tool_execution_start',
        backend: b,
        toolName,
        args: normalizedArgs,
        output: params.output,
        error: params.error || null,
      });
      return;
    }

    if (method === 'session/idle' || method === 'turn/completed') {
      this.busy = false;
      this.onEvent({
        type: 'turn_end',
        backend: b,
        conversationId: this.sessionId || null,
        status: 'SUCCESS',
        usage: params.usage || null,
      });
      this.onEvent({ type: 'agent_settled', backend: b, conversationId: this.sessionId || null, status: 'SUCCESS' });
      return;
    }

    this.onEvent({ type: `${b}_notification`, backend: b, method, params });
  }

  async sendCommand(commandObj) {
    if (this.closed) {
      throw new Error(`${this.backend} process is closed`);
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
          protocol: this.protocol,
          conversationId: this.sessionId || null,
          sessionId: this.sessionId || null,
          provider: this.provider || null,
          model: this.model || null,
          busy: this.busy,
        },
      };
    }

    if (type === 'set_model') {
      const nextModel = String(commandObj.modelId || commandObj.model || '').trim();
      if (!nextModel) throw new Error('Missing modelId');
      this.model = nextModel;
      if (typeof commandObj.provider === 'string' && commandObj.provider.trim()) {
        this.provider = commandObj.provider.trim();
      }
      return {
        type: 'response',
        command: 'set_model',
        success: true,
        data: { backend: this.backend, provider: this.provider || null, model: this.model, sessionId: this.sessionId || null },
      };
    }

    if (type === 'set_thinking_level') {
      return {
        type: 'response',
        command: 'set_thinking_level',
        success: true,
        data: { backend: this.backend, level: String(commandObj.level || '') },
      };
    }

    if (type === 'new_session') {
      this.sessionId = '';
      clearSavedRpcSessionId(this.sessionDir, this.backend);
      await this._ensureSessionReady();
      return {
        type: 'response',
        command: 'new_session',
        success: true,
        data: { backend: this.backend, sessionId: this.sessionId || null },
      };
    }

    if (type === 'abort') {
      if (this.sessionId) {
        try {
          this._rpcNotify('session/cancel', { sessionId: this.sessionId });
        } catch {
          // ignore
        }
      }
      this.busy = false;
      return {
        type: 'response',
        command: 'abort',
        success: true,
        data: { backend: this.backend, aborted: true, sessionId: this.sessionId || null },
      };
    }

    if (type === 'prompt' || type === 'follow_up' || type === 'steer') {
      const message = String(commandObj.message ?? '').trim();
      if (!message) throw new Error('Missing non-empty message');
      await this._ensureSessionReady();

      this.busy = true;
      this.onEvent({
        type: 'agent_start',
        backend: this.backend,
        conversationId: this.sessionId || null,
      });

      const rpcMethod = this.protocol === 'acp' ? 'session/prompt' : 'session/send';
      const rpcParams =
        this.protocol === 'acp'
          ? {
              sessionId: this.sessionId,
              prompt: [{ type: 'text', text: message }],
            }
          : {
              sessionId: this.sessionId,
              prompt: message,
              content: message,
              ...(this.model
                ? {
                    modelSelection: {
                      ...(this.provider ? { providerId: this.provider } : {}),
                      modelId: this.model,
                    },
                  }
                : {}),
            };

      // Dispatch asynchronously so HTTP /prompt returns immediately while notifications stream to SSE
      void this._rpcCall(rpcMethod, rpcParams, 600_000)
        .then((res) => {
          if (this.closed) return;
          if (typeof res?.response === 'string' && res.response) {
            this.onEvent({
              type: 'message_update',
              backend: this.backend,
              assistantMessageEvent: { type: 'text_delta', delta: res.response },
            });
          }
          if (this.busy) {
            this.busy = false;
            this.onEvent({
              type: 'turn_end',
              backend: this.backend,
              conversationId: this.sessionId || null,
              status: 'SUCCESS',
              stopReason: res?.stopReason || 'end_turn',
              usage: res?.usage || null,
            });
            this.onEvent({
              type: 'agent_settled',
              backend: this.backend,
              conversationId: this.sessionId || null,
              status: 'SUCCESS',
            });
          }
        })
        .catch((err) => {
          if (this.closed) return;
          this.busy = false;
          this.onEvent({
            type: 'runner_error',
            backend: this.backend,
            error: err instanceof Error ? err.message : String(err),
          });
          this.onEvent({
            type: 'agent_settled',
            backend: this.backend,
            conversationId: this.sessionId || null,
            status: 'ERROR',
          });
        });

      return {
        type: 'response',
        command: type,
        success: true,
        data: {
          accepted: true,
          backend: this.backend,
          protocol: this.protocol,
          sessionId: this.sessionId || null,
        },
      };
    }

    throw new Error(`Command '${type}' is not supported in ${this.backend} ${this.protocol} mode`);
  }

  sendUiResponse(responseObj) {
    const reqId = String(responseObj?.id || '');
    const pending = this.pendingPermissions.get(reqId);
    if (!pending) {
      throw new Error(`No pending permission request with id '${reqId}'`);
    }
    this.pendingPermissions.delete(reqId);
    const confirmed = Boolean(responseObj.confirmed);
    const opt = confirmed ? pending.allowOpt : pending.denyOpt;
    this._rpcRespond(pending.rpcId, {
      outcome: opt
        ? { outcome: 'selected', optionId: opt.optionId }
        : { outcome: confirmed ? 'approved' : 'cancelled' },
    });
  }

  async shutdown(graceMs = 4000) {
    if (this.closed) return;
    this.closed = true;
    this.busy = false;
    this.pendingPermissions.clear();
    const child = this.child;
    if (!child) {
      this.onExit({ code: 0, signal: null, stderr: '' });
      return;
    }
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
