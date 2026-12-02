/**
 * @file src/server.js
 * @description HTTP + SSE bridge server for pi-runner (v0.4.0) with strict Guest/Admin separation,
 * workspace file/Git inspection, host ~/.pi/agent/sessions discovery, Last-Event-ID resume,
 * multiplexed global SSE stream, and standalone single-session Harness HTML UI.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { validateAdminKey, validateSecretKey } from './config.js';
import { createAuthFailureGuard, createRateLimiter, getClientIp, isAuthorizedAdmin, sanitizeIdentifier } from './auth.js';
import { fetchAuthoritativeNodePolicy, validateAndBuildPublicPrompt } from './atlasPolicy.js';
import {
  buildHostCliChildEnv,
  buildPiSpawnSpec,
  hasWorkspaceMcpConfig,
  probeAgyBinary,
  probeCliBinary,
  probePiBinary,
  removeWorkspaceMcpConfig,
  writeWorkspaceMcpConfig,
} from './sandbox.js';
import { PiRpcProcess } from './rpcBridge.js';
import {
  OneShotCliProcess,
  STREAM_JSON_BACKENDS,
  StreamJsonCliProcess,
  loadSavedStreamSessionId,
  runStreamJsonOnce,
  saveStreamSessionId,
} from './streamJsonBridge.js';
import { JsonRpcStdioProcess } from './acpBridge.js';
import { BACKEND_IDS, createBackendManager, isValidProtocol } from './backendRegistry.js';
import { renderAdminDashboardHtml } from './adminUi.js';
import { TerminalPassthroughProcess, getTerminalPtyBackend } from './terminalBridge.js';
import { createFnEngine } from './routes/fn.js';
import { renderTerminalHtml } from './terminalUi.js';
import { renderSingleSessionHtml } from './sessionUi.js';
import { renderOverviewHtml } from './overviewUi.js';
import {
  buildSessionOverviewItem,
  buildSessionTraceDetail,
  createSessionTrace,
  recordContextEvent,
  recordPrompt,
  recordSessionEvent,
  setTraceModel,
  setTraceTitle,
} from './traceTracker.js';
import { renderStandaloneEditorHtml } from './editorUi.js';
import {
  createWorkspaceEntry,
  deleteWorkspaceFile,
  inspectWorkspaceGit,
  listHostPiSessions,
  listWorkspaceFiles,
  readGitHeadFile,
  readWorkspaceFilePreview,
  resolveSafeWorkspacePath,
  runWorkspaceCommand,
  writeWorkspaceFile,
} from './workspaceTools.js';

const MAX_TEXT_CHARS = 256 * 1024; // 256 KB
const MAX_MODIFIED_FILES = 500;
const MAX_PENDING_UI = 100;
const MAX_SSE_BUFFER_BYTES = 512 * 1024; // 512 KB backpressure cap
const STOP_REGEX_TAIL_CHARS = 8192;

function appendBounded(current, delta, maxChars = MAX_TEXT_CHARS) {
  const next = current + delta;
  if (next.length <= maxChars) return next;
  return next.slice(next.length - maxChars);
}

function corsHeaders(corsOrigin) {
  const h = {
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Pi-Admin-Key, Last-Event-ID, X-Elyfn-Async, Prefer',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  };
  if (corsOrigin) {
    h['Access-Control-Allow-Origin'] = corsOrigin;
  }
  return h;
}

function buildUiCsp(frameAncestors, { monacoBaseUrl = '' } = {}) {
  let monacoOrigin = '';
  if (monacoBaseUrl) {
    try {
      monacoOrigin = new URL(monacoBaseUrl).origin;
    } catch {
      monacoOrigin = '';
    }
  }
  const extraOrigin = monacoOrigin ? ` ${monacoOrigin}` : '';
  const workerDirective = monacoOrigin ? ` worker-src 'self' blob:${extraOrigin};` : '';
  return [
    "default-src 'self'",
    `script-src 'self' 'unsafe-inline'${extraOrigin}`,
    `style-src 'self' 'unsafe-inline'${extraOrigin}`,
    "img-src 'self' data:",
    `font-src 'self' data:${extraOrigin}`,
    "connect-src 'self'",
    ...(workerDirective ? [workerDirective.trim().replace(/;$/, '')] : []),
    "object-src 'none'",
    "base-uri 'none'",
    `frame-ancestors ${frameAncestors || "'self'"}`,
  ].join('; ');
}

function parseHostHeaderHostname(rawHost) {
  if (rawHost === undefined || rawHost === null) return '';
  const s = String(rawHost).trim();
  if (!s) return '';
  if (/[\s\r\n/\\@]/.test(s)) return null;
  if (s.startsWith('[')) {
    const m = s.match(/^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/);
    if (!m) return null;
    if (m[2] !== undefined) {
      const port = Number(m[2]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
    return m[1].toLowerCase();
  }
  const colonCount = (s.match(/:/g) || []).length;
  if (colonCount > 1) {
    // Bare IPv6 without brackets
    if (!/^[0-9a-fA-F:.]+$/.test(s)) return null;
    return s.toLowerCase();
  }
  const [hostPart, portPart] = s.split(':');
  if (!hostPart) return null;
  if (portPart !== undefined) {
    if (!/^\d{1,5}$/.test(portPart)) return null;
    const port = Number(portPart);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  if (!/^[a-zA-Z0-9.-]+$/.test(hostPart)) return null;
  return hostPart.toLowerCase();
}

function sendJson(res, status, payload, corsOrigin = '') {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...corsHeaders(corsOrigin),
  });
  res.end(body);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function writeSseEvent(res, eventName, data, seqId = null) {
  if (res.writableEnded || res.destroyed) return false;
  if (typeof res.writableLength === 'number' && res.writableLength > MAX_SSE_BUFFER_BYTES) {
    try { res.end(); } catch {}
    return false;
  }
  const idPrefix = seqId !== null && seqId !== undefined ? `id: ${seqId}\n` : '';
  try {
    res.write(`${idPrefix}event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    try { res.destroy(); } catch {}
    return false;
  }
}

export function extractTextDelta(ev) {
  if (!ev || typeof ev !== 'object') return '';
  if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'text_delta') {
    return typeof ev.assistantMessageEvent.delta === 'string' ? ev.assistantMessageEvent.delta : '';
  }
  if (ev.type === 'text_delta' && typeof ev.delta === 'string') {
    return ev.delta;
  }
  return '';
}

export function extractThinkingDelta(ev) {
  if (!ev || typeof ev !== 'object') return '';
  if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'thinking_delta') {
    return typeof ev.assistantMessageEvent.delta === 'string' ? ev.assistantMessageEvent.delta : '';
  }
  if (ev.type === 'thinking_delta' && typeof ev.delta === 'string') {
    return ev.delta;
  }
  return '';
}

const MAX_STOP_REGEX_LENGTH = 100;

/**
 * Static ReDoS detector for user-supplied stopRegex patterns.
 * Rejects backreferences, stacked quantifiers, nested quantifiers inside quantified groups
 * (e.g. `(a+)+`, `([a-z]+)*`, `(a|aa)+`), and overly long patterns.
 */
export function isUnsafeStopRegexPattern(pattern) {
  if (typeof pattern !== 'string' || !pattern || pattern.length > MAX_STOP_REGEX_LENGTH) {
    return true;
  }
  // Reject numeric backreferences (classic exponential backtracking vector)
  if (/\\[1-9]/.test(pattern)) return true;

  // Walk the pattern tracking character classes and group nesting depth
  const stack = []; // { hasQuantifier: boolean, hasAlternation: boolean }
  let inCharClass = false;
  let i = 0;

  function isQuantifierAt(idx) {
    const ch = pattern[idx];
    if (ch === '+' || ch === '*') return true;
    if (ch === '{') {
      const rest = pattern.slice(idx);
      return /^\{\d+(?:,\d*)?\}/.test(rest);
    }
    return false;
  }

  function quantifierLengthAt(idx) {
    const ch = pattern[idx];
    if (ch === '+' || ch === '*' || ch === '?') return 1;
    if (ch === '{') {
      const m = pattern.slice(idx).match(/^\{\d+(?:,\d*)?\}/);
      return m ? m[0].length : 0;
    }
    return 0;
  }

  let prevWasQuantifier = false;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '\\') {
      i += 2;
      prevWasQuantifier = false;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      i += 1;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      i += 1;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      i += 1;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === '|') {
      if (stack.length > 0) {
        stack[stack.length - 1].hasAlternation = true;
      }
      i += 1;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === ')') {
      const grp = stack.pop();
      const nextIdx = i + 1;
      if (grp && isQuantifierAt(nextIdx)) {
        // Quantified group containing an inner quantifier or alternation -> reject ReDoS risk
        if (grp.hasQuantifier || grp.hasAlternation) {
          return true;
        }
        // Mark parent group as containing a quantifier
        if (stack.length > 0) {
          stack[stack.length - 1].hasQuantifier = true;
        }
      } else if (grp && grp.hasQuantifier && stack.length > 0) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      i += 1;
      prevWasQuantifier = false;
      continue;
    }
    const qLen = quantifierLengthAt(i);
    if (qLen > 0) {
      // Allow lazy modifier `?` immediately after a quantifier, reject stacked quantifiers
      if (ch === '?' && prevWasQuantifier) {
        i += 1;
        prevWasQuantifier = false;
        continue;
      }
      if (prevWasQuantifier) {
        return true;
      }
      if (ch !== '?' && stack.length > 0) {
        stack[stack.length - 1].hasQuantifier = true;
      }
      i += qLen;
      prevWasQuantifier = true;
      continue;
    }
    i += 1;
    prevWasQuantifier = false;
  }

  return false;
}

export function compileStopRegex(pattern) {
  if (!pattern || typeof pattern !== 'string') return null;
  const trimmed = pattern.trim();
  if (!trimmed || isUnsafeStopRegexPattern(trimmed)) return null;
  try {
    return new RegExp(trimmed);
  } catch {
    return null;
  }
}

function resolveAllowedWorkdir(rawWorkdir, allowedRoots = []) {
  const resolved = path.resolve(String(rawWorkdir));
  const roots = Array.isArray(allowedRoots) && allowedRoots.length > 0 ? allowedRoots : [];
  for (const root of roots) {
    const canonicalRoot = path.resolve(root);
    const rel = path.relative(canonicalRoot, resolved);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      const safe = resolveSafeWorkspacePath(canonicalRoot, rel);
      if (safe) return { ok: true, dir: safe };
    }
  }
  return {
    ok: false,
    status: 403,
    error: 'Forbidden: workdir is outside PI_ALLOWED_WORKDIR_ROOTS',
  };
}

