// src/stopCondition.js — Text/thinking delta extraction & ReDoS-safe stopRegex compiler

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


export function normalizeStopCondition(raw) {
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

