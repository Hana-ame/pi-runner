/**
 * @file src/backendRegistry.js
 * @description Unified registry, async auto-detection prober, and persistent runtime settings store
 * for 12 supported Coding Agent CLIs and their selectable access protocols.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { resolveCrossPlatformSpawn, safeKillChild } from './platform.js';
import { buildHostCliChildEnv } from './sandbox.js';

export const BACKEND_CATALOG = {
  pi: {
    id: 'pi',
    label: 'Pi Coding Agent',
    vendor: 'earendil-works',
    defaultProtocol: 'pi-rpc',
    protocols: [
      { id: 'pi-rpc', label: 'pi --mode rpc（常驻 JSONL RPC）', interactiveUi: true, streaming: true },
    ],
    installHint: 'npm install -g @earendil-works/pi-coding-agent（需 Node >= 22.19）',
  },
  claude: {
    id: 'claude',
    label: 'Claude Code',
    vendor: 'Anthropic',
    defaultProtocol: 'stream-json',
    protocols: [
      { id: 'stream-json', label: 'stream-json（常驻双向流 + partial）', interactiveUi: false, streaming: true },
      { id: 'oneshot-json', label: '-p --output-format json（单次无头续聊）', interactiveUi: false, streaming: false },
      { id: 'acp', label: 'ACP 模式（将路径设为 claude-code-acp）', interactiveUi: true, streaming: true },
    ],
    installHint: 'npm install -g @anthropic-ai/claude-code 并完成登录或配置 ANTHROPIC_API_KEY',
  },
  codex: {
    id: 'codex',
    label: 'OpenAI Codex CLI',
    vendor: 'OpenAI',
    defaultProtocol: 'app-server',
    protocols: [
      { id: 'app-server', label: 'codex app-server（原生 JSON-RPC over stdio）', interactiveUi: true, streaming: true },
      { id: 'oneshot-json', label: 'codex exec --json（单次无头 JSONL）', interactiveUi: false, streaming: false },
      { id: 'acp', label: 'ACP 模式（将路径设为 codex-acp）', interactiveUi: true, streaming: true },
    ],
    installHint: 'npm install -g @openai/codex 并完成登录或配置 OPENAI_API_KEY',
  },
  agy: {
    id: 'agy',
    label: 'Antigravity CLI (agy)',
    vendor: 'Google',
    defaultProtocol: 'stream-json',
    protocols: [
      { id: 'stream-json', label: 'stream-json（常驻双向 JSONL 流）', interactiveUi: false, streaming: true },
      { id: 'acp', label: 'agy acp（标准 ACP JSON-RPC + 权限弹窗）', interactiveUi: true, streaming: true },
      { id: 'oneshot-json', label: '-p --output-format json（单次无头续聊）', interactiveUi: false, streaming: false },
    ],
    installHint: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
  },
  codebuddy: {
    id: 'codebuddy',
    label: 'CodeBuddy Code',
    vendor: 'Tencent Cloud',
    defaultProtocol: 'stream-json',
    protocols: [
      { id: 'stream-json', label: 'stream-json（常驻双向流 + partial）', interactiveUi: false, streaming: true },
      { id: 'acp', label: 'codebuddy --acp（标准 ACP JSON-RPC）', interactiveUi: true, streaming: true },
      { id: 'oneshot-json', label: '-p --output-format json（单次无头续聊）', interactiveUi: false, streaming: false },
    ],
    installHint: '安装 Tencent Cloud CodeBuddy Code CLI 并完成登录',
  },
  qoder: {
    id: 'qoder',
    label: 'Qoder CLI',
    vendor: 'Qoder',
    defaultProtocol: 'stream-json',
    protocols: [
      { id: 'stream-json', label: 'stream-json（常驻双向流）', interactiveUi: false, streaming: true },
      { id: 'acp', label: 'qoder --acp（标准 ACP JSON-RPC + 权限弹窗）', interactiveUi: true, streaming: true },
      { id: 'oneshot-json', label: '-p --output-format json（单次无头续聊）', interactiveUi: false, streaming: false },
    ],
    installHint: '安装 Qoder CLI 并完成登录或配置 QODER_PERSONAL_ACCESS_TOKEN',
  },
  zcode: {
    id: 'zcode',
    label: 'ZCode CLI',
    vendor: 'Z.ai',
    defaultProtocol: 'app-server',
    protocols: [
      { id: 'app-server', label: 'zcode app-server --stdio（原生双向 NDJSON）', interactiveUi: true, streaming: true },
      { id: 'acp', label: 'ACP 模式（将路径设为 zcode-acp）', interactiveUi: true, streaming: true },
      { id: 'oneshot-json', label: '--prompt --json（单次无头直出）', interactiveUi: false, streaming: false },
    ],
    installHint: 'npm install -g zcode-app-cli@latest 并完成登录',
  },
  dsh: {
    id: 'dsh',
    label: 'DeepSeek Harness (dsh)',
    vendor: 'DeepSeek',
    defaultProtocol: 'acp',
    protocols: [
      { id: 'acp', label: 'dsh --profile acp（标准 ACP JSON-RPC + 权限弹窗）', interactiveUi: true, streaming: true },
      { id: 'headless', label: 'dsh --profile headless（单次无头任务）', interactiveUi: false, streaming: false },
    ],
    installHint: 'npm install -g @deepseek-ai/dsh',
  },
  muse: {
    id: 'muse',
    label: 'Muse Code CLI',
    vendor: 'Meta AI',
    defaultProtocol: 'headless',
    protocols: [
      { id: 'headless', label: 'muse exec（单次无头执行）', interactiveUi: false, streaming: false },
      { id: 'acp', label: 'ACP 模式（将路径设为 muse-acp / muse-code-acp）', interactiveUi: true, streaming: true },
    ],
    installHint: 'curl -fsSL https://dev.meta.ai/install.sh | bash',
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode CLI',
    vendor: 'OpenCode (OSS)',
    defaultProtocol: 'acp',
    protocols: [
      { id: 'acp', label: 'opencode acp（内置标准 ACP + 权限弹窗）', interactiveUi: true, streaming: true },
      { id: 'oneshot-json', label: 'opencode run --format json（单次无头 JSONL）', interactiveUi: false, streaming: false },
    ],
    installHint: 'curl -fsSL https://opencode.ai/v2/install | bash',
  },
  cursor: {
    id: 'cursor',
    label: 'Cursor CLI (agent)',
    vendor: 'Cursor',
    defaultProtocol: 'acp',
    protocols: [
      { id: 'acp', label: 'agent acp（官方 ACP JSON-RPC）', interactiveUi: true, streaming: true },
      { id: 'stream-json', label: 'stream-json（常驻双向流）', interactiveUi: false, streaming: true },
      { id: 'oneshot-json', label: '-p --output-format json（单次无头直出）', interactiveUi: false, streaming: false },
    ],
    installHint: '安装 Cursor CLI（默认命令 `agent` 或 `cursor-agent`）并登录',
  },
  kiro: {
    id: 'kiro',
    label: 'Kiro CLI',
    vendor: 'AWS',
    defaultProtocol: 'acp',
    protocols: [
      { id: 'acp', label: 'kiro-cli acp（官方 ACP JSON-RPC + 权限弹窗）', interactiveUi: true, streaming: true },
      { id: 'headless', label: 'kiro-cli chat --no-interactive（单次无头任务）', interactiveUi: false, streaming: false },
    ],
    installHint: '安装 AWS Kiro CLI (`kiro-cli`) 并完成登录',
  },
  'remote-runner': {
    id: 'remote-runner',
    label: 'Remote pi-runner',
    vendor: 'pi-runner',
    defaultProtocol: 'remote-http',
    protocols: [
      { id: 'remote-http', label: 'remote-http（远端 pi-runner HTTP + SSE 联邦桥接）', interactiveUi: true, streaming: true },
      { id: 'oneshot-http', label: 'oneshot-http（远端 /pi/admin/run 同步直出）', interactiveUi: false, streaming: false },
    ],
    installHint: '请配置 REMOTE_RUNNER_URL（例如 http://127.0.0.1:4001）与 REMOTE_RUNNER_ADMIN_KEY',
  },
};

for (const entry of Object.values(BACKEND_CATALOG)) {
  if (entry.id === 'remote-runner') continue;
  if (!entry.protocols.some((p) => p.id === 'terminal')) {
    entry.protocols.push({
      id: 'terminal',
      label: 'terminal（原始终端透传 / 交互式 stdin-stdout）',
      interactiveUi: true,
      streaming: true,
    });
  }
}

export const BACKEND_IDS = Object.keys(BACKEND_CATALOG);

const MAX_PROBE_OUTPUT_BYTES = 256 * 1024;

function runQuickCmd(binPath, args, timeoutMs = 2500) {
  return new Promise((resolve) => {
    let child;
    try {
      const spec = resolveCrossPlatformSpawn(binPath, args);
      child = spawn(spec.cmd, spec.args, {
        shell: spec.shell,
        windowsHide: spec.windowsHide,
        env: buildHostCliChildEnv(process.env, os.tmpdir()),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve({ ok: false, enoent: true, stdout: '', stderr: '' });
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;

    const finish = (ok, enoent = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ok,
        enoent,
        stdout: Buffer.concat(outChunks, outBytes).toString('utf8'),
        stderr: Buffer.concat(errChunks, errBytes).toString('utf8'),
      });
    };

    const timer = setTimeout(() => {
      safeKillChild(child, 'SIGTERM');
      const kt = setTimeout(() => safeKillChild(child, 'SIGKILL'), 500);
      kt.unref?.();
      finish(false, false);
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      if (outBytes >= MAX_PROBE_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_PROBE_OUTPUT_BYTES - outBytes);
      outChunks.push(slice);
      outBytes += slice.length;
    });
    child.stderr?.on('data', (chunk) => {
      if (errBytes >= MAX_PROBE_OUTPUT_BYTES) return;
      const slice = chunk.subarray(0, MAX_PROBE_OUTPUT_BYTES - errBytes);
      errChunks.push(slice);
      errBytes += slice.length;
    });

    child.on('error', (err) => finish(false, Boolean(err && err.code === 'ENOENT')));
    child.on('close', (code) => finish(code === 0, false));
  });
}

export async function probeBackendCapabilities(backendId, binPath) {
  const meta = BACKEND_CATALOG[backendId];
  if (!meta) {
    return { installed: false, version: null, path: binPath, detectedProtocols: [], installHint: '' };
  }

  const ver = await runQuickCmd(binPath, ['--version'], 2500);
  if (ver.enoent || !ver.ok) {
    return {
      installed: false,
      version: null,
      path: binPath,
      detectedProtocols: [],
      installHint: meta.installHint,
    };
  }

  const versionLine = (ver.stdout || ver.stderr).trim().split(/\r?\n/)[0] || 'installed';
  const help = await runQuickCmd(binPath, ['--help'], 2000);
  const helpText = `${help.stdout}\n${help.stderr}`.toLowerCase();
  const detectedProtocols = [];

  for (const p of meta.protocols) {
    if (!help.ok || !helpText.trim()) {
      detectedProtocols.push(p.id);
      continue;
    }
    if (p.id === 'pi-rpc' && (helpText.includes('rpc') || helpText.includes('--mode'))) detectedProtocols.push(p.id);
    else if (p.id === 'stream-json' && helpText.includes('stream-json')) detectedProtocols.push(p.id);
    else if (p.id === 'acp' && helpText.includes('acp')) detectedProtocols.push(p.id);
    else if (p.id === 'oneshot-json' && (helpText.includes('--print') || helpText.includes('-p') || helpText.includes('--prompt') || helpText.includes('exec') || helpText.includes('run'))) detectedProtocols.push(p.id);
    else if (p.id === 'app-server' && helpText.includes('app-server')) detectedProtocols.push(p.id);
    else if (p.id === 'headless' && (helpText.includes('headless') || helpText.includes('exec') || helpText.includes('chat'))) detectedProtocols.push(p.id);
    else if (p.id === 'terminal') detectedProtocols.push(p.id);
  }

  return {
    installed: true,
    version: versionLine,
    path: binPath,
    detectedProtocols: detectedProtocols.length > 0 ? detectedProtocols : meta.protocols.map((p) => p.id),
    installHint: '',
  };
}

export function getDefaultBackendSettings(config) {
  return {
    defaultBackend: config.defaultBackend || 'pi',
    backends: {
      pi: { enabled: true, binPath: config.piPath || 'pi', protocol: 'pi-rpc', model: '', permissionMode: '', autoApprove: false },
      claude: { enabled: true, binPath: config.claudePath || 'claude', protocol: config.claudeProtocol || 'stream-json', model: config.claudeModel || '', permissionMode: config.claudePermissionMode || 'acceptEdits', autoApprove: Boolean(config.claudeDangerouslySkipPermissions) },
      codex: { enabled: true, binPath: config.codexPath || 'codex', protocol: config.codexProtocol || 'app-server', model: config.codexModel || '', permissionMode: '', autoApprove: Boolean(config.codexAutoApprove) },
      agy: { enabled: true, binPath: config.agyPath || 'agy', protocol: config.agyProtocol || 'stream-json', model: config.agyModel || '', effort: config.agyEffort || '', agent: config.agyAgent || '', permissionMode: config.agyMode || '', autoApprove: Boolean(config.agyDangerouslySkipPermissions) },
      codebuddy: { enabled: true, binPath: config.codebuddyPath || 'codebuddy', protocol: config.codebuddyProtocol || 'stream-json', model: config.codebuddyModel || '', agent: config.codebuddyAgent || '', permissionMode: config.codebuddyPermissionMode || 'auto', autoApprove: Boolean(config.codebuddyDangerouslySkipPermissions) },
      qoder: { enabled: true, binPath: config.qoderPath || 'qoder', protocol: config.qoderProtocol || 'stream-json', model: config.qoderModel || '', permissionMode: config.qoderPermissionMode || 'accept_edits', autoApprove: Boolean(config.qoderYolo) },
      zcode: { enabled: true, binPath: config.zcodePath || 'zcode', protocol: config.zcodeProtocol || 'app-server', provider: config.zcodeProvider || '', model: config.zcodeModel || '', permissionMode: '', autoApprove: Boolean(config.zcodeAutoApprove) },
      dsh: { enabled: true, binPath: config.dshPath || 'dsh', protocol: config.dshProtocol || 'acp', model: config.dshModel || '', permissionMode: '', autoApprove: Boolean(config.dshAutoApprove) },
      muse: { enabled: true, binPath: config.musePath || 'muse', protocol: config.museProtocol || 'headless', model: config.museModel || '', permissionMode: '', autoApprove: Boolean(config.museAutoApprove) },
      opencode: { enabled: true, binPath: config.opencodePath || 'opencode', protocol: config.opencodeProtocol || 'acp', model: config.opencodeModel || '', permissionMode: '', autoApprove: Boolean(config.opencodeAutoApprove) },
      cursor: { enabled: true, binPath: config.cursorPath || 'agent', protocol: config.cursorProtocol || 'acp', model: config.cursorModel || '', permissionMode: '', autoApprove: Boolean(config.cursorAutoApprove) },
      kiro: { enabled: true, binPath: config.kiroPath || 'kiro-cli', protocol: config.kiroProtocol || 'acp', model: config.kiroModel || '', permissionMode: '', autoApprove: Boolean(config.kiroAutoApprove) },
      'remote-runner': { enabled: true, binPath: config.remoteRunnerUrl || '', protocol: config.remoteRunnerProtocol || 'remote-http', model: '', permissionMode: '', autoApprove: false, remoteBackend: config.remoteRunnerTargetBackend || '', remoteProtocol: config.remoteRunnerTargetProtocol || '' },
    },
  };
}

export function isValidProtocol(backendId, protocolId) {
  const meta = BACKEND_CATALOG[backendId];
  if (!meta) return false;
  return meta.protocols.some((p) => p.id === protocolId);
}

export function createBackendManager(config, customProbers = {}) {
  const settingsFile = path.join(config.dataDir, 'backends.json');
  let settings = getDefaultBackendSettings(config);
  let probeCache = null;
  let lastProbedAt = 0;

  function loadPersisted() {
    try {
      if (!fs.existsSync(settingsFile)) return;
      const raw = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      if (raw.defaultBackend && BACKEND_CATALOG[raw.defaultBackend]) {
        settings.defaultBackend = raw.defaultBackend;
      }
      if (raw.backends && typeof raw.backends === 'object') {
        for (const id of BACKEND_IDS) {
          const patch = raw.backends[id];
          if (!patch || typeof patch !== 'object') continue;
          const cur = settings.backends[id];
          if (typeof patch.enabled === 'boolean') cur.enabled = patch.enabled;
          if (typeof patch.binPath === 'string' && patch.binPath.trim()) cur.binPath = patch.binPath.trim();
          if (typeof patch.protocol === 'string' && isValidProtocol(id, patch.protocol.trim())) {
            cur.protocol = patch.protocol.trim();
          }
          if (typeof patch.model === 'string') cur.model = patch.model.trim();
          if (typeof patch.provider === 'string') cur.provider = patch.provider.trim();
          if (typeof patch.effort === 'string') cur.effort = patch.effort.trim();
          if (typeof patch.agent === 'string') cur.agent = patch.agent.trim();
          if (typeof patch.permissionMode === 'string') cur.permissionMode = patch.permissionMode.trim();
          if (typeof patch.autoApprove === 'boolean') cur.autoApprove = patch.autoApprove;
        if (typeof patch.remoteBackend === 'string') cur.remoteBackend = patch.remoteBackend.trim().toLowerCase();
        if (typeof patch.remoteProtocol === 'string') cur.remoteProtocol = patch.remoteProtocol.trim().toLowerCase();
          if (typeof patch.remoteBackend === 'string') cur.remoteBackend = patch.remoteBackend.trim().toLowerCase();
          if (typeof patch.remoteProtocol === 'string') cur.remoteProtocol = patch.remoteProtocol.trim().toLowerCase();
        }
      }
    } catch {
      // ignore corrupted override file
    }
  }

  function savePersisted() {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    const tmp = `${settingsFile}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, settingsFile);
  }

  loadPersisted();

  async function probeAll(force = false) {
    const now = Date.now();
    if (!force && probeCache && now - lastProbedAt < 15_000) {
      return probeCache;
    }
    const entries = await Promise.all(
      BACKEND_IDS.map(async (id) => {
        const cfg = settings.backends[id];
        const meta = BACKEND_CATALOG[id];
        let probe;
        if (id === 'pi' && typeof customProbers.probePiBinary === 'function') {
          const p = await customProbers.probePiBinary(cfg.binPath);
          probe = { ...p, detectedProtocols: p.installed ? ['pi-rpc'] : [] };
        } else if (id === 'agy' && typeof customProbers.probeAgyBinary === 'function') {
          const p = await customProbers.probeAgyBinary(cfg.binPath);
          probe = { ...p, detectedProtocols: p.installed ? meta.protocols.map((x) => x.id) : [] };
        } else if (id === 'remote-runner') {
          if (typeof customProbers.probeRemoteRunner === 'function') {
            probe = await customProbers.probeRemoteRunner(cfg.binPath || config.remoteRunnerUrl || '');
          } else {
            probe = { installed: Boolean(cfg.binPath || config.remoteRunnerUrl), version: null, path: cfg.binPath || config.remoteRunnerUrl || '', detectedProtocols: ['remote-http', 'oneshot-http'], installHint: meta.installHint };
          }
        } else if (typeof customProbers.probeCliBinary === 'function') {
          const p = await customProbers.probeCliBinary(id, cfg.binPath, meta.installHint);
          probe = { ...p, detectedProtocols: p.installed ? meta.protocols.map((x) => x.id) : [] };
        } else {
          probe = await probeBackendCapabilities(id, cfg.binPath);
        }

        return [
          id,
          {
            id,
            label: meta.label,
            vendor: meta.vendor,
            enabled: cfg.enabled,
            binPath: cfg.binPath,
            path: cfg.binPath,
            protocol: cfg.protocol,
            availableProtocols: meta.protocols,
            detectedProtocols: probe.detectedProtocols || [],
            installed: Boolean(probe.installed),
            version: probe.version || null,
            installHint: probe.installHint || '',
            defaultModel: cfg.model || '',
            model: cfg.model || '',
            provider: cfg.provider || '',
            effort: cfg.effort || '',
            agent: cfg.agent || '',
            permissionMode: cfg.permissionMode || '',
            autoApprove: Boolean(cfg.autoApprove),
            remoteBackend: cfg.remoteBackend || '',
            remoteProtocol: cfg.remoteProtocol || '',
          },
        ];
      })
    );
    const result = Object.fromEntries(entries);
    probeCache = result;
    lastProbedAt = Date.now();
    return result;
  }

  async function updateSettings(payload) {
    if (!payload || typeof payload !== 'object') {
      throw new Error('Invalid settings payload');
    }
    if (payload.defaultBackend !== undefined) {
      const db = String(payload.defaultBackend).trim().toLowerCase();
      if (!BACKEND_CATALOG[db]) {
        throw new Error(`Unsupported defaultBackend '${db}'`);
      }
      settings.defaultBackend = db;
    }
    if (payload.backends && typeof payload.backends === 'object') {
      for (const [rawId, patch] of Object.entries(payload.backends)) {
        const id = rawId.trim().toLowerCase();
        if (!BACKEND_CATALOG[id] || !patch || typeof patch !== 'object') continue;
        const cur = settings.backends[id];
        if (typeof patch.enabled === 'boolean') cur.enabled = patch.enabled;
        if (typeof patch.binPath === 'string' && patch.binPath.trim() && patch.binPath.trim() !== cur.binPath) {
          const allowBinEdit = config.allowHttpBinPathEdit === true || /^(1|true|yes)$/i.test(String(process.env.PI_ALLOW_HTTP_BINPATH_EDIT || '').trim());
          if (!allowBinEdit) {
            const err = new Error('Modifying binPath via HTTP API is disabled by default (set PI_ALLOW_HTTP_BINPATH_EDIT=true to allow)');
            err.status = 403;
            throw err;
          }
          cur.binPath = patch.binPath.trim();
        }
        if (typeof patch.protocol === 'string' && patch.protocol.trim()) {
          const proto = patch.protocol.trim();
          if (!isValidProtocol(id, proto)) {
            throw new Error(`Protocol '${proto}' is not supported for backend '${id}'`);
          }
          cur.protocol = proto;
        }
        if (typeof patch.model === 'string') cur.model = patch.model.trim();
        if (typeof patch.provider === 'string') cur.provider = patch.provider.trim();
        if (typeof patch.effort === 'string') cur.effort = patch.effort.trim();
        if (typeof patch.agent === 'string') cur.agent = patch.agent.trim();
        if (typeof patch.permissionMode === 'string') cur.permissionMode = patch.permissionMode.trim();
        if (typeof patch.autoApprove === 'boolean') cur.autoApprove = patch.autoApprove;
      }
    }
    savePersisted();
    probeCache = null;
    return {
      defaultBackend: settings.defaultBackend,
      backends: await probeAll(true),
    };
  }

  return {
    getSettings: () => settings,
    getDefaultBackend: () => settings.defaultBackend,
    getBackendConfig: (id) => settings.backends[id] || null,
    probeAll,
    updateSettings,
  };
}
