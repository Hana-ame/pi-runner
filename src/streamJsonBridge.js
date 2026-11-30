/**
 * @file src/streamJsonBridge.js
 * @description Unified persistent bidirectional JSONL streaming driver (`--input-format stream-json --output-format stream-json`)
 * and one-shot JSON runner (`-p --output-format json`) for CLI agents supporting the stream-json protocol:
 *   - `agy`       (Google Antigravity CLI)
 *   - `codebuddy` (Tencent Cloud CodeBuddy Code CLI)
 *   - `qoder`     (Alibaba Qoder CLI)
 *
 * Implements the same lifecycle & event contract as `PiRpcProcess` (`pi --mode rpc`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { StrictLfJsonlDecoder, encodeJsonlFrame } from './jsonlFramer.js';
import { resolveCrossPlatformSpawn, safeKillChild } from './platform.js';

export const STREAM_JSON_BACKENDS = new Set(['agy', 'claude', 'codebuddy', 'qoder', 'cursor']);

function resolveCliSpawn(binPath, args) {
  return resolveCrossPlatformSpawn(binPath, args);
}

export function extractToolFilePath(params) {
  if (!params || typeof params !== 'object') return '';
  const candidate =
    params.path ??
    params.file_path ??
    params.filePath ??
    params.TargetFile ??
    params.target_file ??
    params.filename ??
    '';
  return typeof candidate === 'string' ? candidate.trim() : '';
}

function getConvStateFile(backend) {
  if (backend === 'agy') return 'agy-conversation.json';
  return `${backend}-session.json`;
}

export function loadSavedStreamSessionId(sessionDir, backend = 'agy') {
  if (!sessionDir) return '';
  try {
    const file = path.join(sessionDir, getConvStateFile(backend));
    if (!fs.existsSync(file)) return '';
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const id = raw?.conversationId || raw?.sessionId || '';
    return typeof id === 'string' ? id.trim() : '';
  } catch {
    return '';
  }
}

export function saveStreamSessionId(sessionDir, sessionId, backend = 'agy', meta = {}) {
  if (!sessionDir || !sessionId) return;
  try {
    fs.mkdirSync(sessionDir, { recursive: true });
    const file = path.join(sessionDir, getConvStateFile(backend));
    fs.writeFileSync(
      file,
      `${JSON.stringify({ backend, conversationId: sessionId, sessionId, updatedAt: new Date().toISOString(), ...meta }, null, 2)}\n`,
      'utf8'
    );
  } catch {
    // ignore persistence errors
  }
}

export function clearSavedStreamSessionId(sessionDir, backend = 'agy') {
  if (!sessionDir) return;
  try {
    fs.rmSync(path.join(sessionDir, getConvStateFile(backend)), { force: true });
  } catch {
    // ignore
  }
}

function buildOneShotArgs(backend, opts) {
  const {
    message,
    conversationId = '',
    model = '',
    effort = '',
    agent = '',
    mode = '',
    permissionMode = '',
    dangerouslySkipPermissions = false,
    sandbox = false,
    printTimeout = '',
    maxTurns = 0,
    cwd = '',
    extraArgs = [],
  } = opts;

  const args = ['-p', String(message), '--output-format', 'json'];

  if (backend === 'agy') {
    if (conversationId) args.push('--conversation', String(conversationId));
    if (model) args.push('--model', String(model));
    if (effort) args.push('--effort', String(effort));
    if (agent) args.push('--agent', String(agent));
    if (mode) args.push('--mode', String(mode));
    if (dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
    if (sandbox) args.push('--sandbox');
    if (printTimeout) args.push('--print-timeout', String(printTimeout));
  } else if (backend === 'codebuddy') {
    if (conversationId) args.push('--resume', String(conversationId));
    if (model) args.push('--model', String(model));
    if (agent) args.push('--agent', String(agent));
    if (dangerouslySkipPermissions) {
      args.push('--dangerously-skip-permissions');
    } else if (permissionMode) {
      args.push('--permission-mode', String(permissionMode));
    }
    if (maxTurns > 0) args.push('--max-turns', String(maxTurns));
    if (sandbox) args.push('--sandbox');
  } else if (backend === 'qoder') {
    if (conversationId) args.push('--session-id', String(conversationId));
    if (model) args.push('--model', String(model));
    if (cwd) args.push('--cwd', String(cwd));
    if (dangerouslySkipPermissions) {
      args.push('--yolo');
    } else if (permissionMode) {
      args.push('--permission-mode', String(permissionMode));
    }
    if (maxTurns > 0) args.push('--max-turns', String(maxTurns));
  } else if (backend === 'zcode') {
    const zArgs = ['--prompt', String(message), '--json'];
    if (Array.isArray(extraArgs) && extraArgs.length > 0) zArgs.push(...extraArgs);
    return zArgs;
  } else if (backend === 'claude') {
    if (conversationId) args.push('--resume', String(conversationId));
    if (model) args.push('--model', String(model));
    if (dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
    else if (permissionMode) args.push('--permission-mode', String(permissionMode));
    if (maxTurns > 0) args.push('--max-turns', String(maxTurns));
  } else if (backend === 'cursor') {
    if (model) args.push('--model', String(model));
  } else if (backend === 'codex') {
    const cArgs = ['exec', '--json'];
    if (model) cArgs.push('--model', String(model));
    if (dangerouslySkipPermissions) cArgs.push('--dangerously-bypass-approvals-and-sandbox');
    cArgs.push(String(message));
    if (Array.isArray(extraArgs) && extraArgs.length > 0) cArgs.push(...extraArgs);
    return cArgs;
  } else if (backend === 'opencode') {
    const oArgs = ['run', '--format', 'json'];
    if (model) oArgs.push('--model', String(model));
    if (dangerouslySkipPermissions) oArgs.push('--auto');
    oArgs.push(String(message));
    if (Array.isArray(extraArgs) && extraArgs.length > 0) oArgs.push(...extraArgs);
    return oArgs;
  } else if (backend === 'muse') {
    const mArgs = ['exec', String(message)];
    if (Array.isArray(extraArgs) && extraArgs.length > 0) mArgs.push(...extraArgs);
    return mArgs;
  } else if (backend === 'kiro') {
    const kArgs = ['chat', '--no-interactive', String(message)];
    if (Array.isArray(extraArgs) && extraArgs.length > 0) kArgs.push(...extraArgs);
    return kArgs;
  } else if (backend === 'dsh') {
    const dArgs = ['--profile', 'headless', String(message)];
    if (Array.isArray(extraArgs) && extraArgs.length > 0) dArgs.push(...extraArgs);
    return dArgs;
  }

  if (Array.isArray(extraArgs) && extraArgs.length > 0) args.push(...extraArgs);
  return args;
}

function buildStreamArgs(backend, opts) {
  const {
    conversationId = '',
    model = '',
    effort = '',
    agent = '',
    mode = '',
    permissionMode = '',
    dangerouslySkipPermissions = false,
    sandbox = false,
    printTimeout = '',
    maxTurns = 0,
    cwd = '',
  } = opts;

  if (backend === 'agy') {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (conversationId) args.push('--conversation', conversationId);
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (agent) args.push('--agent', agent);
    if (mode) args.push('--mode', mode);
    if (dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
    if (sandbox) args.push('--sandbox');
    if (printTimeout) args.push('--print-timeout', printTimeout);
    return args;
  }

  if (backend === 'claude') {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--verbose'];
    if (conversationId) args.push('--resume', conversationId);
    if (model) args.push('--model', model);
    if (dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
    else if (permissionMode) args.push('--permission-mode', permissionMode);
    if (maxTurns > 0) args.push('--max-turns', String(maxTurns));
    return args;
  }

  if (backend === 'cursor') {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json'];
    if (model) args.push('--model', model);
    return args;
  }

  if (backend === 'codebuddy') {
    const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages'];
    if (conversationId) args.push('--resume', conversationId);
    if (model) args.push('--model', model);
    if (agent) args.push('--agent', agent);
    if (dangerouslySkipPermissions) {
      args.push('--dangerously-skip-permissions');
    } else if (permissionMode) {
      args.push('--permission-mode', permissionMode);
    }
    if (maxTurns > 0) args.push('--max-turns', String(maxTurns));
    if (sandbox) args.push('--sandbox');
    return args;
  }

  // qoder
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (conversationId) args.push('--session-id', conversationId);
  if (model) args.push('--model', model);
  if (cwd) args.push('--cwd', cwd);
  if (dangerouslySkipPermissions) {
    args.push('--yolo');
  } else if (permissionMode) {
    args.push('--permission-mode', permissionMode);
  }
  if (maxTurns > 0) args.push('--max-turns', String(maxTurns));
  return args;
}

function buildUserStdinFrame(backend, message) {
  if (backend === 'agy') {
    return { event: 'user', message: { content: message } };
  }
  // Claude Code / CodeBuddy / Qoder stream-json user frame
  return { type: 'user', message: { role: 'user', content: message } };
}

function parseOneShotJsonOutput(stdout, stderr, exitCode, fallbackConvId = '') {
  const trimmed = String(stdout || '').trim();
  if (trimmed) {
    const candidates = [trimmed];
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length > 1) candidates.push(lines[lines.length - 1]);

    for (const raw of candidates) {
      if (!raw.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          const isErr = Boolean(parsed.is_error) || String(parsed.status || '').toUpperCase() === 'ERROR';
          const status = parsed.status
            ? String(parsed.status).toUpperCase()
            : exitCode === 0 && !isErr
              ? 'SUCCESS'
              : 'ERROR';
          const convId = String(parsed.conversation_id || parsed.session_id || parsed.sessionId || fallbackConvId || '');
          const responseText =
            typeof parsed.response === 'string'
              ? parsed.response
              : typeof parsed.result === 'string'
                ? parsed.result
                : typeof parsed.content === 'string'
                  ? parsed.content
                  : '';
          return {
            ok: exitCode === 0 && !isErr && status === 'SUCCESS',
            conversationId: convId,
            status,
            response: responseText,
            error: typeof parsed.error === 'string' ? parsed.error : isErr ? responseText : '',
            durationSeconds:
              typeof parsed.duration_seconds === 'number'
                ? parsed.duration_seconds
                : typeof parsed.duration_ms === 'number'
                  ? parsed.duration_ms / 1000
                  : null,
            numTurns: typeof parsed.num_turns === 'number' ? parsed.num_turns : null,
            usage: parsed.usage && typeof parsed.usage === 'object' ? parsed.usage : null,
            structuredOutput: parsed.structured_output ?? null,
            rawFormat: 'json',
          };
        }
      } catch {
        // fall through
      }
    }
  }

  const ok = exitCode === 0;
  return {
    ok,
    conversationId: String(fallbackConvId || ''),
    status: ok ? 'SUCCESS' : 'ERROR',
    response: trimmed,
    error: ok ? '' : String(stderr || `CLI exited with code ${exitCode}`).trim(),
    durationSeconds: null,
    numTurns: null,
    usage: null,
    structuredOutput: null,
    rawFormat: 'text',
  };
}

/**
 * Runs a single headless `-p <prompt> --output-format json` invocation for `agy`, `codebuddy`, or `qoder`.
 */
