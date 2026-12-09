/**
 * @file src/fnWorkerHost.js
 * @description Reusable child-process host for the pooled JS/TS function engine.
 *
 * Runs as an isolated Node child process (via child_process.fork) with sanitized env
 * and V8 memory cap so functions cannot read parent /proc/self/environ secrets and
 * cannot crash or stall the main pi-runner server.
 *
 * Keeps a warm module cache keyed by filePath + mtimeMs, automatically reloading
 * when the file changes on disk or when an explicit `invalidate` IPC message arrives.
 * Includes safePostMessage serialization fallback (BigInt / circular references) and
 * uncaughtException / unhandledRejection guards.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import util from 'node:util';

const require = createRequire(import.meta.url);

/** @type {Map<string, { mtimeMs: number, mod: any }>} */
const moduleCache = new Map();
let activeTaskId = null;

function safePostMessage(msg) {
  if (typeof process.send !== 'function' || !process.connected) return;
  try {
    process.send(msg);
  } catch {
    // Fallback for BigInt, circular references, or non-JSON-serializable values
    try {
      if (msg && Object.prototype.hasOwnProperty.call(msg, 'result')) {
        process.send({
          type: msg.type || 'result',
          taskId: msg.taskId,
          result: util.inspect(msg.result, { depth: 4, maxArrayLength: 100 }),
        });
        return;
      }
      if (msg && Object.prototype.hasOwnProperty.call(msg, 'errors') && Array.isArray(msg.errors)) {
        process.send({
          type: msg.type || 'result',
          taskId: msg.taskId,
          passed: Boolean(msg.passed),
          errors: msg.errors.map((e) => ({
            testCaseIndex: e && e.testCaseIndex,
            error: (e && e.error) || util.inspect(e, { depth: 3 }),
          })),
        });
        return;
      }
      process.send({
        type: msg?.type || 'result',
        taskId: msg?.taskId,
        error: util.inspect(msg, { depth: 3 }),
      });
    } catch {
      // Ignore if IPC channel already closed
    }
  }
}

function handleFatalError(err) {
  const message = err instanceof Error ? err.message : String(err || 'Worker fatal error');
  if (activeTaskId) {
    const tid = activeTaskId;
    activeTaskId = null;
    safePostMessage({ type: 'result', taskId: tid, error: message });
  }
  // Exit so the pool replaces this potentially corrupted worker
  setTimeout(() => process.exit(1), 10).unref?.();
}

process.on('uncaughtException', handleFatalError);
process.on('unhandledRejection', handleFatalError);

function loadFunctionModule(filePath) {
  const st = fs.statSync(filePath);
  const cached = moduleCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs) {
    return cached.mod;
  }

  try {
    const resolved = require.resolve(filePath);
    delete require.cache[resolved];
  } catch {
    // ignore if not yet resolved
  }

  const mod = require(filePath);
  const isTempModule = path.basename(filePath).includes('.tmp-');
  if (isTempModule) {
    try {
      const resolved = require.resolve(filePath);
      delete require.cache[resolved];
    } catch {
      // ignore
    }
  } else {
    moduleCache.set(filePath, { mtimeMs: st.mtimeMs, mod });
  }
  return mod;
}

function invalidateModule(filePath) {
  if (!filePath) {
    moduleCache.clear();
    return;
  }
  moduleCache.delete(filePath);
  delete require.cache[filePath];
  try {
    delete require.cache[path.resolve(filePath)];
  } catch {
    // ignore
  }
  try {
    const resolved = require.resolve(filePath);
    delete require.cache[resolved];
  } catch {
    // ignore (file may already be unlinked on DELETE)
  }
}

async function handleRun(msg) {
  const { taskId, filePath, taskType, payload } = msg;
  activeTaskId = taskId;
  try {
    let mod;
    try {
      mod = loadFunctionModule(filePath);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || (err.code === 'MODULE_NOT_FOUND' && !fs.existsSync(filePath)))) {
        const notFoundErr = new Error('Function not found');
        notFoundErr.status = 404;
        throw notFoundErr;
      }
      throw err;
    }

    const mainFunc = typeof mod === 'function' ? mod : mod && mod.main;

    if (typeof mainFunc !== 'function') {
      throw new Error('Function file must export a "main" function (e.g. module.exports = { main, testCases })');
    }

    if (taskType === 'test') {
      const testCases = mod && mod.testCases;
      if (!Array.isArray(testCases)) {
        throw new Error('Function file must export a "testCases" array');
      }
      const errors = [];
      for (let i = 0; i < testCases.length; i++) {
        const tc = testCases[i];
        if (!tc || !Object.prototype.hasOwnProperty.call(tc, 'input') || !Object.prototype.hasOwnProperty.call(tc, 'expected')) {
          errors.push({ testCaseIndex: i, error: 'Missing input or expected property' });
          continue;
        }
        try {
          const actual = await mainFunc(tc.input);
          if (!util.isDeepStrictEqual(actual, tc.expected)) {
            errors.push({ testCaseIndex: i, input: tc.input, expected: tc.expected, actual });
          }
        } catch (err) {
          errors.push({ testCaseIndex: i, input: tc.input, error: err instanceof Error ? err.message : String(err) });
        }
      }
      activeTaskId = null;
      safePostMessage({ type: 'result', taskId, passed: errors.length === 0, errors });
      return;
    }

    if (taskType === 'execute' || taskType === 'asyncExecute') {
      const result = await mainFunc(payload);
      activeTaskId = null;
      safePostMessage({ type: 'result', taskId, result });
      return;
    }

    throw new Error(`Unknown taskType: ${taskType}`);
  } catch (err) {
    activeTaskId = null;
    const errPayload = {
      type: 'result',
      taskId,
      error: err instanceof Error ? err.message : String(err),
    };
    if (err && typeof err.status === 'number') {
      errPayload.status = err.status;
    }
    safePostMessage(errPayload);
  }
}

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'invalidate') {
    invalidateModule(msg.filePath);
    return;
  }
  if (msg.type === 'run') {
    void handleRun(msg);
  }
});

safePostMessage({ type: 'ready' });
