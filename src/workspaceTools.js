/**
 * @file src/workspaceTools.js
 * @description Zero-dependency workspace file browser, optimistic-locked file editor API,
 * Git status/diff/worktree inspector, bounded workspace exec, and host `~/.pi/agent/sessions` discovery.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const MAX_PREVIEW_BYTES = 512 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_CHARS = 60_000;
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'dist-server', '.cache']);

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Resolve a workspace-relative path, rejecting anything that escapes the
 * workspace root — including via symbolic links.
 *
 * SECURITY (symlink traversal / workspace escape):
 * A purely lexical `path.resolve` + prefix check is NOT sufficient. If the
 * workspace contains a symlink (e.g. `innocent.txt -> /etc/shadow`, or a
 * directory symlink to the host home), the resolved path still *looks* like
 * it lives under the root, but fs.readFile/fs.writeFile follow the link and
 * reach outside. Both read (secret disclosure) and write (host file
 * overwrite) are possible, so we must compare canonical real paths.
 *
 * Strategy:
 *  1. Lexical check first (cheap, rejects `../` traversal immediately).
 *  2. Canonicalize the root with fs.realpathSync (if it exists).
 *  3. Canonicalize the *deepest existing ancestor* of the target with
 *     fs.realpathSync, then re-append the not-yet-existing tail. This keeps
 *     the function usable for creating new files (whose final component does
 *     not exist yet) while still resolving every real symlink on the way.
 *  4. Re-check that the canonical target is inside the canonical root.
 *
 * @param {string} workspaceRoot Absolute workspace root.
 * @param {string} [relPath] Workspace-relative path (may be empty).
 * @returns {string|null} Safe absolute path, or null when it escapes.
 */
export function resolveSafeWorkspacePath(workspaceRoot, relPath = '') {
  const root = path.resolve(workspaceRoot);
  const cleaned = String(relPath || '').replace(/^\/+/, '');
  const resolved = path.resolve(root, cleaned);

  // 1. Lexical guard: rejects `../` traversal before touching the filesystem.
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    return null;
  }

  // 2. Canonicalize the root. The root often does not exist yet on the very
  //    first `file/create` of a fresh session, so fall back to the nearest
  //    existing ancestor and re-append the remainder. If not even an ancestor
  //    is resolvable we fail closed.
  const rootCanonical = realpathOfNearestExisting(root);
  if (rootCanonical === null) return null;

  // 3. Canonicalize the target the same way. This resolves every real symlink
  //    along the path while still supporting not-yet-created leaf files.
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

/**
 * Walk up from `absPath` until an existing ancestor is found, canonicalize it
 * with fs.realpathSync, then re-append the non-existing tail segments.
 * @param {string} absPath Already-lexically-normalized absolute path.
 * @returns {string|null} Canonical absolute path, or null if unresolvable.
 */
