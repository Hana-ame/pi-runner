/**
 * @file src/fnWorkerPool.js
 * @description Real reusable child-process worker pool for pi-runner's built-in JS/TS function engine.
 *
 * - Maintains warm reusable `child_process.fork()` workers (isolated OS process & `/proc/self/environ`).
 * - [AUDIT-NOTE / INTENTIONAL DESIGN] Default `fork` execution, cross-function warm worker reuse, and
 *   injecting `PI_FN_TRIGGER_KEY` into `/fn` workers are intentional full-permission ergonomics for
 *   trusted single-owner self-hosted deployments (not a multi-tenant untrusted FaaS sandbox). Use
 *   `PI_FN_EXEC_MODE=bwrap` only when opting into extra OS-level isolation.
 * - Three independent pools: `executePool`, `asyncExecutePool`, and `testPool` so public sync traffic,
 *   long-running async jobs, and admin test runs never starve each other.
 * - FIFO wait queue with bounded queue depth (429 when saturated) and queue wait timeout (504).
 * - Drains `child.stderr` to avoid 64KB pipe deadlock.
 * - On task timeout or worker crash/OOM: kills only the wedged child process and spawns a replacement.
 * - Broadcasts cache invalidation to all warm workers on hot-reload/delete.
 */

import { fork, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PI_OWN_SECRET_KEYS, PI_LLM_ENV_MAPPING, isForeignContainerEnvKey } from './sandbox.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_HOST_PATH = path.join(__dirname, 'fnWorkerHost.js');

const SAFE_BASE_ENV_UPPER = new Set([
  'NODE_ENV',
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TZ',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'PI_BIN_PATH',
]);

// Per-container secret isolation for /fn workers:
// Block all pi-runner own secrets (except scoped PI_FN_TRIGGER_KEY) and drop any foreign container prefix.
const FN_WORKER_OWN_SECRET_DENY = new Set([
  ...Array.from(PI_OWN_SECRET_KEYS).map((k) => String(k).toUpperCase()),
  ...PI_LLM_ENV_MAPPING.map(([, cliKey]) => String(cliKey).toUpperCase()),
]);
FN_WORKER_OWN_SECRET_DENY.delete('PI_FN_TRIGGER_KEY');

export function buildFnWorkerEnv(sourceEnv = process.env, allowList = [], platform = process.platform) {
  const allowArr = Array.isArray(allowList) ? allowList : [];
  const allowSet = new Set(allowArr);
  const allowUpperSet = platform === 'win32' ? new Set(allowArr.map((k) => String(k).toUpperCase())) : null;
  const cleanEnv = {};
  for (const [key, value] of Object.entries(sourceEnv || {})) {
    if (value === undefined) continue;
    const upperKey = key.toUpperCase();
    // Deny list always takes priority over any allowlist
    if (FN_WORKER_OWN_SECRET_DENY.has(upperKey) || upperKey.startsWith('PI_LLM_') || isForeignContainerEnvKey(upperKey)) {
      continue;
    }
    const isSafeBase = SAFE_BASE_ENV_UPPER.has(upperKey);
    const isBuiltinFnVar =
      upperKey === 'PI_FN_ATLAS_URL' ||
      upperKey === 'PI_FN_GITGW_URL' ||
      upperKey === 'PI_FN_SELF_URL' ||
      upperKey === 'PI_FN_TRIGGER_KEY' ||
      upperKey === 'PI_FN_ALLOWED_HOSTS';
    const isFnPrefixed =
      isBuiltinFnVar ||
      key.startsWith('PI_FN_USER_') ||
      (platform === 'win32' && upperKey.startsWith('PI_FN_USER_'));
    const isExplicitlyAllowed = allowSet.has(key) || (allowUpperSet ? allowUpperSet.has(upperKey) : false);
    if (isSafeBase || isFnPrefixed || isExplicitlyAllowed) {
      cleanEnv[key] = String(value);
    }
  }
  return cleanEnv;
}


export const VALID_FN_EXEC_MODES = Object.freeze(['fork', 'bwrap']);

