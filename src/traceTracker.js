/**
 * @file src/traceTracker.js
 * @description Zero-dependency structured session trace & timeline tracker for pi-runner.
 * Records per-session input / model / tool / idle timeline segments, chronological trace entries,
 * model metadata, active vs idle runtime, and token/cost usage across all 12 CLI backends.
 */

const MAX_SEGMENTS = 600;
const MAX_ENTRIES = 400;
const MAX_OPEN_TOOLS = 200;
const MAX_TEXT_CHARS = 256 * 1024; // 256 KB upper bound per buffered/stored text field
const MIN_IDLE_ENTRY_MS = 1000;

function appendBounded(current, delta, maxChars = MAX_TEXT_CHARS) {
  const next = current + delta;
  if (next.length <= maxChars) return next;
  return next.slice(next.length - maxChars);
}

function clampText(str, maxChars = MAX_TEXT_CHARS) {
  const s = String(str ?? '');
  if (s.length <= maxChars) return s;
  return s.slice(s.length - maxChars);
}

function truncate(str, maxLen = 220) {
  const s = String(str ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, Math.max(0, maxLen - 1)) + '…';
}

function safeJsonPreview(obj, maxLen = 240) {
  if (obj === undefined || obj === null) return '';
  if (typeof obj === 'string') return truncate(obj, maxLen);
  try {
    return truncate(JSON.stringify(obj), maxLen);
  } catch {
    return truncate(String(obj), maxLen);
  }
}

function safeJsonFull(obj, maxLen = 12000) {
  if (obj === undefined || obj === null) return '';
  if (typeof obj === 'string') return obj.slice(0, maxLen);
  try {
    return JSON.stringify(obj, null, 2).slice(0, maxLen);
  } catch {
    return String(obj).slice(0, maxLen);
  }
}

function extractTextFromEvent(ev) {
  if (!ev || typeof ev !== 'object') return '';
  if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'text_delta') {
    return typeof ev.assistantMessageEvent.delta === 'string' ? ev.assistantMessageEvent.delta : '';
  }
  if (ev.type === 'text_delta' && typeof ev.delta === 'string') {
    return ev.delta;
  }
  return '';
}

function extractThinkingFromEvent(ev) {
  if (!ev || typeof ev !== 'object') return '';
  if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'thinking_delta') {
    return typeof ev.assistantMessageEvent.delta === 'string' ? ev.assistantMessageEvent.delta : '';
  }
  if (ev.type === 'thinking_delta' && typeof ev.delta === 'string') {
    return ev.delta;
  }
  return '';
}

/**
 * Normalize usage objects across Pi RPC, Anthropic/Claude, OpenAI/Codex, Gemini/Agy, ACP, etc.
 */
export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const input = Number(raw.input ?? raw.inputTokens ?? raw.input_tokens ?? raw.prompt_tokens ?? raw.promptTokens ?? 0) || 0;
  const output = Number(raw.output ?? raw.outputTokens ?? raw.output_tokens ?? raw.completion_tokens ?? raw.completionTokens ?? 0) || 0;
  const cacheRead = Number(raw.cacheRead ?? raw.cache_read_input_tokens ?? raw.cached_tokens ?? raw.cacheReadTokens ?? 0) || 0;
  const cacheWrite = Number(raw.cacheWrite ?? raw.cache_creation_input_tokens ?? raw.cacheWriteTokens ?? 0) || 0;
  const totalRaw = Number(raw.totalTokens ?? raw.total_tokens ?? 0) || 0;
  const total = totalRaw > 0 ? totalRaw : input + output + cacheRead + cacheWrite;

  let costUsd = 0;
  if (typeof raw.cost === 'number') {
    costUsd = raw.cost;
  } else if (raw.cost && typeof raw.cost === 'object') {
    costUsd = Number(raw.cost.total ?? raw.cost.totalUsd ?? raw.cost.usd ?? 0) || 0;
  } else if (raw.total_cost_usd !== undefined || raw.costUsd !== undefined || raw.cost_usd !== undefined) {
    costUsd = Number(raw.total_cost_usd ?? raw.costUsd ?? raw.cost_usd ?? 0) || 0;
  }

  if (total === 0 && input === 0 && output === 0 && costUsd === 0) return null;
  return {
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    totalTokens: total,
    costUsd: Number.isFinite(costUsd) ? costUsd : 0,
  };
}

