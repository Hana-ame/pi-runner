// src/workdirGuard.js — Workdir boundary enforcement & scoped trigger key parameter restrictions
import path from 'node:path';
import { resolveSafeWorkspacePath } from './workspaceTools.js';

export function resolveAllowedWorkdir(rawWorkdir, allowedRoots = []) {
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

export const SCOPED_TRIGGER_FORBIDDEN_PARAMS = [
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

