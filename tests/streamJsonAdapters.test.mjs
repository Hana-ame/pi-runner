import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CLI_DIALECT_ADAPTERS,
  STREAM_JSON_BACKENDS,
  buildOneShotArgs,
  buildStreamArgs,
  buildUserStdinFrame,
  getConvStateFile,
} from '../src/streamJsonAdapters.js';

test('CLI_DIALECT_ADAPTERS exposes all 12 CLI dialects and derives STREAM_JSON_BACKENDS', () => {
  const ids = Object.keys(CLI_DIALECT_ADAPTERS);
  assert.equal(ids.length, 12);
  for (const expected of ['agy', 'claude', 'codebuddy', 'qoder', 'cursor', 'zcode', 'codex', 'opencode', 'muse', 'kiro', 'dsh', 'gemini']) {
    assert.ok(CLI_DIALECT_ADAPTERS[expected], `missing adapter: ${expected}`);
  }
  assert.deepEqual([...STREAM_JSON_BACKENDS].sort(), ['agy', 'claude', 'codebuddy', 'cursor', 'qoder']);
});

test('state filenames and user stdin frames preserve agy vs standard dialect behavior', () => {
  assert.equal(getConvStateFile('agy'), 'agy-conversation.json');
  assert.equal(getConvStateFile('claude'), 'claude-session.json');
  assert.equal(getConvStateFile('custom'), 'custom-session.json');

  assert.deepEqual(buildUserStdinFrame('agy', 'hi'), { event: 'user', message: { content: 'hi' } });
  assert.deepEqual(buildUserStdinFrame('claude', 'hi'), { type: 'user', message: { role: 'user', content: 'hi' } });
  assert.deepEqual(buildUserStdinFrame('qoder', 'hi'), { type: 'user', message: { role: 'user', content: 'hi' } });
});

test('buildOneShotArgs preserves dialect-specific flags across all 12 CLIs', () => {
  assert.deepEqual(
    buildOneShotArgs('agy', { message: 'hello', conversationId: 'c1', model: 'm1', effort: 'high', dangerouslySkipPermissions: true, sandbox: true }),
    ['-p', 'hello', '--output-format', 'json', '--conversation', 'c1', '--model', 'm1', '--effort', 'high', '--dangerously-skip-permissions', '--sandbox']
  );
  assert.deepEqual(
    buildOneShotArgs('claude', { message: 'hello', conversationId: 'c1', permissionMode: 'plan', maxTurns: 5 }),
    ['-p', 'hello', '--output-format', 'json', '--resume', 'c1', '--permission-mode', 'plan', '--max-turns', '5']
  );
  assert.deepEqual(
    buildOneShotArgs('qoder', { message: 'hello', conversationId: 's1', cwd: '/w', dangerouslySkipPermissions: true }),
    ['-p', 'hello', '--output-format', 'json', '--session-id', 's1', '--cwd', '/w', '--yolo']
  );
  assert.deepEqual(buildOneShotArgs('zcode', { message: 'hello' }), ['--prompt', 'hello', '--json']);
  assert.deepEqual(
    buildOneShotArgs('codex', { message: 'hello', model: 'o3', dangerouslySkipPermissions: true }),
    ['exec', '--json', '--model', 'o3', '--dangerously-bypass-approvals-and-sandbox', '--', 'hello']
  );
  assert.deepEqual(
    buildOneShotArgs('opencode', { message: 'hello', model: 'm', dangerouslySkipPermissions: true }),
    ['run', '--format', 'json', '--model', 'm', '--auto', '--', 'hello']
  );
  assert.deepEqual(buildOneShotArgs('muse', { message: 'hello' }), ['exec', '--', 'hello']);
  assert.deepEqual(buildOneShotArgs('kiro', { message: 'hello' }), ['chat', '--no-interactive', '--', 'hello']);
  assert.deepEqual(buildOneShotArgs('dsh', { message: 'hello' }), ['--profile', 'headless', '--', 'hello']);
  assert.deepEqual(buildOneShotArgs('gemini', { message: 'hello', model: 'g' }), ['-p', 'hello', '--output-format', 'json', '--model', 'g']);
});

test('buildStreamArgs builds persistent stream-json argv for streaming backends', () => {
  assert.deepEqual(
    buildStreamArgs('claude', { conversationId: 'c1', model: 'sonnet', maxTurns: 3 }),
    ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--verbose', '--resume', 'c1', '--model', 'sonnet', '--max-turns', '3']
  );
  assert.deepEqual(
    buildStreamArgs('agy', { conversationId: 'c2', mode: 'fast' }),
    ['--input-format', 'stream-json', '--output-format', 'stream-json', '--conversation', 'c2', '--mode', 'fast']
  );
});