export function createSessionTrace({
  room,
  nodeId,
  backend = 'pi',
  protocol = 'pi-rpc',
  provider = '',
  model = '',
  createdAt = Date.now(),
}) {
  return {
    room,
    nodeId,
    backend,
    protocol,
    title: `${room} / ${nodeId}`,
    hasCustomTitle: false,
    provider: provider || '',
    model: model || '',
    createdAt,
    firstActiveAt: null,
    lastActivityAt: createdAt,
    nextSegId: 1,
    nextEntryId: 1,
    turnIndex: 0,
    toolCallCount: 0,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      costUsd: 0,
    },
    segments: [],
    entries: [],
    // Live open spans
    openModelSeg: null,
    openIdleSeg: {
      id: 'seg-0',
      lane: 'idle',
      startMs: createdAt,
      endMs: null,
      active: true,
      label: '等待输入',
      turnIndex: 0,
      entryId: null,
    },
    openTools: new Map(), // toolKey -> { seg, entry }
    pendingAssistantText: '',
    pendingAssistantThinking: '',
    pendingAssistantStartMs: null,
  };
}

function pushSegment(trace, seg) {
  trace.segments.push(seg);
  if (trace.segments.length > MAX_SEGMENTS) {
    trace.segments.shift();
  }
  return seg;
}

function pushEntry(trace, entry) {
  if (typeof entry.text === 'string' && entry.text.length > MAX_TEXT_CHARS) {
    entry.text = clampText(entry.text, MAX_TEXT_CHARS);
  }
  trace.entries.push(entry);
  if (trace.entries.length > MAX_ENTRIES) {
    trace.entries.shift();
  }
  return entry;
}

function closeIdleSpan(trace, ts, reason = '空闲等待') {
  if (!trace.openIdleSeg) return;
  const idle = trace.openIdleSeg;
  trace.openIdleSeg = null;
  const endMs = Math.max(idle.startMs, ts);
  const dur = endMs - idle.startMs;
  if (dur <= 0) return;

  let entryId = null;
  if (dur >= MIN_IDLE_ENTRY_MS && trace.entries.length > 0) {
    entryId = `ent-${trace.nextEntryId++}`;
    pushEntry(trace, {
      id: entryId,
      ts: idle.startMs,
      endTs: endMs,
      durationMs: dur,
      kind: 'idle',
      turnIndex: trace.turnIndex,
      text: idle.label || reason,
    });
  }

  pushSegment(trace, {
    id: `seg-${trace.nextSegId++}`,
    lane: 'idle',
    startMs: idle.startMs,
    endMs,
    active: false,
    label: idle.label || reason,
    turnIndex: idle.turnIndex ?? trace.turnIndex,
    entryId,
  });
}

function startIdleSpan(trace, ts, label = '等待用户输入') {
  if (trace.openIdleSeg) return;
  trace.openIdleSeg = {
    id: `seg-idle-${trace.nextSegId}`,
    lane: 'idle',
    startMs: ts,
    endMs: null,
    active: true,
    label,
    turnIndex: trace.turnIndex,
    entryId: null,
  };
}

function startModelSpan(trace, ts) {
  if (trace.openModelSeg) return;
  trace.openModelSeg = {
    id: `seg-${trace.nextSegId++}`,
    lane: 'model',
    startMs: ts,
    endMs: null,
    active: true,
    label: trace.model || trace.backend || 'model',
    turnIndex: trace.turnIndex,
    entryId: null,
  };
  trace.pendingAssistantStartMs = ts;
}

