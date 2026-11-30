/**
 * @file src/terminalUi.js
 * @description Standalone zero-dependency Web Terminal Passthrough page (`/pi/terminal/:room/:nodeId`).
 * Connects via fetch() + `X-Pi-Admin-Key` header + ReadableStream SSE parser (`/pi/admin/:room/:nodeId/stream`)
 * and sends raw stdin keystrokes/lines via `POST /pi/admin/:room/:nodeId/terminal-input`.
 */

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderTerminalHtml({ room, nodeId }) {
  const safeRoom = escapeHtml(room);
  const safeNode = escapeHtml(nodeId);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Terminal 透传 · ${safeRoom}/${safeNode}</title>
<style>
  :root { --bg:#090d16; --panel:#111827; --border:#1f2937; --text:#e5e7eb; --muted:#9ca3af; --accent:#38bdf8; }
  * { box-sizing:border-box; }
  html, body { height:100%; margin:0; background:var(--bg); color:var(--text); font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; display:flex; flex-direction:column; }
  header { background:var(--panel); border-bottom:1px solid var(--border); padding:8px 14px; display:flex; flex-wrap:wrap; align-items:center; gap:8px; justify-content:space-between; }
  .row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
  input, select { background:#020617; color:var(--text); border:1px solid var(--border); border-radius:6px; padding:5px 8px; font-size:12px; font-family:inherit; }
  button { background:#1e293b; color:var(--text); border:1px solid var(--border); border-radius:6px; padding:5px 10px; font-size:12px; cursor:pointer; font-family:inherit; }
  button.primary { background:#0284c7; border-color:#0284c7; color:#fff; }
  button:hover { border-color:var(--accent); }
  #screen { flex:1; margin:0; padding:14px; overflow:auto; white-space:pre-wrap; word-break:break-word; font-size:13px; line-height:1.45; }
  footer { background:var(--panel); border-top:1px solid var(--border); padding:8px 14px; display:flex; gap:8px; align-items:center; }
  #cmdInput { flex:1; padding:7px 10px; font-size:13px; }
  .badge { font-size:11px; color:var(--muted); padding:2px 7px; border:1px solid var(--border); border-radius:999px; }
</style>
</head>
<body>
<header>
  <div class="row">
    <strong>Terminal 透传</strong>
    <span class="badge">${safeRoom} / ${safeNode}</span>
    <span class="badge" id="connBadge">未连接</span>
  </div>
  <div class="row">
    <select id="backendSel">
      <option value="pi">pi</option><option value="claude">claude</option><option value="codex">codex</option>
      <option value="agy">agy</option><option value="codebuddy">codebuddy</option><option value="qoder">qoder</option>
      <option value="zcode">zcode</option><option value="dsh">dsh</option><option value="muse">muse</option>
      <option value="opencode">opencode</option><option value="cursor">cursor</option><option value="kiro">kiro</option>
    </select>
    <input type="password" id="keyInput" placeholder="PI_ADMIN_KEY" style="width:160px;" />
    <button class="primary" id="btnConnect">连接终端</button>
    <button id="btnCtrlC">Ctrl+C</button>
    <button id="btnYes">y + Enter</button>
    <button id="btnClear">清屏</button>
  </div>
</header>
<pre id="screen">输入 PI_ADMIN_KEY 并点击「连接终端」，即可透传交互式 CLI 的原始 stdin/stdout…</pre>
<footer>
  <input id="cmdInput" placeholder="输入命令或对话内容，按 Enter 直接写入终端 stdin…" />
  <button class="primary" id="btnSend">发送</button>
</footer>
<script>
(() => {
  const ROOM = ${JSON.stringify(room)};
  const NODE = ${JSON.stringify(nodeId)};
  const KEY_STORAGE = 'atlas-pi-admin-key';
  const LEGACY_KEY_STORAGE = 'pi_runner_admin_key';
  const $ = (id) => document.getElementById(id);
  const ANSI_RE = /\\x1B(?:[@-Z\\\\-_]|\\[[0-?]*[ -/]*[@-~]|\\][^\\x07]*\\x07)/g;
  let abortCtrl = null;

  function readStoredKey() {
    return (sessionStorage.getItem(KEY_STORAGE) || sessionStorage.getItem(LEGACY_KEY_STORAGE) || '').trim();
  }
  function getKey() { return ($('keyInput').value || readStoredKey() || '').trim(); }
  function append(text) {
    const el = $('screen');
    el.textContent += text.replace(ANSI_RE, '');
    el.scrollTop = el.scrollHeight;
  }

  async function sendRaw(data) {
    const key = getKey();
    if (!key) return;
    await fetch('/pi/admin/' + encodeURIComponent(ROOM) + '/' + encodeURIComponent(NODE) + '/terminal-input', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': key },
      body: JSON.stringify({ backend: $('backendSel').value, data }),
    });
  }

  function handleSseBlock(block) {
    let eventName = 'message';
    const dataLines = [];
    for (const line of block.split(/\\r?\\n/)) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\\n');
    if (eventName === 'pi_event') {
      try {
        const d = JSON.parse(rawData);
        if (d.type === 'terminal_data' && typeof d.data === 'string') {
          append(d.data);
        } else if (d.type === 'runner_error') {
          append('\\n[ERROR] ' + (d.error || '') + '\\n');
        }
      } catch {}
    } else if (eventName === 'session_exit') {
      append('\\n[进程已退出: ' + rawData + ']\\n');
      $('connBadge').textContent = '已退出';
    }
  }

  async function connect() {
    const key = getKey();
    if (!key) return;
    sessionStorage.setItem(KEY_STORAGE, key);
    if (abortCtrl) abortCtrl.abort();
    abortCtrl = new AbortController();
    const signal = abortCtrl.signal;

    $('screen').textContent = '';
    $('connBadge').textContent = '连接中…';
    const backend = $('backendSel').value;
    const url = '/pi/admin/' + encodeURIComponent(ROOM) + '/' + encodeURIComponent(NODE)
      + '/stream?backend=' + encodeURIComponent(backend)
      + '&protocol=terminal';
    try {
      const resp = await fetch(url, {
        method: 'GET',
        headers: { 'X-Pi-Admin-Key': key, Accept: 'text/event-stream' },
        signal,
      });
      if (!resp.ok || !resp.body) {
        $('connBadge').textContent = '连接失败 (' + resp.status + ')';
        append('\\n[ERROR] HTTP ' + resp.status + '\\n');
        return;
      }
      $('connBadge').textContent = '已连接 (' + backend + ' · terminal)';
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const parts = buf.split(/\\r?\\n\\r?\\n/);
        buf = parts.pop() || '';
        for (const part of parts) {
          if (part.trim()) handleSseBlock(part);
        }
      }
      if (!signal.aborted) $('connBadge').textContent = '连接已关闭';
    } catch (err) {
      if (!signal.aborted) {
        $('connBadge').textContent = '连接中断';
        append('\\n[ERROR] ' + (err && err.message ? err.message : String(err)) + '\\n');
      }
    }
  }

  const saved = readStoredKey();
  if (saved) $('keyInput').value = saved;

  $('btnConnect').addEventListener('click', () => { void connect(); });
  $('btnCtrlC').addEventListener('click', () => sendRaw('\\x03'));
  $('btnYes').addEventListener('click', () => sendRaw('y\\n'));
  $('btnClear').addEventListener('click', () => { $('screen').textContent = ''; });
  $('btnSend').addEventListener('click', () => {
    const v = $('cmdInput').value;
    $('cmdInput').value = '';
    sendRaw(v + '\\n');
  });
  $('cmdInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); $('btnSend').click(); }
  });
})();
</script>
</body>
</html>`;
}
