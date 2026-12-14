/**
 * @file src/streamJsonAdapters.js
 * @description Declarative CLI dialect adapter table for Coding Agent CLIs driven by `streamJsonBridge.js`.
 * Pure leaf module (fan-out = 0): adding a new CLI backend only requires appending an entry to
 * `CLI_DIALECT_ADAPTERS` without modifying process lifecycle logic in `streamJsonBridge.js`.
 */

function appendExtraArgs(args, extraArgs) {
  if (Array.isArray(extraArgs) && extraArgs.length > 0) args.push(...extraArgs);
  return args;
}

function defaultUserStdinFrame(message) {
  return { type: 'user', message: { role: 'user', content: message } };
}

/**
 * Declarative adapter specs for all supported CLI dialects.
 * Each adapter owns:
 * - `supportsStreamJson`: whether persistent bidirectional stream-json mode is supported
 * - `stateFile`: session persistence filename under sessionDir
 * - `buildOneShotArgs(opts)`: CLI argv for one-shot headless execution
 * - `buildStreamArgs(opts)`: CLI argv for persistent stream-json mode (when supported)
 * - `buildUserStdinFrame(message)`: stdin JSONL frame for user prompts
 */
export const CLI_DIALECT_ADAPTERS = Object.freeze({
  agy: Object.freeze({
    id: 'agy',
    supportsStreamJson: true,
    stateFile: 'agy-conversation.json',
    buildOneShotArgs(opts) {
      const args = ['-p', String(opts.message), '--output-format', 'json'];
      if (opts.conversationId) args.push('--conversation', String(opts.conversationId));
      if (opts.model) args.push('--model', String(opts.model));
      if (opts.effort) args.push('--effort', String(opts.effort));
      if (opts.agent) args.push('--agent', String(opts.agent));
      if (opts.mode) args.push('--mode', String(opts.mode));
      if (opts.dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
      if (opts.sandbox) args.push('--sandbox');
      if (opts.printTimeout) args.push('--print-timeout', String(opts.printTimeout));
      return appendExtraArgs(args, opts.extraArgs);
    },
    buildStreamArgs(opts) {
      const args = ['--input-format', 'stream-json', '--output-format', 'stream-json'];
      if (opts.conversationId) args.push('--conversation', opts.conversationId);
      if (opts.model) args.push('--model', opts.model);
      if (opts.effort) args.push('--effort', opts.effort);
      if (opts.agent) args.push('--agent', opts.agent);
      if (opts.mode) args.push('--mode', opts.mode);
      if (opts.dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
      if (opts.sandbox) args.push('--sandbox');
      if (opts.printTimeout) args.push('--print-timeout', opts.printTimeout);
      return args;
    },
    buildUserStdinFrame(message) {
      return { event: 'user', message: { content: message } };
    },
  }),

  claude: Object.freeze({
    id: 'claude',
    supportsStreamJson: true,
    stateFile: 'claude-session.json',
    buildOneShotArgs(opts) {
      const args = ['-p', String(opts.message), '--output-format', 'json'];
      if (opts.conversationId) args.push('--resume', String(opts.conversationId));
      if (opts.model) args.push('--model', String(opts.model));
      if (opts.dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
      else if (opts.permissionMode) args.push('--permission-mode', String(opts.permissionMode));
      if (opts.maxTurns > 0) args.push('--max-turns', String(opts.maxTurns));
      return appendExtraArgs(args, opts.extraArgs);
    },
    buildStreamArgs(opts) {
      const args = [
        '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--include-partial-messages', '--verbose',
      ];
      if (opts.conversationId) args.push('--resume', opts.conversationId);
      if (opts.model) args.push('--model', opts.model);
      if (opts.dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
      else if (opts.permissionMode) args.push('--permission-mode', opts.permissionMode);
      if (opts.maxTurns > 0) args.push('--max-turns', String(opts.maxTurns));
      return args;
    },
    buildUserStdinFrame: defaultUserStdinFrame,
  }),

  codebuddy: Object.freeze({
    id: 'codebuddy',
    supportsStreamJson: true,
    stateFile: 'codebuddy-session.json',
    buildOneShotArgs(opts) {
      const args = ['-p', String(opts.message), '--output-format', 'json'];
      if (opts.conversationId) args.push('--resume', String(opts.conversationId));
      if (opts.model) args.push('--model', String(opts.model));
      if (opts.agent) args.push('--agent', String(opts.agent));
      if (opts.dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
      else if (opts.permissionMode) args.push('--permission-mode', String(opts.permissionMode));
      if (opts.maxTurns > 0) args.push('--max-turns', String(opts.maxTurns));
      if (opts.sandbox) args.push('--sandbox');
      return appendExtraArgs(args, opts.extraArgs);
    },
    buildStreamArgs(opts) {
      const args = [
        '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--include-partial-messages',
      ];
      if (opts.conversationId) args.push('--resume', opts.conversationId);
      if (opts.model) args.push('--model', opts.model);
      if (opts.agent) args.push('--agent', opts.agent);
      if (opts.dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');
      else if (opts.permissionMode) args.push('--permission-mode', opts.permissionMode);
      if (opts.maxTurns > 0) args.push('--max-turns', String(opts.maxTurns));
      if (opts.sandbox) args.push('--sandbox');
      return args;
    },
    buildUserStdinFrame: defaultUserStdinFrame,
  }),

  qoder: Object.freeze({
    id: 'qoder',
    supportsStreamJson: true,
    stateFile: 'qoder-session.json',
    buildOneShotArgs(opts) {
      const args = ['-p', String(opts.message), '--output-format', 'json'];
      if (opts.conversationId) args.push('--session-id', String(opts.conversationId));
      if (opts.model) args.push('--model', String(opts.model));
      if (opts.cwd) args.push('--cwd', String(opts.cwd));
      if (opts.dangerouslySkipPermissions) args.push('--yolo');
      else if (opts.permissionMode) args.push('--permission-mode', String(opts.permissionMode));
      if (opts.maxTurns > 0) args.push('--max-turns', String(opts.maxTurns));
      return appendExtraArgs(args, opts.extraArgs);
    },
    buildStreamArgs(opts) {
      const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json'];
      if (opts.conversationId) args.push('--session-id', opts.conversationId);
      if (opts.model) args.push('--model', opts.model);
      if (opts.cwd) args.push('--cwd', opts.cwd);
      if (opts.dangerouslySkipPermissions) args.push('--yolo');
      else if (opts.permissionMode) args.push('--permission-mode', opts.permissionMode);
      if (opts.maxTurns > 0) args.push('--max-turns', String(opts.maxTurns));
      return args;
    },
    buildUserStdinFrame: defaultUserStdinFrame,
  }),

  cursor: Object.freeze({
    id: 'cursor',
    supportsStreamJson: true,
    stateFile: 'cursor-session.json',
    buildOneShotArgs(opts) {
      const args = ['-p', String(opts.message), '--output-format', 'json'];
      if (opts.model) args.push('--model', String(opts.model));
      return appendExtraArgs(args, opts.extraArgs);
    },
    buildStreamArgs(opts) {
      const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json'];
      if (opts.model) args.push('--model', opts.model);
      return args;
    },
    buildUserStdinFrame: defaultUserStdinFrame,
  }),

  zcode: Object.freeze({
    id: 'zcode',
    supportsStreamJson: false,
    stateFile: 'zcode-session.json',
    buildOneShotArgs(opts) {
      return appendExtraArgs(['--prompt', String(opts.message), '--json'], opts.extraArgs);
    },
    buildUserStdinFrame: defaultUserStdinFrame,
  }),

  codex: Object.freeze({
    id: 'codex',
    supportsStreamJson: false,
    stateFile: 'codex-session.json',
    buildOneShotArgs(opts) {
      const args = ['exec', '--json'];
      if (opts.model) args.push('--model', String(opts.model));
      if (opts.dangerouslySkipPermissions) args.push('--dangerously-bypass-approvals-and-sandbox');
      args.push('--', String(opts.message));
      return appendExtraArgs(args, opts.extraArgs);
    },
    buildUserStdinFrame: defaultUserStdinFrame,
  }),

  opencode: Object.freeze({
    id: 'opencode',
    supportsStreamJson: false,
    stateFile: 'opencode-session.json',
    buildOneShotArgs(opts) {
      const args = ['run', '--format', 'json'];
      if (opts.model) args.push('--model', String(opts.model));
      if (opts.dangerouslySkipPermissions) args.push('--auto');
      args.push('--', String(opts.message));
      return appendExtraArgs(args, opts.extraArgs);
    },
    buildUserStdinFrame: defaultUserStdinFrame,
  }),

  muse: Object.freeze({
    id: 'muse',
    supportsStreamJson: false,
    stateFile: 'muse-session.json',
    buildOneShotArgs(opts) {
      return appendExtraArgs(['exec', '--', String(opts.message)], opts.extraArgs);
    },
    buildUserStdinFrame: defaultUserStdinFrame,
  }),

  kiro: Object.freeze({
    id: 'kiro',
    supportsStreamJson: false,
    stateFile: 'kiro-session.json',
    buildOneShotArgs(opts) {
      return appendExtraArgs(['chat', '--no-interactive', '--', String(opts.message)], opts.extraArgs);
    },
    buildUserStdinFrame: defaultUserStdinFrame,
  }),

  dsh: Object.freeze({
    id: 'dsh',
    supportsStreamJson: false,
    stateFile: 'dsh-session.json',
    buildOneShotArgs(opts) {
      return appendExtraArgs(['--profile', 'headless', '--', String(opts.message)], opts.extraArgs);
    },
    buildUserStdinFrame: defaultUserStdinFrame,
  }),

  gemini: Object.freeze({
    id: 'gemini',
    supportsStreamJson: false,
    stateFile: 'gemini-session.json',
    buildOneShotArgs(opts) {
      const args = ['-p', String(opts.message), '--output-format', 'json'];
      if (opts.model) args.push('--model', String(opts.model));
      return appendExtraArgs(args, opts.extraArgs);
    },
    buildUserStdinFrame: defaultUserStdinFrame,
  }),
});

export const STREAM_JSON_BACKENDS = new Set(
  Object.values(CLI_DIALECT_ADAPTERS)
    .filter((a) => a.supportsStreamJson)
    .map((a) => a.id)
);

export function getCliDialectAdapter(backend) {
  return CLI_DIALECT_ADAPTERS[backend] || null;
}

export function getConvStateFile(backend) {
  const adapter = getCliDialectAdapter(backend);
  if (adapter?.stateFile) return adapter.stateFile;
  return `${backend}-session.json`;
}

export function buildOneShotArgs(backend, opts = {}) {
  const adapter = getCliDialectAdapter(backend);
  if (adapter?.buildOneShotArgs) return adapter.buildOneShotArgs(opts);
  const args = ['-p', String(opts.message), '--output-format', 'json'];
  return appendExtraArgs(args, opts.extraArgs);
}

export function buildStreamArgs(backend, opts = {}) {
  const adapter = getCliDialectAdapter(backend);
  if (adapter?.buildStreamArgs) return adapter.buildStreamArgs(opts);
  return CLI_DIALECT_ADAPTERS.qoder.buildStreamArgs(opts);
}

export function buildUserStdinFrame(backend, message) {
  const adapter = getCliDialectAdapter(backend);
  if (adapter?.buildUserStdinFrame) return adapter.buildUserStdinFrame(message);
  return defaultUserStdinFrame(message);
}