function flushAssistantSegmentAndEntry(trace, ts, opts = {}) {
  const seg = trace.openModelSeg;
  trace.openModelSeg = null;
  const text = clampText(trace.pendingAssistantText.trim(), MAX_TEXT_CHARS);
  const thinking = trace.pendingAssistantThinking.trim();
  const startMs = seg?.startMs ?? trace.pendingAssistantStartMs ?? ts;
  const endMs = Math.max(startMs, ts);
  const durationMs = endMs - startMs;

  trace.pendingAssistantText = '';
  trace.pendingAssistantThinking = '';
  trace.pendingAssistantStartMs = null;

  const isToolOnly = Boolean(opts.isToolOnly && !text);
  let entryId = null;

  if (text || thinking || isToolOnly || opts.forceEntry) {
    entryId = `ent-${trace.nextEntryId++}`;
    pushEntry(trace, {
      id: entryId,
      ts: startMs,
      endTs: endMs,
      durationMs,
      kind: 'assistant',
      turnIndex: trace.turnIndex,
      text: text || (isToolOnly ? '(仅工具调用)' : ''),
      thinking: thinking ? thinking.slice(0, 6000) : '',
      isToolOnly,
      model: trace.model || '',
      usage: opts.usage || null,
    });
  }

  if (seg) {
    pushSegment(trace, {
      id: seg.id,
      lane: 'model',
      startMs,
      endMs: Math.max(startMs + 1, endMs),
      active: false,
      label: text ? truncate(text, 80) : isToolOnly ? '(仅工具调用)' : (trace.model || 'model'),
      turnIndex: seg.turnIndex,
      entryId,
    });
  }
}

function closeAllOpenTools(trace, ts, fallbackNote = '') {
  for (const [, pending] of trace.openTools.entries()) {
    const endMs = Math.max(pending.seg.startMs + 1, ts);
    pending.seg.endMs = endMs;
    pending.seg.active = false;
    pending.entry.endTs = endMs;
    pending.entry.durationMs = endMs - pending.entry.ts;
    if (fallbackNote && !pending.entry.resultPreview) {
      pending.entry.resultPreview = fallbackNote;
    }
    pushSegment(trace, pending.seg);
  }
  trace.openTools.clear();
}

export function setTraceTitle(trace, title) {
  if (!trace || !title) return;
  const clean = String(title).trim();
  if (!clean) return;
  trace.title = truncate(clean, 90);
  trace.hasCustomTitle = true;
}

export function setTraceModel(trace, { provider, model } = {}) {
  if (!trace) return;
  if (provider) trace.provider = String(provider).trim();
  if (model) trace.model = String(model).trim();
}

export function recordPrompt(trace, { kind = 'prompt', message = '', ts = Date.now() } = {}) {
  if (!trace) return;
  trace.lastActivityAt = ts;
  if (!trace.firstActiveAt) trace.firstActiveAt = ts;

  closeIdleSpan(trace, ts);

  if (kind === 'prompt') {
    trace.turnIndex += 1;
  }

  const cleanMsg = String(message || '').trim();
  if (!trace.hasCustomTitle && cleanMsg) {
    trace.title = truncate(cleanMsg.split('\n')[0], 68);
  }

  const entryId = `ent-${trace.nextEntryId++}`;
  pushEntry(trace, {
    id: entryId,
    ts,
    endTs: ts + 150,
    durationMs: 150,
    kind: 'input',
    subKind: kind,
    turnIndex: trace.turnIndex,
    text: truncate(cleanMsg, 400),
    fullText: cleanMsg.slice(0, 12000),
  });

  pushSegment(trace, {
    id: `seg-${trace.nextSegId++}`,
    lane: 'input',
    startMs: ts,
    endMs: ts + 150,
    active: false,
    label: truncate(cleanMsg, 80),
    turnIndex: trace.turnIndex,
    entryId,
  });

  startModelSpan(trace, ts + 1);
}