const DEFAULT_ONESHOT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024; // 16 MB
const DEFAULT_ONESHOT_TIMEOUT_MS = 600_000; // 10 min

function parseDurationMs(raw, fallbackMs = DEFAULT_ONESHOT_TIMEOUT_MS) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return fallbackMs;
  const m = s.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/);
  if (!m) return fallbackMs;
  const v = Number(m[1]);
  const unit = m[2] || 'ms';
  if (!Number.isFinite(v) || v <= 0) return fallbackMs;
  if (unit === 'h') return Math.floor(v * 3_600_000);
  if (unit === 'm') return Math.floor(v * 60_000);
  if (unit === 's') return Math.floor(v * 1000);
  return Math.floor(v);
}

export function runStreamJsonOnce({
  backend = 'agy',
  binPath = 'agy',
  message,
  cwd,
  env,
  conversationId = '',
  model = '',
  effort = '',
  agent = '',
  mode = '',
  permissionMode = '',
  dangerouslySkipPermissions = false,
  sandbox = false,
  printTimeout = '',
  timeoutMs = 0,
  maxOutputBytes = DEFAULT_ONESHOT_MAX_OUTPUT_BYTES,
  maxTurns = 0,
  extraArgs = [],
  onChild = null,
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const args = buildOneShotArgs(backend, {
      message,
      conversationId,
      model,
      effort,
      agent,
      mode,
      permissionMode,
      dangerouslySkipPermissions,
      sandbox,
      printTimeout,
      maxTurns,
      cwd,
      extraArgs,
    });
    const spec = resolveCliSpawn(binPath, args);

    let child;
    try {
      child = spawn(spec.cmd, spec.args, {
        cwd,
        env,
        shell: spec.shell,
        windowsHide: spec.windowsHide,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({
        ok: false,
        backend,
        conversationId: String(conversationId || ''),
        status: 'ERROR',
        response: '',
        error: err instanceof Error ? err.message : String(err),
        stderr: '',
        exitCode: -1,
        durationSeconds: (Date.now() - startedAt) / 1000,
        numTurns: null,
        usage: null,
        structuredOutput: null,
        rawFormat: 'error',
      });
      return;
    }

    if (typeof onChild === 'function') onChild(child);

    const maxBytes = Number.isFinite(Number(maxOutputBytes)) && Number(maxOutputBytes) > 0
      ? Math.floor(Number(maxOutputBytes))
      : DEFAULT_ONESHOT_MAX_OUTPUT_BYTES;
    const effectiveTimeoutMs = timeoutMs > 0
      ? Math.floor(timeoutMs)
      : parseDurationMs(printTimeout, DEFAULT_ONESHOT_TIMEOUT_MS);

    const stdoutChunks = [];
    const stderrChunks = [];
    let totalOutputBytes = 0;
    let overflowed = false;
    let timedOut = false;

    let settled = false;
    const finish = (exitCode, signal, spawnErr = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(runTimer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (spawnErr || timedOut || overflowed) {
        const errMsg = spawnErr
          ? (spawnErr.message || String(spawnErr))
          : timedOut
            ? `${backend} timed out after ${effectiveTimeoutMs}ms`
            : `${backend} output exceeded maxOutputBytes (${maxBytes} bytes)`;
        resolve({
          ok: false,
          backend,
          conversationId: String(conversationId || ''),
          status: timedOut ? 'TIMEOUT' : 'ERROR',
          response: '',
          error: errMsg,
          stderr: stderr.slice(-2000),
          exitCode: -1,
          durationSeconds: (Date.now() - startedAt) / 1000,
          numTurns: null,
          usage: null,
          structuredOutput: null,
          rawFormat: 'error',
        });
        return;
      }
      const parsed = parseOneShotJsonOutput(stdout, stderr, exitCode ?? (signal ? 1 : 0), conversationId);
      if (signal && !parsed.ok && !parsed.error) {
        parsed.status = 'INTERRUPTED';
        parsed.error = `${backend} terminated by signal ${signal}`;
      }
      resolve({
        backend,
        ...parsed,
        stderr: stderr.slice(-2000),
        exitCode: exitCode ?? (signal ? 1 : 0),
        durationSeconds: parsed.durationSeconds ?? (Date.now() - startedAt) / 1000,
      });
    };

    const killForLimit = () => {
      safeKillChild(child, 'SIGTERM');
      const kt = setTimeout(() => safeKillChild(child, 'SIGKILL'), 1500);
      kt.unref?.();
    };

    const runTimer = setTimeout(() => {
      timedOut = true;
      killForLimit();
      finish(-1, 'SIGTERM', null);
    }, effectiveTimeoutMs);
    runTimer.unref?.();

    child.stdout.on('data', (c) => {
      if (overflowed || settled) return;
      if (totalOutputBytes + c.length > maxBytes) {
        overflowed = true;
        killForLimit();
        finish(-1, 'SIGTERM', null);
        return;
      }
      totalOutputBytes += c.length;
      stdoutChunks.push(c);
    });
    child.stderr.on('data', (c) => {
      if (overflowed || settled) return;
      if (totalOutputBytes + c.length > maxBytes) {
        overflowed = true;
        killForLimit();
        finish(-1, 'SIGTERM', null);
        return;
      }
      totalOutputBytes += c.length;
      stderrChunks.push(c);
    });

    child.on('error', (err) => finish(-1, null, err));
    child.on('exit', (code, signal) => finish(code, signal, null));
  });
}

/**
 * Persistent bidirectional JSONL streaming process for `agy`, `codebuddy`, and `qoder`.
 * Mirrors `PiRpcProcess` (`pi --mode rpc`).
 */
export class StreamJsonCliProcess {
  constructor({
    backend = 'agy',
    binPath,
    agyPath, // legacy alias
    cwd,
    env,
    sessionDir = '',
    model = '',
    effort = '',
    agent = '',
    mode = '',
    permissionMode = '',
    dangerouslySkipPermissions = false,
    sandbox = false,
    printTimeout = '10m',
    maxTurns = 0,
    isolated = 'direct',
    onEvent,
    onExit,
  }) {
    this.backend = backend;
    this.binPath = binPath || agyPath || backend;
    this.cwd = cwd;
    this.env = env;
    this.sessionDir = sessionDir;
    this.model = model;
    this.effort = effort;
    this.agent = agent;
    this.mode = mode;
    this.permissionMode = permissionMode;
    this.dangerouslySkipPermissions = Boolean(dangerouslySkipPermissions);
    this.sandbox = Boolean(sandbox);
    this.printTimeout = printTimeout;
    this.maxTurns = maxTurns;
    this.isolated = isolated;
    this.onEvent = onEvent || (() => {});
    this.onExit = onExit || (() => {});

    this.child = null;
    this.closed = false;
    this.restarting = false;
    this._restartPromise = null;
    this.busy = false;
    this.turnStreamedText = false;
    this.conversationId = '';
    this.stderrLines = [];
    this.startedAt = Date.now();
    this.lastActivityAt = this.startedAt;
  }

  start() {
    if (this.child && !this.closed) return;
    this.closed = false;
    if (!this.conversationId) {
      this.conversationId = loadSavedStreamSessionId(this.sessionDir, this.backend);
    }
    this._spawnChild();
  }

  _persistSessionId(cid) {
    if (!cid) return;
    this.conversationId = cid;
    saveStreamSessionId(this.sessionDir, cid, this.backend, {
      model: this.model || undefined,
      agent: this.agent || undefined,
    });
  }

  _spawnChild() {
    const args = buildStreamArgs(this.backend, {
      conversationId: this.conversationId,
      model: this.model,
      effort: this.effort,
      agent: this.agent,
      mode: this.mode,
      permissionMode: this.permissionMode,
      dangerouslySkipPermissions: this.dangerouslySkipPermissions,
      sandbox: this.sandbox,
      printTimeout: this.printTimeout,
      maxTurns: this.maxTurns,
      cwd: this.cwd,
    });
    const spec = resolveCliSpawn(this.binPath, args);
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
        this._handleStreamRecord(record);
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
      this.busy = false;
      this.onEvent({ type: 'runner_error', backend: this.backend, error: err.message });
    });

    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.busy = false;
      if (this.restarting) return;
      this.closed = true;
      this.onExit({ code, signal, stderr: this.stderrLines.slice(-5).join('\n') });
    });
  }

  _handleStreamRecord(record) {
    if (!record || typeof record !== 'object') return;
    const b = this.backend;

    // ── Format A: Antigravity CLI (`event`: init | step_update | result) ──
    if (typeof record.event === 'string') {
      const evType = record.event;
      if (evType === 'init') {
        const cid = String(record.conversation_id || record.init?.conversation_id || '').trim();
        if (cid) this._persistSessionId(cid);
        this.onEvent({ type: `${b}_init`, backend: b, conversationId: this.conversationId || null, init: record.init || {} });
        return;
      }

      if (evType === 'step_update' && record.step_update && typeof record.step_update === 'object') {
        const su = record.step_update;
        const cid = String(su.conversation_id || '').trim();
        if (cid && cid !== this.conversationId) this._persistSessionId(cid);

        if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta.length > 0) {
          this.turnStreamedText = true;
          this.onEvent({
            type: 'message_update',
            backend: b,
            stepIndex: su.step_index,
            state: su.state,
            assistantMessageEvent: { type: 'text_delta', delta: su.text_delta },
          });
          return;
        }

        if (su.step_type === 'tool') {
          const toolName = String(su.tool_name || su.tool_info?.name || 'tool');
          const params = su.tool_info?.parameters && typeof su.tool_info.parameters === 'object' ? su.tool_info.parameters : {};
          const filePath = extractToolFilePath(params);
          const normalizedArgs = filePath && !params.path ? { ...params, path: filePath } : params;
          if (su.state === 'ACTIVE') {
            this.onEvent({ type: 'tool_execution_start', backend: b, stepIndex: su.step_index, toolName, args: normalizedArgs });
          } else {
            this.onEvent({
              type: 'tool_execution_end',
              backend: b,
              stepIndex: su.step_index,
              toolName,
              args: normalizedArgs,
              output: su.tool_info?.output,
              error: su.tool_info?.error || null,
              durationSeconds: su.duration_seconds,
            });
          }
          return;
        }

        if (su.subagent_info) {
          this.onEvent({ type: 'subagent_update', backend: b, stepIndex: su.step_index, state: su.state, subagentInfo: su.subagent_info });
          return;
        }

        this.onEvent({ type: `${b}_step_update`, backend: b, stepUpdate: su });
        return;
      }

      if (evType === 'result' && record.result && typeof record.result === 'object') {
        const r = record.result;
        const cid = String(r.conversation_id || '').trim();
        if (cid) this._persistSessionId(cid);
        if (!this.turnStreamedText && typeof r.response === 'string' && r.response.length > 0) {
          this.onEvent({
            type: 'message_update',
            backend: b,
            assistantMessageEvent: { type: 'text_delta', delta: r.response },
          });
        }
        const status = String(r.status || 'SUCCESS').toUpperCase();
        if (status !== 'SUCCESS') {
          this.onEvent({ type: 'runner_error', backend: b, status, error: r.error || `${b} turn ended with status ${status}` });
        }
        this.busy = false;
        this.turnStreamedText = false;
        this.onEvent({
          type: 'turn_end',
          backend: b,
          conversationId: this.conversationId || null,
          status,
          numTurns: r.num_turns ?? null,
          durationSeconds: r.duration_seconds ?? null,
          usage: r.usage || null,
        });
        this.onEvent({ type: 'agent_settled', backend: b, conversationId: this.conversationId || null, status });
        return;
      }
    }

    // ── Format B: Claude Code / CodeBuddy / Qoder (`type`: system | stream_event | assistant | user | result) ──
    if (typeof record.type === 'string') {
      const rType = record.type;
      const cid = String(record.session_id || record.sessionId || record.conversation_id || '').trim();
      if (cid && cid !== this.conversationId) this._persistSessionId(cid);

      if (rType === 'system') {
        this.onEvent({ type: `${b}_init`, backend: b, subtype: record.subtype || 'init', conversationId: this.conversationId || null, init: record });
        return;
      }

      if (rType === 'stream_event' && record.event && typeof record.event === 'object') {
        const ev = record.event;
        const deltaText =
          ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string'
            ? ev.delta.text
            : typeof ev.text_delta === 'string'
              ? ev.text_delta
              : '';
        if (deltaText) {
          this.turnStreamedText = true;
          this.onEvent({
            type: 'message_update',
            backend: b,
            assistantMessageEvent: { type: 'text_delta', delta: deltaText },
          });
          return;
        }
        const thinkDelta =
          ev.delta?.type === 'thinking_delta' && typeof ev.delta.thinking === 'string'
            ? ev.delta.thinking
            : '';
        if (thinkDelta) {
          this.onEvent({
            type: 'message_update',
            backend: b,
            assistantMessageEvent: { type: 'thinking_delta', delta: thinkDelta },
          });
          return;
        }
        return;
      }

      if (rType === 'assistant' && record.message && Array.isArray(record.message.content)) {
        for (const block of record.message.content) {
          if (block?.type === 'text' && typeof block.text === 'string' && block.text && !this.turnStreamedText) {
            this.turnStreamedText = true;
            this.onEvent({
              type: 'message_update',
              backend: b,
              assistantMessageEvent: { type: 'text_delta', delta: block.text },
            });
          } else if (block?.type === 'tool_use') {
            const toolName = String(block.name || 'tool');
            const params = block.input && typeof block.input === 'object' ? block.input : {};
            const filePath = extractToolFilePath(params);
            const normalizedArgs = filePath && !params.path ? { ...params, path: filePath } : params;
            this.onEvent({
              type: 'tool_execution_start',
              backend: b,
              toolCallId: block.id || '',
              toolName,
              args: normalizedArgs,
            });
          }
        }
        return;
      }

      if (rType === 'user' && record.message && Array.isArray(record.message.content)) {
        for (const block of record.message.content) {
          if (block?.type === 'tool_result') {
            const toolName = String(block.name || block.tool_name || 'tool');
            const params = block.input && typeof block.input === 'object' ? block.input : {};
            const filePath = extractToolFilePath(params);
            const normalizedArgs = filePath && !params.path ? { ...params, path: filePath } : params;
            this.onEvent({
              type: 'tool_execution_end',
              backend: b,
              toolCallId: block.tool_use_id || '',
              toolName,
              args: normalizedArgs,
              output: block.content,
              error: block.is_error ? String(block.content || 'tool error') : null,
            });
          }
        }
        return;
      }

      if (rType === 'result') {
        const isErr = Boolean(record.is_error) || record.subtype === 'error_during_execution';
        const status = isErr ? 'ERROR' : 'SUCCESS';
        const finalText = typeof record.result === 'string' ? record.result : '';
        if (!this.turnStreamedText && finalText) {
          this.onEvent({
            type: 'message_update',
            backend: b,
            assistantMessageEvent: { type: 'text_delta', delta: finalText },
          });
        }
        if (isErr) {
          this.onEvent({
            type: 'runner_error',
            backend: b,
            status,
            error: record.error || finalText || `${b} turn failed`,
          });
        }
        this.busy = false;
        this.turnStreamedText = false;
        this.onEvent({
          type: 'turn_end',
          backend: b,
          conversationId: this.conversationId || null,
          status,
          numTurns: record.num_turns ?? null,
          durationSeconds: typeof record.duration_ms === 'number' ? record.duration_ms / 1000 : null,
          usage: record.usage || null,
        });
        this.onEvent({ type: 'agent_settled', backend: b, conversationId: this.conversationId || null, status });
        return;
      }
    }

    this.onEvent({ type: `${b}_event`, backend: b, raw: record });
  }

  async _restartProcess() {
    const run = async () => {
      this.restarting = true;
      const oldChild = this.child;
      this.child = null;
      this.busy = false;
      this.turnStreamedText = false;
      if (oldChild) {
        await new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve();
          };
          oldChild.once('exit', finish);
          const timer = setTimeout(() => {
            safeKillChild(oldChild, 'SIGKILL');
            finish();
          }, 2000);
          timer.unref?.();
          try {
            oldChild.stdin?.end();
          } catch {
            // ignore
          }
          safeKillChild(oldChild, 'SIGTERM');
        });
      }
      this.restarting = false;
      if (!this.closed) {
        this._spawnChild();
      }
    };
    const prev = this._restartPromise || Promise.resolve();
    const next = prev.catch(() => {}).then(run);
    this._restartPromise = next;
    try {
      await next;
    } finally {
      if (this._restartPromise === next) {
        this._restartPromise = null;
      }
    }
  }

  async sendCommand(commandObj) {
    if (this.closed) {
      throw new Error(`${this.backend} stream-json process is closed`);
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
          protocol: 'stream-json',
          conversationId: this.conversationId || null,
          model: this.model || null,
          effort: this.effort || null,
          agent: this.agent || null,
          busy: this.busy,
        },
      };
    }

    if (type === 'set_model') {
      const nextModel = String(commandObj.modelId || commandObj.model || '').trim();
      if (!nextModel) throw new Error('Missing modelId');
      this.model = nextModel;
      await this._restartProcess();
      return {
        type: 'response',
        command: 'set_model',
        success: true,
        data: { backend: this.backend, model: this.model, conversationId: this.conversationId || null },
      };
    }

    if (type === 'set_thinking_level') {
      const nextEffort = String(commandObj.level || '').trim();
      if (!nextEffort) throw new Error('Missing thinking level / effort');
      this.effort = nextEffort;
      await this._restartProcess();
      return {
        type: 'response',
        command: 'set_thinking_level',
        success: true,
        data: { backend: this.backend, effort: this.effort, conversationId: this.conversationId || null },
      };
    }

    if (type === 'new_session') {
      this.conversationId = '';
      clearSavedStreamSessionId(this.sessionDir, this.backend);
      await this._restartProcess();
      return {
        type: 'response',
        command: 'new_session',
        success: true,
        data: { backend: this.backend, conversationId: null },
      };
    }

    if (type === 'abort') {
      const hadActive = Boolean(this.child && this.busy);
      if (this.child) {
        try {
          safeKillChild(this.child, 'SIGINT');
        } catch {
          // ignore
        }
        await this._restartProcess();
      }
      return {
        type: 'response',
        command: 'abort',
        success: true,
        data: { backend: this.backend, aborted: hadActive },
      };
    }

    if (type === 'prompt' || type === 'follow_up' || type === 'steer') {
      const message = String(commandObj.message ?? '').trim();
      if (!message) throw new Error('Missing non-empty message');
      if (!this.child || !this.child.stdin || this.child.stdin.destroyed) {
        this._spawnChild();
      }

      this.busy = true;
      this.turnStreamedText = false;
      this.onEvent({
        type: 'agent_start',
        backend: this.backend,
        conversationId: this.conversationId || null,
      });

      const frame = encodeJsonlFrame(buildUserStdinFrame(this.backend, message));
      this.child.stdin.write(frame, 'utf8');

      return {
        type: 'response',
        command: type,
        success: true,
        data: {
          accepted: true,
          backend: this.backend,
          protocol: 'stream-json',
          conversationId: this.conversationId || null,
        },
      };
    }

    throw new Error(`Command '${type}' is not supported in ${this.backend} stream-json mode`);
  }

  sendUiResponse() {
    throw new Error(`Interactive UI responses are not supported in ${this.backend} stream-json mode`);
  }

  async shutdown(graceMs = 4000) {
    if (this.closed) return;
    this.closed = true;
    this.busy = false;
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


/**
 * Per-turn one-shot headless process adapter (`oneshot-json` / `headless` protocol).
 * Implements the same `PiRpcProcess` contract without keeping a persistent background child.
 */
export class OneShotCliProcess {
  constructor({
    backend = 'agy',
    protocol = 'oneshot-json',
    binPath,
    cwd,
    env,
    sessionDir = '',
    model = '',
    effort = '',
    agent = '',
    mode = '',
    permissionMode = '',
    dangerouslySkipPermissions = false,
    sandbox = false,
    printTimeout = '10m',
    maxTurns = 0,
    isolated = 'direct',
    onEvent,
    onExit,
  }) {
    this.backend = backend;
    this.protocol = protocol;
    this.binPath = binPath || backend;
    this.cwd = cwd;
    this.env = env;
    this.sessionDir = sessionDir;
    this.model = model;
    this.effort = effort;
    this.agent = agent;
    this.mode = mode;
    this.permissionMode = permissionMode;
    this.dangerouslySkipPermissions = Boolean(dangerouslySkipPermissions);
    this.sandbox = Boolean(sandbox);
    this.printTimeout = printTimeout;
    this.maxTurns = maxTurns;
    this.isolated = isolated;
    this.onEvent = onEvent || (() => {});
    this.onExit = onExit || (() => {});

    this.closed = false;
    this.busy = false;
    this.activeChild = null;
    this.conversationId = '';
    this.startedAt = Date.now();
    this.lastActivityAt = this.startedAt;
  }

  start() {
    this.closed = false;
    this.conversationId = loadSavedStreamSessionId(this.sessionDir, this.backend);
  }

  _killActiveChild() {
    const c = this.activeChild;
    if (!c || c.killed) return false;
    safeKillChild(c, 'SIGTERM');
    const t = setTimeout(() => { if (!c.killed) safeKillChild(c, 'SIGKILL'); }, 2000);
    t.unref?.();
    return true;
  }

  async sendCommand(commandObj) {
    if (this.closed) throw new Error(`${this.backend} ${this.protocol} session is closed`);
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
          conversationId: this.conversationId || null,
          model: this.model || null,
          effort: this.effort || null,
          agent: this.agent || null,
          busy: this.busy,
        },
      };
    }
    if (type === 'set_model') {
      const m = String(commandObj.modelId || commandObj.model || '').trim();
      if (!m) throw new Error('Missing modelId');
      this.model = m;
      return { type: 'response', command: 'set_model', success: true, data: { backend: this.backend, model: m } };
    }
    if (type === 'set_thinking_level') {
      this.effort = String(commandObj.level || '').trim();
      return { type: 'response', command: 'set_thinking_level', success: true, data: { backend: this.backend, effort: this.effort } };
    }
    if (type === 'new_session') {
      this._killActiveChild();
      this.conversationId = '';
      clearSavedStreamSessionId(this.sessionDir, this.backend);
      return { type: 'response', command: 'new_session', success: true, data: { backend: this.backend, conversationId: null } };
    }
    if (type === 'abort') {
      const aborted = this._killActiveChild();
      this.busy = false;
      return { type: 'response', command: 'abort', success: true, data: { backend: this.backend, aborted } };
    }
    if (type === 'prompt' || type === 'follow_up' || type === 'steer') {
      const message = String(commandObj.message ?? '').trim();
      if (!message) throw new Error('Missing non-empty message');
      if (this.busy) throw new Error(`${this.backend} ${this.protocol} session already has an active run`);

      this.busy = true;
      const convBefore = this.conversationId;
      this.onEvent({ type: 'agent_start', backend: this.backend, protocol: this.protocol, conversationId: convBefore || null });

      void runStreamJsonOnce({
        backend: this.backend,
        binPath: this.binPath,
        message,
        cwd: this.cwd,
        env: this.env,
        conversationId: convBefore,
        model: this.model,
        effort: this.effort,
        agent: this.agent,
        mode: this.mode,
        permissionMode: this.permissionMode,
        dangerouslySkipPermissions: this.dangerouslySkipPermissions,
        sandbox: this.sandbox,
        printTimeout: this.printTimeout,
        maxTurns: this.maxTurns,
        onChild: (c) => { this.activeChild = c; },
      }).then((res) => {
        this.activeChild = null;
        this.busy = false;
        this.lastActivityAt = Date.now();
        if (this.closed) return;
        if (res.conversationId) {
          this.conversationId = res.conversationId;
          saveStreamSessionId(this.sessionDir, res.conversationId, this.backend, { model: this.model || undefined });
        }
        if (res.response) {
          this.onEvent({
            type: 'message_update',
            backend: this.backend,
            assistantMessageEvent: { type: 'text_delta', delta: res.response },
          });
        }
        if (!res.ok) {
          this.onEvent({
            type: 'runner_error',
            backend: this.backend,
            status: res.status,
            error: res.error || res.stderr || `${this.backend} run failed`,
          });
        }
        this.onEvent({
          type: 'turn_end',
          backend: this.backend,
          conversationId: this.conversationId || null,
          status: res.status,
          numTurns: res.numTurns,
          durationSeconds: res.durationSeconds,
          usage: res.usage,
        });
        this.onEvent({
          type: 'agent_settled',
          backend: this.backend,
          conversationId: this.conversationId || null,
          status: res.status,
        });
      });

      return {
        type: 'response',
        command: type,
        success: true,
        data: { accepted: true, backend: this.backend, protocol: this.protocol, conversationId: convBefore || null },
      };
    }
    throw new Error(`Command '${type}' is not supported in ${this.backend} ${this.protocol} mode`);
  }

  sendUiResponse() {
    throw new Error(`Interactive UI responses are not supported in ${this.backend} ${this.protocol} mode`);
  }

  async shutdown() {
    if (this.closed) return;
    this.closed = true;
    this._killActiveChild();
    this.busy = false;
    this.onExit({ code: 0, signal: null, stderr: '' });
  }
}
