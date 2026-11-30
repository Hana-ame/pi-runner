/**
 * @file src/adminUi.js
 * @description Standalone zero-dependency HTML Management Console (`/pi/admin-ui`)
 * for inspecting auto-detected Coding Agent CLIs, selecting per-agent access protocols,
 * saving runtime config, running quick tests, and monitoring active sessions.
 *
 * Security: Zero embedded secrets; Admin Key is read from `sessionStorage` or user input.
 */

export function renderAdminDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Agent Gateway 管理台 · pi-runner</title>
<style>
  :root {
    --bg: #0f172a; --card: #1e293b; --card-2: #0b1220; --border: #334155;
    --text: #f1f5f9; --muted: #94a3b8; --accent: #38bdf8; --accent-2: #0284c7;
    --ok: #22c55e; --warn: #f59e0b; --err: #ef4444;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f8fafc; --card: #ffffff; --card-2: #f1f5f9; --border: #cbd5e1;
      --text: #0f172a; --muted: #64748b; --accent: #0284c7; --accent-2: #0369a1;
      --ok: #16a34a; --warn: #d97706; --err: #dc2626;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg); color: var(--text); line-height: 1.5;
  }
  header {
    position: sticky; top: 0; z-index: 10; background: var(--card); border-bottom: 1px solid var(--border);
    padding: 12px 20px; display: flex; flex-wrap: wrap; align-items: center; gap: 12px; justify-content: space-between;
  }
  .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 16px; }
  .pill {
    font-size: 12px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border);
    background: var(--card-2); color: var(--muted); font-weight: 500;
  }
  .pill.ok { color: var(--ok); border-color: rgba(34,197,94,.4); background: rgba(34,197,94,.1); }
  .pill.err { color: var(--err); border-color: rgba(239,68,68,.4); background: rgba(239,68,68,.1); }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  input, select, textarea {
    background: var(--card-2); color: var(--text); border: 1px solid var(--border);
    border-radius: 8px; padding: 7px 10px; font-size: 13px; outline: none;
  }
  input:focus, select:focus, textarea:focus { border-color: var(--accent); }
  button {
    background: var(--accent); color: #fff; border: none; border-radius: 8px;
    padding: 7px 14px; font-size: 13px; font-weight: 600; cursor: pointer;
  }
  button:hover { background: var(--accent-2); }
  button.secondary { background: var(--card-2); color: var(--text); border: 1px solid var(--border); }
  button.secondary:hover { border-color: var(--accent); }
  button.danger { background: rgba(239,68,68,.15); color: var(--err); border: 1px solid rgba(239,68,68,.35); }
  main { max-width: 1280px; margin: 0 auto; padding: 20px; display: flex; flex-direction: column; gap: 20px; }
  .bar {
    background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px;
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
  }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(360px, 1fr)); gap: 16px; }
  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px;
    display: flex; flex-direction: column; gap: 10px;
  }
  .card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
  .card-title { font-weight: 700; font-size: 15px; }
  .card-sub { font-size: 12px; color: var(--muted); }
  .field { display: flex; flex-direction: column; gap: 4px; }
  .field label { font-size: 12px; color: var(--muted); }
  .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  .row > * { flex: 1; min-width: 120px; }
  .check-row { display: flex; align-items: center; gap: 14px; font-size: 13px; margin-top: 2px; }
  .check-row label { display: flex; align-items: center; gap: 6px; cursor: pointer; }
  .hint { font-size: 12px; color: var(--muted); background: var(--card-2); padding: 6px 9px; border-radius: 8px; }
  .proto-tags { display: flex; flex-wrap: wrap; gap: 6px; }
  .section-title { font-size: 15px; font-weight: 700; margin: 0 0 10px; }
  .panel { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 16px; }
  pre {
    background: var(--card-2); border: 1px solid var(--border); border-radius: 8px;
    padding: 12px; overflow: auto; max-height: 280px; font-size: 12px; white-space: pre-wrap; margin: 10px 0 0;
  }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-weight: 600; }
  .toast {
    position: fixed; bottom: 20px; right: 20px; background: var(--card); border: 1px solid var(--accent);
    color: var(--text); padding: 10px 16px; border-radius: 10px; font-size: 13px; box-shadow: 0 8px 24px rgba(0,0,0,.35);
    display: none; z-index: 50;
  }
  a.link { color: var(--accent); text-decoration: none; font-size: 12px; }
  a.link:hover { text-decoration: underline; }