export function recordContextEvent(trace, { label = '', text = '', ts = Date.now() } = {}) {
  if (!trace) return;
  trace.lastActivityAt = ts;
  const entryId = `ent-${trace.nextEntryId++}`;
  pushEntry(trace, {
    id: entryId,
    ts,
    endTs: ts + 50,
    durationMs: 0,
    kind: 'context',
    turnIndex: trace.turnIndex,
    label: label || '上下文',
    text: truncate(text || label, 300),
    fullText: String(text || label).slice(0, 8000),
  });
  pushSegment(trace, {
    id: `seg-${trace.nextSegId++}`,
    lane: 'input',
    startMs: ts,
    endMs: ts + 80,
    active: false,
    label: truncate(label || text || '上下文', 80),
    turnIndex: trace.turnIndex,
    entryId,
  });
}

export function recordSessionEvent(trace, ev, ts = Date.now()) {
  if (!trace || !ev || typeof ev !== 'object') return;
  trace.lastActivityAt = ts;

  // P1-12: In terminal passthrough mode, never accumulate unbounded raw terminal output into trace
  if (ev.type === 'terminal_data' || trace.protocol === 'terminal' || ev.protocol === 'terminal') {
    if (ev.type === 'session_exit') {
      closeAllOpenTools(trace, ts, 'session exited');
      startIdleSpan(trace, ts, '会话已退出');
    }
    return;
  }

  const textDelta = extractTextFromEvent(ev);
  if (textDelta) {
    closeIdleSpan(trace, ts);
    if (!trace.openModelSeg) startModelSpan(trace, ts);
    trace.pendingAssistantText = appendBounded(trace.pendingAssistantText, textDelta, MAX_TEXT_CHARS);
    return;
  }

  const thinkDelta = extractThinkingFromEvent(ev);
  if (thinkDelta) {
    closeIdleSpan(trace, ts);
    if (!trace.openModelSeg) startModelSpan(trace, ts);
    trace.pendingAssistantThinking = appendBounded(trace.pendingAssistantThinking, thinkDelta, MAX_TEXT_CHARS);
    return;
  }

  if (ev.type === 'tool_execution_start') {
    closeIdleSpan(trace, ts);
    if (trace.openModelSeg || trace.pendingAssistantText || trace.pendingAssistantThinking) {
      flushAssistantSegmentAndEntry(trace, ts, { isToolOnly: true });
    }
    const toolName = String(ev.toolName || ev.name || 'tool');
    const toolKey = String(ev.toolCallId || ev.callId || ev.id || `${toolName}#${trace.toolCallCount + 1}`);
    const argsObj = ev.args ?? ev.input ?? ev.arguments ?? null;
    trace.toolCallCount += 1;

    const entryId = `ent-${trace.nextEntryId++}`;
    const entry = pushEntry(trace, {
      id: entryId,
      ts,
      endTs: null,
      durationMs: null,
      kind: 'tool',
      turnIndex: trace.turnIndex,
      toolName,
      toolCallId: toolKey,
      argsPreview: safeJsonPreview(argsObj, 200),
      argsFull: safeJsonFull(argsObj),
      resultPreview: '(运行中…)',
      resultFull: '',
      isError: false,
      running: true,
    });

    const seg = {
      id: `seg-${trace.nextSegId++}`,
      lane: 'tool',
      startMs: ts,
      endMs: null,
      active: true,
      label: toolName,
      toolName,
      summary: safeJsonPreview(argsObj, 100),
      turnIndex: trace.turnIndex,
      entryId,
    };

    // Enforce hard upper bound on openTools Map to prevent memory leak on unmatched tool starts
    if (trace.openTools.size >= MAX_OPEN_TOOLS) {
      const oldestKey = trace.openTools.keys().next().value;
      if (oldestKey !== undefined) {
        trace.openTools.delete(oldestKey);
      }
    }
    trace.openTools.set(toolKey, { seg, entry, toolName });
    return;
  }

  if (ev.type === 'tool_execution_end') {
    const toolName = String(ev.toolName || ev.name || 'tool');
    const explicitKey = ev.toolCallId || ev.callId || ev.id ? String(ev.toolCallId || ev.callId || ev.id) : '';
    let matchedKey = explicitKey && trace.openTools.has(explicitKey) ? explicitKey : null;
    if (!matchedKey) {
      for (const [k, v] of trace.openTools.entries()) {
        if (v.toolName === toolName) {
          matchedKey = k;
          break;
        }
      }
      if (!matchedKey && trace.openTools.size > 0) {
        matchedKey = trace.openTools.keys().next().value;
      }
    }

    const rawResult = ev.result ?? ev.output ?? ev.content ?? ev.error ?? (ev.isError ? 'error' : 'ok');
    const resultPreview = safeJsonPreview(rawResult, 220);
    const resultFull = safeJsonFull(rawResult);
    const isError = Boolean(ev.isError || ev.error);

    if (matchedKey) {
      const pending = trace.openTools.get(matchedKey);
      trace.openTools.delete(matchedKey);
      const endMs = Math.max(pending.seg.startMs + 1, ts);
      pending.seg.endMs = endMs;
      pending.seg.active = false;
      pending.entry.endTs = endMs;
      pending.entry.durationMs = endMs - pending.entry.ts;
      pending.entry.resultPreview = resultPreview;
      pending.entry.resultFull = resultFull;
      pending.entry.isError = isError;
      pending.entry.running = false;
      pushSegment(trace, pending.seg);
    } else {
      const entryId = `ent-${trace.nextEntryId++}`;
      pushEntry(trace, {
        id: entryId,
        ts,
        endTs: ts + 50,
        durationMs: 50,
        kind: 'tool',
        turnIndex: trace.turnIndex,
        toolName,
        argsPreview: '',
        argsFull: '',
        resultPreview,
        resultFull,
        isError,
        running: false,
      });
      pushSegment(trace, {
        id: `seg-${trace.nextSegId++}`,
        lane: 'tool',
        startMs: ts,
        endMs: ts + 50,
        active: false,
        label: toolName,
        toolName,
        turnIndex: trace.turnIndex,
        entryId,
      });
    }

    if (trace.openTools.size === 0) {
      startModelSpan(trace, ts + 1);
    }
    return;
  }

  if (ev.type === 'message_end' || ev.type === 'turn_end') {
    const msg = ev.message || {};
    if (msg.provider) trace.provider = String(msg.provider);
    if (msg.model) trace.model = String(msg.model);
    if (ev.model) trace.model = String(ev.model);

    const norm = normalizeUsage(ev.usage || msg.usage);
    if (norm) {
      trace.usage.inputTokens += norm.inputTokens;
      trace.usage.outputTokens += norm.outputTokens;
      trace.usage.cacheReadTokens += norm.cacheReadTokens;
      trace.usage.cacheWriteTokens += norm.cacheWriteTokens;
      trace.usage.totalTokens += norm.totalTokens;
      trace.usage.costUsd += norm.costUsd;
    }

    if (!trace.pendingAssistantText && msg.role === 'assistant') {
      if (typeof msg.content === 'string') {
        trace.pendingAssistantText = clampText(msg.content, MAX_TEXT_CHARS);
      } else if (Array.isArray(msg.content)) {
        const joined = msg.content
          .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
          .map((p) => p.text)
          .join('\n');
        if (joined) trace.pendingAssistantText = clampText(joined, MAX_TEXT_CHARS);
      }
    }

    if (ev.type === 'turn_end' && (trace.openModelSeg || trace.pendingAssistantText || trace.pendingAssistantThinking)) {
      flushAssistantSegmentAndEntry(trace, ts, { usage: norm });
    }
    return;
  }

  if (ev.type === 'extension_ui_request') {
    recordContextEvent(trace, {
      label: '权限确认',
      text: `${ev.title || ev.method || 'UI Request'}: ${ev.message || ''}`.trim(),
      ts,
    });
    return;
  }

  if (ev.type === 'auto_approved_ui') {
    recordContextEvent(trace, {
      label: '自动放行',
      text: `${ev.title || ev.id || ''} ${ev.message || ''}`.trim(),
      ts,
    });
    return;
  }

  if (ev.type === 'stop_condition_triggered') {
    recordContextEvent(trace, {
      label: '停止条件',
      text: ev.reason || 'Stop condition triggered',
      ts,
    });
    return;
  }

  if (ev.type === 'llm_error') {
    recordContextEvent(trace, {
      label: 'LLM 错误',
      text: ev.error || ev.hint || 'LLM error',
      ts,
    });
    closeAllOpenTools(trace, ts, 'interrupted');
    flushAssistantSegmentAndEntry(trace, ts);
    startIdleSpan(trace, ts, 'LLM 错误后空闲');
    return;
  }

  if (ev.type === 'agent_settled') {
    closeAllOpenTools(trace, ts);
    if (trace.openModelSeg || trace.pendingAssistantText || trace.pendingAssistantThinking) {
      flushAssistantSegmentAndEntry(trace, ts);
    }
    startIdleSpan(trace, ts, '等待用户输入');
    return;
  }

  if (ev.type === 'session_exit') {
    closeAllOpenTools(trace, ts, 'session exited');
    if (trace.openModelSeg || trace.pendingAssistantText || trace.pendingAssistantThinking) {
      flushAssistantSegmentAndEntry(trace, ts);
    }
    startIdleSpan(trace, ts, '会话已退出');
  }
}

