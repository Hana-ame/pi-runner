#!/usr/bin/env node
// scripts/smoke-fn.mjs — 自启动的 /fn/* 端到端契约冒烟
//
// 单元测试守的是函数级行为；这条冒烟守的是「装配」：server + routes + config +
// auth guard 串起来之后，真实 HTTP 路径上的状态码和载荷是否还对。
// （401/403 语义、OPTIONS 预检、删除即下线这类契约，只有走一遍真实请求才看得见。）
//
// 零依赖，宿主机直接跑即可复现 CI 行为：
//   node scripts/smoke-fn.mjs
// 退出码 0 = 全通过；非 0 = 有断言失败，并打印实际响应。

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

const ADMIN_KEY = 'smoke-admin-key-do-not-reuse';
const EXEC_KEY = 'smoke-exec-key-do-not-reuse';

let passed = 0;
const failures = [];

function check(label, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${label}`);
    return;
  }
  failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
  console.error(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(baseUrl, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  let lastError = 'no attempt';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/pi/health`);
      if (res.ok) return true;
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      lastError = err.message;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`pi-runner did not become healthy in ${deadlineMs}ms (last: ${lastError})`);
}

async function req(baseUrl, method, p, { body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${p}`, { method, headers, body });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

const SQUARE_SRC = `
exports.main = async (input) => ({ square: Number(input.x) * Number(input.x) });
exports.testCases = [{ input: { x: 4 }, expected: { square: 16 } }];
`;

async function main() {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-runner-smoke-'));
  const fnBaseDir = path.join(dataDir, 'functions');
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;

  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'index.js')], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      PI_RUNNER_HOST: '127.0.0.1',
      PI_RUNNER_PORT: String(port),
      PI_RUNNER_DATA_DIR: dataDir,
      PI_FN_BASE_DIR: fnBaseDir,
      PI_ADMIN_KEY: ADMIN_KEY,
      PI_FN_ADMIN_KEY: ADMIN_KEY,
      PI_FN_EXEC_KEY: EXEC_KEY,
      PI_FN_CORS_ORIGIN: '*',
      // 冒烟不碰 pi CLI：显式指向不存在的可执行文件，避免宿主机环境差异影响结果
      PI_PATH: path.join(dataDir, 'no-such-pi-binary'),
    },
  });

  const childLog = [];
  child.stdout.on('data', (d) => childLog.push(d.toString()));
  child.stderr.on('data', (d) => childLog.push(d.toString()));

  const adminHeaders = { Authorization: `Bearer ${ADMIN_KEY}` };
  const execHeaders = { Authorization: `Bearer ${EXEC_KEY}` };

  try {
    await waitForServer(baseUrl, 30_000);

    console.log('\n[1] 健康与执行面鉴权');
    let res = await req(baseUrl, 'GET', '/fn/health');
    check('GET /fn/health -> 200 ok', res.status === 200 && res.json?.ok === true, `HTTP ${res.status}`);
    res = await req(baseUrl, 'GET', '/fn/catalog');
    check('GET /fn/catalog 缺凭据 -> 401', res.status === 401, `HTTP ${res.status}`);
    res = await req(baseUrl, 'GET', '/fn/catalog', { headers: execHeaders });
    check(
      'GET /fn/catalog 带 exec key -> 200 且给出 functions 表',
      res.status === 200 && res.json?.success === true && typeof res.json?.functions === 'object',
      `HTTP ${res.status} ${res.text.slice(0, 120)}`,
    );

    console.log('\n[2] 上传 → 执行 → 目录');
    res = await req(baseUrl, 'PUT', '/fn/smoke/square.js', {
      headers: { ...adminHeaders, 'Content-Type': 'application/octet-stream' },
      body: SQUARE_SRC,
    });
    check('PUT 上传函数 -> 201 success', res.status === 201 && res.json?.success === true, `HTTP ${res.status} ${res.text.slice(0, 120)}`);

    res = await req(baseUrl, 'PUT', '/fn/smoke/bad.py', {
      headers: { ...adminHeaders, 'Content-Type': 'application/octet-stream' },
      body: 'print(1)',
    });
    check('PUT 非 .js/.ts -> 400', res.status === 400, `HTTP ${res.status}`);

    res = await req(baseUrl, 'POST', '/fn/smoke/square', {
      headers: { ...execHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ x: 7 }),
    });
    check('POST 执行 -> 200 square=49', res.status === 200 && res.json?.square === 49, `HTTP ${res.status} ${res.text.slice(0, 120)}`);

    res = await req(baseUrl, 'POST', '/fn/smoke/square', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x: 7 }),
    });
    check('POST 缺 exec key -> 401', res.status === 401, `HTTP ${res.status}`);

    res = await req(baseUrl, 'GET', '/fn/catalog', { headers: execHeaders });
    check('/fn/catalog 收录 smoke/square', Boolean(res.json?.functions?.smoke?.includes('square')), JSON.stringify(res.json?.functions));

    console.log('\n[3] 管理面与 CORS 预检');
    res = await req(baseUrl, 'GET', '/fn/manage/list', { headers: adminHeaders });
    check('GET /fn/manage/list 带 admin key -> 200', res.status === 200 && res.json?.success === true, `HTTP ${res.status} ${res.text.slice(0, 120)}`);
    check('/fn/manage/list 列出 square.js', Boolean(res.json?.functions?.smoke?.includes('square.js')), JSON.stringify(res.json?.functions));

    res = await req(baseUrl, 'GET', '/fn/manage/list');
    check('GET /fn/manage/list 缺凭据 -> 401（不是 403，也不是 200）', res.status === 401, `HTTP ${res.status}`);

    res = await req(baseUrl, 'OPTIONS', '/fn/smoke/square');
    check('OPTIONS 预检 -> 204', res.status === 204, `HTTP ${res.status}`);
    check(
      'OPTIONS 带回 Allow-Methods',
      /PUT|POST/i.test(res.headers.get('access-control-allow-methods') || ''),
      res.headers.get('access-control-allow-methods') || '(missing)',
    );

    console.log('\n[4] 异步任务生命周期');
    res = await req(baseUrl, 'POST', '/fn/smoke/square?async=1', {
      headers: { ...execHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ x: 8 }),
    });
    check('POST ?async=1 -> 202 且返回 jobId', res.status === 202 && typeof res.json?.jobId === 'string', `HTTP ${res.status} ${res.text.slice(0, 120)}`);
    const jobId = res.json?.jobId;
    if (jobId) {
      const deadline = Date.now() + 10_000;
      let job = null;
      while (Date.now() < deadline) {
        const poll = await req(baseUrl, 'GET', `/fn/jobs/${jobId}`, { headers: execHeaders });
        job = poll.json;
        if (job?.status === 'completed' || job?.status === 'failed') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      check('异步 job 跑完 -> completed', job?.status === 'completed', `status=${job?.status}`);

      const anon = await req(baseUrl, 'GET', `/fn/jobs/${jobId}`);
      check('GET /fn/jobs/:id 缺凭据 -> 401', anon.status === 401, `HTTP ${anon.status}`);
    }

    console.log('\n[5] 删除即下线');
    res = await req(baseUrl, 'DELETE', '/fn/manage/smoke/square.js', { headers: adminHeaders });
    check('DELETE 函数 -> 200', res.status === 200, `HTTP ${res.status} ${res.text.slice(0, 120)}`);
    res = await req(baseUrl, 'DELETE', '/fn/manage/smoke/square.js', { headers: adminHeaders });
    check('重复 DELETE -> 404', res.status === 404, `HTTP ${res.status}`);
    res = await req(baseUrl, 'POST', '/fn/smoke/square', {
      headers: { ...execHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ x: 7 }),
    });
    check('删除后执行 -> 404', res.status === 404, `HTTP ${res.status}`);
    res = await req(baseUrl, 'GET', '/fn/catalog', { headers: execHeaders });
    check('删除后目录不再收录', !res.json?.functions?.smoke?.includes('square'), JSON.stringify(res.json?.functions));
  } catch (err) {
    failures.push(err.message);
    console.error(`\n[FATAL] ${err.message}`);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (!child.killed) child.kill('SIGKILL');
    await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
  }

  console.log(`\n${'-'.repeat(60)}`);
  if (failures.length) {
    console.error(`FAILED: ${failures.length} 项（通过 ${passed} 项）`);
    for (const f of failures) console.error(`  - ${f}`);
    const tail = childLog.join('').split('\n').slice(-15).join('\n');
    if (tail.trim()) console.error(`\n--- pi-runner output (tail) ---\n${tail}`);
    process.exit(1);
  }
  console.log(`OK: ${passed} 项断言全部通过（fn HTTP 契约）`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