const SCOPED_TRIGGER_FORBIDDEN_PARAMS = [
  'workdir',
  'backend',
  'protocol',
  'dangerouslySkipPermissions',
  'toolProfile',
  'stopCondition',
  'runtimeLlmOverride',
  'llmApiKey',
  'llmApiKeyEnv',
  'permissionMode',
  'sandbox',
  'agyMode',
  'zcodeProtocol',
];

function normalizeStopCondition(raw) {
  if (!raw || typeof raw !== 'object') {
    return { maxTurns: 0, stopRegex: '', maxDurationMs: 0, autoApproveUi: true };
  }
  const maxTurns =
    Number.isFinite(Number(raw.maxTurns)) && Number(raw.maxTurns) > 0
      ? Math.min(200, Math.floor(Number(raw.maxTurns)))
      : 0;
  const maxDurationMs =
    Number.isFinite(Number(raw.maxDurationMs)) && Number(raw.maxDurationMs) > 0
      ? Math.min(3_600_000, Math.floor(Number(raw.maxDurationMs)))
      : 0;
  const rawRegex = typeof raw.stopRegex === 'string' ? raw.stopRegex.trim() : '';
  const stopRegex = rawRegex && !isUnsafeStopRegexPattern(rawRegex) ? rawRegex.slice(0, MAX_STOP_REGEX_LENGTH) : '';
  const autoApproveUi = raw.autoApproveUi !== false;
  return { maxTurns, stopRegex, maxDurationMs, autoApproveUi };
}