function realpathOfNearestExisting(absPath) {
  const tail = [];
  let current = absPath;
  // Bounded loop: path depth is finite; the guard avoids pathological input.
  for (let depth = 0; depth < 256; depth += 1) {
    try {
      const real = fs.realpathSync(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null; // reached filesystem root, no luck
      tail.push(path.basename(current));
      current = parent;
    }
  }
  return null;
}

export function listWorkspaceFiles(workspaceRoot, relPath = '') {
  const target = resolveSafeWorkspacePath(workspaceRoot, relPath);
  if (!target) {
    return { ok: false, status: 403, error: 'Path escapes workspace root' };
  }
  if (!fs.existsSync(target)) {
    return { ok: true, path: relPath || '.', entries: [] };
  }
  const stat = fs.statSync(target);
  if (!stat.isDirectory()) {
    return { ok: false, status: 400, error: 'Target path is not a directory' };
  }

  const rawEntries = fs.readdirSync(target, { withFileTypes: true });
  const entries = [];
  for (const ent of rawEntries) {
    if (IGNORED_DIRS.has(ent.name)) continue;
    const full = path.join(target, ent.name);
    const rel = path.relative(path.resolve(workspaceRoot), full).replace(/\\/g, '/');
    let size = 0;
    let mtimeMs = 0;
    try {
      const st = fs.statSync(full);
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      // ignore broken symlinks
    }
    entries.push({
      name: ent.name,
      path: rel,
      type: ent.isDirectory() ? 'dir' : 'file',
      size,
      mtimeMs,
    });
  }
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return { ok: true, path: relPath || '.', workspaceDir: path.resolve(workspaceRoot), entries: entries.slice(0, 400) };
}

export function readWorkspaceFilePreview(workspaceRoot, relPath) {
  if (!relPath || typeof relPath !== 'string') {
    return { ok: false, status: 400, error: 'Missing `path` query parameter' };
  }
  const target = resolveSafeWorkspacePath(workspaceRoot, relPath);
  if (!target) {
    return { ok: false, status: 403, error: 'Path escapes workspace root' };
  }
  if (!fs.existsSync(target)) {
    return { ok: false, status: 404, error: 'File not found' };
  }
  const stat = fs.statSync(target);
  if (!stat.isFile()) {
    return { ok: false, status: 400, error: 'Target is not a regular file' };
  }

  const fd = fs.openSync(target, 'r');
  try {
    const readLen = Math.min(stat.size, MAX_PREVIEW_BYTES);
    const buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf, 0, readLen, 0);
    const sampleLen = Math.min(readLen, 4096);
    let isBinary = false;
    for (let i = 0; i < sampleLen; i++) {
      if (buf[i] === 0) {
        isBinary = true;
        break;
      }
    }
    return {
      ok: true,
      path: relPath,
      absPath: target,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      etag: sha256Hex(buf),
      truncated: stat.size > MAX_PREVIEW_BYTES,
      isBinary,
      content: isBinary ? '' : buf.toString('utf8'),
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Atomically writes a UTF-8 file inside the workspace with optional optimistic lock (`expectedEtag`).
 * Returns 409 Conflict if Pi or another editor modified the file since it was loaded.
 */
export function writeWorkspaceFile(workspaceRoot, relPath, content, opts = {}) {
  if (!relPath || typeof relPath !== 'string') {
    return { ok: false, status: 400, error: 'Missing `path`' };
  }
  if (typeof content !== 'string') {
    return { ok: false, status: 400, error: 'Missing string `content`' };
  }
  const buf = Buffer.from(content, 'utf8');
  if (buf.length > MAX_WRITE_BYTES) {
    return { ok: false, status: 413, error: `File exceeds max write size (${MAX_WRITE_BYTES} bytes)` };
  }
  const target = resolveSafeWorkspacePath(workspaceRoot, relPath);
  if (!target || target === path.resolve(workspaceRoot)) {
    return { ok: false, status: 403, error: 'Path escapes workspace root' };
  }

  if (fs.existsSync(target)) {
    const st = fs.statSync(target);
    if (!st.isFile()) {
      return { ok: false, status: 400, error: 'Target exists and is not a regular file' };
    }
    if (opts.expectedEtag && !opts.force) {
      const curBuf = fs.readFileSync(target);
      const curEtag = sha256Hex(curBuf);
      if (curEtag !== opts.expectedEtag) {
        return {
          ok: false,
          status: 409,
          error: 'File was modified externally (e.g. by Pi Agent) since you loaded it',
          currentEtag: curEtag,
          currentMtimeMs: st.mtimeMs,
        };
      }
    }
  } else {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  }

  const tmpPath = `${target}.pi-edit-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, buf);
  fs.renameSync(tmpPath, target);
  const nextStat = fs.statSync(target);
  return {
    ok: true,
    path: relPath,
    size: nextStat.size,
    mtimeMs: nextStat.mtimeMs,
    etag: sha256Hex(buf),
  };
}

export function createWorkspaceEntry(workspaceRoot, relPath, kind = 'file', initialContent = '') {
  if (!relPath || typeof relPath !== 'string') {
    return { ok: false, status: 400, error: 'Missing `path`' };
  }
  const target = resolveSafeWorkspacePath(workspaceRoot, relPath);
  if (!target || target === path.resolve(workspaceRoot)) {
    return { ok: false, status: 403, error: 'Path escapes workspace root' };
  }
  if (fs.existsSync(target)) {
    return { ok: false, status: 409, error: 'Entry already exists' };
  }
  if (kind === 'dir') {
    fs.mkdirSync(target, { recursive: true });
    return { ok: true, path: relPath, type: 'dir' };
  }
  return writeWorkspaceFile(workspaceRoot, relPath, String(initialContent || ''), { force: true });
}

export function deleteWorkspaceFile(workspaceRoot, relPath) {
  if (!relPath || typeof relPath !== 'string') {
    return { ok: false, status: 400, error: 'Missing `path`' };
  }
  const target = resolveSafeWorkspacePath(workspaceRoot, relPath);
  if (!target || target === path.resolve(workspaceRoot)) {
    return { ok: false, status: 403, error: 'Path escapes workspace root' };
  }
  if (!fs.existsSync(target)) {
    return { ok: false, status: 404, error: 'File not found' };
  }
  fs.rmSync(target, { recursive: true, force: true });
  return { ok: true, path: relPath, deleted: true };
}

/**
 * Bounded non-PTY command execution inside the workspace (Admin only, zero native node-pty dependency).
 */
export function runWorkspaceCommand(workspaceRoot, command, timeoutMs = 30_000) {
  const cmdStr = String(command || '').trim();
  if (!cmdStr) {
    return { ok: false, status: 400, error: 'Missing non-empty `command`' };
  }
  const root = path.resolve(workspaceRoot);
  fs.mkdirSync(root, { recursive: true });
  const clampedTimeout = Math.max(1000, Math.min(120_000, Number(timeoutMs) || 30_000));
  const res = spawnSync(cmdStr, {
    cwd: root,
    shell: true,
    encoding: 'utf8',
    timeout: clampedTimeout,
    maxBuffer: 2 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: !res.error && res.status === 0,
    exitCode: res.status,
    signal: res.signal || null,
    stdout: String(res.stdout || '').slice(-32_000),
    stderr: String(res.stderr || '').slice(-16_000),
    error: res.error ? res.error.message : '',
  };
}

function runGit(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
  };
}

export function inspectWorkspaceGit(workspaceRoot, filePath = '') {
  const root = path.resolve(workspaceRoot);
  if (!fs.existsSync(root)) {
    return { ok: true, isGitRepo: false, branch: '', status: [], diffStat: '', diff: '', worktrees: [] };
  }
  const check = runGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (!check.ok || check.stdout.trim() !== 'true') {
    return { ok: true, isGitRepo: false, branch: '', status: [], diffStat: '', diff: '', worktrees: [] };
  }

  const branchRes = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const statusRes = runGit(root, ['status', '--short']);
  const diffStatRes = runGit(root, ['diff', '--stat']);
  const diffArgs = ['diff'];
  if (filePath && resolveSafeWorkspacePath(root, filePath)) {
    diffArgs.push('--', filePath);
  }
  const diffRes = runGit(root, diffArgs);
  const wtRes = runGit(root, ['worktree', 'list', '--porcelain']);

  const worktrees = [];
  if (wtRes.ok) {
    let cur = null;
    for (const line of wtRes.stdout.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        if (cur) worktrees.push(cur);
        cur = { path: line.slice(9).trim(), branch: '' };
      } else if (line.startsWith('branch ') && cur) {
        cur.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
      }
    }
    if (cur) worktrees.push(cur);
  }

  const diffText = diffRes.stdout;
  return {
    ok: true,
    isGitRepo: true,
    branch: branchRes.stdout.trim(),
    status: statusRes.stdout.split(/\r?\n/).filter(Boolean).slice(0, 200),
    diffStat: diffStatRes.stdout.trim(),
    diff: diffText.length > MAX_DIFF_CHARS ? `${diffText.slice(0, MAX_DIFF_CHARS)}\n... (truncated)` : diffText,
    worktrees,
  };
}

export function listHostPiSessions(piAgentDir) {
  const baseDir = piAgentDir || path.join(os.homedir(), '.pi', 'agent');
  const sessionsRoot = path.join(baseDir, 'sessions');
  if (!fs.existsSync(sessionsRoot)) {
    return { ok: true, sessionsRoot, sessions: [] };
  }
  const found = [];
  const walk = (dir, depth = 0) => {
    if (depth > 3 || found.length >= 100) return;
    let items = [];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const it of items) {
      const full = path.join(dir, it.name);
      if (it.isDirectory()) {
        walk(full, depth + 1);
      } else if (it.isFile() && it.name.endsWith('.jsonl')) {
        try {
          const st = fs.statSync(full);
          found.push({
            file: path.relative(sessionsRoot, full).replace(/\\/g, '/'),
            fullPath: full,
            size: st.size,
            mtimeMs: st.mtimeMs,
          });
        } catch {
          // ignore
        }
      }
    }
  };
  walk(sessionsRoot);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { ok: true, sessionsRoot, sessions: found.slice(0, 100) };
}


/**
 * Reads the committed Git HEAD version of a file for Monaco DiffEditor original model.
 */
export function readGitHeadFile(workspaceRoot, relPath) {
  if (!relPath || typeof relPath !== 'string') {
    return { ok: false, status: 400, error: 'Missing `path` query parameter' };
  }
  const target = resolveSafeWorkspacePath(workspaceRoot, relPath);
  if (!target) {
    return { ok: false, status: 403, error: 'Path escapes workspace root' };
  }
  const root = path.resolve(workspaceRoot);
  const gitRel = path.relative(root, target).replace(/\\/g, '/');
  const res = runGit(root, ['show', `HEAD:${gitRel}`]);
  if (!res.ok) {
    return { ok: true, existsInHead: false, path: relPath, content: '' };
  }
  return { ok: true, existsInHead: true, path: relPath, content: res.stdout };
}
