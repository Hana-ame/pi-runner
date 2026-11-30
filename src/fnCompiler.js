/**
 * @file src/fnCompiler.js
 * @description 4-tier TypeScript compiler fallback chain (ESM port from elyfn with 10MB output cap
 * and exact error-code fallback).
 *   1. npm esbuild (fallback only on MODULE_NOT_FOUND)
 *   2. system esbuild CLI (10MB stdout/stderr cap; fallback only on ENOENT / EACCES)
 *   3. esbuild-wasm (fallback only on MODULE_NOT_FOUND)
 *   4. Node built-in module.stripTypeScriptTypes
 */

import { spawn } from 'node:child_process';
import nodeModule, { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export const MAX_ESBUILD_OUTPUT_BYTES = 10 * 1024 * 1024;

function runSystemEsbuildCli(tsCode) {
  return new Promise((resolve, reject) => {
    const bin = process.env.ESBUILD_BINARY_PATH || 'esbuild';
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
    const child = spawn(bin, ['--loader=ts', '--format=cjs', '--target=node18'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: useShell,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    // Prevent uncaught EPIPE if child exits before stdin finishes
    child.stdin.on('error', () => {});

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      fail(new Error('System esbuild CLI timed out'));
    }, 10000);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_ESBUILD_OUTPUT_BYTES) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        fail(new Error('System esbuild CLI output exceeded 10MB limit'));
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_ESBUILD_OUTPUT_BYTES) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        fail(new Error('System esbuild CLI stderr exceeded 10MB limit'));
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on('error', (err) => {
      fail(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve(Buffer.concat(stdoutChunks).toString('utf8'));
      } else {
        const stderr = Buffer.concat(stderrChunks).toString('utf8');
        reject(new Error(stderr.trim() || `esbuild CLI exited with code ${code}`));
      }
    });

    child.stdin.end(tsCode);
  });
}

export async function compileTs(rawCode, filename = 'function.ts') {
  // 1. npm esbuild (fallback ONLY on MODULE_NOT_FOUND)
  let esbuild = null;
  try {
    esbuild = require('esbuild');
  } catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
  }
  if (esbuild) {
    const transformed = await esbuild.transform(rawCode, {
      loader: 'ts',
      format: 'cjs',
      target: 'node18',
      sourcefile: filename,
    });
    return { code: transformed.code, compiler: 'esbuild' };
  }

  // 2. system esbuild CLI (fallback ONLY on ENOENT / EACCES)
  try {
    const code = await runSystemEsbuildCli(rawCode);
    return { code, compiler: 'esbuild-cli' };
  } catch (err) {
    if (!err || (err.code !== 'ENOENT' && err.code !== 'EACCES')) throw err;
  }

  // 3. esbuild-wasm (fallback ONLY on MODULE_NOT_FOUND)
  let esbuildWasm = null;
  try {
    esbuildWasm = require('esbuild-wasm');
  } catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
  }
  if (esbuildWasm) {
    const transformed = await esbuildWasm.transform(rawCode, {
      loader: 'ts',
      format: 'cjs',
      target: 'node18',
      sourcefile: filename,
    });
    return { code: transformed.code, compiler: 'esbuild-wasm' };
  }

  // 4. Node.js built-in stripTypeScriptTypes fallback
  if (typeof nodeModule.stripTypeScriptTypes === 'function') {
    const stripped = nodeModule.stripTypeScriptTypes(rawCode);
    if (/^\s*(export|import)\s+/m.test(stripped)) {
      throw new Error(
        'Node.js stripTypeScriptTypes fallback does not convert ESM import/export to CJS. Use module.exports = { main, testCases }, or install esbuild / esbuild-wasm.'
      );
    }
    return { code: stripped, compiler: 'node-strip-types' };
  }

  throw new Error(
    'No TypeScript compiler available. Install optional dependency "esbuild" / "esbuild-wasm" or use Node.js >=22.18.'
  );
}
