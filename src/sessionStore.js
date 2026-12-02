/**
 * @file src/sessionStore.js
 * @description Per-session persistent configuration store (`<sessionDir>/session.json`).
 * Decouples each `(room, nodeId)` session's Agent backend, protocol, model, permissions,
 * and remote-runner target from global `PI_DEFAULT_BACKEND`.
 */

import fs from 'node:fs';
import path from 'node:path';

export const SESSION_CONFIG_FILENAME = 'session.json';

function cleanStr(val) {
  return typeof val === 'string' ? val.trim() : '';
}

export function getSessionConfigPath(sessionDir) {
  return path.join(sessionDir, SESSION_CONFIG_FILENAME);
}

export function normalizeSessionConfig(raw, fallback = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fb = fallback && typeof fallback === 'object' ? fallback : {};
  const autoApproveVal =
    typeof src.autoApprove === 'boolean'
      ? src.autoApprove
      : typeof fb.autoApprove === 'boolean'
        ? fb.autoApprove
        : undefined;

  const out = {
    room: cleanStr(src.room) || cleanStr(fb.room),
    nodeId: cleanStr(src.nodeId) || cleanStr(fb.nodeId),
    backend: cleanStr(src.backend).toLowerCase() || cleanStr(fb.backend).toLowerCase(),
    protocol: cleanStr(src.protocol).toLowerCase() || cleanStr(fb.protocol).toLowerCase(),
    provider: cleanStr(src.provider) || cleanStr(fb.provider),
    model: cleanStr(src.model) || cleanStr(fb.model),
    effort: cleanStr(src.effort) || cleanStr(fb.effort),
    agent: cleanStr(src.agent) || cleanStr(fb.agent),
    permissionMode: cleanStr(src.permissionMode) || cleanStr(fb.permissionMode),
    workdir: cleanStr(src.workdir) || cleanStr(fb.workdir),
    remotePeerId: cleanStr(src.remotePeerId) || cleanStr(fb.remotePeerId),
    remoteBackend: cleanStr(src.remoteBackend).toLowerCase() || cleanStr(fb.remoteBackend).toLowerCase(),
    remoteProtocol: cleanStr(src.remoteProtocol).toLowerCase() || cleanStr(fb.remoteProtocol).toLowerCase(),
    updatedAt: cleanStr(src.updatedAt) || new Date().toISOString(),
  };
  if (autoApproveVal !== undefined) {
    out.autoApprove = autoApproveVal;
  }
  return out;
}

export function loadSessionConfig(sessionDir) {
  if (!sessionDir) return null;
  const filePath = getSessionConfigPath(sessionDir);
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return normalizeSessionConfig(raw);
  } catch {
    return null;
  }
}

export function saveSessionConfig(sessionDir, patch = {}) {
  if (!sessionDir) return null;
  const existing = loadSessionConfig(sessionDir) || {};
  const merged = { ...existing };

  for (const key of [
    'room',
    'nodeId',
    'backend',
    'protocol',
    'provider',
    'model',
    'effort',
    'agent',
    'permissionMode',
    'workdir',
    'remotePeerId',
    'remoteBackend',
    'remoteProtocol',
  ]) {
    if (patch[key] !== undefined && patch[key] !== null) {
      const s = String(patch[key]).trim();
      merged[key] = ['backend', 'protocol', 'remoteBackend', 'remoteProtocol'].includes(key)
        ? s.toLowerCase()
        : s;
    }
  }
  if (typeof patch.autoApprove === 'boolean') {
    merged.autoApprove = patch.autoApprove;
  }
  merged.updatedAt = new Date().toISOString();

  const normalized = normalizeSessionConfig(merged);
  fs.mkdirSync(sessionDir, { recursive: true });
  const filePath = getSessionConfigPath(sessionDir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, filePath);
  return normalized;
}

export function listPersistedSessions(sessionsRootDir, roomFilter = '') {
  if (!sessionsRootDir || !fs.existsSync(sessionsRootDir)) return [];
  const results = [];
  const normFilter = cleanStr(roomFilter);

  function walk(dir, depth = 0) {
    if (depth > 3) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isFile() && ent.name === SESSION_CONFIG_FILENAME) {
        const cfg = loadSessionConfig(dir);
        if (cfg && cfg.room && cfg.nodeId) {
          if (!normFilter || cfg.room === normFilter) {
            results.push(cfg);
          }
        }
      } else if (ent.isDirectory()) {
        walk(full, depth + 1);
      }
    }
  }

  walk(sessionsRootDir, 0);
  return results;
}
