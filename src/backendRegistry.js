/**
 * @file src/backendRegistry.js
 * @description Unified registry, auto-detection prober, and persistent runtime settings store
 * for all 6 supported Coding Agent CLIs and their selectable access protocols.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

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
      { id: 'acp', label: 'ACP 模式（配合 zcode-acp 桥接）', interactiveUi: true, streaming: true },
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
};

export const BACKEND_IDS = Object.keys(BACKEND_CATALOG);

function runQuickCmd(binPath, args, timeoutMs = 2500) {
  try {
    const isJsScript = /\.(?:m?js|cjs)$/i.test(String(binPath));
    const res = spawnSync(
      isJsScript ? process.execPath : binPath,
      isJsScript ? [binPath, ...args] : args,
      { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] }
    );
    return {
      ok: res.status === 0,
      enoent: Boolean(res.error && res.error.code === 'ENOENT'),
      stdout: String(res.stdout || ''),
      stderr: String(res.stderr || ''),
    };
  } catch {
    return { ok: false, enoent: true, stdout: '', stderr: '' };
  }
}

/**
 * Probes a CLI binary for installation, version, and best-effort protocol capability flags.
 */
export function probeBackendCapabilities(backendId, binPath) {
  const meta = BACKEND_CATALOG[backendId];
  if (!meta) {
    return { installed: false, version: null, path: binPath, detectedProtocols: [], installHint: '' };
  }

  const ver = runQuickCmd(binPath, ['--version'], 2500);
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

  // Best-effort --help inspection to report which protocols are visibly supported by this binary
  const help = runQuickCmd(binPath, ['--help'], 2000);
  const helpText = `${help.stdout}\n${help.stderr}`.toLowerCase();
  const detectedProtocols = [];

  for (const p of meta.protocols) {
    if (!help.ok || !helpText.trim()) {
      // Mock or minimal binary without --help: assume catalog protocols are selectable
      detectedProtocols.push(p.id);
      continue;
    }
    if (p.id === 'pi-rpc' && (helpText.includes('rpc') || helpText.includes('--mode'))) detectedProtocols.push(p.id);
    else if (p.id === 'stream-json' && helpText.includes('stream-json')) detectedProtocols.push(p.id);
    else if (p.id === 'acp' && helpText.includes('acp')) detectedProtocols.push(p.id);
    else if (p.id === 'oneshot-json' && (helpText.includes('--print') || helpText.includes('-p') || helpText.includes('--prompt'))) detectedProtocols.push(p.id);
    else if (p.id === 'app-server' && helpText.includes('app-server')) detectedProtocols.push(p.id);
    else if (p.id === 'headless' && helpText.includes('headless')) detectedProtocols.push(p.id);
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
      pi: {
        enabled: true,
        binPath: config.piPath || 'pi',
        protocol: 'pi-rpc',
        model: '',
        permissionMode: '',
        autoApprove: false,
      },
      agy: {
        enabled: true,
        binPath: config.agyPath || 'agy',
        protocol: config.agyProtocol || 'stream-json',
        model: config.agyModel || '',
        effort: config.agyEffort || '',
        agent: config.agyAgent || '',
        permissionMode: config.agyMode || '',
        autoApprove: Boolean(config.agyDangerouslySkipPermissions),
      },
      codebuddy: {
        enabled: true,
        binPath: config.codebuddyPath || 'codebuddy',
        protocol: config.codebuddyProtocol || 'stream-json',
        model: config.codebuddyModel || '',
        agent: config.codebuddyAgent || '',
        permissionMode: config.codebuddyPermissionMode || 'auto',
        autoApprove: Boolean(config.codebuddyDangerouslySkipPermissions),
      },
      qoder: {
        enabled: true,
        binPath: config.qoderPath || 'qoder',
        protocol: config.qoderProtocol || 'stream-json',
        model: config.qoderModel || '',
        permissionMode: config.qoderPermissionMode || 'accept_edits',
        autoApprove: Boolean(config.qoderYolo),
      },
      zcode: {
        enabled: true,
        binPath: config.zcodePath || 'zcode',
        protocol: config.zcodeProtocol || 'app-server',
        provider: config.zcodeProvider || '',
        model: config.zcodeModel || '',
        permissionMode: '',
        autoApprove: Boolean(config.zcodeAutoApprove),
      },
      dsh: {
        enabled: true,
        binPath: config.dshPath || 'dsh',
        protocol: config.dshProtocol || 'acp',
        model: config.dshModel || '',
        permissionMode: '',
        autoApprove: Boolean(config.dshAutoApprove),
      },
    },
  };
}

export function isValidProtocol(backendId, protocolId) {
  const meta = BACKEND_CATALOG[backendId];
  if (!meta) return false;
  return meta.protocols.some((p) => p.id === protocolId);
}

/**
 * Manages persisted `<dataDir>/backends.json` overrides + cached auto-detection probe results.
 */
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
        }
      }
    } catch {
      // ignore corrupted override file; keep defaults
    }
  }

  function savePersisted() {
    fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
    const tmp = `${settingsFile}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, settingsFile);
  }

  loadPersisted();

  function probeAll(force = false) {
    const now = Date.now();
    if (!force && probeCache && now - lastProbedAt < 15_000) {
      return probeCache;
    }
    const result = {};
    for (const id of BACKEND_IDS) {
      const cfg = settings.backends[id];
      const meta = BACKEND_CATALOG[id];
      let probe;
      if (id === 'pi' && typeof customProbers.probePiBinary === 'function') {
        const p = customProbers.probePiBinary(cfg.binPath);
        probe = { ...p, detectedProtocols: p.installed ? ['pi-rpc'] : [] };
      } else if (id === 'agy' && typeof customProbers.probeAgyBinary === 'function') {
        const p = customProbers.probeAgyBinary(cfg.binPath);
        probe = { ...p, detectedProtocols: p.installed ? meta.protocols.map((x) => x.id) : [] };
      } else if (typeof customProbers.probeCliBinary === 'function') {
        const p = customProbers.probeCliBinary(id, cfg.binPath, meta.installHint);
        probe = { ...p, detectedProtocols: p.installed ? meta.protocols.map((x) => x.id) : [] };
      } else {
        probe = probeBackendCapabilities(id, cfg.binPath);
      }

      result[id] = {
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
      };
    }
    probeCache = result;
    lastProbedAt = now;
    return result;
  }

  function updateSettings(payload) {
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
        if (typeof patch.binPath === 'string' && patch.binPath.trim()) cur.binPath = patch.binPath.trim();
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
      backends: probeAll(true),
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
