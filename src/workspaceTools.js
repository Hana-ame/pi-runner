/**
 * @file src/workspaceTools.js
 * @description Zero-dependency workspace file browser, optimistic-locked file editor API,
 * Git status/diff/worktree inspector, bounded async workspace exec, and host `~/.pi/agent/sessions` discovery.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildHostCliChildEnv } from './sandbox.js';
import { safeKillChild } from './platform.js';

const MAX_PREVIEW_BYTES = 512 * 1024;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_CHARS = 60_000;
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'dist-server', '.cache']);

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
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

function resolveCanonicalRoot(workspaceRoot) {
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

export function listWorkspaceFiles(workspaceRoot, relPath = '') {
  const canonicalRoot = resolveCanonicalRoot(workspaceRoot);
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
    const rel = path.relative(canonicalRoot, full).replace(/\\/g, '/');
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
  return { ok: true, path: relPath || '.', workspaceDir: canonicalRoot, entries: entries.slice(0, 400) };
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
  const canonicalRoot = resolveCanonicalRoot(workspaceRoot);
  const target = resolveSafeWorkspacePath(workspaceRoot, relPath);
  if (!target || target === canonicalRoot) {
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

  const tmpPath = `${target}.pi-edit-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`;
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
  const canonicalRoot = resolveCanonicalRoot(workspaceRoot);
  const target = resolveSafeWorkspacePath(workspaceRoot, relPath);
  if (!target || target === canonicalRoot) {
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
  const canonicalRoot = resolveCanonicalRoot(workspaceRoot);
  const target = resolveSafeWorkspacePath(workspaceRoot, relPath);
  if (!target || target === canonicalRoot) {
    return { ok: false, status: 403, error: 'Path escapes workspace root' };
  }
  if (!fs.existsSync(target)) {
    return { ok: false, status: 404, error: 'File not found' };
  }
  fs.rmSync(target, { recursive: true, force: true });
  return { ok: true, path: relPath, deleted: true };
}

function spawnBufferedAsync(cmd, args, { cwd, env, shell = false, timeoutMs = 30_000, maxBuffer = 2 * 1024 * 1024 }) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        shell,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ status: null, signal: null, stdout: '', stderr: '', error: err });
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let overflowed = false;
    let timedOut = false;

    const finish = (status, signal, error = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks, outBytes).toString('utf8');
      const stderr = Buffer.concat(errChunks, errBytes).toString('utf8');
      resolve({
        status,
        signal,
        stdout,
        stderr,
        error:
          error ||
          (timedOut
            ? new Error(`Command timed out after ${timeoutMs}ms`)
            : overflowed
              ? new Error(`Command output exceeded maxBuffer (${maxBuffer} bytes)`)
              : null),
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      safeKillChild(child, 'SIGTERM');
      const killTimer = setTimeout(() => safeKillChild(child, 'SIGKILL'), 1500);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      if (outBytes + chunk.length > maxBuffer) {
        overflowed = true;
        safeKillChild(child, 'SIGTERM');
        return;
      }
      outChunks.push(chunk);
      outBytes += chunk.length;
    });

    child.stderr?.on('data', (chunk) => {
      if (errBytes + chunk.length > maxBuffer) {
        overflowed = true;
        safeKillChild(child, 'SIGTERM');
        return;
      }
      errChunks.push(chunk);
      errBytes += chunk.length;
    });

    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

/**
 * Bounded non-PTY async command execution inside the workspace (Admin only, zero native node-pty dependency).
 * Uses sanitized child env via `buildHostCliChildEnv` to prevent leaking host admin secrets.
 */
export async function runWorkspaceCommand(workspaceRoot, command, timeoutMs = 30_000) {
  const cmdStr = String(command || '').trim();
  if (!cmdStr) {
    return { ok: false, status: 400, error: 'Missing non-empty `command`' };
  }
  const root = resolveCanonicalRoot(workspaceRoot);
  fs.mkdirSync(root, { recursive: true });
  const clampedTimeout = Math.max(1000, Math.min(120_000, Number(timeoutMs) || 30_000));
  const startedAt = Date.now();
  const res = await spawnBufferedAsync(cmdStr, [], {
    cwd: root,
    env: buildHostCliChildEnv(process.env, root),
    shell: true,
    timeoutMs: clampedTimeout,
    maxBuffer: 2 * 1024 * 1024,
  });
  const durationMs = Date.now() - startedAt;
  const cmdSummary = cmdStr.replace(/\s+/g, ' ').slice(0, 80);
  try {
    process.stderr.write(`[pi-runner][audit] workspace_exec cwd=${root} exitCode=${res.status} durationMs=${durationMs} cmd=${JSON.stringify(cmdSummary)}\n`);
  } catch { /* ignore */ }
  return {
    ok: !res.error && res.status === 0,
    exitCode: res.status,
    signal: res.signal || null,
    stdout: String(res.stdout || '').slice(-32_000),
    stderr: String(res.stderr || '').slice(-16_000),
    error: res.error ? res.error.message : '',
  };
}

async function runGit(cwd, args) {
  const res = await spawnBufferedAsync('git', args, {
    cwd,
    env: buildHostCliChildEnv(process.env, cwd),
    shell: false,
    timeoutMs: 5000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return {
    ok: !res.error && res.status === 0,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
  };
}

export async function inspectWorkspaceGit(workspaceRoot, filePath = '') {
  const root = resolveCanonicalRoot(workspaceRoot);
  if (!fs.existsSync(root)) {
    return { ok: true, isGitRepo: false, branch: '', status: [], diffStat: '', diff: '', worktrees: [] };
  }
  const check = await runGit(root, ['rev-parse', '--is-inside-work-tree']);
  if (!check.ok || check.stdout.trim() !== 'true') {
    return { ok: true, isGitRepo: false, branch: '', status: [], diffStat: '', diff: '', worktrees: [] };
  }

  const diffArgs = ['diff'];
  if (filePath) {
    const safeTarget = resolveSafeWorkspacePath(root, filePath);
    if (safeTarget && safeTarget !== root) {
      const normalizedRel = path.relative(root, safeTarget).replace(/\\/g, '/');
      if (normalizedRel && !normalizedRel.startsWith('..') && !path.isAbsolute(normalizedRel)) {
        diffArgs.push('--', normalizedRel);
      }
    }
  }

  const [branchRes, statusRes, diffStatRes, diffRes, wtRes] = await Promise.all([
    runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(root, ['status', '--short']),
    runGit(root, ['diff', '--stat']),
    runGit(root, diffArgs),
    runGit(root, ['worktree', 'list', '--porcelain']),
  ]);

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
export async function readGitHeadFile(workspaceRoot, relPath) {
  if (!relPath || typeof relPath !== 'string') {
    return { ok: false, status: 400, error: 'Missing `path` query parameter' };
  }
  const target = resolveSafeWorkspacePath(workspaceRoot, relPath);
  if (!target) {
    return { ok: false, status: 403, error: 'Path escapes workspace root' };
  }
  const canonicalRoot = resolveCanonicalRoot(workspaceRoot);
  const gitRel = path.relative(canonicalRoot, target).replace(/\\/g, '/');
  const res = await runGit(canonicalRoot, ['show', `HEAD:${gitRel}`]);
  if (!res.ok) {
    return { ok: true, existsInHead: false, path: relPath, content: '' };
  }
  return { ok: true, existsInHead: true, path: relPath, content: res.stdout };
}
