import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBackendManager } from '../src/backendRegistry.js';
import { buildOneShotArgs } from '../src/streamJsonAdapters.js';
import { getClientIp } from '../src/gate/auth.js';
import { SingleWorkerPool } from '../src/fnWorkerPool.js';

test('AUDIT-PI-1: PUT /pi/admin/backends blocks binPath edits by default (403) unless PI_ALLOW_HTTP_BINPATH_EDIT=true', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-audit-bin-'));
  try {
    const mgr = createBackendManager({ dataDir: tmpDir }, {
      probePiBinary: async () => ({ installed: true, version: '1.0', path: 'pi' }),
      probeAgyBinary: async () => ({ installed: false, version: null, path: 'agy' }),
      probeCliBinary: async (id, bin) => ({ installed: false, version: null, path: bin }),
      probeRemoteRunner: async (u) => ({ installed: false, version: null, path: u }),
    });

    await assert.rejects(
      () => mgr.updateSettings({ backends: { pi: { binPath: '/bin/sh' } } }),
      (err) => err && err.status === 403 && /PI_ALLOW_HTTP_BINPATH_EDIT/.test(err.message),
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUDIT-PI-2: SingleWorkerPool._returnToIdle destroys busy worker whose execMode mismatches current pool execMode', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-audit-pool-'));
  try {
    const pool = new SingleWorkerPool({ name: 'audit', fnBaseDir: tmpDir, execMode: 'fork', platform: 'linux', bwrapAvailableOverride: true });
    let killed = false;
    const fakeSlot = {
      id: 'w-old',
      child: { kill: () => { killed = true; } },
      execMode: 'fork',
      ready: true,
      busy: false,
      alive: true,
      tasksHandled: 1,
      currentTask: null,
    };
    pool.workers.add(fakeSlot);
    pool.setExecMode('bwrap');
    pool._returnToIdle(fakeSlot);
    assert.equal(killed, true, 'busy fork worker must be killed when returning after switching to bwrap');
    assert.equal(pool.idle.includes(fakeSlot), false, 'stale fork worker must not re-enter idle pool');
    assert.equal(pool.workers.has(fakeSlot), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUDIT-PI-3: streamJsonAdapters inserts -- before positional message in codex/opencode/muse/kiro/dsh', () => {
  for (const id of ['codex', 'opencode', 'muse', 'kiro', 'dsh']) {
    const argv = buildOneShotArgs(id, { message: '--malicious-flag' });
    const msgIdx = argv.indexOf('--malicious-flag');
    assert.ok(msgIdx > 0 && argv[msgIdx - 1] === '--', `${id} must place '--' immediately before positional message`);
  }
});

test('AUDIT-PI-4: getClientIp ignores CF-Connecting-IP unless trustCfConnectingIp is explicitly true', () => {
  const req = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'cf-connecting-ip': '203.0.113.99', 'x-forwarded-for': '198.51.100.10' },
  };
  const baseOpts = { trustProxyHops: 1, trustedProxies: ['127.0.0.1'] };
  assert.equal(getClientIp(req, baseOpts), '198.51.100.10', 'CF-Connecting-IP must be ignored by default');
  assert.equal(
    getClientIp(req, { ...baseOpts, trustCfConnectingIp: true }),
    '203.0.113.99',
    'CF-Connecting-IP must be honoured when trustCfConnectingIp=true',
  );
});

