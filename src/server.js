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
import { createDshPluginBridge } from './dshPluginBridge.js';
import { createRunRouteHandler } from './runRoutes.js';
import {
  listPersistedSessions,
  loadSessionConfig,
  saveSessionConfig,
} from './sessionStore.js';
import {
  MAX_REMOTE_HOPS,
  RemoteRunnerProcess,
  parseHopCount,
  probeRemoteRunner,
  proxyRemoteWorkspaceRequest,
  resolveRemotePeer,
  runRemoteRunnerOnce,
} from './remoteRunnerBridge.js';
import { createAdminRouteHandler } from './adminRoutes.js';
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
  'remoteBackend',
  'remoteProtocol',
  'remotePeerId',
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
    probeRemoteRunner: deps.probeRemoteRunner || ((url) => probeRemoteRunner(url, { fetcher })),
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
  const dshPluginBridge = createDshPluginBridge(config, { adminAuthGuard, spawnImpl: deps.dshSpawnImpl, runCliImpl: deps.dshRunCliImpl });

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

  function getSessionConfigRoot() {
    return config.useHostSessions ? path.join(config.dataDir, 'session-configs') : config.sessionsDir;
  }

  function getSessionConfigDir(room, nodeId) {
    const safeRoom = room.replace(/\//g, '__');
    return path.join(getSessionConfigRoot(), safeRoom, nodeId);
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
    const configDir = getSessionConfigDir(room, nodeId);
    const savedCfg = loadSessionConfig(configDir) || {};
    const requestedBackend = normalizeBackend(opts.backend, null);
    const requestedProtoRaw = typeof opts.protocol === 'string' && opts.protocol.trim() ? opts.protocol.trim().toLowerCase() : '';
    const requestedPeerId = typeof opts.remotePeerId === 'string' ? opts.remotePeerId.trim() : '';
    const requestedRemoteBackend = typeof opts.remoteBackend === 'string' ? opts.remoteBackend.trim().toLowerCase() : '';
    const requestedRemoteProtocol = typeof opts.remoteProtocol === 'string' ? opts.remoteProtocol.trim().toLowerCase() : '';
    const hopCount = Number(opts.hopCount || 0);

    let session = adminSessions.get(key);
    if (session && session.proc && !session.proc.closed) {
      const sameBackend = !requestedBackend || session.backend === requestedBackend;
      const sameProto = !requestedProtoRaw || session.protocol === requestedProtoRaw;
      const samePeer = session.protocol !== 'remote-http' || !requestedPeerId || session.remotePeerId === requestedPeerId;
      if (sameBackend && sameProto && samePeer && !opts.forceRestart) {
        if (session.protocol === 'remote-http') {
          const nextRemoteBackend = requestedRemoteBackend || session.remoteBackend || '';
          const nextRemoteProtocol = requestedRemoteProtocol || session.remoteProtocol || '';
          const remoteTargetChanged =
            (requestedRemoteBackend && requestedRemoteBackend !== session.remoteBackend) ||
            (requestedRemoteProtocol && requestedRemoteProtocol !== session.remoteProtocol);
          if (remoteTargetChanged) {
            session.remoteBackend = nextRemoteBackend;
            session.remoteProtocol = nextRemoteProtocol;
            session.proc.updateTarget?.({
              remoteBackend: nextRemoteBackend,
              remoteProtocol: nextRemoteProtocol,
            });
            if (opts.persist !== false) {
              saveSessionConfig(configDir, {
                room,
                nodeId,
                backend: session.backend,
                protocol: session.protocol,
                remotePeerId: session.remotePeerId,
                remoteBackend: session.remoteBackend,
                remoteProtocol: session.remoteProtocol,
              });
            }
          }
        }
        return { ok: true, session };
      }
      clearSessionStopTimer(session);
      void session.proc.shutdown(1000);
      adminSessions.delete(key);
      session = null;
    }

    const savedBackend = normalizeBackend(savedCfg.backend, null);
    const backend = requestedBackend || savedBackend || backendManager.getDefaultBackend() || 'pi';
    const backendCfg = backendManager.getBackendConfig(backend);
    if (backendCfg && backendCfg.enabled === false) {
      return { ok: false, status: 403, error: `Backend '${backend}' is currently disabled in Agent Gateway settings` };
    }
    const savedProto = savedCfg.protocol && isValidProtocol(backend, savedCfg.protocol) ? savedCfg.protocol : '';
    const protocol =
      requestedProtoRaw && isValidProtocol(backend, requestedProtoRaw)
        ? requestedProtoRaw
        : savedProto || backendCfg?.protocol || (backend === 'pi' ? 'pi-rpc' : backend === 'remote-runner' ? 'remote-http' : 'stream-json');

    const effectivePeerId = requestedPeerId || savedCfg.remotePeerId || 'default';
    const resolvedPeer = protocol === 'remote-http' ? resolveRemotePeer(config, effectivePeerId) : null;
    const effectiveRemoteUrl = protocol === 'remote-http' ? (resolvedPeer?.url || backendCfg?.binPath || config.remoteRunnerUrl || '') : '';
    const effectiveRemoteBackend =
      protocol === 'remote-http'
        ? (requestedRemoteBackend || savedCfg.remoteBackend || resolvedPeer?.targetBackend || backendCfg?.remoteBackend || config.remoteRunnerTargetBackend || '')
        : '';
    const effectiveRemoteProtocol =
      protocol === 'remote-http'
        ? (requestedRemoteProtocol || savedCfg.remoteProtocol || resolvedPeer?.targetProtocol || backendCfg?.remoteProtocol || config.remoteRunnerTargetProtocol || '')
        : '';

    if (protocol === 'remote-http') {
      if (hopCount >= MAX_REMOTE_HOPS) {
        return { ok: false, status: 508, error: `Loop detected: X-Pi-Runner-Hop (${hopCount}) reached limit (${MAX_REMOTE_HOPS})` };
      }
      if (!effectiveRemoteUrl) {
        return { ok: false, status: 400, error: 'Remote pi-runner URL is not configured (set REMOTE_RUNNER_URL or PI_REMOTE_PEERS_JSON)' };
      }
    }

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
    const effectiveWorkdirOpt = opts.workdir || savedCfg.workdir || '';
    if (effectiveWorkdirOpt) {
      const checked = resolveAllowedWorkdir(effectiveWorkdirOpt, allowedWorkdirRoots);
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
      remotePeerId: protocol === 'remote-http' ? effectivePeerId : '',
      remoteUrl: effectiveRemoteUrl,
      remoteBackend: effectiveRemoteBackend,
      remoteProtocol: effectiveRemoteProtocol,
      sessionDir,
      configDir,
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
        if (ev?.type === 'turn_end' && state.protocol !== 'remote-http') {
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
    const effectiveModel = opts.model || savedCfg.model || backendCfg?.model || '';
    const effectiveProvider = opts.provider || savedCfg.provider || backendCfg?.provider || '';
    const effectiveEffort = opts.effort || savedCfg.effort || backendCfg?.effort || '';
    const effectiveAgent = opts.agent || savedCfg.agent || backendCfg?.agent || '';
    const effectivePermissionMode = opts.agyMode || opts.permissionMode || savedCfg.permissionMode || backendCfg?.permissionMode || '';
    const effectiveAutoApprove =
      opts.dangerouslySkipPermissions !== undefined
        ? Boolean(opts.dangerouslySkipPermissions)
        : savedCfg.autoApprove !== undefined
          ? Boolean(savedCfg.autoApprove)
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
    } else if (protocol === 'remote-http') {
      fs.mkdirSync(configDir, { recursive: true });
      state.isolated = 'remote';
      proc = new RemoteRunnerProcess({
        remoteUrl: effectiveRemoteUrl,
        remoteAdminKey: resolvedPeer?.adminKey || config.remoteRunnerAdminKey || '',
        remotePeerId: effectivePeerId,
        room,
        nodeId,
        remoteBackend: effectiveRemoteBackend,
        remoteProtocol: effectiveRemoteProtocol,
        provider: effectiveProvider,
        model: effectiveModel,
        effort: effectiveEffort,
        agent: effectiveAgent,
        permissionMode: effectivePermissionMode,
        autoApprove: effectiveAutoApprove,
        hopCount,
        timeoutMs: config.remoteRunnerTimeoutMs || 30_000,
        fetcher,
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
    if (opts.persist !== false) {
      saveSessionConfig(configDir, {
        room,
        nodeId,
        backend,
        protocol,
        provider: effectiveProvider,
        model: effectiveModel,
        effort: effectiveEffort,
        agent: effectiveAgent,
        permissionMode: effectivePermissionMode,
        autoApprove: effectiveAutoApprove,
        workdir: effectiveWorkdirOpt,
        remotePeerId: protocol === 'remote-http' ? effectivePeerId : '',
        remoteBackend: effectiveRemoteBackend,
        remoteProtocol: effectiveRemoteProtocol,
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

  const handleRunRoutes = createRunRouteHandler({
    config,
    publicRuns,
    sanitizeIdentifier,
    sendJson,
    handlePublicRun,
    parseAfterSeq,
    handleSseStream,
  });
  const handleAdminRoutes = createAdminRouteHandler({
    config,
    SCOPED_TRIGGER_FORBIDDEN_PARAMS,
    adminAuthGuard,
    adminSessions,
    allowedWorkdirRoots,
    backendManager,
    buildReferenceContext,
    clearSessionStopTimer,
    getAdminWorkspaceDir,
    getAllBackendStatuses,
    getClientIp,
    getOrCreateAdminSession,
    getSessionDir,
    getSessionConfigDir,
    getSessionConfigRoot,
    getSessionKey,
    loadSessionConfig,
    saveSessionConfig,
    listPersistedSessions,
    resolveRemotePeer,
    runRemoteRunnerOnce,
    proxyRemoteWorkspaceRequest,
    parseHopCount,
    MAX_REMOTE_HOPS,
    fetcher,
    getTerminalPtyBackend,
    globalMuxEvents,
    globalMuxSubscribers,
    handleSseStream,
    isAuthorizedAdmin,
    normalizeBackend,
    normalizeStopCondition,
    parseAfterSeq,
    pushSessionEvent,
    readJsonBody,
    resolveAllowedWorkdir,
    sanitizeIdentifier,
    sendJson,
    triggerStopCondition,
    buildHostCliChildEnv,
    buildSessionOverviewItem,
    buildSessionTraceDetail,
    compileStopRegex,
    createWorkspaceEntry,
    deleteWorkspaceFile,
    hasWorkspaceMcpConfig,
    inspectWorkspaceGit,
    listHostPiSessions,
    listWorkspaceFiles,
    loadSavedStreamSessionId,
    readGitHeadFile,
    readWorkspaceFilePreview,
    recordPrompt,
    recordSessionEvent,
    removeWorkspaceMcpConfig,
    runStreamJsonOnce,
    runWorkspaceCommand,
    saveStreamSessionId,
    setTraceModel,
    setTraceTitle,
    writeWorkspaceFile,
    writeWorkspaceMcpConfig,
  });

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
          dshBridge: dshPluginBridge.stats(),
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

    if (await handleRunRoutes(req, res, urlObj, pathname, method)) {
      return;
    }

    if (await handleAdminRoutes(req, res, urlObj, pathname, method)) {
      return;
    }

    if (await fnEngine.handleRequest(req, res, urlObj)) {
      return;
    }

    if (await dshPluginBridge.handleRequest(req, res, urlObj)) {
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
    stops.push(dshPluginBridge.shutdown());
    await Promise.allSettled(stops);
    await new Promise((resolve) => server.close(() => resolve()));
  }

  server.on('close', () => {
    void fnEngine.shutdown();
    void dshPluginBridge.shutdown();
  });

  return { server, closeAll, fnEngine, dshPluginBridge };
}