function parseAfterSeq(req, urlObj) {
  const hdr = req.headers['last-event-id'];
  const q = urlObj.searchParams.get('afterSeq');
  const raw = q !== null ? q : typeof hdr === 'string' ? hdr : '';
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

export function createPiRunnerServer(config, deps = {}) {
  if (config?.noAuth === true) {
    console.warn('WARN: [pi-runner] RUNNING IN EXPLICIT NO-AUTH MODE (CI/SELF-TEST ONLY)');
  } else if (deps.allowTestKey !== true) {
    const keyCheck = validateAdminKey(config?.adminKey);
    if (!keyCheck.ok) {
      throw new Error(keyCheck.error);
    }
    if (config?.fnAdminKey) {
      const fnKeyCheck = validateSecretKey(config.fnAdminKey, 'PI_FN_ADMIN_KEY');
      if (!fnKeyCheck.ok) {
        throw new Error(fnKeyCheck.error);
      }
    }
  }
  const allowedWorkdirRoots =
    Array.isArray(config?.allowedWorkdirRoots) && config.allowedWorkdirRoots.length > 0
      ? config.allowedWorkdirRoots.map((r) => path.resolve(r))
      : [path.resolve(config.workspacesDir)];
  const fetcher = deps.fetcher || fetch;
  const spawnSpecBuilder = deps.buildSpawnSpec || buildPiSpawnSpec;
  const backendManager = createBackendManager(config, {
    probePiBinary: deps.probePiBinary,
    probeAgyBinary: deps.probeAgyBinary,
    probeCliBinary: deps.probeCliBinary,
  });
  const SUPPORTED_BACKENDS = new Set(BACKEND_IDS);
  const activeSseKeepAlives = new Set();
  function normalizeBackend(raw, fallback = null) {
    if (!raw) return fallback;
    const norm = String(raw).trim().toLowerCase();
    return SUPPORTED_BACKENDS.has(norm) ? norm : fallback;
  }
  async function getAllBackendStatuses(force = false) {
    return backendManager.probeAll(force);
  }
  const publicRateCheck = createRateLimiter(config.publicRateLimitPerMin);
  const adminAuthGuard = createAuthFailureGuard();
  const fnEngine = createFnEngine(config, { adminAuthGuard, buildUiCsp });

  fs.mkdirSync(config.sessionsDir, { recursive: true });
  fs.mkdirSync(config.workspacesDir, { recursive: true });

  /** @type {Map<string, any>} */
  const publicRuns = new Map();
  /** @type {Map<string, any>} */
  const adminSessions = new Map();
  /** @type {Set<http.ServerResponse>} */
  const globalMuxSubscribers = new Set();
  const globalMuxEvents = [];

  const startedAt = Date.now();
  let globalSeq = 0;

  function getSessionKey(room, nodeId) {
    return `${room}::${nodeId}`;
  }

  function getSessionDir(room, nodeId) {
    if (config.useHostSessions) {
      return config.sessionsDir;
    }
    const safeRoom = room.replace(/\//g, '__');
    return path.join(config.sessionsDir, safeRoom, nodeId);
  }

  function getAdminWorkspaceDir(room, nodeId) {
    const safeRoom = room.replace(/\//g, '__');
    return path.join(config.workspacesDir, 'admin', safeRoom, nodeId);
  }

  function evictFinishedPublicRuns() {
    if (publicRuns.size < config.maxPublicRuns) return true;
    for (const [k, run] of publicRuns.entries()) {
      if (run.status !== 'running') {
        publicRuns.delete(k);
        if (publicRuns.size < config.maxPublicRuns) return true;
      }
    }
    return publicRuns.size < config.maxPublicRuns;
  }

  function broadcastSse(subscribers, eventName, data, seqId = null) {
    for (const res of Array.from(subscribers)) {
      if (res.writableEnded || res.destroyed) {
        subscribers.delete(res);
        continue;
      }
      const ok = writeSseEvent(res, eventName, data, seqId);
      if (!ok) {
        subscribers.delete(res);
      }
    }
  }

  function pushSessionEvent(state, eventName, payload) {
    const seq = ++state.eventSeq;
    const envelope = { seq, eventName, payload };
    state.events.push(envelope);
    if (state.events.length > 300) state.events.shift();
    broadcastSse(state.subscribers, eventName, payload, seq);
    const mSeq = ++globalSeq;
    const muxPayload = { room: state.room, nodeId: state.nodeId, seq, eventName, payload };
    globalMuxEvents.push({ seq: mSeq, eventName: 'mux_event', payload: muxPayload });
    if (globalMuxEvents.length > 300) globalMuxEvents.shift();
    if (globalMuxSubscribers.size > 0) {
      broadcastSse(globalMuxSubscribers, 'mux_event', muxPayload, mSeq);
    }
  }

  function clearSessionStopTimer(state) {
    if (state.stopTimer) {
      clearTimeout(state.stopTimer);
      state.stopTimer = null;
    }
  }

  function triggerStopCondition(state, reason) {
    if (state.stopTriggered || state.status !== 'running') return;
    state.stopTriggered = true;
    state.lastStopReason = reason;
    clearSessionStopTimer(state);
    recordContextEvent(state.trace, { label: '停止条件', text: reason });
    pushSessionEvent(state, 'pi_event', {
      type: 'stop_condition_triggered',
      reason,
      turnCount: state.turnCount,
    });
    if (state.proc && !state.proc.closed) {
      void state.proc
        .sendCommand({ type: 'abort' }, 8_000)
        .catch(() => {})
        .finally(() => {
          state.status = 'idle';
        });
    } else {
      state.status = 'idle';
    }
  }

  function buildReferenceContext(referenceSessions) {
    if (!Array.isArray(referenceSessions) || referenceSessions.length === 0) return '';
    const blocks = [];
    for (const ref of referenceSessions.slice(0, 5)) {
      if (!ref || typeof ref !== 'object') continue;
      const r = sanitizeIdentifier(String(ref.room || ''), true);
      const n = sanitizeIdentifier(String(ref.nodeId || ''), false);
      if (!r || !n) continue;
      const s = adminSessions.get(getSessionKey(r, n));
      if (!s) continue;
      const snippet = String(s.outputText || '').trim().slice(-2000);
      if (snippet) {
        blocks.push(`[Referenced Session ${r}/${n} (${s.status})]\n${snippet}`);
      }
    }
    return blocks.length > 0 ? `${blocks.join('\n\n')}\n\n---\n\n` : '';
  }

  function getOrCreateAdminSession(room, nodeId, opts = {}) {
    const key = getSessionKey(room, nodeId);
    const requestedBackend = normalizeBackend(opts.backend, null);
    const requestedProtoRaw = typeof opts.protocol === 'string' && opts.protocol.trim() ? opts.protocol.trim().toLowerCase() : '';
    let session = adminSessions.get(key);
    if (session && session.proc && !session.proc.closed) {
      const sameBackend = !requestedBackend || session.backend === requestedBackend;
      const sameProto = !requestedProtoRaw || session.protocol === requestedProtoRaw;
      if (sameBackend && sameProto) {
        return { ok: true, session };
      }
      clearSessionStopTimer(session);
      void session.proc.shutdown(1000);
      adminSessions.delete(key);
      session = null;
    }
    const backend = requestedBackend || backendManager.getDefaultBackend() || 'pi';
    const backendCfg = backendManager.getBackendConfig(backend);
    if (backendCfg && backendCfg.enabled === false) {
      return { ok: false, status: 403, error: `Backend '${backend}' is currently disabled in Agent Gateway settings` };
    }
    const protocol =
      requestedProtoRaw && isValidProtocol(backend, requestedProtoRaw)
        ? requestedProtoRaw
        : backendCfg?.protocol || (backend === 'pi' ? 'pi-rpc' : 'stream-json');

    if (adminSessions.size >= config.maxAdminSessions && !session) {
      let lruKey = null;
      let lruTime = Infinity;
      for (const [k, s] of adminSessions.entries()) {
        if (s.status !== 'running' && s.lastActivityAt < lruTime) {
          lruTime = s.lastActivityAt;
          lruKey = k;
        }
      }
      if (!lruKey) {
        return {
          ok: false,
          status: 429,
          error: `Max active admin sessions (${config.maxAdminSessions}) reached; abort or reset an active session first`,
        };
      }
      const old = adminSessions.get(lruKey);
      clearSessionStopTimer(old);
      void old?.proc?.shutdown(1000);
      adminSessions.delete(lruKey);
    }

    const sessionDir = getSessionDir(room, nodeId);
    let workspaceDir = getAdminWorkspaceDir(room, nodeId);
    if (opts.workdir) {
      const checked = resolveAllowedWorkdir(opts.workdir, allowedWorkdirRoots);
      if (!checked.ok) {
        return { ok: false, status: checked.status, error: checked.error };
      }
      workspaceDir = checked.dir;
    }
    const subscribers = session ? session.subscribers : new Set();

    const state = {
      key,
      room,
      nodeId,
      backend,
      protocol,
      sessionDir,
      workspaceDir,
      status: 'idle',
      outputText: '',
      thinkingText: '',
      turnCount: 0,
      eventSeq: 0,
      stopCondition: normalizeStopCondition(opts.stopCondition),
      stopRegexCompiled: compileStopRegex(normalizeStopCondition(opts.stopCondition).stopRegex),
      stopTriggered: false,
      lastStopReason: '',
      stopTimer: null,
      modifiedFiles: new Set(),
      pendingUiRequests: new Map(),
      events: [],
      subscribers,
      lastActivityAt: Date.now(),
      isolated: 'direct',
      proc: null,
      // Per-turn output tracking — pi CLI silently swallows LLM errors (e.g. 401/Forbidden,
      // quota, bad model) by ending the turn with an empty assistant message and
      // usage.totalTokens === 0, emitting no error event at all. We track whether the
      // current turn produced ANY output (text / thinking / tool activity) so we can
      // synthesize an explicit llm_error event when it did not.
      turnHadOutput: false,
      turnAssistantUsage: null,
      trace: createSessionTrace({
        room,
        nodeId,
        backend,
        protocol,
        provider: opts.provider || backendCfg?.provider || '',
        model: opts.model || backendCfg?.model || '',
      }),
    };

    const handleSessionEvent = (ev) => {
        state.lastActivityAt = Date.now();
        const delta = extractTextDelta(ev);
        if (delta) { state.outputText = appendBounded(state.outputText, delta, MAX_TEXT_CHARS); state.turnHadOutput = true; }
        const tDelta = extractThinkingDelta(ev);
        if (tDelta) { state.thinkingText = appendBounded(state.thinkingText, tDelta, MAX_TEXT_CHARS); state.turnHadOutput = true; }

        // Capture assistant usage so we can tell a swallowed LLM error from a legitimately
        // terse reply. An assistant message with empty text content AND usage.totalTokens===0
        // means the upstream LLM produced nothing — almost always an auth/quota/model error.
        if ((ev?.type === 'message_end' || ev?.type === 'turn_end') && ev.message?.role === 'assistant') {
          const msg = ev.message;
          if (msg.provider) state.lastProvider = String(msg.provider);
          if (msg.model) state.lastModelId = String(msg.model);
          const usage = msg.usage || {};
          const usageEmpty = Number(usage.totalTokens || 0) === 0;
          const hasTextContent = Array.isArray(msg.content) && msg.content.some(
            (part) => part && (part.type === 'text' ? String(part.text || '').trim().length > 0 : part.type !== 'text')
          );
          state.turnHadOutput = state.turnHadOutput || hasTextContent;
          state.turnAssistantUsage = {
            totalTokens: Number(usage.totalTokens || 0),
            usageEmpty,
            hasTextContent,
          };
        }

        if (ev?.type === 'tool_execution_start' || ev?.type === 'tool_execution_end') {
          state.turnHadOutput = true;
          const tName = String(ev.toolName || ev.name || '').toLowerCase();
          if (tName === 'write' || tName === 'edit' || tName === 'str_replace_editor' || tName === 'write_to_file' || tName === 'edit_file' || tName === 'replace_file_content' || tName === 'multi_replace_file_content' || tName === 'create_file') {
            const p = ev.args?.path || ev.input?.path || ev.path || '';
            if (typeof p === 'string' && p.trim()) {
              if (state.modifiedFiles.size >= MAX_MODIFIED_FILES) {
                const oldest = state.modifiedFiles.values().next().value;
                if (oldest !== undefined) state.modifiedFiles.delete(oldest);
              }
              state.modifiedFiles.add(p.trim());
            }
            if (ev.type === 'tool_execution_end') {
              pushSessionEvent(state, 'pi_event', {
                type: 'workspace_files_changed',
                files: Array.from(state.modifiedFiles),
                lastFile: typeof p === 'string' ? p.trim() : '',
              });
            }
          }
        }

        // ── Empty-turn LLM error detection ──────────────────────────────────
        // pi CLI does NOT surface upstream LLM errors (401/Forbidden, quota,
        // invalid model, network) as RPC error events. It silently ends the turn
        // with an empty assistant message and usage.totalTokens === 0. If a whole
        // turn produced no text/thinking/tool activity, synthesize an explicit
        // llm_error so the browser console actually shows the failure.
        if (ev?.type === 'turn_end') {
          state.turnCount += 1;
          const usage = state.turnAssistantUsage || {};
          const swallowed =
            !state.turnHadOutput &&
            (usage.usageEmpty === true || usage.totalTokens === 0);
          if (swallowed) {
            const model = state.lastModelId || '';
            pushSessionEvent(state, 'pi_event', {
              type: 'llm_error',
              error: 'LLM returned an empty response (likely auth/quota/model error)',
              hint:
                '上游 LLM 未返回任何内容（常见原因：API Key 失效/无权限、配额耗尽、模型名不可用、网络错误）。' +
                'pi CLI 将该错误静默吞掉，此处由 pi-runner 检测空回合后合成上报。请核对 provider/model 与 apiKey 配置。',
              provider: state.lastProvider || '',
              model,
              turnCount: state.turnCount,
              assistantUsage: state.turnAssistantUsage,
            });
            state.status = 'idle';
          }
          // Reset per-turn trackers at turn boundary
          state.turnHadOutput = false;
          state.turnAssistantUsage = null;
        }

        if (ev?.type === 'extension_ui_request' && ev.id) {
          if (state.stopCondition.autoApproveUi && ev.method === 'confirm') {
            try {
              state.proc?.sendUiResponse({ id: ev.id, confirmed: true });
              pushSessionEvent(state, 'pi_event', {
                type: 'auto_approved_ui',
                id: ev.id,
                title: ev.title || '',
                message: ev.message || '',
              });
            } catch {
              if (state.pendingUiRequests.size >= MAX_PENDING_UI) {
                const oldest = state.pendingUiRequests.keys().next().value;
                if (oldest !== undefined) state.pendingUiRequests.delete(oldest);
              }
              state.pendingUiRequests.set(ev.id, ev);
            }
          } else {
            if (state.pendingUiRequests.size >= MAX_PENDING_UI) {
              const oldest = state.pendingUiRequests.keys().next().value;
              if (oldest !== undefined) state.pendingUiRequests.delete(oldest);
            }
            state.pendingUiRequests.set(ev.id, ev);
          }
        }

        if (ev?.type === 'agent_settled') {
          state.status = 'idle';
          clearSessionStopTimer(state);
        }

        recordSessionEvent(state.trace, ev);
        pushSessionEvent(state, 'pi_event', ev);

        if (state.status === 'running' && !state.stopTriggered) {
          if (state.stopCondition.maxTurns > 0 && state.turnCount >= state.stopCondition.maxTurns) {
            triggerStopCondition(state, `Reached maxTurns (${state.stopCondition.maxTurns})`);
          } else if (state.stopRegexCompiled && delta) {
            if (state.stopRegexCompiled.test(state.outputText.slice(-STOP_REGEX_TAIL_CHARS))) {
              triggerStopCondition(state, `Matched stopRegex /${state.stopCondition.stopRegex}/`);
            }
          }
        }
    };
    const handleSessionExit = (info) => {
      clearSessionStopTimer(state);
      state.status = 'exited';
      state.pendingUiRequests.clear();
      recordSessionEvent(state.trace, { type: 'session_exit', ...info });
      pushSessionEvent(state, 'session_exit', info);
    };

    let proc;
    const effectiveBin = backendCfg?.binPath || config[`${backend}Path`] || backend;
    const effectiveModel = opts.model || backendCfg?.model || '';
    const effectiveAutoApprove =
      opts.dangerouslySkipPermissions !== undefined
        ? Boolean(opts.dangerouslySkipPermissions)
        : Boolean(opts.stopCondition?.autoApproveUi) || Boolean(backendCfg?.autoApprove);

    if (protocol === 'pi-rpc') {
      const spec = spawnSpecBuilder({
        config: { ...config, piPath: effectiveBin },
        mode: 'admin',
        workspaceDir,
        sessionDir,
        sessionName: `${room}/${nodeId}`,
        provider: opts.provider || '',
        model: effectiveModel,
        toolProfile: opts.toolProfile || 'full',
        runtimeLlmOverride: opts.runtimeLlmOverride || null,
        inheritHostHome: opts.inheritHostHome !== false,
      });
      state.isolated = spec.isolated;
      proc = new PiRpcProcess({
        ...spec,
        onEvent: handleSessionEvent,
        onExit: handleSessionExit,
      });
    } else if (protocol === 'stream-json') {
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(sessionDir, { recursive: true });
      state.isolated = 'direct';
      proc = new StreamJsonCliProcess({
        backend,
        binPath: effectiveBin,
        cwd: workspaceDir,
        env: buildHostCliChildEnv(process.env, workspaceDir, config.allowEnvKeys, opts.runtimeLlmOverride || null, opts.inheritHostHome !== false),
        sessionDir,
        model: effectiveModel,
        effort: opts.effort || backendCfg?.effort || '',
        agent: opts.agent || backendCfg?.agent || '',
        mode: opts.agyMode || (backend === 'agy' ? backendCfg?.permissionMode : '') || '',
        permissionMode: opts.permissionMode || backendCfg?.permissionMode || '',
        dangerouslySkipPermissions: effectiveAutoApprove,
        sandbox: Boolean(opts.sandbox),
        printTimeout: opts.printTimeout || config.agyPrintTimeout || '10m',
        maxTurns: opts.stopCondition?.maxTurns || 0,
        isolated: 'direct',
        onEvent: handleSessionEvent,
        onExit: handleSessionExit,
      });
    } else if (protocol === 'acp' || protocol === 'app-server') {
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(sessionDir, { recursive: true });
      state.isolated = 'direct';
      proc = new JsonRpcStdioProcess({
        backend,
        protocol,
        binPath: effectiveBin,
        cwd: workspaceDir,
        env: buildHostCliChildEnv(process.env, workspaceDir, config.allowEnvKeys, opts.runtimeLlmOverride || null, opts.inheritHostHome !== false),
        sessionDir,
        provider: opts.provider || backendCfg?.provider || '',
        model: effectiveModel,
        autoApprove: effectiveAutoApprove,
        isolated: 'direct',
        onEvent: handleSessionEvent,
        onExit: handleSessionExit,
      });
    } else if (protocol === 'terminal') {
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(sessionDir, { recursive: true });
      state.isolated = 'direct';
      proc = new TerminalPassthroughProcess({
        backend,
        binPath: effectiveBin,
        cwd: workspaceDir,
        env: buildHostCliChildEnv(process.env, workspaceDir, config.allowEnvKeys, opts.runtimeLlmOverride || null, opts.inheritHostHome !== false),
        usePty: opts.usePty !== false,
        isolated: 'direct',
        onEvent: handleSessionEvent,
        onExit: handleSessionExit,
      });
    } else {
      // `oneshot-json` or `headless`
      fs.mkdirSync(workspaceDir, { recursive: true });
      fs.mkdirSync(sessionDir, { recursive: true });
      state.isolated = 'direct';
      proc = new OneShotCliProcess({
        backend,
        protocol,
        binPath: effectiveBin,
        cwd: workspaceDir,
        env: buildHostCliChildEnv(process.env, workspaceDir, config.allowEnvKeys, opts.runtimeLlmOverride || null, opts.inheritHostHome !== false),
        sessionDir,
        model: effectiveModel,
        effort: opts.effort || backendCfg?.effort || '',
        agent: opts.agent || backendCfg?.agent || '',
        mode: opts.agyMode || (backend === 'agy' ? backendCfg?.permissionMode : '') || '',
        permissionMode: opts.permissionMode || backendCfg?.permissionMode || '',
        dangerouslySkipPermissions: effectiveAutoApprove,
        sandbox: Boolean(opts.sandbox),
        printTimeout: opts.printTimeout || config.agyPrintTimeout || '10m',
        maxTurns: opts.stopCondition?.maxTurns || 0,
        isolated: 'direct',
        onEvent: handleSessionEvent,
        onExit: handleSessionExit,
      });
    }
    proc.start();
    state.proc = proc;
    adminSessions.set(key, state);
    return { ok: true, session: state };
  }

  async function handlePublicRun(req, res, room, nodeId) {
    // SECURITY: use the same trusted-IP resolution as the admin lockout.
    // Reading XFF index 0 here let an attacker rotate the rate-limit key per
    // request and bypass the public limiter entirely.
    if (!config.publicEnabled) {
      return sendJson(
        res,
        403,
        { ok: false, error: 'Public guest execution is disabled on this server (set PI_PUBLIC_ENABLED=true with sandbox to enable)' },
        config.corsOrigin
      );
    }
    const clientIp = getClientIp(req, { trustProxyHops: config.trustProxyHops, trustedProxies: config.trustedProxies, trustXRealIp: config.trustXRealIp });
    const rate = publicRateCheck(`${clientIp}:${room}:${nodeId}`);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      return sendJson(res, 429, { ok: false, error: 'Rate limit exceeded for public agent invocation' }, config.corsOrigin);
    }

    if (!evictFinishedPublicRuns()) {
      return sendJson(
        res,
        429,
        { ok: false, error: `Public runner pool full (${config.maxPublicRuns} active runs)` },
        config.corsOrigin
      );
    }

    let body;
    try {
      body = await readJsonBody(req, config.maxBodyBytes);
    } catch (err) {
      return sendJson(res, err.status || 400, { ok: false, error: err.message }, config.corsOrigin);
    }

    const policyRes = await fetchAuthoritativeNodePolicy({
      atlasBaseUrl: config.atlasBaseUrl,
      atlasAgentApiKey: config.atlasAgentApiKey,
      room,
      nodeId,
      fetcher,
    });
    if (!policyRes.ok) {
      return sendJson(res, policyRes.status, { ok: false, error: policyRes.error }, config.corsOrigin);
    }

    const promptRes = validateAndBuildPublicPrompt(policyRes.policy, body.inputs);
    if (!promptRes.ok) {
      return sendJson(res, promptRes.status, { ok: false, error: promptRes.error }, config.corsOrigin);
    }

    const runId = `pub-${Date.now().toString(36)}-${crypto.randomBytes(16).toString('hex')}`;
    const workspaceDir = path.join(config.workspacesDir, 'public', runId);

    const run = {
      runId,
      mode: 'public',
      room,
      nodeId,
      status: 'running',
      outputText: '',
      error: '',
      eventSeq: 0,
      events: [],
      subscribers: new Set(),
      createdAt: Date.now(),
      finishedAt: null,
      isolated: 'direct',
      proc: null,
    };
    publicRuns.set(runId, run);

    const finishRun = (status, errMsg = '') => {
      if (run.finishedAt) return;
      run.status = status;
      if (errMsg) run.error = errMsg;
      run.finishedAt = Date.now();
      clearTimeout(runTimeout);
      broadcastSse(
        run.subscribers,
        'done',
        { runId, status: run.status, outputText: run.outputText, error: run.error },
        ++run.eventSeq
      );
      for (const sub of Array.from(run.subscribers)) {
        try {
          sub.end();
        } catch {
          // ignore
        }
      }
      run.subscribers.clear();
      void run.proc?.shutdown(1500).finally(() => {
        fs.rm(workspaceDir, { recursive: true, force: true }, () => {});
      });
    };

    const runTimeout = setTimeout(() => {
      finishRun('timeout', `Public run exceeded timeout (${config.publicTimeoutMs}ms)`);
    }, config.publicTimeoutMs);
    runTimeout.unref?.();

    let spec;
    try {
      spec = spawnSpecBuilder({
        config,
        mode: 'public',
        workspaceDir,
        provider: policyRes.policy.provider,
        model: policyRes.policy.model,
        toolProfile: policyRes.policy.toolProfile,
      });
    } catch (err) {
      finishRun('failed', err instanceof Error ? err.message : String(err));
      return sendJson(res, 500, { ok: false, error: run.error }, config.corsOrigin);
    }
    run.isolated = spec.isolated;

    const proc = new PiRpcProcess({
      ...spec,
      onEvent: (ev) => {
        const delta = extractTextDelta(ev);
        if (delta) run.outputText = appendBounded(run.outputText, delta, MAX_TEXT_CHARS);
        const seq = ++run.eventSeq;
        run.events.push({ seq, eventName: 'pi_event', payload: ev });
        if (run.events.length > 300) run.events.shift();
        broadcastSse(run.subscribers, 'pi_event', ev, seq);
        if (ev?.type === 'agent_settled') {
          finishRun('completed');
        } else if (ev?.type === 'runner_error') {
          finishRun('failed', ev.error || 'pi process error');
        }
      },
      onExit: (info) => {
        if (!run.finishedAt) {
          finishRun(
            info.code === 0 ? 'completed' : 'failed',
            info.code === 0 ? '' : info.stderr || `Exited with code ${info.code}`
          );
        }
      },
    });
    run.proc = proc;
    proc.start();

    proc
      .sendCommand({ type: 'prompt', message: promptRes.prompt }, config.publicTimeoutMs)
      .then((resp) => {
        if (resp?.data?.disposition === 'handled') {
          finishRun('completed');
        }
      })
      .catch((err) => {
        finishRun('failed', err instanceof Error ? err.message : String(err));
      });

    return sendJson(
      res,
      202,
      {
        ok: true,
        runId,
        mode: 'public',
        room,
        nodeId,
        isolated: run.isolated,
        allowedInputPorts: policyRes.policy.allowedInputPorts,
        streamUrl: `/pi/runs/${runId}/stream`,
      },
      config.corsOrigin
    );
  }

  function handleSseStream(req, res, subscribers, initialEnvelopes, afterSeq = 0, alreadyFinishedPayload = null) {
    const sseHeaders = {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    };
    if (config.corsOrigin) {
      sseHeaders['Access-Control-Allow-Origin'] = config.corsOrigin;
    }
    res.writeHead(200, sseHeaders);
    res.write(': connected\n\n');

    for (const env of initialEnvelopes) {
      if (env.seq > afterSeq) {
        if (!writeSseEvent(res, env.eventName, env.payload, env.seq)) return;
      }
    }

    if (alreadyFinishedPayload) {
      writeSseEvent(res, 'done', alreadyFinishedPayload);
      res.end();
      return;
    }

    subscribers.add(res);
    const keepAlive = setInterval(() => {
      if (res.writableEnded || res.destroyed) {
        clearInterval(keepAlive);
        activeSseKeepAlives.delete(keepAlive);
        subscribers.delete(res);
        return;
      }
      if (typeof res.writableLength === 'number' && res.writableLength > MAX_SSE_BUFFER_BYTES) {
        clearInterval(keepAlive);
        activeSseKeepAlives.delete(keepAlive);
        subscribers.delete(res);
        try { res.end(); } catch {}
        return;
      }
      try {
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(keepAlive);
        activeSseKeepAlives.delete(keepAlive);
        subscribers.delete(res);
      }
    }, 15_000);
    keepAlive.unref?.();
    activeSseKeepAlives.add(keepAlive);

    const cleanup = () => {
      clearInterval(keepAlive);
      activeSseKeepAlives.delete(keepAlive);
      subscribers.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
  }

  const server = http.createServer(async (req, res) => {
    try {
    // Optional Host header allowlist (rejects empty or malformed Host when PI_ALLOWED_HOSTS is configured; supports IPv6)
    const parsedHost = parseHostHeaderHostname(req.headers.host);
    if (parsedHost === null) {
      return sendJson(res, 400, { ok: false, error: 'Malformed Host header' }, config.corsOrigin);
    }
    if (Array.isArray(config.allowedHosts) && config.allowedHosts.length > 0) {
      if (!parsedHost) {
        return sendJson(res, 403, { ok: false, error: 'Missing Host header (required by PI_ALLOWED_HOSTS)' }, config.corsOrigin);
      }
      if (!['127.0.0.1', 'localhost', '::1'].includes(parsedHost) && !config.allowedHosts.includes(parsedHost)) {
        return sendJson(res, 403, { ok: false, error: `Host '${parsedHost}' is not in PI_ALLOWED_HOSTS` }, config.corsOrigin);
      }
    }

    const method = req.method || 'GET';
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        ...corsHeaders(config.corsOrigin),
      });
      res.end();
      return;
    }

    let urlObj;
    try {
      urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    } catch {
      return sendJson(res, 400, { ok: false, error: 'Invalid request URL or Host header' }, config.corsOrigin);
    }
    const pathname = urlObj.pathname;

    // ── Minimal Health endpoint (no host paths, versions, or synchronous probing) ──
    if (method === 'GET' && (pathname === '/pi/health' || pathname === '/health')) {
      return sendJson(
        res,
        200,
        {
          ok: true,
          service: 'pi-runner',
          no_auth: Boolean(config.noAuth),
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          terminalPtyBackend: getTerminalPtyBackend(),
          fnPools: fnEngine.stats(),
        },
        config.corsOrigin
      );
    }

    // ── Session Overview & Multi-Lane Timeline Console (`/pi/overview`) ──
    if (method === 'GET' && (pathname === '/pi/overview' || pathname === '/pi/overview/' || pathname === '/pi/timeline' || pathname === '/pi/timeline/' || pathname === '/pi/traces')) {
      const html = renderOverviewHtml({ standalonePreview: false });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': buildUiCsp(config.frameAncestors),
      });
      res.end(html);
      return;
    }

    // ── Room-Scoped Session Overview & Timeline Console (`/room/:room`, `/pi/room/:room`) ──
    const roomViewMatch = pathname.match(/^\/(?:pi\/)?room\/(.+?)\/?$/);
    if (method === 'GET' && roomViewMatch) {
      const room = sanitizeIdentifier(roomViewMatch[1], true);
      if (!room) {
        return sendJson(res, 400, { ok: false, error: 'Invalid room' }, config.corsOrigin);
      }
      const html = renderOverviewHtml({ standalonePreview: false, room });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': buildUiCsp(config.frameAncestors),
      });
      res.end(html);
      return;
    }

    // ── Standalone Agent Gateway Management Console (`/pi/admin-ui`) ───
    if (method === 'GET' && (pathname === '/pi/admin-ui' || pathname === '/pi/admin-ui/' || pathname === '/pi/backends')) {
      const html = renderAdminDashboardHtml();
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': buildUiCsp(config.frameAncestors),
      });
      res.end(html);
      return;
    }

    // ── Standalone Web Terminal Passthrough Page (`/pi/terminal/:room/:nodeId`) ──
    const termMatch = pathname.match(/^\/pi\/terminal\/(.+)\/([^/]+)\/?$/);
    if (method === 'GET' && termMatch) {
      const room = sanitizeIdentifier(termMatch[1], true);
      const nodeId = sanitizeIdentifier(termMatch[2], false);
      if (!room || !nodeId) {
        return sendJson(res, 400, { ok: false, error: 'Invalid room or nodeId' }, config.corsOrigin);
      }
      const html = renderTerminalHtml({ room, nodeId });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': buildUiCsp(config.frameAncestors),
      });
      res.end(html);
      return;
    }

    // ── Standalone Browser File Editor & Git Diff Site (separate path/site) ──
    const editorMatch = pathname.match(/^\/pi\/editor\/(.+)\/([^/]+)\/?$/);
    if (method === 'GET' && editorMatch) {
      const room = sanitizeIdentifier(editorMatch[1], true);
      const nodeId = sanitizeIdentifier(editorMatch[2], false);
      if (!room || !nodeId) {
        return sendJson(res, 400, { ok: false, error: 'Invalid room or nodeId' }, config.corsOrigin);
      }
      const html = renderStandaloneEditorHtml({ room, nodeId, monacoBaseUrl: config.monacoBaseUrl, vscodeRemoteHost: config.vscodeRemoteHost });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': buildUiCsp(config.frameAncestors, { monacoBaseUrl: config.monacoBaseUrl }),
      });
      res.end(html);
      return;
    }

    // ── Single-Session Harness HTML UI (zero embedded secrets) ──────────
    const uiMatch = pathname.match(/^\/pi\/(?:ui|session)\/(.+)\/([^/]+)\/?$/);
    if (method === 'GET' && uiMatch) {
      const room = sanitizeIdentifier(uiMatch[1], true);
      const nodeId = sanitizeIdentifier(uiMatch[2], false);
      if (!room || !nodeId) {
        return sendJson(res, 400, { ok: false, error: 'Invalid room or nodeId' }, config.corsOrigin);
      }
      const html = renderSingleSessionHtml({ room, nodeId });
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': buildUiCsp(config.frameAncestors),
      });
      res.end(html);
      return;
    }

    // ── Guest / Public Restricted Mode ──────────────────────────────────
    const pubRunMatch = pathname.match(/^\/pi\/public\/(.+)\/([^/]+)\/run$/);
    if (method === 'POST' && pubRunMatch) {
      const room = sanitizeIdentifier(pubRunMatch[1], true);
      const nodeId = sanitizeIdentifier(pubRunMatch[2], false);
      if (!room || !nodeId) {
        return sendJson(res, 400, { ok: false, error: 'Invalid room or nodeId' }, config.corsOrigin);
      }
      return handlePublicRun(req, res, room, nodeId);
    }

    const runStreamMatch = pathname.match(/^\/pi\/runs\/([a-zA-Z0-9_-]+)\/stream$/);
    if (method === 'GET' && runStreamMatch) {
      const run = publicRuns.get(runStreamMatch[1]);
      if (!run) {
        return sendJson(res, 404, { ok: false, error: 'Run not found' }, config.corsOrigin);
      }
      const afterSeq = parseAfterSeq(req, urlObj);
      return handleSseStream(
        req,
        res,
        run.subscribers,
        run.events,
        afterSeq,
        run.finishedAt
          ? { runId: run.runId, status: run.status, outputText: run.outputText, error: run.error }
          : null
      );
    }

    const runStatusMatch = pathname.match(/^\/pi\/runs\/([a-zA-Z0-9_-]+)$/);
    if (method === 'GET' && runStatusMatch) {
      const run = publicRuns.get(runStatusMatch[1]);
      if (!run) {
        return sendJson(res, 404, { ok: false, error: 'Run not found' }, config.corsOrigin);
      }
      return sendJson(
        res,
        200,
        {
          ok: true,
          runId: run.runId,
          mode: run.mode,
          room: run.room,
          nodeId: run.nodeId,
          status: run.status,
          isolated: run.isolated,
          outputText: run.outputText,
          error: run.error,
          createdAt: run.createdAt,
          finishedAt: run.finishedAt,
        },
        config.corsOrigin
      );
    }

    // ── High-Privilege Admin Mode (strict PI_ADMIN_KEY auth, or explicit PI_NO_AUTH) ──
    if (pathname.startsWith('/pi/admin/')) {
      let isFullAdmin = false;
      let isScopedFnTrigger = false;
      if (config.noAuth === true) {
        isFullAdmin = true;
      } else {
        if (!config.adminKey) {
          return sendJson(
            res,
            403,
            { ok: false, error: 'PI_ADMIN_KEY is not configured on server (separated from PI_ATLAS_AGENT_API_KEY)' },
            config.corsOrigin
          );
        }
        const adminIp = getClientIp(req, {
          trustProxyHops: config.trustProxyHops,
          trustedProxies: config.trustedProxies,
          trustXRealIp: config.trustXRealIp,
        });
        const lockState = adminAuthGuard.checkLocked(adminIp);
        if (lockState.locked) {
          res.setHeader('Retry-After', String(lockState.retryAfterSec));
          return sendJson(
            res,
            429,
            {
              ok: false,
              error: `Too many failed admin authentication attempts; IP locked for ${lockState.retryAfterSec}s`,
              retryAfterSec: lockState.retryAfterSec,
            },
            config.corsOrigin
          );
        }
        isFullAdmin = isAuthorizedAdmin(req, config.adminKey);
        isScopedFnTrigger =
          !isFullAdmin &&
          Boolean(config.fnTriggerKey) &&
          isAuthorizedAdmin(req, config.fnTriggerKey);
        if (!isFullAdmin && !isScopedFnTrigger) {
          const failRes = adminAuthGuard.recordFailure(adminIp);
          if (failRes.locked) {
            res.setHeader('Retry-After', String(failRes.retryAfterSec));
            return sendJson(
              res,
              429,
              {
                ok: false,
                error: `Too many failed admin authentication attempts; IP locked for ${failRes.retryAfterSec}s`,
                retryAfterSec: failRes.retryAfterSec,
              },
              config.corsOrigin
            );
          }
          return sendJson(
            res,
            401,
            {
              ok: false,
              error: 'Unauthorized: invalid or missing X-Pi-Admin-Key',
              remainingAttempts: failRes.remainingAttempts,
            },
            config.corsOrigin
          );
        }
        adminAuthGuard.recordSuccess(adminIp);
      }

      // Scoped function-worker key (`PI_FN_TRIGGER_KEY`) may only trigger/observe existing sessions,
      // never create new sessions, pass high-risk params, execute arbitrary shell commands,
      // mutate workspace files, or alter backends.
      if (isScopedFnTrigger) {
        const allowedScoped =
          (method === 'GET' && pathname === '/pi/admin/sessions') ||
          /^\/pi\/admin\/sessions\/[^/]+\/[^/]+\/(prompt|steer|follow-up|state|messages|stream|trace)$/.test(pathname) ||
          /^\/pi\/admin\/[^/]+\/[^/]+\/(prompt|steer|follow-up|state|messages|stream|trace)$/.test(pathname);
        if (!allowedScoped) {
          return sendJson(
            res,
            403,
            { ok: false, error: 'Forbidden: scoped PI_FN_TRIGGER_KEY is not permitted on this admin endpoint' },
            config.corsOrigin
          );
        }
      }

      // List all 6 unified CLI backends and their host availability
      if (method === 'GET' && pathname === '/pi/admin/backends') {
        return sendJson(
          res,
          200,
          {
            ok: true,
            version: '1.4.0',
            defaultBackend: backendManager.getDefaultBackend(),
            backends: await getAllBackendStatuses(false),
          },
          config.corsOrigin
        );
      }

      // Force re-probe all 6 host CLIs & protocol capabilities
      if (method === 'POST' && pathname === '/pi/admin/backends/probe') {
        return sendJson(
          res,
          200,
          {
            ok: true,
            version: '1.4.0',
            defaultBackend: backendManager.getDefaultBackend(),
            backends: await getAllBackendStatuses(true),
          },
          config.corsOrigin
        );
      }

      // Persist runtime backend/protocol overrides (`<dataDir>/backends.json`)
      if (method === 'PUT' && pathname === '/pi/admin/backends') {
        let body;
        try {
          body = await readJsonBody(req, config.maxBodyBytes);
          const updated = await backendManager.updateSettings(body);
          return sendJson(res, 200, { ok: true, ...updated }, config.corsOrigin);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : 'Invalid settings' }, config.corsOrigin);
        }
      }

      // List active admin sessions (unified for Canvas, Overview Timeline & Management Console)
      if (method === 'GET' && pathname === '/pi/admin/sessions') {
        const rawRoomFilter = urlObj.searchParams.get('room');
        let roomFilter = '';
        if (rawRoomFilter !== null && rawRoomFilter !== '') {
          roomFilter = sanitizeIdentifier(rawRoomFilter, true);
          if (!roomFilter) {
            return sendJson(res, 400, { ok: false, error: 'Invalid room filter' }, config.corsOrigin);
          }
        }
        const now = Date.now();
        const list = Array.from(adminSessions.values())
          .filter((s) => !roomFilter || s.room === roomFilter)
          .map((s) =>
          buildSessionOverviewItem(
            s.trace,
            {
              backend: s.backend,
              protocol: s.protocol,
              status: s.status,
              isolated: s.isolated,
              turnCount: s.turnCount,
              atlasMcpInjected: hasWorkspaceMcpConfig(s.workspaceDir),
              pendingUiCount: s.pendingUiRequests.size,
              lastActivityAt: s.lastActivityAt,
              modifiedFiles: Array.from(s.modifiedFiles),
            },
            now
          )
        );
        return sendJson(res, 200, { ok: true, sessions: list }, config.corsOrigin);
      }

      // Unified synchronous one-shot CLI endpoint (`/pi/admin/run` + legacy alias `/pi/admin/agy/run`)
      if (method === 'POST' && (pathname === '/pi/admin/run' || pathname === '/pi/admin/agy/run')) {
        let body;
        try {
          body = await readJsonBody(req, config.maxBodyBytes);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' }, config.corsOrigin);
        }
        const rawMsg = String(body.message ?? '').trim();
        if (!rawMsg) {
          return sendJson(res, 400, { ok: false, error: 'Missing non-empty `message`' }, config.corsOrigin);
        }
        const refPrefix = buildReferenceContext(body.referenceSessions);
        const message = refPrefix ? `${refPrefix}${rawMsg}` : rawMsg;

        const room = body.room ? sanitizeIdentifier(body.room, true) : '';
        const nodeId = body.nodeId ? sanitizeIdentifier(body.nodeId, false) : '';
        const sessionDir = room && nodeId ? getSessionDir(room, nodeId) : '';
        let workspaceDir;
        if (body.workdir) {
          const checkedWorkdir = resolveAllowedWorkdir(body.workdir, allowedWorkdirRoots);
          if (!checkedWorkdir.ok) {
            return sendJson(res, checkedWorkdir.status, { ok: false, error: checkedWorkdir.error }, config.corsOrigin);
          }
          workspaceDir = checkedWorkdir.dir;
        } else {
          workspaceDir = room && nodeId
            ? getAdminWorkspaceDir(room, nodeId)
            : path.join(config.workspacesDir, 'agy-oneshot');
        }
        fs.mkdirSync(workspaceDir, { recursive: true });

        const targetBackend =
          pathname === '/pi/admin/agy/run'
            ? 'agy'
            : normalizeBackend(body.backend, config.defaultBackend === 'pi' ? 'agy' : config.defaultBackend);
        if (targetBackend === 'pi') {
          return sendJson(
            res,
            400,
            { ok: false, error: 'For pi backend, use /pi/admin/sessions/:room/:nodeId/prompt or /pi/public/:room/:nodeId/run.' },
            config.corsOrigin
          );
        }
        const bCfg = backendManager.getBackendConfig(targetBackend) || {};
        const binMap = { [targetBackend]: bCfg.binPath || targetBackend };
        const modelMap = { [targetBackend]: bCfg.model || '' };
        const skipMap = { [targetBackend]: Boolean(bCfg.autoApprove) };
        const permMap = { [targetBackend]: bCfg.permissionMode || '' };

        const savedConvId = !body.newSession && sessionDir ? loadSavedStreamSessionId(sessionDir, targetBackend) : '';
        const conversationId =
          typeof body.conversationId === 'string' && body.conversationId.trim()
            ? body.conversationId.trim()
            : savedConvId;

        const runtimeLlmOverride =
          typeof body.llmApiKey === 'string' && body.llmApiKey.trim()
            ? {
                apiKey: body.llmApiKey.trim(),
                apiKeyEnv: typeof body.llmApiKeyEnv === 'string' ? body.llmApiKeyEnv : 'GEMINI_API_KEY',
              }
            : null;

        const result = await runStreamJsonOnce({
          backend: targetBackend,
          binPath: binMap[targetBackend],
          message,
          cwd: workspaceDir,
          env: buildHostCliChildEnv(process.env, workspaceDir, config.allowEnvKeys, runtimeLlmOverride, true),
          conversationId,
          model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : modelMap[targetBackend],
          effort: typeof body.effort === 'string' && body.effort.trim() ? body.effort.trim() : config.agyEffort,
          agent:
            typeof body.agent === 'string' && body.agent.trim()
              ? body.agent.trim()
              : targetBackend === 'agy'
                ? config.agyAgent
                : targetBackend === 'codebuddy'
                  ? config.codebuddyAgent
                  : '',
          mode: typeof body.mode === 'string' && body.mode.trim() ? body.mode.trim() : config.agyMode,
          permissionMode:
            typeof body.permissionMode === 'string' && body.permissionMode.trim()
              ? body.permissionMode.trim()
              : permMap[targetBackend],
          dangerouslySkipPermissions:
            body.dangerouslySkipPermissions !== undefined
              ? Boolean(body.dangerouslySkipPermissions)
              : Boolean(skipMap[targetBackend]),
          sandbox: Boolean(body.sandbox),
          printTimeout:
            typeof body.printTimeout === 'string' && body.printTimeout.trim()
              ? body.printTimeout.trim()
              : config.agyPrintTimeout,
          maxTurns: Number(body.maxTurns) > 0 ? Math.floor(Number(body.maxTurns)) : 0,
        });

        if (sessionDir && result.conversationId) {
          saveStreamSessionId(sessionDir, result.conversationId, targetBackend, {
            model: body.model || modelMap[targetBackend] || undefined,
            agent: body.agent || undefined,
          });
        }

        return sendJson(
          res,
          result.ok ? 200 : 502,
          {
            ok: result.ok,
            backend: targetBackend,
            conversationId: result.conversationId || null,
            status: result.status,
            response: result.response,
            error: result.error || null,
            stderr: result.stderr || undefined,
            durationSeconds: result.durationSeconds,
            numTurns: result.numTurns,
            usage: result.usage,
            structuredOutput: result.structuredOutput,
            workdir: workspaceDir,
          },
          config.corsOrigin
        );
      }


      // Global multiplexed SSE stream across ALL admin sessions with Last-Event-ID / afterSeq replay
      if (method === 'GET' && pathname === '/pi/admin/events/stream') {
        const afterSeq = parseAfterSeq(req, urlObj);
        return handleSseStream(req, res, globalMuxSubscribers, globalMuxEvents, afterSeq, null);
      }

      // Discover native host `~/.pi/agent/sessions/**/*.jsonl` files
      if (method === 'GET' && pathname === '/pi/admin/host-sessions') {
        return sendJson(res, 200, listHostPiSessions(config.piCodingAgentDir), config.corsOrigin);
      }

      const adminMatch = pathname.match(
        /^\/pi\/admin\/(?:sessions\/)?(.+)\/([^/]+)\/(stream|state|messages|files|file\/create|file\/base|file|git|exec|prompt|steer|follow-up|abort|compact|stats|tree|fork|rename|export|models|model|mcp|ui-response|reset|terminal-input|terminal-resize|trace)$/
      );
      if (!adminMatch) {
        return sendJson(res, 404, { ok: false, error: 'Unknown admin endpoint' }, config.corsOrigin);
      }

      const room = sanitizeIdentifier(adminMatch[1], true);
      const nodeId = sanitizeIdentifier(adminMatch[2], false);
      const action = adminMatch[3];
      if (!room || !nodeId) {
        return sendJson(res, 400, { ok: false, error: 'Invalid room or nodeId' }, config.corsOrigin);
      }

      const key = getSessionKey(room, nodeId);

      // Workspace file browser, optimistic-locked editor CRUD, Git diff, and bounded exec
      if (action === 'files' || action === 'file' || action === 'file/base' || action === 'file/create' || action === 'git' || action === 'exec') {
        const existing = adminSessions.get(key);
        const workspaceDir = existing ? existing.workspaceDir : getAdminWorkspaceDir(room, nodeId);
        if (method === 'GET' && action === 'files') {
          const relPath = urlObj.searchParams.get('path') || '';
          const r = listWorkspaceFiles(workspaceDir, relPath);
          return sendJson(res, r.ok ? 200 : r.status || 400, r, config.corsOrigin);
        }
        if (method === 'GET' && action === 'file') {
          const relPath = urlObj.searchParams.get('path') || '';
          const r = readWorkspaceFilePreview(workspaceDir, relPath);
          return sendJson(res, r.ok ? 200 : r.status || 400, r, config.corsOrigin);
        }
        if (method === 'GET' && action === 'file/base') {
          const relPath = urlObj.searchParams.get('path') || '';
          const r = await readGitHeadFile(workspaceDir, relPath);
          return sendJson(res, r.ok ? 200 : r.status || 400, r, config.corsOrigin);
        }
        if (method === 'PUT' && action === 'file') {
          let body;
          try { body = await readJsonBody(req, Math.max(config.maxBodyBytes, 2 * 1024 * 1024)); }
          catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }, config.corsOrigin); }
          const r = writeWorkspaceFile(workspaceDir, body.path, body.content, {
            expectedEtag: typeof body.expectedEtag === 'string' ? body.expectedEtag : '',
            force: body.force === true,
          });
          if (r.ok && existing) {
            existing.modifiedFiles.add(body.path);
            pushSessionEvent(existing, 'pi_event', {
              type: 'workspace_files_changed',
              files: Array.from(existing.modifiedFiles),
              lastFile: body.path,
            });
          }
          return sendJson(res, r.ok ? 200 : r.status || 400, r, config.corsOrigin);
        }
        if (method === 'POST' && action === 'file/create') {
          let body;
          try { body = await readJsonBody(req, config.maxBodyBytes); }
          catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }, config.corsOrigin); }
          const r = createWorkspaceEntry(workspaceDir, body.path, body.kind || 'file', body.content || '');
          return sendJson(res, r.ok ? 200 : r.status || 400, r, config.corsOrigin);
        }
        if (method === 'DELETE' && action === 'file') {
          const relPath = urlObj.searchParams.get('path') || '';
          const r = deleteWorkspaceFile(workspaceDir, relPath);
          return sendJson(res, r.ok ? 200 : r.status || 400, r, config.corsOrigin);
        }
        if (method === 'GET' && action === 'git') {
          const fileFilter = urlObj.searchParams.get('file') || '';
          return sendJson(res, 200, await inspectWorkspaceGit(workspaceDir, fileFilter), config.corsOrigin);
        }
        if (method === 'POST' && action === 'exec') {
          let body;
          try { body = await readJsonBody(req, config.maxBodyBytes); }
          catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }, config.corsOrigin); }
          const r = await runWorkspaceCommand(workspaceDir, body.command, body.timeoutMs);
          return sendJson(res, r.status || 200, r, config.corsOrigin);
        }
      }

      if (method === 'GET' && action === 'stream') {
        if (isScopedFnTrigger && !config.noAuth) {
          const existing = adminSessions.get(key);
          if (!existing || !existing.proc || existing.proc.closed) {
            return sendJson(res, 403, { ok: false, error: 'Forbidden: scoped PI_FN_TRIGGER_KEY cannot create new sessions' }, config.corsOrigin);
          }
          const afterSeq = parseAfterSeq(req, urlObj);
          return handleSseStream(req, res, existing.subscribers, existing.events, afterSeq);
        }
        const resSession = getOrCreateAdminSession(room, nodeId, {
          backend: urlObj.searchParams.get('backend') || '',
          protocol: urlObj.searchParams.get('protocol') || '',
        });
        if (!resSession.ok) {
          return sendJson(res, resSession.status, { ok: false, error: resSession.error }, config.corsOrigin);
        }
        const afterSeq = parseAfterSeq(req, urlObj);
        return handleSseStream(req, res, resSession.session.subscribers, resSession.session.events, afterSeq);
      }

      if (method === 'GET' && action === 'trace') {
        const session = adminSessions.get(key);
        if (!session) {
          return sendJson(
            res,
            404,
            { ok: false, error: 'Session not found' },
            config.corsOrigin
          );
        }
        const trace = buildSessionTraceDetail(
          session.trace,
          {
            backend: session.backend,
            protocol: session.protocol,
            status: session.status,
            isolated: session.isolated,
            turnCount: session.turnCount,
            atlasMcpInjected: hasWorkspaceMcpConfig(session.workspaceDir),
            pendingUiCount: session.pendingUiRequests.size,
            lastActivityAt: session.lastActivityAt,
            modifiedFiles: Array.from(session.modifiedFiles),
          },
          Date.now()
        );
        return sendJson(res, 200, { ok: true, trace }, config.corsOrigin);
      }

      if (method === 'GET' && action === 'state') {
        const session = adminSessions.get(key);
        const workspaceDir = session ? session.workspaceDir : getAdminWorkspaceDir(room, nodeId);
        const atlasMcpInjected = hasWorkspaceMcpConfig(workspaceDir);
        if (!session || !session.proc || session.proc.closed) {
          return sendJson(
            res,
            200,
            {
              ok: true,
              active: false,
              room,
              nodeId,
              workspaceDir,
              sessionDir: getSessionDir(room, nodeId),
              atlasMcpInjected,
            },
            config.corsOrigin
          );
        }
        try {
          const rpcResp = await session.proc.sendCommand({ type: 'get_state' }, 10_000);
          return sendJson(
            res,
            200,
            {
              ok: true,
              active: true,
              room,
              nodeId,
              backend: session.backend,
              protocol: session.protocol,
              outputText: session.outputText,
              workspaceDir: session.workspaceDir,
              status: session.status,
              isolated: session.isolated,
              turnCount: session.turnCount,
              lastEventSeq: session.eventSeq,
              stopCondition: session.stopCondition,
              lastStopReason: session.lastStopReason,
              atlasMcpInjected,
              modifiedFiles: Array.from(session.modifiedFiles),
              pendingUiRequests: Array.from(session.pendingUiRequests.values()),
              state: rpcResp.data ?? rpcResp,
            },
            config.corsOrigin
          );
        } catch (err) {
          return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
        }
      }

      if (method === 'GET' && (action === 'messages' || action === 'stats' || action === 'tree' || action === 'models')) {
        if (isScopedFnTrigger && !config.noAuth) {
          const existing = adminSessions.get(key);
          if (!existing || !existing.proc || existing.proc.closed) {
            return sendJson(res, 403, { ok: false, error: 'Forbidden: scoped PI_FN_TRIGGER_KEY cannot create new sessions' }, config.corsOrigin);
          }
        }
        const resSession = getOrCreateAdminSession(room, nodeId);
        if (!resSession.ok) {
          return sendJson(res, resSession.status, { ok: false, error: resSession.error }, config.corsOrigin);
        }
        const rpcType =
          action === 'messages'
            ? 'get_messages'
            : action === 'stats'
              ? 'get_session_stats'
              : action === 'tree'
                ? 'get_tree'
                : 'get_available_models';
        try {
          const rpcResp = await resSession.session.proc.sendCommand({ type: rpcType }, 15_000);
          return sendJson(res, 200, { ok: true, data: rpcResp.data ?? rpcResp }, config.corsOrigin);
        } catch (err) {
          return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
        }
      }

      if (method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req, config.maxBodyBytes);
        } catch (err) {
          return sendJson(res, err.status || 400, { ok: false, error: err.message }, config.corsOrigin);
        }

        if (action === 'mcp') {
          const existing = adminSessions.get(key);
          let workspaceDir;
          if (body.workdir) {
            const checkedWorkdir = resolveAllowedWorkdir(body.workdir, allowedWorkdirRoots);
            if (!checkedWorkdir.ok) {
              return sendJson(res, checkedWorkdir.status, { ok: false, error: checkedWorkdir.error }, config.corsOrigin);
            }
            workspaceDir = checkedWorkdir.dir;
          } else {
            workspaceDir = existing ? existing.workspaceDir : getAdminWorkspaceDir(room, nodeId);
          }
          fs.mkdirSync(workspaceDir, { recursive: true });

          const enable = body.enable !== false;
          let mcpPath = '';
          if (enable) {
            mcpPath = writeWorkspaceMcpConfig(workspaceDir, config);
          } else {
            removeWorkspaceMcpConfig(workspaceDir);
          }

          let restarted = false;
          if (body.restart !== false && existing?.proc && !existing.proc.closed) {
            clearSessionStopTimer(existing);
            await existing.proc.shutdown(2000);
            adminSessions.delete(key);
            restarted = true;
          }

          return sendJson(
            res,
            200,
            { ok: true, room, nodeId, atlasMcpInjected: enable, mcpPath, restarted },
            config.corsOrigin
          );
        }

        if (action === 'prompt') {
          const rawMsg = String(body.message ?? '').trim();
          if (!rawMsg) {
            return sendJson(res, 400, { ok: false, error: 'Missing non-empty `message`' }, config.corsOrigin);
          }

          let session;
          let stopCondition;
          if (isScopedFnTrigger && !config.noAuth) {
            // PI-P0-1: Scoped PI_FN_TRIGGER_KEY must NEVER create new sessions or supply high-risk params
            for (const forbiddenKey of SCOPED_TRIGGER_FORBIDDEN_PARAMS) {
              if (body[forbiddenKey] !== undefined) {
                return sendJson(
                  res,
                  403,
                  { ok: false, error: `Forbidden: scoped PI_FN_TRIGGER_KEY cannot specify '${forbiddenKey}'` },
                  config.corsOrigin
                );
              }
            }
            const existingSession = adminSessions.get(key);
            if (!existingSession || !existingSession.proc || existingSession.proc.closed) {
              return sendJson(
                res,
                403,
                { ok: false, error: 'Forbidden: scoped PI_FN_TRIGGER_KEY cannot create new sessions; only existing active sessions may be prompted' },
                config.corsOrigin
              );
            }
            session = existingSession;
            stopCondition = session.stopCondition;
          } else {
            if (typeof body.workdir === 'string' && body.workdir.trim()) {
              const checkedWorkdir = resolveAllowedWorkdir(body.workdir, allowedWorkdirRoots);
              if (!checkedWorkdir.ok) {
                return sendJson(res, checkedWorkdir.status, { ok: false, error: checkedWorkdir.error }, config.corsOrigin);
              }
            }
            stopCondition = normalizeStopCondition(body.stopCondition);
            const runtimeLlmOverride =
              typeof body.llmApiKey === 'string' && body.llmApiKey.trim()
                ? {
                    apiKey: body.llmApiKey.trim(),
                    apiKeyEnv: typeof body.llmApiKeyEnv === 'string' ? body.llmApiKeyEnv : 'DEEPSEEK_API_KEY',
                  }
                : null;

            const resSession = getOrCreateAdminSession(room, nodeId, {
              backend: typeof body.backend === 'string' ? body.backend : '',
              protocol: typeof body.protocol === 'string' ? body.protocol : '',
              provider: typeof body.provider === 'string' ? body.provider : '',
              model: typeof body.model === 'string' ? body.model : '',
              effort: typeof body.effort === 'string' ? body.effort : '',
              agent: typeof body.agent === 'string' ? body.agent : '',
              agyMode: typeof body.agyMode === 'string' ? body.agyMode : '',
              permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : '',
              zcodeProtocol: typeof body.zcodeProtocol === 'string' ? body.zcodeProtocol : '',
              dangerouslySkipPermissions: body.dangerouslySkipPermissions,
              sandbox: body.sandbox,
              printTimeout: typeof body.printTimeout === 'string' ? body.printTimeout : '',
              workdir: typeof body.workdir === 'string' ? body.workdir : '',
              toolProfile: typeof body.toolProfile === 'string' ? body.toolProfile : 'full',
              stopCondition,
              runtimeLlmOverride,
            });
            if (!resSession.ok) {
              return sendJson(res, resSession.status, { ok: false, error: resSession.error }, config.corsOrigin);
            }
            session = resSession.session;
            session.stopCondition = stopCondition;
            session.stopRegexCompiled = compileStopRegex(stopCondition.stopRegex);
            if (body.provider || body.model) {
              setTraceModel(session.trace, { provider: body.provider, model: body.model });
            }
          }

          const refPrefix = buildReferenceContext(body.referenceSessions);
          const message = refPrefix ? `${refPrefix}${rawMsg}` : rawMsg;

          session.stopTriggered = false;
          session.lastStopReason = '';
          session.turnCount = 0;
          session.outputText = '';
          session.thinkingText = '';
          session.status = 'running';
          recordPrompt(session.trace, { kind: 'prompt', message: rawMsg });

          clearSessionStopTimer(session);
          if (stopCondition.maxDurationMs > 0) {
            session.stopTimer = setTimeout(() => {
              triggerStopCondition(session, `Reached maxDurationMs (${stopCondition.maxDurationMs}ms)`);
            }, stopCondition.maxDurationMs);
            session.stopTimer.unref?.();
          }

          try {
            const rpcResp = await session.proc.sendCommand({ type: 'prompt', message }, 30_000);
            if (rpcResp?.data?.disposition === 'handled') {
              session.status = 'idle';
              clearSessionStopTimer(session);
            }
            return sendJson(
              res,
              200,
              {
                ok: true,
                room,
                nodeId,
                backend: session.backend,
                protocol: session.protocol,
                status: session.status,
                stopCondition: session.stopCondition,
                atlasMcpInjected: hasWorkspaceMcpConfig(session.workspaceDir),
                response: rpcResp,
              },
              config.corsOrigin
            );
          } catch (err) {
            session.status = 'idle';
            clearSessionStopTimer(session);
            return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
          }
        }

        if (action === 'steer' || action === 'follow-up') {
          const session = adminSessions.get(key);
          if (!session || !session.proc || session.proc.closed) {
            return sendJson(res, 409, { ok: false, error: `No active admin session for ${action}` }, config.corsOrigin);
          }
          const message = String(body.message ?? '').trim();
          if (!message) {
            return sendJson(res, 400, { ok: false, error: 'Missing non-empty `message`' }, config.corsOrigin);
          }
          const rpcType = action === 'steer' ? 'steer' : 'follow_up';
          recordPrompt(session.trace, { kind: action, message });
          try {
            const rpcResp = await session.proc.sendCommand({ type: rpcType, message }, 15_000);
            return sendJson(res, 200, { ok: true, response: rpcResp }, config.corsOrigin);
          } catch (err) {
            return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
          }
        }

        if (action === 'compact' || action === 'fork' || action === 'rename' || action === 'export') {
          const resSession = getOrCreateAdminSession(room, nodeId);
          if (!resSession.ok) {
            return sendJson(res, resSession.status, { ok: false, error: resSession.error }, config.corsOrigin);
          }
          let cmd;
          if (action === 'compact') {
            cmd = { type: 'compact' };
            if (typeof body.instructions === 'string' && body.instructions.trim()) {
              cmd.customInstructions = body.instructions.trim();
            }
          } else if (action === 'fork') {
            cmd = { type: 'fork' };
            if (typeof body.entryId === 'string' && body.entryId.trim()) {
              cmd.entryId = body.entryId.trim();
            }
          } else if (action === 'rename') {
            const name = String(body.name || '').trim();
            if (!name) return sendJson(res, 400, { ok: false, error: 'Missing `name`' }, config.corsOrigin);
            setTraceTitle(resSession.session.trace, name);
            cmd = { type: 'set_session_name', name };
          } else {
            cmd = { type: 'export_html' };
          }
          try {
            const rpcResp = await resSession.session.proc.sendCommand(cmd, action === 'compact' ? 60_000 : 15_000);
            return sendJson(res, 200, { ok: true, response: rpcResp }, config.corsOrigin);
          } catch (err) {
            return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
          }
        }

        if (action === 'model') {
          const resSession = getOrCreateAdminSession(room, nodeId);
          if (!resSession.ok) {
            return sendJson(res, resSession.status, { ok: false, error: resSession.error }, config.corsOrigin);
          }
          const results = {};
          try {
            if (typeof body.modelId === 'string' && body.modelId.trim() && (resSession.session.backend !== 'pi' || (typeof body.provider === 'string' && body.provider.trim()))) {
              setTraceModel(resSession.session.trace, {
                provider: typeof body.provider === 'string' ? body.provider.trim() : '',
                model: body.modelId.trim(),
              });
              results.model = await resSession.session.proc.sendCommand(
                { type: 'set_model', provider: typeof body.provider === 'string' ? body.provider.trim() : '', modelId: body.modelId.trim() },
                15_000
              );
            }
            if (typeof body.thinkingLevel === 'string' && body.thinkingLevel.trim()) {
              results.thinkingLevel = await resSession.session.proc.sendCommand(
                { type: 'set_thinking_level', level: body.thinkingLevel.trim() },
                15_000
              );
            }
            return sendJson(res, 200, { ok: true, results }, config.corsOrigin);
          } catch (err) {
            return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
          }
        }

        if (action === 'terminal-input') {
          const resSession = getOrCreateAdminSession(room, nodeId, {
            backend: typeof body.backend === 'string' ? body.backend : '',
            protocol: 'terminal',
          });
          if (!resSession.ok) {
            return sendJson(res, resSession.status, { ok: false, error: resSession.error }, config.corsOrigin);
          }
          const rawData = typeof body.data === 'string' ? body.data : '';
          if (!rawData) {
            return sendJson(res, 400, { ok: false, error: 'Missing `data` string for terminal-input' }, config.corsOrigin);
          }
          try {
            if (typeof resSession.session.proc?.writeRaw !== 'function') {
              return sendJson(res, 409, { ok: false, error: 'Active session is not running in terminal passthrough mode' }, config.corsOrigin);
            }
            resSession.session.proc.writeRaw(rawData);
            return sendJson(res, 200, { ok: true, bytes: Buffer.byteLength(rawData, 'utf8') }, config.corsOrigin);
          } catch (err) {
            return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
          }
        }

        if (action === 'terminal-resize') {
          const session = adminSessions.get(key);
          if (!session || !session.proc || session.proc.closed) {
            return sendJson(res, 409, { ok: false, error: 'No active terminal session' }, config.corsOrigin);
          }
          if (typeof session.proc.resize !== 'function') {
            return sendJson(res, 409, { ok: false, error: 'Active session is not running in terminal passthrough mode' }, config.corsOrigin);
          }
          const cols = Number(body.cols);
          const rows = Number(body.rows);
          if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) {
            return sendJson(res, 400, { ok: false, error: 'Invalid `cols` or `rows` for terminal-resize' }, config.corsOrigin);
          }
          const resized = session.proc.resize(cols, rows);
          return sendJson(
            res,
            200,
            {
              ok: true,
              resized,
              cols: session.proc.cols,
              rows: session.proc.rows,
              pty: Boolean(session.proc.ptyActive),
              ptyBackend: session.proc.ptyBackend || getTerminalPtyBackend(),
            },
            config.corsOrigin
          );
        }

        if (action === 'abort') {
          const session = adminSessions.get(key);
          if (!session || !session.proc || session.proc.closed) {
            return sendJson(res, 200, { ok: true, aborted: false, reason: 'Session not active' }, config.corsOrigin);
          }
          clearSessionStopTimer(session);
          try {
            const rpcResp = await session.proc.sendCommand({ type: 'abort' }, 10_000);
            session.status = 'idle';
            recordSessionEvent(session.trace, { type: 'agent_settled' });
            return sendJson(res, 200, { ok: true, aborted: true, response: rpcResp }, config.corsOrigin);
          } catch (err) {
            return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
          }
        }

        if (action === 'ui-response') {
          const session = adminSessions.get(key);
          if (!session || !session.proc || session.proc.closed) {
            return sendJson(res, 409, { ok: false, error: 'No active admin session' }, config.corsOrigin);
          }
          const reqId = String(body.id ?? '').trim();
          if (!reqId) {
            return sendJson(res, 400, { ok: false, error: 'Missing `id` for extension_ui_response' }, config.corsOrigin);
          }
          try {
            session.proc.sendUiResponse(body);
            session.pendingUiRequests.delete(reqId);
            return sendJson(res, 200, { ok: true, id: reqId }, config.corsOrigin);
          } catch (err) {
            return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
          }
        }

        if (action === 'reset') {
          const session = adminSessions.get(key);
          if (session) {
            clearSessionStopTimer(session);
            if (session.proc) {
              await session.proc.shutdown(2000);
            }
            adminSessions.delete(key);
          }
          if (body.clearHistory === true && !config.useHostSessions) {
            fs.rmSync(getSessionDir(room, nodeId), { recursive: true, force: true });
          }
          return sendJson(
            res,
            200,
            { ok: true, room, nodeId, clearedHistory: body.clearHistory === true && !config.useHostSessions },
            config.corsOrigin
          );
        }
      }
    }

    if (await fnEngine.handleRequest(req, res, urlObj)) {
      return;
    }

    return sendJson(res, 404, { ok: false, error: 'Not found' }, config.corsOrigin);
    } catch (err) {
      return sendJson(
        res,
        500,
        { ok: false, error: err instanceof Error ? err.message : 'Internal server error' },
        config.corsOrigin
      );
    }
  });

  const idleTimer = setInterval(() => {
    const now = Date.now();
    for (const [k, s] of adminSessions.entries()) {
      if (s.status !== 'running' && s.subscribers.size === 0 && now - s.lastActivityAt > config.adminIdleMs) {
        clearSessionStopTimer(s);
        void s.proc?.shutdown(2000);
        adminSessions.delete(k);
      }
    }
  }, 60_000);
  idleTimer.unref?.();

  async function closeAll() {
    clearInterval(idleTimer);
    for (const t of Array.from(activeSseKeepAlives)) {
      clearInterval(t);
    }
    activeSseKeepAlives.clear();
    const endSubs = (subs) => {
      if (!subs) return;
      for (const sub of Array.from(subs)) {
        try {
          sub.end();
        } catch {
          // ignore
        }
      }
      subs.clear();
    };
    endSubs(globalMuxSubscribers);
    const stops = [];
    for (const run of publicRuns.values()) {
      endSubs(run.subscribers);
      if (run.proc) stops.push(run.proc.shutdown(1500));
    }
    for (const sess of adminSessions.values()) {
      clearSessionStopTimer(sess);
      endSubs(sess.subscribers);
      if (sess.proc) stops.push(sess.proc.shutdown(1500));
    }
    stops.push(fnEngine.shutdown());
    await Promise.allSettled(stops);
    await new Promise((resolve) => server.close(() => resolve()));
  }

  server.on('close', () => {
    void fnEngine.shutdown();
  });

  return { server, closeAll, fnEngine };
}