</style>
</head>
<body>
<header>
  <div class="brand">
    <span>Agent Gateway 管理台</span>
    <span class="pill" id="svcVersion">v1.2.0</span>
    <span class="pill" id="installedCount">检测中…</span>
  </div>
  <div class="controls">
    <input type="password" id="adminKeyInput" placeholder="输入 PI_ADMIN_KEY" style="width:200px" />
    <button class="secondary" id="btnConnect">连接</button>
    <a class="link" href="/pi/overview" style="padding:6px 10px;border:1px solid var(--border);border-radius:8px;">总览 &amp; Timeline ↗</a>
    <button id="btnProbe">重新探知全部 Agent</button>
  </div>
</header>

<main>
  <div class="bar">
    <div class="row" style="flex:0 1 auto; align-items:center; gap:10px;">
      <span style="font-size:13px;font-weight:600;">默认 Agent 后端：</span>
      <select id="defaultBackendSelect" style="min-width:180px;"></select>
      <button id="btnSaveAll">保存全部配置</button><label style="display:flex;align-items:center;gap:6px;font-size:13px;cursor:pointer;margin-left:8px;"><input type="checkbox" id="chkInstalledOnly" /> 仅看已安装</label>
    </div>
    <div class="card-sub" id="statusLine">请先输入 PI_ADMIN_KEY 连接管理接口（仅存于浏览器 sessionStorage）。</div>
  </div>

  <div class="grid" id="backendsGrid"></div>

  <div class="panel">
    <h3 class="section-title">快速联调测试（可选任意 Agent + 接入协议）</h3>
    <div class="row" style="margin-bottom:10px;">
      <select id="testBackend"></select>
      <select id="testProtocol"></select>
      <input id="testRoom" value="admin-test" placeholder="room" />
      <input id="testNode" value="smoke-1" placeholder="nodeId" />
    </div>
    <div class="row">
      <input id="testPrompt" value="请用一句话回复你当前使用的 CLI 工具名称。" placeholder="输入测试提示词" style="flex:4" />
      <button id="btnRunTest" style="flex:0 0 auto;">发送测试</button>
    </div>
    <pre id="testOutput">等待发送测试…</pre>
  </div>

  <div class="panel">
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">
      <h3 class="section-title" style="margin:0;">活跃会话列表</h3>
      <button class="secondary" id="btnRefreshSessions">刷新会话</button>
    </div>
    <table>
      <thead>
        <tr><th>Room / Node</th><th>Agent</th><th>协议</th><th>状态</th><th>轮次</th><th>操作</th></tr>
      </thead>
      <tbody id="sessionsBody">
        <tr><td colspan="6" class="card-sub">暂无活跃会话</td></tr>
      </tbody>
    </table>
  </div>
</main>

<div class="toast" id="toast"></div>

