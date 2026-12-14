/**
 * @file src/remoteRunnerBridge.js
 * @description HTTP + SSE bridge connecting a local pi-runner session to a remote pi-runner instance.
 * Zero external dependencies (uses Node 18+ built-in fetch).
 */

export const MAX_REMOTE_HOPS = 3;

export function parseHopCount(req) {
  const raw = req?.headers?.['x-pi-runner-hop'];
  const n = Number.parseInt(String(Array.isArray(raw) ? raw[0] : raw ?? '0'), 10);
  if (!Number.isFinite(n) || n < 0) return 0;
  return n;
}

export function normalizeRemoteUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function resolveRemotePeer(config, peerId = '') {
  const peers = config?.remotePeers && typeof config.remotePeers === 'object' ? config.remotePeers : {};
  const id = String(peerId || '').trim();
  if (id && peers[id]) {
    return {
      peerId: id,
      url: normalizeRemoteUrl(peers[id].url),
      adminKey: String(peers[id].adminKey || ''),
      targetBackend: String(peers[id].targetBackend || '').trim().toLowerCase(),
      targetProtocol: String(peers[id].targetProtocol || '').trim().toLowerCase(),
    };
  }
  const fallbackUrl = normalizeRemoteUrl(config?.remoteRunnerUrl || '');
  if (fallbackUrl) {
    return {
      peerId: id || 'default',
      url: fallbackUrl,
      adminKey: String(config?.remoteRunnerAdminKey || ''),
      targetBackend: String(config?.remoteRunnerTargetBackend || '').trim().toLowerCase(),
      targetProtocol: String(config?.remoteRunnerTargetProtocol || '').trim().toLowerCase(),
    };
  }
  const firstKey = Object.keys(peers)[0];
  if (firstKey && peers[firstKey]) {
    return {
      peerId: firstKey,
      url: normalizeRemoteUrl(peers[firstKey].url),
      adminKey: String(peers[firstKey].adminKey || ''),
      targetBackend: String(peers[firstKey].targetBackend || '').trim().toLowerCase(),
      targetProtocol: String(peers[firstKey].targetProtocol || '').trim().toLowerCase(),
    };
  }
  return { peerId: id || 'default', url: '', adminKey: '', targetBackend: '', targetProtocol: '' };
}