export function materializeSegments(trace, now = Date.now()) {
  const segs = trace.segments.slice();
  if (trace.openModelSeg) {
    segs.push({
      ...trace.openModelSeg,
      endMs: Math.max(trace.openModelSeg.startMs + 1, now),
      active: true,
    });
  }
  for (const [, pending] of trace.openTools.entries()) {
    segs.push({
      ...pending.seg,
      endMs: Math.max(pending.seg.startMs + 1, now),
      active: true,
    });
  }
  if (trace.openIdleSeg) {
    segs.push({
      ...trace.openIdleSeg,
      endMs: Math.max(trace.openIdleSeg.startMs + 1, now),
      active: true,
    });
  }
  segs.sort((a, b) => a.startMs - b.startMs);
  return segs;
}

export function computeRuntimeBreakdown(segments, createdAt, now = Date.now()) {
  let activeMs = 0;
  let idleMs = 0;
  let modelMs = 0;
  let toolMs = 0;
  let inputMs = 0;
  let startMs = createdAt;
  let endMs = createdAt;

  for (const s of segments) {
    const dur = Math.max(0, (s.endMs ?? now) - s.startMs);
    if (s.startMs < startMs) startMs = s.startMs;
    if ((s.endMs ?? now) > endMs) endMs = s.endMs ?? now;
    if (s.lane === 'idle') {
      idleMs += dur;
    } else {
      activeMs += dur;
      if (s.lane === 'model') modelMs += dur;
      else if (s.lane === 'tool') toolMs += dur;
      else if (s.lane === 'input') inputMs += dur;
    }
  }

  const totalMs = Math.max(0, endMs - startMs);
  return { startMs, endMs, totalMs, activeMs, idleMs, modelMs, toolMs, inputMs };
}