export function isBwrapAvailableOnHost(bwrapPath = 'bwrap', platform = process.platform) {
  if (platform !== 'linux') return false;
  try {
    const trueBin = fs.existsSync('/bin/true') ? '/bin/true' : '/usr/bin/true';
    const res = spawnSync(bwrapPath || 'bwrap', ['--unshare-pid', '--ro-bind', '/', '/', '--', trueBin], { stdio: 'ignore', timeout: 2000 });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

/**
 * Resolves PI_FN_EXEC_MODE with strict fail-closed & cross-platform validation.
 * Default is 'fork' when unset or empty (works on Windows, macOS, and Linux).
 * Switching to 'bwrap' requires Linux (and an available bwrap binary unless overridden in tests).
 */
export function resolveFnExecMode(
  raw,
  { platform = process.platform, bwrapAvailable = null } = {}
) {
  const normalized = String(raw ?? '').trim().toLowerCase();
  if (!normalized) return 'fork';
  if (!VALID_FN_EXEC_MODES.includes(normalized)) {
    throw new Error(`Invalid PI_FN_EXEC_MODE="${raw}": expected "fork" or "bwrap"`);
  }
  if (normalized === 'bwrap') {
    if (platform !== 'linux') {
      throw new Error(
        `PI_FN_EXEC_MODE="bwrap" is only supported on Linux (current platform: ${platform}); use "fork" on Windows/macOS`
      );
    }
    if (bwrapAvailable === false) {
      throw new Error(
        'PI_FN_EXEC_MODE="bwrap" requested, but bwrap binary is not available on this host; install bubblewrap or use "fork"'
      );
    }
  }
  return normalized;
}

// PI-P0-2: Configurable OS-level bwrap sandbox command builder for /fn workers on Linux.
// Isolates PID/IPC/UTS namespaces with read-only system dirs and private /tmp tmpfs.
// Network remains shared by default (unshareNet=false) so functions can reach external APIs.
export function buildFnWorkerSandboxSpec(
  fnBaseDir,
  { bwrapPath = 'bwrap', unshareNet = false, maxMemMb = 64 } = {}
) {
  const resolvedBaseDir = path.resolve(fnBaseDir || os.tmpdir());
  const nodeBinDir = path.dirname(process.execPath);
  const extraBinds = [];
  if (fs.existsSync('/lib64')) {
    extraBinds.push('--ro-bind', '/lib64', '/lib64');
  }
  if (!nodeBinDir.startsWith('/usr/') && nodeBinDir !== '/usr' && !nodeBinDir.startsWith('/bin/') && nodeBinDir !== '/bin') {
    extraBinds.push('--ro-bind', nodeBinDir, nodeBinDir);
  }
  const args = [
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    ...(unshareNet ? ['--unshare-net'] : []),
    '--die-with-parent',
    '--proc', '/proc',
    '--dev', '/dev',
    '--tmpfs', '/tmp',
    '--ro-bind', '/usr', '/usr',
    '--ro-bind', '/bin', '/bin',
    '--ro-bind', '/lib', '/lib',
    ...extraBinds,
    ...(fs.existsSync('/etc/resolv.conf') ? ['--ro-bind', '/etc/resolv.conf', '/etc/resolv.conf'] : []),
    ...(fs.existsSync('/etc/hosts') ? ['--ro-bind', '/etc/hosts', '/etc/hosts'] : []),
    ...(fs.existsSync('/etc/ssl') ? ['--ro-bind', '/etc/ssl', '/etc/ssl'] : []),
    '--ro-bind', WORKER_HOST_PATH, WORKER_HOST_PATH,
    '--ro-bind', resolvedBaseDir, resolvedBaseDir,
    '--',
    process.execPath,
    `--max-old-space-size=${Math.max(16, Number(maxMemMb) || 64)}`,
    WORKER_HOST_PATH,
  ];
  return { cmd: bwrapPath, args };
}

export class SingleWorkerPool {
  constructor({
    name,
    minWorkers = 0,
    maxWorkers = 4,
    maxQueue = 32,
    maxMemMb = 64,
    defaultTimeoutMs = 5000,
    queueTimeoutMs = 15000,
    envAllow = [],
    execMode = 'fork',
    fnBaseDir = os.tmpdir(),
    bwrapPath = 'bwrap',
    unshareNet = false,
    spawnImpl = null,
    platform = process.platform,
    bwrapAvailable = null,
  }) {
    this.name = name;
    this.minWorkers = Math.max(0, Math.min(maxWorkers, minWorkers));
    this.maxWorkers = Math.max(1, maxWorkers);
    this.maxQueue = Math.max(0, maxQueue);
    this.maxMemMb = Math.max(16, maxMemMb);
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.queueTimeoutMs = Math.max(500, queueTimeoutMs);
    this.envAllow = envAllow;
    this.platform = platform;
    this.bwrapPath = bwrapPath || 'bwrap';
    this.bwrapAvailableOverride = bwrapAvailable;
    this.execMode = resolveFnExecMode(execMode, {
      platform: this.platform,
      bwrapAvailable: this.bwrapAvailableOverride,
    });
    this.fnBaseDir = fnBaseDir;
    this.unshareNet = Boolean(unshareNet);
    this.spawnImpl = typeof spawnImpl === 'function' ? spawnImpl : null;

    /** @type {Set<object>} */
    this.workers = new Set();
    /** @type {Array<object>} */
    this.idle = [];
    /** @type {Array<object>} */
    this.queue = [];
    this.closing = false;

    // Telemetry counters to prove real reuse
    this.totalExecuted = 0;
    this.totalSpawns = 0;
    this.totalTimeouts = 0;
    this.totalCrashes = 0;
  }

  _spawnWorker() {
    if (this.closing) return null;
    this.totalSpawns += 1;
    const workerEnv = buildFnWorkerEnv(process.env, this.envAllow);
    let child;
    if (this.execMode === 'bwrap') {
      const spec = buildFnWorkerSandboxSpec(this.fnBaseDir, {
        bwrapPath: this.bwrapPath,
        unshareNet: this.unshareNet,
        maxMemMb: this.maxMemMb,
      });
      const spawner = this.spawnImpl || spawn;
      child = spawner(spec.cmd, spec.args, {
        env: workerEnv,
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
    } else {
      child = fork(WORKER_HOST_PATH, [], {
        env: workerEnv,
        execArgv: [`--max-old-space-size=${this.maxMemMb}`],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });
    }

    // Always drain stderr so verbose user functions cannot fill the 64KB pipe and deadlock the child
    child.stderr?.resume();
    child.stderr?.on('error', () => {});

    const slot = {
      id: `w-${this.name}-${this.totalSpawns}`,
      child,
      execMode: this.execMode,
      ready: false,
      busy: false,
      alive: true,
      tasksHandled: 0,
      currentTask: null,
    };

    this.workers.add(slot);

    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') {
        slot.ready = true;
        if (!slot.busy && slot.alive) {
          this._returnToIdle(slot);
        }
        return;
      }
      if (msg.type === 'result' && slot.currentTask && msg.taskId === slot.currentTask.taskId) {
        const task = slot.currentTask;
        slot.currentTask = null;
        slot.busy = false;
        slot.tasksHandled += 1;
        this.totalExecuted += 1;
        clearTimeout(task.timer);
        if (msg.error) {
          const err = new Error(msg.error);
          if (typeof msg.status === 'number') err.status = msg.status;
          task.reject(err);
        } else {
          task.resolve(msg);
        }
        if (slot.alive && !this.closing) {
          this._returnToIdle(slot);
        }
      }
    });

    child.on('exit', (code, signal) => {
      slot.alive = false;
      this.workers.delete(slot);
      const idleIdx = this.idle.indexOf(slot);
      if (idleIdx >= 0) this.idle.splice(idleIdx, 1);

      if (slot.currentTask) {
        const task = slot.currentTask;
        slot.currentTask = null;
        clearTimeout(task.timer);
        if (!task.settled) {
          this.totalCrashes += 1;
          const err = new Error(
            signal
              ? `Worker terminated by signal ${signal}`
              : `Worker exited unexpectedly with code ${code}`
          );
          task.reject(err);
        }
      }

      if (!this.closing) {
        this._drainQueue();
      }
    });

    child.on('error', (err) => {
      if (slot.currentTask && !slot.currentTask.settled) {
        const task = slot.currentTask;
        slot.currentTask = null;
        clearTimeout(task.timer);
        task.reject(err);
      }
    });

    return slot;
  }

  _returnToIdle(slot) {
    if (!slot.alive || slot.busy || this.closing) return;
    if (slot.execMode && slot.execMode !== this.execMode) {
      slot.alive = false;
      this.workers.delete(slot);
      try { slot.child.kill('SIGTERM'); } catch { /* ignore */ }
      this._drainQueue();
      return;
    }
    while (this.queue.length > 0) {
      const nextTask = this.queue.shift();
      if (nextTask.queueTimer) {
        clearTimeout(nextTask.queueTimer);
        nextTask.queueTimer = null;
      }
      if (nextTask.settled) continue;
      this._assign(slot, nextTask);
      return;
    }
    if (!this.idle.includes(slot)) {
      this.idle.push(slot);
    }
  }

  _drainQueue() {
    while (this.queue.length > 0) {
      const slot = this.idle.shift();
      if (slot && slot.alive) {
        const nextTask = this.queue.shift();
        if (nextTask.queueTimer) {
          clearTimeout(nextTask.queueTimer);
          nextTask.queueTimer = null;
        }
        if (nextTask.settled) {
          this.idle.unshift(slot);
          continue;
        }
        this._assign(slot, nextTask);
        continue;
      }
      if (this.workers.size < this.maxWorkers) {
        this._spawnWorker();
      }
      break;
    }
  }

  _assign(slot, task) {
    if (task.queueTimer) {
      clearTimeout(task.queueTimer);
      task.queueTimer = null;
    }
    slot.busy = true;
    slot.currentTask = task;
    task.timer = setTimeout(() => {
      if (task.settled) return;
      this.totalTimeouts += 1;
      slot.currentTask = null;
      slot.alive = false;
      try {
        slot.child.kill('SIGKILL');
      } catch {
        // ignore
      }
      const err = new Error(`Execution timed out after ${task.timeoutMs}ms (worker recycled)`);
      err.status = 504;
      task.reject(err);
    }, task.timeoutMs);
    task.timer.unref?.();

    try {
      slot.child.send({
        type: 'run',
        taskId: task.taskId,
        filePath: task.filePath,
        taskType: task.taskType,
        payload: task.payload,
      });
    } catch (err) {
      clearTimeout(task.timer);
      slot.currentTask = null;
      slot.busy = false;
      task.reject(err);
      try {
        slot.child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }

  run(filePath, taskType, payload = null, options = {}) {
    if (this.closing) {
      const err = new Error('Worker pool is shutting down');
      err.status = 503;
      return Promise.reject(err);
    }

    const timeoutMs =
      typeof options.timeoutMs === 'number' && options.timeoutMs > 0
        ? options.timeoutMs
        : this.defaultTimeoutMs;
    const queueTimeoutMs =
      typeof options.queueTimeoutMs === 'number' && options.queueTimeoutMs > 0
        ? options.queueTimeoutMs
        : this.queueTimeoutMs;

    if (this.idle.length === 0 && this.workers.size >= this.maxWorkers && this.queue.length >= this.maxQueue) {
      const err = new Error(`Too Many Requests: ${this.name} worker pool saturated (${this.maxWorkers} workers, ${this.maxQueue} queued)`);
      err.status = 429;
      return Promise.reject(err);
    }

    return new Promise((resolve, reject) => {
      const task = {
        taskId: crypto.randomUUID(),
        filePath,
        taskType,
        payload,
        timeoutMs,
        settled: false,
        timer: null,
        queueTimer: null,
        resolve: (val) => {
          if (task.settled) return;
          task.settled = true;
          if (task.queueTimer) {
            clearTimeout(task.queueTimer);
            task.queueTimer = null;
          }
          resolve(val);
        },
        reject: (err) => {
          if (task.settled) return;
          task.settled = true;
          if (task.queueTimer) {
            clearTimeout(task.queueTimer);
            task.queueTimer = null;
          }
          reject(err);
        },
      };

      const idleSlot = this.idle.shift();
      if (idleSlot && idleSlot.alive) {
        this._assign(idleSlot, task);
        return;
      }

      task.queueTimer = setTimeout(() => {
        if (task.settled) return;
        const idx = this.queue.indexOf(task);
        if (idx >= 0) this.queue.splice(idx, 1);
        this.totalTimeouts += 1;
        const err = new Error(`Worker pool queue wait timed out after ${queueTimeoutMs}ms`);
        err.status = 504;
        task.reject(err);
      }, queueTimeoutMs);
      task.queueTimer.unref?.();

      this.queue.push(task);
      if (this.workers.size < this.maxWorkers) {
        this._spawnWorker();
      }
    });
  }

  setExecMode(nextMode) {
    const bwrapAvail =
      this.bwrapAvailableOverride !== null
        ? this.bwrapAvailableOverride
        : this.spawnImpl
          ? this.platform === 'linux'
          : isBwrapAvailableOnHost(this.bwrapPath, this.platform);
    const resolved = resolveFnExecMode(nextMode, {
      platform: this.platform,
      bwrapAvailable: bwrapAvail,
    });
    if (resolved === this.execMode) return this.execMode;
    this.execMode = resolved;
    // Recycle idle workers so subsequent tasks immediately spawn under the new mode
    while (this.idle.length > 0) {
      const slot = this.idle.shift();
      if (slot && slot.alive) {
        slot.alive = false;
        this.workers.delete(slot);
        try { slot.child.kill('SIGTERM'); } catch { /* ignore */ }
      }
    }
    return this.execMode;
  }

  invalidate(filePath) {
    for (const slot of this.workers) {
      if (slot.alive && slot.child && slot.child.connected) {
        try {
          slot.child.send({ type: 'invalidate', filePath });
        } catch {
          // ignore
        }
      }
    }
  }

  hasCapacity() {
    return this.idle.length > 0 || this.workers.size < this.maxWorkers || this.queue.length < this.maxQueue;
  }

  stats() {
    let busy = 0;
    for (const slot of this.workers) {
      if (slot.busy) busy += 1;
    }
    return {
      pool: this.name,
      execMode: this.execMode,
      maxWorkers: this.maxWorkers,
      liveWorkers: this.workers.size,
      idleWorkers: this.idle.length,
      busyWorkers: busy,
      queuedTasks: this.queue.length,
      totalExecuted: this.totalExecuted,
      totalSpawns: this.totalSpawns,
      reusedExecutions: Math.max(0, this.totalExecuted - this.totalSpawns),
      totalTimeouts: this.totalTimeouts,
      totalCrashes: this.totalCrashes,
    };
  }

  async shutdown() {
    this.closing = true;
    while (this.queue.length > 0) {
      const t = this.queue.shift();
      if (t.queueTimer) {
        clearTimeout(t.queueTimer);
        t.queueTimer = null;
      }
      const err = new Error('Worker pool shut down');
      err.status = 503;
      t.reject(err);
    }
    const exits = [];
    for (const slot of this.workers) {
      exits.push(
        new Promise((resolve) => {
          const timer = setTimeout(() => {
            try { slot.child.kill('SIGKILL'); } catch { /* ignore */ }
            resolve();
          }, 1500);
          timer.unref?.();
          slot.child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
          try { slot.child.kill('SIGTERM'); } catch { resolve(); }
        })
      );
    }
    await Promise.allSettled(exits);
    this.workers.clear();
    this.idle.length = 0;
  }
}

export class FnWorkerPoolManager {
  constructor(config) {
    const queueTimeoutMs = config.fnQueueTimeoutMs ?? 15000;
    this.platform = config.platform || process.platform;
    this.bwrapPath = config.bwrapPath || 'bwrap';
    this.bwrapAvailableOverride =
      typeof config.bwrapAvailable === 'boolean' ? config.bwrapAvailable : null;
    const rawExecMode = config.fnExecMode ?? process.env.PI_FN_EXEC_MODE;
    const requestedBwrap = String(rawExecMode ?? '').trim().toLowerCase() === 'bwrap';
    const initBwrapAvail =
      this.bwrapAvailableOverride !== null
        ? this.bwrapAvailableOverride
        : config.spawnImpl
          ? this.platform === 'linux'
          : requestedBwrap
            ? isBwrapAvailableOnHost(this.bwrapPath, this.platform)
            : null;
    const sharedExecOpts = {
      execMode: resolveFnExecMode(rawExecMode, {
        platform: this.platform,
        bwrapAvailable: initBwrapAvail,
      }),
      fnBaseDir: config.fnBaseDir || os.tmpdir(),
      bwrapPath: this.bwrapPath,
      unshareNet: Boolean(config.sandboxUnshareNet),
      spawnImpl: config.spawnImpl || null,
      platform: this.platform,
      bwrapAvailable: initBwrapAvail,
    };
    this.execMode = sharedExecOpts.execMode;
    this.executePool = new SingleWorkerPool({
      name: 'execute',
      minWorkers: config.fnMinWorkers ?? 1,
      maxWorkers: config.fnMaxConcurrency ?? 8,
      maxQueue: Math.max(16, (config.fnMaxConcurrency ?? 8) * 4),
      maxMemMb: config.fnMaxWorkerMemMb ?? 64,
      defaultTimeoutMs: config.fnTimeoutMs ?? 5000,
      queueTimeoutMs,
      envAllow: config.fnWorkerEnvAllow ?? [],
      ...sharedExecOpts,
    });

    this.asyncExecutePool = new SingleWorkerPool({
      name: 'asyncExecute',
      minWorkers: 0,
      maxWorkers: config.fnMaxAsyncConcurrency ?? 4,
      maxQueue: Math.max(8, (config.fnMaxAsyncConcurrency ?? 4) * 4),
      maxMemMb: config.fnMaxWorkerMemMb ?? 64,
      defaultTimeoutMs: config.fnAsyncTimeoutMs ?? 300000,
      queueTimeoutMs,
      envAllow: config.fnWorkerEnvAllow ?? [],
      ...sharedExecOpts,
    });

    this.testPool = new SingleWorkerPool({
      name: 'test',
      minWorkers: 0,
      maxWorkers: config.fnMaxTestConcurrency ?? 2,
      maxQueue: 8,
      maxMemMb: config.fnMaxWorkerMemMb ?? 64,
      defaultTimeoutMs: config.fnTimeoutMs ?? 5000,
      queueTimeoutMs,
      envAllow: config.fnWorkerEnvAllow ?? [],
      ...sharedExecOpts,
    });
  }

  _selectPool(taskType) {
    if (taskType === 'test') return this.testPool;
    if (taskType === 'asyncExecute') return this.asyncExecutePool;
    return this.executePool;
  }

  run(filePath, taskType = 'execute', payload = null, options = {}) {
    return this._selectPool(taskType).run(filePath, taskType, payload, options);
  }

  hasCapacity(taskType = 'execute') {
    return this._selectPool(taskType).hasCapacity();
  }

  invalidate(filePath) {
    this.executePool.invalidate(filePath);
    this.asyncExecutePool.invalidate(filePath);
    this.testPool.invalidate(filePath);
  }

  setExecMode(nextMode) {
    const mode = this.executePool.setExecMode(nextMode);
    this.asyncExecutePool.setExecMode(mode);
    this.testPool.setExecMode(mode);
    this.execMode = mode;
    return this.getExecModeInfo();
  }

  getExecModeInfo() {
    const bwrapSupported =
      this.bwrapAvailableOverride !== null
        ? this.platform === 'linux' && this.bwrapAvailableOverride
        : isBwrapAvailableOnHost(this.bwrapPath, this.platform);
    return {
      execMode: this.execMode,
      platform: this.platform,
      bwrapSupported,
      availableModes: bwrapSupported ? ['fork', 'bwrap'] : ['fork'],
    };
  }

  stats() {
    return {
      ...this.getExecModeInfo(),
      execute: this.executePool.stats(),
      asyncExecute: this.asyncExecutePool.stats(),
      test: this.testPool.stats(),
    };
  }

  async shutdown() {
    await Promise.all([
      this.executePool.shutdown(),
      this.asyncExecutePool.shutdown(),
      this.testPool.shutdown(),
    ]);
  }
}
