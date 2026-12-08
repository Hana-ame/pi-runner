import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionRegistry } from '../src/sessionRegistry.js';

function makeConfig(overrides = {}) {
  return {
    useHostSessions: false,
    sessionsDir: '/tmp/sessions',
    dataDir: '/tmp/data',
    workspacesDir: '/tmp/workspaces',
    maxPublicRuns: 2,
    maxAdminSessions: 2,
    adminIdleMs: 60_000,
    ...overrides,
  };
}

test('sessionRegistry computes keys and isolated directories cleanly', () => {
  const reg = createSessionRegistry(makeConfig());
  assert.equal(reg.getSessionKey('team/main', 'n1'), 'team/main::n1');
  assert.equal(reg.getSessionDir('team/main', 'n1'), '/tmp/sessions/team__main/n1');
  assert.equal(reg.getAdminWorkspaceDir('team/main', 'n1'), '/tmp/workspaces/admin/team__main/n1');
});

test('evictFinishedPublicRuns removes completed runs before rejecting', () => {
  const reg = createSessionRegistry(makeConfig({ maxPublicRuns: 2 }));
  reg.publicRuns.set('r1', { status: 'running' });
  reg.publicRuns.set('r2', { status: 'completed' });
  assert.equal(reg.evictFinishedPublicRuns(), true);
  assert.equal(reg.publicRuns.has('r2'), false);
  reg.publicRuns.set('r3', { status: 'running' });
  assert.equal(reg.evictFinishedPublicRuns(), false);
});

test('evictLruAdminSessionIfFull evicts oldest idle session and returns 429 if all running', () => {
  const reg = createSessionRegistry(makeConfig({ maxAdminSessions: 2 }));
  let shut = [];
  reg.adminSessions.set('a', { status: 'idle', lastActivityAt: 100, proc: { shutdown: () => { shut.push('a'); return Promise.resolve(); } } });
  reg.adminSessions.set('b', { status: 'idle', lastActivityAt: 200, proc: { shutdown: () => { shut.push('b'); return Promise.resolve(); } } });
  const r1 = reg.evictLruAdminSessionIfFull(false);
  assert.equal(r1.ok, true);
  assert.equal(r1.evictedKey, 'a');
  assert.deepEqual(shut, ['a']);

  reg.adminSessions.get('b').status = 'running';
  reg.adminSessions.set('c', { status: 'running', lastActivityAt: 300 });
  const r2 = reg.evictLruAdminSessionIfFull(false);
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 429);
});

test('pushSessionEvent fans out to session and globalMux subscribers with 300-event ring buffer', () => {
  const sent = [];
  const reg = createSessionRegistry(makeConfig(), {
    writeSseEvent: (_res, eventName, payload, seq) => {
      sent.push({ eventName, payload, seq });
      return true;
    },
  });
  const fakeRes = { writableEnded: false, destroyed: false, end() {} };
  reg.globalMuxSubscribers.add(fakeRes);
  const state = { room: 'r', nodeId: 'n', eventSeq: 0, events: [], subscribers: new Set([fakeRes]) };
  reg.pushSessionEvent(state, 'pi_event', { type: 'agent_settled' });
  assert.equal(state.events.length, 1);
  assert.equal(reg.globalMuxEvents.length, 1);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].eventName, 'pi_event');
  assert.equal(sent[1].eventName, 'mux_event');
});
