/**
 * @file src/sessionRegistry.js
 * @description Runtime session & SSE state container extracted from `src/server.js`.
 * Pure leaf module (0 internal imports): owns publicRuns, adminSessions, globalMux,
 * SSE keepalive timers, LRU eviction, idle reaping, and graceful shutdown.
 */
import path from 'node:path';

export function createSessionRegistry(config, { writeSseEvent, clearSessionStopTimer } = {}) {
  /** @type {Map<string, any>} */
  const publicRuns = new Map();
  /** @type {Map<string, any>} */
  const adminSessions = new Map();
  /** @type {Set<import('node:http').ServerResponse>} */
  const globalMuxSubscribers = new Set();
  const globalMuxEvents = [];
  /** @type {Set<NodeJS.Timeout>} */
  const activeSseKeepAlives = new Set();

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

  function evictLruAdminSessionIfFull(hasExistingSession = false) {
    if (adminSessions.size < config.maxAdminSessions || hasExistingSession) {
      return { ok: true };
    }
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
    clearSessionStopTimer?.(old);
    void old?.proc?.shutdown(1000);
    adminSessions.delete(lruKey);
    return { ok: true, evictedKey: lruKey };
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

  function startIdleReaper(intervalMs = 60_000) {
    const timer = setInterval(() => {
      const now = Date.now();
      for (const [k, s] of adminSessions.entries()) {
        if (s.status !== 'running' && s.subscribers.size === 0 && now - s.lastActivityAt > config.adminIdleMs) {
          clearSessionStopTimer?.(s);
          void s.proc?.shutdown(2000);
          adminSessions.delete(k);
        }
      }
    }, intervalMs);
    timer.unref?.();
    return timer;
  }

  async function shutdownAll(idleTimer, extraShutdownPromises = []) {
    if (idleTimer) clearInterval(idleTimer);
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
      clearSessionStopTimer?.(sess);
      endSubs(sess.subscribers);
      if (sess.proc) stops.push(sess.proc.shutdown(1500));
    }
    stops.push(...extraShutdownPromises);
    await Promise.allSettled(stops);
  }

  return {
    publicRuns,
    adminSessions,
    globalMuxSubscribers,
    globalMuxEvents,
    activeSseKeepAlives,
    getSessionKey,
    getSessionDir,
    getSessionConfigRoot,
    getSessionConfigDir,
    getAdminWorkspaceDir,
    evictFinishedPublicRuns,
    evictLruAdminSessionIfFull,
    broadcastSse,
    pushSessionEvent,
    startIdleReaper,
    shutdownAll,
  };
}