export function buildSessionOverviewItem(trace, sessionMeta = {}, now = Date.now()) {
  const segments = materializeSegments(trace, now);
  const timing = computeRuntimeBreakdown(segments, trace.createdAt, now);

  return {
    room: trace.room,
    nodeId: trace.nodeId,
    title: trace.title,
    backend: sessionMeta.backend || trace.backend,
    protocol: sessionMeta.protocol || trace.protocol,
    provider: trace.provider || '',
    model: trace.model || sessionMeta.model || '',
    status: sessionMeta.status || 'idle',
    isolated: sessionMeta.isolated || 'direct',
    turnCount: sessionMeta.turnCount ?? trace.turnIndex,
    toolCallCount: trace.toolCallCount,
    entryCount: trace.entries.length,
    atlasMcpInjected: Boolean(sessionMeta.atlasMcpInjected),
    pendingUiCount: sessionMeta.pendingUiCount || 0,
    createdAt: trace.createdAt,
    lastActivityAt: sessionMeta.lastActivityAt || trace.lastActivityAt,
    modifiedFiles: sessionMeta.modifiedFiles || [],
    timing,
    usage: { ...trace.usage },
    segments,
  };
}

export function buildSessionTraceDetail(trace, sessionMeta = {}, now = Date.now()) {
  const overview = buildSessionOverviewItem(trace, sessionMeta, now);
  const entries = trace.entries.map((e) =>
    e.running ? { ...e, endTs: now, durationMs: Math.max(0, now - e.ts) } : e
  );
  if (trace.openIdleSeg && now - trace.openIdleSeg.startMs >= MIN_IDLE_ENTRY_MS && entries.length > 0) {
    entries.push({
      id: `ent-live-idle`,
      ts: trace.openIdleSeg.startMs,
      endTs: now,
      durationMs: now - trace.openIdleSeg.startMs,
      kind: 'idle',
      turnIndex: trace.turnIndex,
      text: trace.openIdleSeg.label || '空闲中',
      running: true,
    });
  }
  return {
    ...overview,
    entries,
  };
}