function encodeRoomPath(room) {
  return String(room || '')
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export async function probeRemoteRunner(remoteUrl, { fetcher = fetch, timeoutMs = 2500 } = {}) {
  const base = normalizeRemoteUrl(remoteUrl);
  if (!base) {
    return {
      installed: false,
      version: null,
      path: '',
      detectedProtocols: [],
      installHint: '请配置 REMOTE_RUNNER_URL（例如 http://127.0.0.1:4001）与 REMOTE_RUNNER_ADMIN_KEY',
    };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetcher(`${base}/pi/health`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: ctrl.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        installed: false,
        version: null,
        path: base,
        detectedProtocols: [],
        installHint: `远端 pi-runner 健康检查失败（HTTP ${res.status}）`,
      };
    }
    return {
      installed: true,
      version: data.version ? `pi-runner ${data.version} (${base})` : `pi-runner (${base})`,
      path: base,
      detectedProtocols: ['remote-http', 'oneshot-http'],
      installHint: '',
    };
  } catch (err) {
    return {
      installed: false,
      version: null,
      path: base,
      detectedProtocols: [],
      installHint: `无法连接远端 pi-runner (${base}): ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runRemoteRunnerOnce({
  remoteUrl,
  remoteAdminKey = '',
  message,
  remoteBackend = '',
  remoteProtocol = '',
  model = '',
  effort = '',
  agent = '',
  mode = '',
  permissionMode = '',
  dangerouslySkipPermissions = false,
  sandbox = false,
  printTimeout = '',
  maxTurns = 0,
  room = '',
  nodeId = '',
  workdir = '',
  newSession = false,
  conversationId = '',
  hopCount = 0,
  timeoutMs = 120_000,
  fetcher = fetch,
}) {
  const base = normalizeRemoteUrl(remoteUrl);
  if (!base) {
    return { ok: false, status: 'error', error: 'Missing or invalid REMOTE_RUNNER_URL', response: '' };
  }
  if (hopCount >= MAX_REMOTE_HOPS) {
    return { ok: false, status: 'error', error: `Remote hop limit exceeded (${hopCount})`, response: '' };
  }

  const payload = { message };
  if (remoteBackend) payload.backend = remoteBackend;
  if (remoteProtocol) payload.protocol = remoteProtocol;
  if (model) payload.model = model;
  if (effort) payload.effort = effort;
  if (agent) payload.agent = agent;
  if (mode) payload.mode = mode;
  if (permissionMode) payload.permissionMode = permissionMode;
  if (dangerouslySkipPermissions) payload.dangerouslySkipPermissions = true;
  if (sandbox) payload.sandbox = true;
  if (printTimeout) payload.printTimeout = printTimeout;
  if (maxTurns > 0) payload.maxTurns = maxTurns;
  if (room) payload.room = room;
  if (nodeId) payload.nodeId = nodeId;
  if (workdir) payload.workdir = workdir;
  if (newSession) payload.newSession = true;
  if (conversationId) payload.conversationId = conversationId;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  try {
    let parsedBase;
    try {
      parsedBase = new URL(base);
    } catch {
      return { ok: false, status: 'error', response: '', error: 'Invalid remote runner URL' };
    }
    if ((parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') || parsedBase.username || parsedBase.password) {
      return { ok: false, status: 'error', response: '', error: 'Remote runner URL must be http(s) without embedded credentials' };
    }
    const allowlistRaw = String(process.env.PI_REMOTE_RUNNER_ALLOWLIST || '').trim();
    if (allowlistRaw) {
      const allowedHosts = allowlistRaw.split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
      const targetHost = parsedBase.hostname.toLowerCase();
      if (!allowedHosts.includes(targetHost) && !allowedHosts.includes(parsedBase.host.toLowerCase())) {
        return { ok: false, status: 'error', response: '', error: `Remote runner host '${parsedBase.host}' is not in PI_REMOTE_RUNNER_ALLOWLIST` };
      }
    }
    const headers = {
      'Content-Type': 'application/json',
      'X-Pi-Runner-Hop': String(hopCount + 1),
    };
    if (remoteAdminKey) headers.Authorization = `Bearer ${remoteAdminKey}`;
    const res = await fetcher(`${base}/pi/admin/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: ctrl.signal,
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      return { ok: false, status: 'error', response: '', error: `Remote runner rejected redirect (${res.status})` };
    }
    const data = await res.json().catch(() => ({}));
    return {
      ok: Boolean(res.ok && data.ok !== false),
      status: data.status || (res.ok ? 'ok' : 'error'),
      response: data.response || '',
      conversationId: data.conversationId || '',
      error: data.error || (res.ok ? '' : `Remote HTTP ${res.status}`),
      durationSeconds: data.durationSeconds || 0,
      numTurns: data.numTurns || 1,
      usage: data.usage || null,
      structuredOutput: data.structuredOutput ?? null,
      remoteBackend: data.backend || remoteBackend || null,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'error',
      response: '',
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function proxyRemoteWorkspaceRequest({
  remoteUrl,
  remoteAdminKey = '',
  room,
  nodeId,
  method,
  action,
  search = '',
  body = null,
  hopCount = 0,
  timeoutMs = 30_000,
  fetcher = fetch,
}) {
  const base = normalizeRemoteUrl(remoteUrl);
  if (!base) {
    return { status: 502, data: { ok: false, error: 'Missing or invalid remote pi-runner URL' } };
  }
  if (hopCount >= MAX_REMOTE_HOPS) {
    return { status: 508, data: { ok: false, error: `Loop detected: X-Pi-Runner-Hop (${hopCount}) reached limit (${MAX_REMOTE_HOPS})` } };
  }
  const url = `${base}/pi/admin/${encodeRoomPath(room)}/${encodeURIComponent(nodeId)}/${action}${search || ''}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  try {
    const headers = {
      'X-Pi-Runner-Hop': String(hopCount + 1),
    };
    if (remoteAdminKey) headers.Authorization = `Bearer ${remoteAdminKey}`;
    const init = { method, headers, redirect: 'manual', signal: ctrl.signal };
    if (body !== null && body !== undefined && method !== 'GET' && method !== 'DELETE') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetcher(url, init);
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel?.().catch(() => {});
      return { status: 502, data: { ok: false, error: `Remote workspace proxy rejected redirect (${res.status})` } };
    }
    const data = await res.json().catch(() => ({ ok: res.ok }));
    return { status: res.status, data };
  } catch (err) {
    return {
      status: 502,
      data: { ok: false, error: `Remote workspace proxy error: ${err instanceof Error ? err.message : String(err)}` },
    };
  } finally {
    clearTimeout(timer);
  }
}

export class RemoteRunnerProcess {
  constructor({
    remoteUrl,
    remoteAdminKey = '',
    remotePeerId = 'default',
    room,
    nodeId,
    remoteBackend = '',
    remoteProtocol = '',
    provider = '',
    model = '',
    effort = '',
    agent = '',
    permissionMode = '',
    autoApprove = false,
    hopCount = 0,
    timeoutMs = 30_000,
    fetcher = fetch,
    onEvent = () => {},
    onExit = () => {},
  }) {
    this.backend = 'remote-runner';
    this.protocol = 'remote-http';
    this.remoteUrl = normalizeRemoteUrl(remoteUrl);
    this.remoteAdminKey = String(remoteAdminKey || '');
    this.remotePeerId = String(remotePeerId || 'default');
    this.room = room;
    this.nodeId = nodeId;
    this.remoteBackend = String(remoteBackend || '').trim().toLowerCase();
    this.remoteProtocol = String(remoteProtocol || '').trim().toLowerCase();
    this.provider = String(provider || '').trim();
    this.model = String(model || '').trim();
    this.effort = String(effort || '').trim();
    this.agent = String(agent || '').trim();
    this.permissionMode = String(permissionMode || '').trim();
    this.autoApprove = Boolean(autoApprove);
    this.hopCount = hopCount;
    this.timeoutMs = timeoutMs;
    this.fetcher = fetcher;
    this.onEvent = onEvent;
    this.onExit = onExit;
    this.isolated = 'remote';
    this.closed = false;
    this.startedAt = Date.now();
    this.lastActivityAt = this.startedAt;
    this._sseAbort = null;
    this._lastEventId = '';
    this._reconnectTimer = null;
  }

  _baseSessionUrl() {
    return `${this.remoteUrl}/pi/admin/${encodeRoomPath(this.room)}/${encodeURIComponent(this.nodeId)}`;
  }

  _headers(extra = {}) {
    const h = {
      'X-Pi-Runner-Hop': String(this.hopCount + 1),
      ...extra,
    };
    if (this.remoteAdminKey) {
      h.Authorization = `Bearer ${this.remoteAdminKey}`;
    }
    return h;
  }

  start() {
    if (!this.remoteUrl) {
      this.closed = true;
      this.onExit({ code: 1, signal: null, error: 'Missing or invalid REMOTE_RUNNER_URL' });
      return;
    }
    this.closed = false;
    void this._pumpSse();
  }

  updateTarget({ remoteBackend, remoteProtocol, model, effort, permissionMode, autoApprove } = {}) {
    if (remoteBackend !== undefined) this.remoteBackend = String(remoteBackend || '').trim().toLowerCase();
    if (remoteProtocol !== undefined) this.remoteProtocol = String(remoteProtocol || '').trim().toLowerCase();
    if (model !== undefined) this.model = String(model || '').trim();
    if (effort !== undefined) this.effort = String(effort || '').trim();
    if (permissionMode !== undefined) this.permissionMode = String(permissionMode || '').trim();
    if (typeof autoApprove === 'boolean') this.autoApprove = autoApprove;
  }

  async _pumpSse() {
    while (!this.closed) {
      const ctrl = new AbortController();
      this._sseAbort = ctrl;
      try {
        const qs = new URLSearchParams();
        if (this.remoteBackend) qs.set('backend', this.remoteBackend);
        if (this.remoteProtocol) qs.set('protocol', this.remoteProtocol);
        const queryStr = qs.toString() ? `?${qs.toString()}` : '';
        const headers = this._headers({ Accept: 'text/event-stream' });
        if (this._lastEventId) headers['Last-Event-ID'] = this._lastEventId;

        const res = await this.fetcher(`${this._baseSessionUrl()}/stream${queryStr}`, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: ctrl.signal,
        });
        if (res.status >= 300 && res.status < 400) {
          await res.body?.cancel?.().catch(() => {});
          throw new Error(`Remote SSE rejected redirect (${res.status})`);
        }
        if (!res.ok || !res.body) {
          throw new Error(`Remote SSE HTTP ${res.status}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let evName = 'message';
        let dataLines = [];

        while (!this.closed) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, idx).replace(/\r$/, '');
            buf = buf.slice(idx + 1);
            if (!line) {
              if (evName === 'pi_event' && dataLines.length > 0) {
                try {
                  const parsed = JSON.parse(dataLines.join('\n'));
                  this.lastActivityAt = Date.now();
                  this.onEvent(parsed);
                } catch {
                  // ignore malformed event JSON
                }
              }
              evName = 'message';
              dataLines = [];
            } else if (line.startsWith('id:')) {
              this._lastEventId = line.slice(3).trim();
            } else if (line.startsWith('event:')) {
              evName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
        }
      } catch {
        if (this.closed) break;
        await new Promise((resolve) => {
          this._reconnectTimer = setTimeout(resolve, 1000);
          this._reconnectTimer.unref?.();
        });
      }
    }
  }

  async _request(method, suffix, body = null, timeoutMs = this.timeoutMs) {
    if (!this.remoteUrl) throw new Error('Missing or invalid REMOTE_RUNNER_URL');
    if (this.hopCount >= MAX_REMOTE_HOPS) {
      throw new Error(`Remote hop limit exceeded (${this.hopCount})`);
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const headers = this._headers(body !== null ? { 'Content-Type': 'application/json' } : {});
      const init = { method, headers, redirect: 'manual', signal: ctrl.signal };
      if (body !== null && method !== 'GET') {
        init.body = JSON.stringify(body);
      }
      const res = await this.fetcher(`${this._baseSessionUrl()}${suffix}`, init);
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel?.().catch(() => {});
        throw new Error(`Remote pi-runner rejected redirect (${res.status})`);
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `Remote pi-runner HTTP ${res.status}`);
      }
      this.lastActivityAt = Date.now();
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async sendCommand(commandObj, timeoutMs = this.timeoutMs) {
    if (this.closed) {
      throw new Error('remote-runner session is closed');
    }
    this.lastActivityAt = Date.now();
    const type = String(commandObj?.type || '');

    if (type === 'get_state') {
      const remoteResp = await this._request('GET', '/state', null, timeoutMs).catch((err) => ({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }));
      return {
        type: 'response',
        command: 'get_state',
        success: Boolean(remoteResp?.ok !== false),
        data: {
          backend: 'remote-runner',
          protocol: 'remote-http',
          remotePeerId: this.remotePeerId,
          remoteUrl: this.remoteUrl,
          remoteBackend: remoteResp?.backend || this.remoteBackend || null,
          remoteProtocol: remoteResp?.protocol || this.remoteProtocol || null,
          remoteActive: Boolean(remoteResp?.active),
          remoteState: remoteResp?.state || null,
        },
      };
    }

    if (type === 'prompt') {
      const payload = { message: String(commandObj.message ?? '') };
      if (this.remoteBackend) payload.backend = this.remoteBackend;
      if (this.remoteProtocol) payload.protocol = this.remoteProtocol;
      if (this.provider) payload.provider = this.provider;
      if (this.model) payload.model = this.model;
      if (this.effort) payload.effort = this.effort;
      if (this.agent) payload.agent = this.agent;
      if (this.permissionMode) {
        payload.permissionMode = this.permissionMode;
        payload.agyMode = this.permissionMode;
      }
      if (this.autoApprove) payload.dangerouslySkipPermissions = true;
      const remoteResp = await this._request('POST', '/prompt', payload, timeoutMs);
      return {
        type: 'response',
        command: 'prompt',
        success: true,
        data: {
          remoteBackend: remoteResp.backend || this.remoteBackend || null,
          remoteProtocol: remoteResp.protocol || this.remoteProtocol || null,
          remoteResponse: remoteResp.response || null,
        },
      };
    }

    if (type === 'steer') {
      const remoteResp = await this._request('POST', '/steer', { message: commandObj.message }, timeoutMs);
      return { type: 'response', command: 'steer', success: true, data: remoteResp };
    }
    if (type === 'follow_up') {
      const remoteResp = await this._request('POST', '/follow-up', { message: commandObj.message }, timeoutMs);
      return { type: 'response', command: 'follow_up', success: true, data: remoteResp };
    }
    if (type === 'abort') {
      const remoteResp = await this._request('POST', '/abort', {}, timeoutMs);
      return { type: 'response', command: 'abort', success: true, data: remoteResp };
    }
    if (type === 'get_messages') {
      const remoteResp = await this._request('GET', '/messages', null, timeoutMs);
      return { type: 'response', command: 'get_messages', success: true, data: { messages: remoteResp.messages || [] } };
    }
    if (type === 'get_session_stats') {
      const remoteResp = await this._request('GET', '/stats', null, timeoutMs);
      return { type: 'response', command: 'get_session_stats', success: true, data: remoteResp.stats || remoteResp };
    }
    if (type === 'get_session_tree') {
      const remoteResp = await this._request('GET', '/tree', null, timeoutMs);
      return { type: 'response', command: 'get_session_tree', success: true, data: remoteResp.tree || remoteResp };
    }
    if (type === 'get_available_models') {
      const remoteResp = await this._request('GET', '/models', null, timeoutMs);
      return { type: 'response', command: 'get_available_models', success: true, data: remoteResp.models || remoteResp };
    }
    if (type === 'set_model') {
      const nextModel = String(commandObj.modelId || commandObj.model || '').trim();
      if (nextModel) this.model = nextModel;
      const remoteResp = await this._request('POST', '/model', {
        provider: commandObj.provider || this.provider || undefined,
        model: nextModel,
      }, timeoutMs);
      return { type: 'response', command: 'set_model', success: true, data: remoteResp };
    }
    if (type === 'set_thinking_level') {
      const level = String(commandObj.level || '').trim();
      if (level) this.effort = level;
      const remoteResp = await this._request('POST', '/model', { thinkingLevel: level }, timeoutMs);
      return { type: 'response', command: 'set_thinking_level', success: true, data: remoteResp };
    }
    if (type === 'new_session') {
      const remoteResp = await this._request('POST', '/reset', { clearHistory: true }, timeoutMs);
      return { type: 'response', command: 'new_session', success: true, data: remoteResp };
    }
    if (type === 'compact') {
      const remoteResp = await this._request('POST', '/compact', commandObj.customInstructions ? { customInstructions: commandObj.customInstructions } : {}, timeoutMs);
      return { type: 'response', command: 'compact', success: true, data: remoteResp };
    }
    if (type === 'fork') {
      const remoteResp = await this._request('POST', '/fork', { entryId: commandObj.entryId }, timeoutMs);
      return { type: 'response', command: 'fork', success: true, data: remoteResp };
    }
    if (type === 'set_session_name') {
      const remoteResp = await this._request('POST', '/rename', { name: commandObj.name }, timeoutMs);
      return { type: 'response', command: 'set_session_name', success: true, data: remoteResp };
    }
    if (type === 'export_html') {
      const remoteResp = await this._request('POST', '/export', {}, timeoutMs);
      return { type: 'response', command: 'export_html', success: true, data: remoteResp };
    }

    throw new Error(`Unsupported remote-runner command: ${type}`);
  }

  sendUiResponse(payload) {
    if (this.closed) return;
    void this._request('POST', '/ui-response', payload, 15_000).catch(() => {});
  }

  async shutdown() {
    if (this.closed) return;
    this.closed = true;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    try {
      this._sseAbort?.abort();
    } catch {
      // ignore
    }
    this.onExit({ code: 0, signal: null });
  }
}
