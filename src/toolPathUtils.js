/**
 * @file src/toolPathUtils.js
 * @description Pure leaf helper (fan-out = 0) for extracting file paths from agent tool params.
 * Extracted so peer bridge modules (acpBridge, streamJsonBridge) stay strictly orthogonal.
 */
import fs from 'node:fs';
import path from 'node:path';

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

/**
 * Walk up from `absPath` until an existing ancestor is found, canonicalize it
 * with fs.realpathSync, then re-append the non-existing tail segments.
 * @param {string} absPath Already-lexically-normalized absolute path.
 * @returns {string|null} Canonical absolute path, or null if unresolvable.
 */
function realpathOfNearestExisting(absPath) {
  const tail = [];
  let current = absPath;
  for (let depth = 0; depth < 256; depth += 1) {
    try {
      const real = fs.realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return null;
}

export function resolveCanonicalRoot(workspaceRoot) {
  const root = path.resolve(workspaceRoot);
  return realpathOfNearestExisting(root) || root;
}

/**
 * Resolve a workspace-relative path, rejecting anything that escapes the
 * workspace root — including via symbolic links.
 *
 * @param {string} workspaceRoot Absolute workspace root.
 * @param {string} [relPath] Workspace-relative path (may be empty).
 * @returns {string|null} Safe canonical absolute path, or null when it escapes.
 */
export function resolveSafeWorkspacePath(workspaceRoot, relPath = '') {
  const root = path.resolve(workspaceRoot);
  const cleaned = String(relPath || '').replace(/^\/+/, '');
  const resolved = path.resolve(root, cleaned);

  // 1. Lexical guard: rejects `../` traversal before touching the filesystem.
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    return null;
  }

  // 2. Canonicalize the root.
  const rootCanonical = realpathOfNearestExisting(root);
  if (rootCanonical === null) return null;

  // 3. Canonicalize the target.
  const targetCanonical = realpathOfNearestExisting(resolved);
  if (targetCanonical === null) return null;

  // 4. Containment check against the canonical root.
  if (
    targetCanonical !== rootCanonical &&
    !targetCanonical.startsWith(rootCanonical + path.sep)
  ) {
    return null;
  }

  return targetCanonical;
}
