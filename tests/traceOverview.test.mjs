import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildAlignedTimelines,
  buildSessionOverviewItem,
  buildSessionTraceDetail,
  createSessionTrace,
  recordPrompt,
  recordSessionEvent,
  setTraceModel,
  setTraceTitle,
} from '../src/traceTracker.js';
import { createPiRunnerServer } from '../src/server.js';

test('traceTracker records input/model/tool/idle segments, usage, and supports aligned vs independent modes', () => {
  const t0 = 1_700_000_000_000;
  const traceA = createSessionTrace({
    room: 'demo',
    nodeId: 'sess-a',
    backend: 'pi',
    protocol: 'pi-rpc',
    model: 'deepseek-reasoner',
    createdAt: t0,
  });

  recordPrompt(traceA, { kind: 'prompt', message: 'Build s3proxy and check logs', ts: t0 + 1000 });
  recordSessionEvent(traceA, { type: 'text_delta', delta: 'Checking Dockerfile...' }, t0 + 3000);
  recordSessionEvent(traceA, { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } }, t0 + 5000);
  recordSessionEvent(traceA, { type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash', result: 'ok' }, t0 + 11000);
  recordSessionEvent(traceA, { type: 'text_delta', delta: 'Done.' }, t0 + 13000);
  recordSessionEvent(
    traceA,
    {
      type: 'turn_end',
      message: {
        role: 'assistant',
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        usage: { input: 1200, output: 300, totalTokens: 1500, cost: { total: 0.012 } },
      },
    },
    t0 + 14000
  );
  recordSessionEvent(traceA, { type: 'agent_settled' }, t0 + 14500);

  const traceB = createSessionTrace({
    room: 'demo',
    nodeId: 'sess-b',
    backend: 'dsh',
    protocol: 'acp',
    model: 'claude-sonnet-4',
    createdAt: t0 + 10000,
  });
  setTraceTitle(traceB, 'Second concurrent session');
  setTraceModel(traceB, { provider: 'anthropic', model: 'claude-sonnet-4' });
  recordPrompt(traceB, { kind: 'prompt', message: 'Check git status', ts: t0 + 10500 });
  recordSessionEvent(traceB, { type: 'agent_settled' }, t0 + 20000);

  const now = t0 + 25000;
  const itemA = buildSessionOverviewItem(traceA, { status: 'idle', turnCount: 1 }, now);
  const itemB = buildSessionOverviewItem(traceB, { status: 'idle', turnCount: 1 }, now);

  assert.equal(itemA.title, 'Build s3proxy and check logs');
  assert.equal(itemA.model, 'deepseek-reasoner');
  assert.equal(itemA.toolCallCount, 1);
  assert.equal(itemA.usage.totalTokens, 1500);
  assert.equal(itemA.usage.costUsd, 0.012);
  assert.ok(itemA.timing.activeMs > 0);
  assert.ok(itemA.timing.idleMs > 0);
  assert.ok(itemA.segments.some((s) => s.lane === 'idle'));
  assert.ok(itemA.segments.some((s) => s.lane === 'tool'));
  assert.ok(itemA.segments.some((s) => s.lane === 'model'));
  assert.ok(itemA.segments.some((s) => s.lane === 'input'));

  const detailA = buildSessionTraceDetail(traceA, { status: 'idle', turnCount: 1 }, now);
  assert.ok(detailA.entries.some((e) => e.kind === 'tool' && e.toolName === 'bash'));
  assert.ok(detailA.entries.some((e) => e.kind === 'idle'));

  // Aligned mode: session B starts at t0+10000, so it must get leading idle padding from t0 to t0+10000
  const aligned = buildAlignedTimelines([itemA, itemB], 'aligned', now);
  assert.equal(aligned.globalStart, t0);
  assert.equal(aligned.globalEnd, now);
  const alignedB = aligned.sessions[1];
  assert.ok(alignedB.projectedSegments.some((s) => s.lane === 'idle' && s.padding === true && s.leftPct === 0));

  // Independent mode (DSH): session B starts at 0% of its own window with no cross-session padding
  const indep = buildAlignedTimelines([itemA, itemB], 'independent', now);
  const indepB = indep.sessions[1];
  assert.equal(indepB.windowStart, t0 + 10000);
  assert.ok(!indepB.projectedSegments.some((s) => s.padding === true));
});

test('Overview UI routes (/pi/overview, /pi/timeline) and trace endpoint work end-to-end', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-runner-overview-test-'));
  const config = {
    host: '127.0.0.1',
    port: 0,
    adminKey: 'test-admin-key-123',
    atlasBaseUrl: 'http://127.0.0.1:1',
    atlasAgentApiKey: 'test-agent-key',
    sessionsDir: path.join(tmpDir, 'sessions'),
    workspacesDir: path.join(tmpDir, 'workspaces'),
    dataDir: path.join(tmpDir, 'data'),
    piCodingAgentDir: path.join(tmpDir, 'host-sessions'),
    useHostSessions: false,
    sandboxMode: 'direct',
    corsOrigin: '*',
    maxBodyBytes: 1024 * 1024,
    maxPublicRuns: 4,
    maxAdminSessions: 8,
    publicTimeoutMs: 5000,
    publicRateLimitPerMin: 30,
    adminIdleMs: 600000,
    allowEnvKeys: [],
    defaultBackend: 'pi',
    piPath: 'pi',
    agyPath: 'agy',
  };

  const { server, closeAll } = createPiRunnerServer(config, {
    probePiBinary: () => ({ installed: false, version: '', installHint: 'mock' }),
    probeAgyBinary: () => ({ installed: false, version: '', installHint: 'mock' }),
    probeCliBinary: () => ({ installed: false, version: '', installHint: 'mock' }),
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const ovRes = await fetch(`${base}/pi/overview`);
    assert.equal(ovRes.status, 200);
    const html = await ovRes.text();
    assert.ok(html.includes('对齐所有时间轴（填充 idle）'));
    assert.ok(html.includes('分别对齐各自时间轴（DSH）'));
    assert.ok(html.includes('/pi/ui/'));

    const tlRes = await fetch(`${base}/pi/timeline`);
    assert.equal(tlRes.status, 200);

    // Room-scoped overview & timeline routes (/room/:room and /pi/room/:room)
    const roomRes = await fetch(`${base}/room/atlas-workshop`);
    assert.equal(roomRes.status, 200);
    const roomHtml = await roomRes.text();
    assert.ok(roomHtml.includes('/room/atlas-workshop'));
    assert.ok(roomHtml.includes('新建下属 Session'));
    assert.ok(roomHtml.includes('对齐所有时间轴（填充 idle）'));

    const piRoomRes = await fetch(`${base}/pi/room/team/demo`);
    assert.equal(piRoomRes.status, 200);
    const piRoomHtml = await piRoomRes.text();
    assert.ok(piRoomHtml.includes('/room/team/demo'));

    const badRoomRes = await fetch(`${base}/room/bad%20room!`);
    assert.equal(badRoomRes.status, 400);

    const filteredListRes = await fetch(`${base}/pi/admin/sessions?room=atlas-workshop`, {
      headers: { 'X-Pi-Admin-Key': config.adminKey },
    });
    assert.equal(filteredListRes.status, 200);
    const filteredListData = await filteredListRes.json();
    assert.equal(filteredListData.ok, true);
    assert.ok(Array.isArray(filteredListData.sessions));

    const listRes = await fetch(`${base}/pi/admin/sessions`, {
      headers: { 'X-Pi-Admin-Key': config.adminKey },
    });
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.ok, true);
    assert.ok(Array.isArray(listData.sessions));

    const missingTrace = await fetch(`${base}/pi/admin/demo/missing/trace`, {
      headers: { 'X-Pi-Admin-Key': config.adminKey },
    });
    assert.equal(missingTrace.status, 404);
  } finally {
    await closeAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
