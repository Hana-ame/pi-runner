import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ensureCommonJsScope } from '../src/routes/fn.js';

// 函数目录必须自带 CJS 作用域标记：函数源文件是 `module.exports` 的 CJS，
// 而 Node 只看最近 package.json 的 type。pi-runner 被解包到 ESM 仓库目录下运行时
// （容器镜像解包到宿主机执行），祖先 package.json 是 type=module，函数会被当 ESM
// 解析并在 `module` 上 ReferenceError，PUT /fn/* 直接 400。

function mkTmp(prefix = 'pi-fn-cjs-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('ensureCommonJsScope: 无 package.json 时写入 commonjs 标记', () => {
  const dir = mkTmp();
  const marker = path.join(dir, 'package.json');
  assert.equal(fs.existsSync(marker), false);
  assert.equal(ensureCommonJsScope(dir), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), { type: 'commonjs' });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ensureCommonJsScope: type=module 会被改写，其它字段保留', () => {
  const dir = mkTmp();
  const marker = path.join(dir, 'package.json');
  fs.writeFileSync(marker, JSON.stringify({ name: 'my-fns', private: true, type: 'module' }), 'utf8');
  assert.equal(ensureCommonJsScope(dir), true);
  const parsed = JSON.parse(fs.readFileSync(marker, 'utf8'));
  assert.equal(parsed.type, 'commonjs');
  assert.equal(parsed.name, 'my-fns', 'unrelated fields must survive');
  assert.equal(parsed.private, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ensureCommonJsScope: 已是 commonjs 时不动文件（幂等）', () => {
  const dir = mkTmp();
  const marker = path.join(dir, 'package.json');
  const original = '{\n  "type": "commonjs"\n}\n';
  fs.writeFileSync(marker, original, 'utf8');
  assert.equal(ensureCommonJsScope(dir), false);
  assert.equal(fs.readFileSync(marker, 'utf8'), original);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ensureCommonJsScope: 损坏的 package.json 退化为最简标记', () => {
  const dir = mkTmp();
  const marker = path.join(dir, 'package.json');
  fs.writeFileSync(marker, '{ not json', 'utf8');
  assert.equal(ensureCommonJsScope(dir), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), { type: 'commonjs' });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ensureCommonJsScope: 标记生效后，ESM 祖先目录下的 CJS 函数能被 require', async () => {
  const root = mkTmp('pi-esm-ancestor-');
  // 模拟「pi-runner 解包在 ESM 仓库目录下」：祖先 package.json 是 type=module
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  const fnDir = path.join(root, 'data', 'pi-runner', 'functions');
  fs.mkdirSync(path.join(fnDir, 'smoke'), { recursive: true });
  ensureCommonJsScope(fnDir);

  const target = path.join(fnDir, 'smoke', 'square.js');
  fs.writeFileSync(target, 'module.exports = { main: async (i) => ({ square: i.x * i.x }) };\n', 'utf8');

  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const mod = req(target);
  assert.deepEqual(await mod.main({ x: 4 }), { square: 16 });
  fs.rmSync(root, { recursive: true, force: true });
});