<script>
(() => {
  const KEY_STORAGE = 'atlas-pi-admin-key';
  const LEGACY_KEY_STORAGE = 'pi_runner_admin_key';
  const $ = (id) => document.getElementById(id);
  let state = { defaultBackend: 'pi', backends: {} };

  function escHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function toast(msg, isErr = false) {
    const el = $('toast');
    el.textContent = msg;
    el.style.borderColor = isErr ? 'var(--err)' : 'var(--accent)';
    el.style.display = 'block';
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.style.display = 'none'; }, 3200);
  }

  function readStoredKey() {
    return (sessionStorage.getItem(KEY_STORAGE) || sessionStorage.getItem(LEGACY_KEY_STORAGE) || '').trim();
  }

  function saveStoredKey(k) {
    if (!k) return;
    sessionStorage.setItem(KEY_STORAGE, k);
  }

  function getKey() {
    return ($('adminKeyInput').value || readStoredKey() || '').trim();
  }

  async function api(path, opts = {}) {
    const key = getKey();
    const headers = { ...(opts.headers || {}) };
    if (key) headers['X-Pi-Admin-Key'] = key;
    if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, { ...opts, headers });
    const data = await res.json().catch(() => ({ ok: false, error: 'Non-JSON response' }));
    if (!res.ok) throw new Error(data.error || 'HTTP ' + res.status);
    return data;
  }

  function renderAll() {
    const ids = Object.keys(state.backends);
    const installedN = ids.filter((id) => state.backends[id].installed).length;
    $('installedCount').textContent = '已检测到 ' + installedN + ' / ' + ids.length + ' 个 Agent';
    $('installedCount').className = 'pill ' + (installedN > 0 ? 'ok' : 'err');

    // Default backend dropdown
    const defSel = $('defaultBackendSelect');
    defSel.innerHTML = ids.map((id) => {
      const b = state.backends[id];
      return '<option value="' + escHtml(id) + '"' + (state.defaultBackend === id ? ' selected' : '') + '>'
        + escHtml(b.label) + (b.installed ? ' ✓' : ' (未安装)') + '</option>';
    }).join('');

    // Test runner backend selector
    const tBack = $('testBackend');
    const prevTestBack = tBack.value || state.defaultBackend;
    tBack.innerHTML = ids.map((id) =>
      '<option value="' + escHtml(id) + '"' + (prevTestBack === id ? ' selected' : '') + '>' + escHtml(state.backends[id].label) + '</option>'
    ).join('');
    syncTestProtocols();

    // Cards grid
    const grid = $('backendsGrid');
    grid.innerHTML = '';
    const installedOnly = $("chkInstalledOnly")?.checked;
    for (const id of ids) {
      const b = state.backends[id];
      if (installedOnly && !b.installed) continue;
      const card = document.createElement('div');
      card.className = 'card';
      card.dataset.id = id;
      const protoOptions = (b.availableProtocols || []).map((p) => {
        const det = (b.detectedProtocols || []).includes(p.id);
        return '<option value="' + escHtml(p.id) + '"' + (b.protocol === p.id ? ' selected' : '') + '>'
          + escHtml(p.label) + (b.installed && det ? ' ✓' : '') + '</option>';
      }).join('');

      const tagsHtml = (b.availableProtocols || []).map((p) => {
        const active = b.protocol === p.id;
        return '<span class="pill ' + (active ? 'ok' : '') + '">' + escHtml(p.id) + (p.interactiveUi ? ' · 审批' : '') + '</span>';
      }).join('');

      card.innerHTML =
        '<div class="card-head">'
          + '<div><div class="card-title">' + escHtml(b.label) + '</div><div class="card-sub">' + escHtml(b.vendor) + ' · id: <code>' + escHtml(id) + '</code></div></div>'
          + '<span class="pill ' + (b.installed ? 'ok' : 'err') + '">' + (b.installed ? ('已安装 · ' + escHtml(b.version || 'OK')) : '未检测到') + '</span>'
        + '</div>'
        + '<div class="proto-tags">' + tagsHtml + '</div>'
        + '<div class="field"><label>接入协议 / 模式（可实时切换）</label><select data-field="protocol">' + protoOptions + '</select></div>'
        + '<div class="row">'
          + '<div class="field"><label>可执行文件路径</label><input data-field="binPath" value="' + escHtml(b.binPath || id) + '" /></div>'
          + '<div class="field"><label>默认模型（留空用 CLI 默认）</label><input data-field="model" value="' + escHtml(b.model || '') + '" placeholder="例如 gemini-3.8-flash-medium" /></div>'
        + '</div>'
        + '<div class="check-row">'
          + '<label><input type="checkbox" data-field="enabled"' + (b.enabled ? ' checked' : '') + ' /> 启用</label>'
          + '<label><input type="checkbox" data-field="autoApprove"' + (b.autoApprove ? ' checked' : '') + ' /> 自动放行权限</label>'
          + '<button class="secondary" data-save-one="' + escHtml(id) + '" style="margin-left:auto;padding:5px 10px;">保存此项</button>'
        + '</div>'
        + (!b.installed && b.installHint ? '<div class="hint">安装提示：' + escHtml(b.installHint) + '</div>' : '');

      grid.appendChild(card);
    }

    grid.querySelectorAll('[data-save-one]').forEach((btn) => {
      btn.addEventListener('click', () => saveOne(btn.getAttribute('data-save-one')));
    });
  }

  function syncTestProtocols() {
    const id = $('testBackend').value;
    const b = state.backends[id];
    const pSel = $('testProtocol');
    if (!b) { pSel.innerHTML = ''; return; }
    pSel.innerHTML = (b.availableProtocols || []).map((p) =>
      '<option value="' + escHtml(p.id) + '"' + (b.protocol === p.id ? ' selected' : '') + '>' + escHtml(p.label) + '</option>'
    ).join('');
  }

  function collectCardConfig(id) {
    const cards = document.querySelectorAll('.card');
    let card = null;
    for (const c of cards) {
      if (c.dataset.id === id) { card = c; break; }
    }
    if (!card) return null;
    return {
      protocol: card.querySelector('[data-field="protocol"]').value,
      binPath: card.querySelector('[data-field="binPath"]').value.trim(),
      model: card.querySelector('[data-field="model"]').value.trim(),
      enabled: card.querySelector('[data-field="enabled"]').checked,
      autoApprove: card.querySelector('[data-field="autoApprove"]').checked,
    };
  }

  async function loadBackends(forceProbe = false) {
    try {
      const data = forceProbe
        ? await api('/pi/admin/backends/probe', { method: 'POST', body: '{}' })
        : await api('/pi/admin/backends');
      if (data.version) $('svcVersion').textContent = 'v' + data.version;
      state.defaultBackend = data.defaultBackend;
      state.backends = data.backends || {};
      $('statusLine').textContent = '已连接 · 宿主机环境自动探知完成（' + new Date().toLocaleTimeString() + '）';
      renderAll();
      await loadSessions();
    } catch (err) {
      $('statusLine').textContent = '未连接：' + err.message;
      toast(err.message, true);
    }
  }

  async function saveOne(id) {
    try {
      const cfg = collectCardConfig(id);
      const data = await api('/pi/admin/backends', {
        method: 'PUT',
        body: JSON.stringify({ backends: { [id]: cfg } }),
      });
      state.defaultBackend = data.defaultBackend;
      state.backends = data.backends;
      renderAll();
      toast('已保存 ' + id + ' 配置并重新探知');
    } catch (err) {
      toast('保存失败：' + err.message, true);
    }
  }

  async function saveAll() {
    try {
      const backends = {};
      for (const id of Object.keys(state.backends)) {
        backends[id] = collectCardConfig(id);
      }
      const data = await api('/pi/admin/backends', {
        method: 'PUT',
        body: JSON.stringify({
          defaultBackend: $('defaultBackendSelect').value,
          backends,
        }),
      });
      state.defaultBackend = data.defaultBackend;
      state.backends = data.backends;
      renderAll();
      toast('已保存全部 Agent 网关配置');
    } catch (err) {
      toast('保存失败：' + err.message, true);
    }
  }

  async function loadSessions() {
    try {
      const data = await api('/pi/admin/sessions');
      const tbody = $('sessionsBody');
      const list = data.sessions || [];
      if (list.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" class="card-sub">暂无活跃会话</td></tr>';
        return;
      }
      tbody.innerHTML = list.map((s) =>
        '<tr>'
          + '<td><code>' + escHtml(s.room) + '/' + escHtml(s.nodeId) + '</code></td>'
          + '<td>' + escHtml(s.backend || 'pi') + '</td>'
          + '<td>' + escHtml(s.protocol || '-') + '</td>'
          + '<td><span class="pill ' + (s.status === 'idle' ? 'ok' : '') + '">' + escHtml(s.status) + '</span></td>'
          + '<td>' + escHtml(s.turnCount || 0) + '</td>'
          + '<td>'
            + '<a class="link" target="_blank" href="/pi/ui/' + encodeURIComponent(s.room) + '/' + encodeURIComponent(s.nodeId) + '">会话页 ↗</a> · '
            + '<a class="link" target="_blank" href="/pi/editor/' + encodeURIComponent(s.room) + '/' + encodeURIComponent(s.nodeId) + '">编辑器 ↗</a> · '
            + '<a class="link" target="_blank" href="/pi/terminal/' + encodeURIComponent(s.room) + '/' + encodeURIComponent(s.nodeId) + '">终端 ↗</a>'
          + '</td>'
        + '</tr>'
      ).join('');
    } catch {
      // ignore if unauthorized
    }
  }

  async function runQuickTest() {
    const backend = $('testBackend').value;
    const protocol = $('testProtocol').value;
    const room = $('testRoom').value.trim() || 'admin-test';
    const nodeId = $('testNode').value.trim() || 'smoke-1';
    const message = $('testPrompt').value.trim();
    if (!message) return toast('请输入测试提示词', true);

    $('testOutput').textContent = '正在向 ' + backend + ' (' + protocol + ') 发送测试…';
    try {
      const res = await api('/pi/admin/' + encodeURIComponent(room) + '/' + encodeURIComponent(nodeId) + '/prompt', {
        method: 'POST',
        body: JSON.stringify({ backend, protocol, message }),
      });
      $('testOutput').textContent = '已派发：' + JSON.stringify(res, null, 2) + '\\n\\n等待结果中…';
      await loadSessions();
      // Poll state briefly to display output
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 800));
        const st = await api('/pi/admin/' + encodeURIComponent(room) + '/' + encodeURIComponent(nodeId) + '/state');
        if (st.status === 'idle' || st.status === 'exited') {
          $('testOutput').textContent = JSON.stringify({
            backend: st.backend,
            protocol: st.protocol,
            status: st.status,
            turnCount: st.turnCount,
            outputText: st.outputText,
            modifiedFiles: st.modifiedFiles,
          }, null, 2);
          await loadSessions();
          return;
        }
      }
      $('testOutput').textContent += '\\n（任务仍在后台运行，可点击下方活跃会话的“会话页 ↗”查看实时流）';
    } catch (err) {
      $('testOutput').textContent = '测试失败：' + err.message;
      toast(err.message, true);
    }
  }

  const savedKey = readStoredKey();
  if (savedKey) $('adminKeyInput').value = savedKey;

  $('btnConnect').addEventListener('click', () => {
    const k = $('adminKeyInput').value.trim();
    if (k) saveStoredKey(k);
    loadBackends(false);
  });
  $('btnProbe').addEventListener('click', () => loadBackends(true));
  $('btnSaveAll').addEventListener('click', saveAll);
  $('chkInstalledOnly').addEventListener('change', renderAll);
  $('btnRefreshSessions').addEventListener('click', loadSessions);
  $('testBackend').addEventListener('change', syncTestProtocols);
  $('btnRunTest').addEventListener('click', runQuickTest);

  if (savedKey) loadBackends(false);
})();
</script>
</body>
</html>`;
}
