/**
 * @file src/agyBridge.js
 * @description Backward-compatible re-export for Antigravity CLI (`agy`) built on `src/streamJsonBridge.js`.
 */

import {
  StreamJsonCliProcess,
  clearSavedStreamSessionId,
  loadSavedStreamSessionId,
  runStreamJsonOnce,
  saveStreamSessionId,
} from './streamJsonBridge.js';

export function runAgyOnce(opts) {
  return runStreamJsonOnce({
    ...opts,
    backend: 'agy',
    binPath: opts.agyPath || opts.binPath || 'agy',
  });
}

export function loadSavedAgyConversationId(sessionDir) {
  return loadSavedStreamSessionId(sessionDir, 'agy');
}

export function saveAgyConversationId(sessionDir, conversationId, meta = {}) {
  return saveStreamSessionId(sessionDir, conversationId, 'agy', meta);
}

export function clearSavedAgyConversationId(sessionDir) {
  return clearSavedStreamSessionId(sessionDir, 'agy');
}

export class AgyCliProcess extends StreamJsonCliProcess {
  constructor(opts = {}) {
    super({
      ...opts,
      backend: 'agy',
      binPath: opts.agyPath || opts.binPath || 'agy',
    });
  }
}
