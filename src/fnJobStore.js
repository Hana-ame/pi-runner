/**
 * @file src/fnJobStore.js
 * @description In-memory async function job tracker with 512KB result truncation,
 * background TTL pruning (unref'd), running-job eviction protection, and elyfn-compatible fields.
 */

import crypto from 'node:crypto';

export const MAX_JOB_RESULT_BYTES = 512 * 1024;

export function boundJobResult(result, maxBytes = MAX_JOB_RESULT_BYTES) {
  if (result === null || result === undefined) return result;
  let serialized;
  try {
    serialized = JSON.stringify(result);
  } catch {
    serialized = String(result);
  }
  if (typeof serialized !== 'string') return result;
  const byteLen = Buffer.byteLength(serialized, 'utf8');
  if (byteLen <= maxBytes) return result;

  // Code-point safe UTF-8 truncation to avoid split multi-byte replacement chars (U+FFFD)
  let preview = '';
  let accBytes = 0;
  for (const ch of serialized) {
    const cb = Buffer.byteLength(ch, 'utf8');
    if (accBytes + cb > maxBytes) break;
    preview += ch;
    accBytes += cb;
  }
  return {
    truncated: true,
    maxBytes,
    originalBytes: byteLen,
    preview,
  };
}

export class FnJobStore {
  constructor({ ttlMs = 1800000, maxJobs = 200, pruneIntervalMs = 60_000 } = {}) {
    this.ttlMs = ttlMs;
    this.maxJobs = Math.max(1, maxJobs);
    this.jobs = new Map();
    this._pruneTimer = setInterval(() => this.pruneExpired(), pruneIntervalMs);
    this._pruneTimer.unref?.();
  }

  dispose() {
    if (this._pruneTimer) {
      clearInterval(this._pruneTimer);
      this._pruneTimer = null;
    }
  }

  pruneExpired() {
    const now = Date.now();
    for (const [id, job] of this.jobs.entries()) {
      if (job.status !== 'running' && job.finishedAt && now - job.finishedAt > this.ttlMs) {
        this.jobs.delete(id);
      }
    }
  }

  /** Evict oldest finished jobs only until size < maxJobs (never evict running jobs). */
  _evictForInsert() {
    this.pruneExpired();
    if (this.jobs.size >= this.maxJobs) {
      for (const [id, job] of this.jobs.entries()) {
        if (this.jobs.size < this.maxJobs) break;
        if (job.status !== 'running') {
          this.jobs.delete(id);
        }
      }
    }
  }

  create({ folder, name }) {
    this._evictForInsert();
    if (this.jobs.size >= this.maxJobs) {
      throw Object.assign(new Error(`Async job store full (maxJobs=${this.maxJobs})`), { status: 429 });
    }
    const now = Date.now();
    const id = crypto.randomUUID();
    const job = {
      id,
      folder,
      name,
      status: 'running',
      createdAt: now,
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
      durationMs: null,
      result: null,
      error: null,
    };
    this.jobs.set(id, job);
    return job;
  }

  complete(id, result) {
    const job = this.jobs.get(id);
    if (!job || job.status !== 'running') return job || null;
    const now = Date.now();
    job.status = 'completed';
    job.updatedAt = now;
    job.finishedAt = now;
    job.durationMs = now - job.startedAt;
    job.result = boundJobResult(result);
    job.error = null;
    return job;
  }

  fail(id, err) {
    const job = this.jobs.get(id);
    if (!job || job.status !== 'running') return job || null;
    const now = Date.now();
    job.status = 'failed';
    job.updatedAt = now;
    job.finishedAt = now;
    job.durationMs = now - job.startedAt;
    job.error = err && err.message ? err.message : String(err || 'Unknown error');
    return job;
  }

  get(id) {
    this.pruneExpired();
    const job = this.jobs.get(id);
    if (!job) return null;
    return {
      ok: true,
      ...job,
      elapsedMs: job.finishedAt ? job.durationMs : Date.now() - job.startedAt,
    };
  }

  list() {
    this.pruneExpired();
    return Array.from(this.jobs.values())
      .reverse()
      .map(({ id, folder, name, status, createdAt, startedAt, finishedAt, durationMs, error }) => ({
        id,
        folder,
        name,
        status,
        createdAt,
        startedAt,
        finishedAt,
        durationMs,
        elapsedMs: finishedAt ? durationMs : Date.now() - startedAt,
        error,
      }));
  }
}