/**
 * Aligns multiple sessions' timelines in either:
 * - `aligned`: shared global [minStart, maxEnd] across all sessions, filling leading & trailing idle
 * - `independent`: each session normalized to its own [startMs, endMs] (DSH style), preserving internal idle
 */
export function buildAlignedTimelines(sessionItems, mode = 'aligned', now = Date.now()) {
  if (!Array.isArray(sessionItems) || sessionItems.length === 0) {
    return { mode, globalStart: now, globalEnd: now, sessions: [] };
  }

  let globalStart = Infinity;
  let globalEnd = -Infinity;
  for (const s of sessionItems) {
    const sStart = s.timing?.startMs ?? s.createdAt ?? now;
    const sEnd = s.timing?.endMs ?? s.lastActivityAt ?? now;
    if (sStart < globalStart) globalStart = sStart;
    if (sEnd > globalEnd) globalEnd = sEnd;
  }
  if (!Number.isFinite(globalStart)) globalStart = now;
  if (!Number.isFinite(globalEnd) || globalEnd <= globalStart) globalEnd = globalStart + 1000;

  const sessions = sessionItems.map((s) => {
    const sStart = s.timing?.startMs ?? s.createdAt ?? globalStart;
    const sEnd = Math.max(sStart + 1, s.timing?.endMs ?? s.lastActivityAt ?? globalEnd);
    const windowStart = mode === 'aligned' ? globalStart : sStart;
    const windowEnd = mode === 'aligned' ? globalEnd : sEnd;
    const span = Math.max(1, windowEnd - windowStart);

    const rawSegs = Array.isArray(s.segments) ? s.segments.slice() : [];
    if (mode === 'aligned') {
      if (sStart > globalStart) {
        rawSegs.unshift({
          id: `pad-pre-${s.room}-${s.nodeId}`,
          lane: 'idle',
          startMs: globalStart,
          endMs: sStart,
          active: false,
          padding: true,
          label: '尚未开始 (idle 填充)',
          turnIndex: 0,
          entryId: null,
        });
      }
      if (sEnd < globalEnd) {
        rawSegs.push({
          id: `pad-post-${s.room}-${s.nodeId}`,
          lane: 'idle',
          startMs: sEnd,
          endMs: globalEnd,
          active: false,
          padding: true,
          label: '已结束 / 空闲 (idle 填充)',
          turnIndex: s.turnCount || 0,
          entryId: null,
        });
      }
    }

    const projected = rawSegs.map((seg) => {
      const segStart = Math.max(windowStart, seg.startMs);
      const segEnd = Math.min(windowEnd, seg.endMs ?? windowEnd);
      const leftPct = ((segStart - windowStart) / span) * 100;
      const widthPct = Math.max(0.25, ((Math.max(segStart, segEnd) - segStart) / span) * 100);
      return {
        ...seg,
        leftPct: Number(leftPct.toFixed(4)),
        widthPct: Number(Math.min(100 - leftPct, widthPct).toFixed(4)),
      };
    });

    return {
      ...s,
      windowStart,
      windowEnd,
      projectedSegments: projected,
    };
  });

  return { mode, globalStart, globalEnd, sessions };
}
