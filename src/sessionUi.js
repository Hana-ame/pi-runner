/**
 * @file src/sessionUi.js
 * @description Self-contained single-session Harness HTML page (v0.4.0) served by pi-runner at
 * `GET /pi/ui/:room/:nodeId` (and alias `GET /pi/session/:room/:nodeId`).
 *
 * Includes features inspired by agegr/pi-web & jmfederico/pi-web:
 * - Zero-dependency Markdown & fenced code block rendering with copy button
 * - Right sidebar 3-tab inspector: Controls / Workspace Files + Preview / Git Status, Worktrees & Diff
 * - `#` cross-session context reference picker
 * - Automatic SSE reconnect with `?afterSeq=` resume (zero dropped deltas)
 * - Full single-session Pi RPC controls (prompt/steer/follow-up/abort/compact/fork/rename/export/model/stats/tree/reset/MCP)
 */

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderSingleSessionHtml({ room, nodeId }) {
  const safeRoom = escapeHtml(room);
  const safeNode = escapeHtml(nodeId);
  const bootstrapJson = JSON.stringify({ room, nodeId }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Pi Session · ${safeRoom} / ${safeNode}</title>
  <script>
    (function () {
      try {
        var pref = localStorage.getItem('atlas-hybrid-canvas:theme') || 'system';
        var sysDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        var dark = pref === 'dark' || (pref !== 'light' && sysDark);
        document.documentElement.dataset.theme = dark ? 'dark' : 'light';
      } catch (_) {}
    })();
  </script>
  <style>
    :root {
      --bg: #f8fafc; --panel: #ffffff; --panel-alt: #f1f5f9; --border: #cbd5e1;
      --text: #0f172a; --muted: #64748b; --accent: #2563eb; --accent-hover: #1d4ed8;
      --danger: #dc2626; --ok: #059669; --warn-bg: #fffbeb; --warn-border: #f59e0b; --warn-text: #92400e;
      --user-bg: #eff6ff; --user-border: #bfdbfe; --code-bg: #0f172a; --code-text: #e2e8f0;
    }
    [data-theme="dark"] {
      --bg: #0b1120; --panel: #0f172a; --panel-alt: #1e293b; --border: #334155;
      --text: #f1f5f9; --muted: #94a3b8; --accent: #3b82f6; --accent-hover: #60a5fa;
      --danger: #ef4444; --ok: #10b981; --warn-bg: rgba(120, 53, 15, 0.35); --warn-border: #d97706; --warn-text: #fde68a;
      --user-bg: rgba(30, 58, 138, 0.35); --user-border: #1d4ed8; --code-bg: #020617; --code-text: #e2e8f0;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; }
    body { display: flex; flex-direction: column; overflow: hidden; }
    header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 9px 14px; background: var(--panel); border-bottom: 1px solid var(--border); }
    .brand { display: flex; align-items: center; gap: 8px; font-weight: 700; }
    .pill { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); background: var(--panel-alt); font-size: 11px; font-family: ui-monospace, monospace; }
    .pill.ok { border-color: var(--ok); color: var(--ok); }
    .pill.running { border-color: var(--accent); color: var(--accent); }
    .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    button, select, input, textarea { font: inherit; color: var(--text); background: var(--panel); border: 1px solid var(--border); border-radius: 6px; }
    button { padding: 4px 9px; cursor: pointer; font-size: 12px; font-weight: 500; }
    button:hover { background: var(--panel-alt); }
    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    button.primary:hover { background: var(--accent-hover); }
    button.danger { border-color: var(--danger); color: var(--danger); }
    a.link-btn { text-decoration: none; color: var(--text); padding: 4px 9px; border: 1px solid var(--border); border-radius: 6px; font-size: 12px; background: var(--panel); }
    .banner { display: none; align-items: center; justify-content: space-between; gap: 10px; padding: 7px 14px; background: var(--warn-bg); border-bottom: 1px solid var(--warn-border); color: var(--warn-text); font-size: 12px; }
    .banner.show { display: flex; }
    main { flex: 1; display: grid; grid-template-columns: 1fr 370px; min-height: 0; }
    @media (max-width: 980px) { main { grid-template-columns: 1fr; } aside { display: none; } aside.mobile-open { display: flex; position: fixed; inset: 46px 0 0 0; z-index: 20; } }
    .chat-col { display: flex; flex-direction: column; min-height: 0; }
    .timeline { flex: 1; overflow-y: auto; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
    .msg { border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; background: var(--panel); max-width: 940px; width: 100%; }
    .msg.user { background: var(--user-bg); border-color: var(--user-border); align-self: flex-end; }
    .msg.system { border-style: dashed; background: var(--panel-alt); font-size: 12px; color: var(--muted); }
    .msg-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; font-size: 11px; color: var(--muted); font-family: ui-monospace, monospace; }
    .msg-body { word-break: break-word; font-size: 13px; line-height: 1.6; }
    .msg-body pre.code-block { position: relative; background: var(--code-bg); color: var(--code-text); padding: 10px 12px; border-radius: 8px; overflow-x: auto; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; margin: 8px 0; }
    .msg-body code.inline-code { background: var(--panel-alt); border: 1px solid var(--border); padding: 1px 4px; border-radius: 4px; font-family: ui-monospace, monospace; font-size: 12px; }
    .copy-code-btn { position: absolute; top: 6px; right: 6px; font-size: 10px; padding: 2px 6px; background: rgba(30,41,59,0.85); color: #e2e8f0; border: 1px solid #475569; }
    details.trace { margin-bottom: 8px; border: 1px solid var(--border); border-radius: 6px; padding: 6px 8px; background: var(--panel-alt); font-size: 11px; }
    details.trace summary { cursor: pointer; font-weight: 600; color: var(--muted); }
    details.trace pre { margin: 6px 0 0; white-space: pre-wrap; word-break: break-word; max-height: 180px; overflow: auto; }
    .tool-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
    .tool-chip { padding: 2px 7px; border-radius: 5px; font-size: 11px; font-family: ui-monospace, monospace; background: var(--panel-alt); border: 1px solid var(--border); }
    .approval-box { margin: 0 14px 8px; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--warn-border); background: var(--warn-bg); color: var(--warn-text); display: none; flex-direction: column; gap: 8px; }
    .approval-box.show { display: flex; }
    .composer { border-top: 1px solid var(--border); background: var(--panel); padding: 10px 14px; display: flex; flex-direction: column; gap: 8px; }
    .composer-row { display: flex; gap: 8px; align-items: flex-end; }
    .composer textarea { flex: 1; min-height: 54px; max-height: 180px; resize: vertical; padding: 8px 10px; }
    aside { border-left: 1px solid var(--border); background: var(--panel); display: flex; flex-direction: column; min-height: 0; }
    .side-tabs { display: grid; grid-template-columns: repeat(3, 1fr); border-bottom: 1px solid var(--border); }
    .side-tabs button { border: none; border-radius: 0; padding: 8px; background: var(--panel-alt); border-bottom: 2px solid transparent; }
    .side-tabs button.active { background: var(--panel); border-bottom-color: var(--accent); font-weight: 700; color: var(--accent); }
    .side-pane { flex: 1; overflow-y: auto; padding: 12px; display: none; flex-direction: column; gap: 10px; }
    .side-pane.active { display: flex; }
    .section { border: 1px solid var(--border); border-radius: 8px; padding: 10px; background: var(--panel-alt); display: flex; flex-direction: column; gap: 7px; }
    .section h3 { margin: 0; font-size: 12px; font-weight: 700; display: flex; align-items: center; justify-content: space-between; }
    .field { display: flex; flex-direction: column; gap: 3px; }
    .field label { font-size: 11px; color: var(--muted); font-weight: 600; }
    .field input, .field select { padding: 5px 8px; font-size: 12px; width: 100%; }
    .row { display: flex; gap: 6px; flex-wrap: wrap; }
    .row > * { flex: 1; min-width: 72px; }
    .list-box { max-height: 220px; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; font-family: ui-monospace, monospace; font-size: 11px; }
    .list-item { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 5px 7px; border: 1px solid var(--border); border-radius: 5px; background: var(--panel); cursor: pointer; }
    .list-item:hover { border-color: var(--accent); }
    .code-view { font-family: ui-monospace, monospace; font-size: 11px; white-space: pre-wrap; word-break: break-word; background: var(--code-bg); color: var(--code-text); border-radius: 6px; padding: 8px; max-height: 300px; overflow: auto; }
    .diff-add { color: #4ade80; }
    .diff-del { color: #f87171; }
    .diff-hunk { color: #60a5fa; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span>Pi Harness · 单会话</span>
      <span class="pill" id="roomNodePill">${safeRoom} / ${safeNode}</span>
      <span class="pill" id="statusPill">idle</span>
      <span class="pill" id="mcpPill">MCP: 未注入</span>
    </div>
    <div class="toolbar">
      <a class="link-btn" href="/pi/overview">← 总览时间轴</a>
      <a class="link-btn" id="backCanvasLink" href="/">← 返回画布</a>
      <button id="toggleMcpBtn" type="button">注入 Atlas MCP</button>
      <button id="refreshBtn" type="button">刷新</button>
      <button id="themeBtn" type="button">深浅</button>
      <button id="mobileSideBtn" type="button">侧栏</button>
    </div>
  </header>

  <div class="banner" id="piMissingBanner">
    <span id="piMissingText">宿主机似乎未安装 Pi Agent（@earendil-works/pi-coding-agent）</span>
    <button id="elyfnInstallBtn" class="primary" type="button">调用 elyfn 安装 Pi</button>
  </div>

  <main>
    <section class="chat-col">
      <div class="timeline" id="timeline"></div>
      <div class="approval-box" id="approvalBox"></div>
      <div class="composer">
        <div class="row" style="align-items:center;">
          <select id="sendMode" style="max-width:160px;">
            <option value="prompt">Prompt（提问）</option>
            <option value="steer">Steer（插话纠偏）</option>
            <option value="follow-up">Follow-up（排队续跑）</option>
          </select>
          <select id="refSessionSelect" style="max-width:200px;">
            <option value=""># 引用其他会话（可选）</option>
          </select>
          <span style="font-size:11px;color:var(--muted);flex:2;">Ctrl+Enter 发送 · 断线自动按 seq 续流</span>
          <button id="abortBtn" class="danger" type="button" style="flex:0 0 auto;">中断</button>
        </div>
        <div class="composer-row">
          <textarea id="promptInput" placeholder="输入给当前 Pi Session 的指令（支持 Markdown 代码块渲染）…"></textarea>
          <button id="sendBtn" class="primary" type="button" style="height:54px;min-width:80px;">发送</button>
        </div>
      </div>
    </section>

    <aside id="sidebar">
      <div class="side-tabs">
        <button class="active" data-tab="controls" type="button">控制</button>
        <button data-tab="files" type="button">文件</button>
        <button data-tab="git" type="button">Git</button>
      </div>

      <!-- Tab 1: Controls -->
      <div class="side-pane active" id="pane-controls">
        <div class="section">
          <h3>鉴权与 API Key（仅存 sessionStorage）</h3>
          <div class="field">
            <label>PI_ADMIN_KEY（与 Canvas 同标签页共享）</label>
            <input id="adminKeyInput" type="password" placeholder="输入 PI_ADMIN_KEY" />
          </div>
          <div class="row">
            <div class="field">
              <label>LLM Key 变量</label>
              <select id="llmEnvSelect">
                <option value="DEEPSEEK_API_KEY">DEEPSEEK_API_KEY</option>
                <option value="OPENAI_API_KEY">OPENAI_API_KEY</option>
                <option value="ANTHROPIC_API_KEY">ANTHROPIC_API_KEY</option>
                <option value="GEMINI_API_KEY">GEMINI_API_KEY</option>
                <option value="OPENROUTER_API_KEY">OPENROUTER_API_KEY</option>
              </select>
            </div>
            <div class="field">
              <label>可选 LLM Key</label>
              <input id="llmKeyInput" type="password" placeholder="留空用宿主机" />
            </div>
          </div>
          <button id="connectBtn" class="primary" type="button">连接并同步会话</button>
        </div>

        <div class="section">
          <h3>停止条件（默认无人值守）</h3>
          <div class="row">
            <div class="field"><label>最大轮数</label><input id="maxTurnsInput" type="number" min="0" placeholder="不限" /></div>
            <div class="field"><label>超时(秒)</label><input id="maxDurInput" type="number" min="0" placeholder="不限" /></div>
          </div>
          <div class="field"><label>停止正则</label><input id="stopRegexInput" type="text" placeholder="如 DONE|ALL_TESTS_PASSED" /></div>
          <label style="display:flex;align-items:center;gap:6px;font-size:11px;cursor:pointer;">
            <input id="autoApproveCheck" type="checkbox" checked style="width:auto;" />
            无人值守自动放行确认
          </label>
        </div>

        <div class="section">
          <h3>模型与思考级别</h3>
          <div class="row">
            <input id="providerInput" type="text" placeholder="Provider (deepseek)" />
            <input id="modelInput" type="text" placeholder="Model ID" />
          </div>
          <div class="row">
            <select id="thinkingSelect">
              <option value="">思考级别（默认）</option>
              <option value="off">off</option><option value="minimal">minimal</option>
              <option value="low">low</option><option value="medium">medium</option><option value="high">high</option>
            </select>
            <button id="applyModelBtn" type="button">应用</button>
          </div>
        </div>

        <div class="section">
          <h3>会话运维</h3>
          <div class="row">
            <button id="compactBtn" type="button">压缩</button>
            <button id="forkBtn" type="button">分支</button>
            <button id="renameBtn" type="button">重命名</button>
            <button id="exportBtn" type="button">导出</button>
          </div>
          <div class="row">
            <button id="statsBtn" type="button">统计</button>
            <button id="treeBtn" type="button">会话树</button>
            <button id="resetSoftBtn" type="button">重启</button>
            <button id="resetHardBtn" class="danger" type="button">清空</button>
          </div>
          <div class="code-view" id="statsBox" style="max-height:110px;">点击「统计」查看 Token/费用</div>
          <div class="list-box" id="treeList"></div>
        </div>
      </div>

      <!-- Tab 2: Workspace Files -->
      <div class="side-pane" id="pane-files">
        <div class="section">
          <h3>工作区文件 <button id="reloadFilesBtn" type="button">刷新</button></h3>
          <div class="row">
            <button id="parentDirBtn" type="button" style="flex:0 0 auto;">↑ 上级</button>
            <span id="cwdLabel" style="font-family:ui-monospace,monospace;font-size:11px;align-self:center;color:var(--muted);">.</span>
          </div>
          <div class="list-box" id="fileList"></div>
        </div>
        <div class="section">
          <h3>文件预览 <span id="previewPath" style="font-weight:400;color:var(--muted);"></span></h3>
          <pre class="code-view" id="filePreview">点击左侧文件查看源码或 Markdown 预览</pre>
        </div>
      </div>

      <!-- Tab 3: Git Inspector -->
      <div class="side-pane" id="pane-git">
        <div class="section">
          <h3>Git 状态与 Worktrees <button id="reloadGitBtn" type="button">刷新</button></h3>
          <div class="pill" id="gitBranchPill">Branch: -</div>
          <div class="list-box" id="gitWorktreeList" style="max-height:90px;"></div>
          <div class="code-view" id="gitStatusBox" style="max-height:120px;">点击刷新查看 git status</div>
        </div>
        <div class="section">
          <h3>Git Diff</h3>
          <pre class="code-view" id="gitDiffBox" style="max-height:360px;">暂无变更</pre>
        </div>
      </div>
    </aside>
  </main>

  <script>
    const BOOT = ${bootstrapJson};
    const KEY_ADMIN = 'atlas-pi-admin-key';
    const KEY_LLM = 'atlas-pi-llm-key';
    const KEY_LLM_ENV = 'atlas-pi-llm-env';

    const encRoom = BOOT.room.split('/').map(encodeURIComponent).join('/');
    const encNode = encodeURIComponent(BOOT.nodeId);
    const adminBase = '/pi/admin/' + encRoom + '/' + encNode;
    document.getElementById('backCanvasLink').href = '/room/' + encRoom;

    const $ = (id) => document.getElementById(id);
    let sseAbort = null;
    let lastSeq = 0;
    let liveAssistantEl = null;
    let liveBodyEl = null;
    let liveRawText = '';
    let liveThinkingEl = null;
    let liveToolsEl = null;
    let mcpInjected = false;
    let curRelDir = '';
    let elyfnInstallPath = '/setup/install-pi?async=1';

    $('adminKeyInput').value = sessionStorage.getItem(KEY_ADMIN) || sessionStorage.getItem('pi_runner_admin_key') || '';
    $('llmKeyInput').value = sessionStorage.getItem(KEY_LLM) || '';
    $('llmEnvSelect').value = sessionStorage.getItem(KEY_LLM_ENV) || 'DEEPSEEK_API_KEY';
    $('adminKeyInput').addEventListener('input', (e) => sessionStorage.setItem(KEY_ADMIN, e.target.value));
    $('llmKeyInput').addEventListener('input', (e) => sessionStorage.setItem(KEY_LLM, e.target.value));
    $('llmEnvSelect').addEventListener('change', (e) => sessionStorage.setItem(KEY_LLM_ENV, e.target.value));

    $('themeBtn').onclick = () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('atlas-hybrid-canvas:theme', next); } catch (_) {}
    };
    $('mobileSideBtn').onclick = () => $('sidebar').classList.toggle('mobile-open');

    // Sidebar tabs
    document.querySelectorAll('.side-tabs button').forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll('.side-tabs button').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.side-pane').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        $('pane-' + btn.dataset.tab).classList.add('active');
        if (btn.dataset.tab === 'files') void loadFiles(curRelDir);
        if (btn.dataset.tab === 'git') void loadGit();
      };
    });

    function getAdminKey() { return $('adminKeyInput').value.trim(); }
    function adminHeaders(json = false) {
      const h = { 'X-Pi-Admin-Key': getAdminKey() };
      if (json) h['Content-Type'] = 'application/json';
      return h;
    }

    function esc(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    // Lightweight zero-dependency Markdown + fenced code block renderer
    function renderMarkdown(text) {
      const parts = String(text || '').split(/(\`\`\`[\\s\\S]*?\`\`\`)/g);
      return parts.map((part) => {
        if (part.startsWith('\`\`\`') && part.endsWith('\`\`\`')) {
          const inner = part.slice(3, -3).replace(/^[^\\n]*\\n/, '');
          return '<pre class="code-block"><button class="copy-code-btn" type="button" onclick="navigator.clipboard&&navigator.clipboard.writeText(this.nextSibling.textContent)">复制</button><code>' + esc(inner) + '</code></pre>';
        }
        let html = esc(part);
        html = html.replace(/\`([^\`\\n]+)\`/g, '<code class="inline-code">$1</code>');
        html = html.replace(/\\*\\*([^*\\n]+)\\*\\*/g, '<strong>$1</strong>');
        html = html.replace(/\\n/g, '<br>');
        return html;
      }).join('');
    }

    function setStatus(status) {
      const pill = $('statusPill');
      pill.textContent = status;
      pill.className = 'pill ' + (status === 'running' ? 'running' : status === 'idle' ? 'ok' : '');
    }

    function setMcpBadge(enabled) {
      mcpInjected = Boolean(enabled);
      $('mcpPill').textContent = mcpInjected ? 'MCP: 已注入' : 'MCP: 未注入';
      $('mcpPill').className = 'pill ' + (mcpInjected ? 'ok' : '');
      $('toggleMcpBtn').textContent = mcpInjected ? '移除 Atlas MCP' : '注入 Atlas MCP';
    }

    function appendMessage(role, text, meta = '') {
      const el = document.createElement('div');
      el.className = 'msg ' + role;
      const head = document.createElement('div');
      head.className = 'msg-head';
      head.innerHTML = '<span>' + role.toUpperCase() + '</span><span>' + esc(meta) + '</span>';
      const body = document.createElement('div');
      body.className = 'msg-body';
      body.innerHTML = role === 'assistant' ? renderMarkdown(text) : esc(text).replace(/\\n/g, '<br>');
      el.append(head, body);
      $('timeline').appendChild(el);
      $('timeline').scrollTop = $('timeline').scrollHeight;
      return { el, body };
    }

    function ensureLiveAssistant() {
      if (liveAssistantEl) return;
      liveRawText = '';
      const el = document.createElement('div');
      el.className = 'msg assistant';
      const head = document.createElement('div');
      head.className = 'msg-head';
      head.innerHTML = '<span>ASSISTANT (LIVE)</span><span>' + new Date().toTimeString().slice(0, 8) + '</span>';
      const tools = document.createElement('div');
      tools.className = 'tool-chips';
      const thinkDetails = document.createElement('details');
      thinkDetails.className = 'trace';
      thinkDetails.style.display = 'none';
      thinkDetails.innerHTML = '<summary>思考轨迹</summary><pre></pre>';
      const body = document.createElement('div');
      body.className = 'msg-body';
      el.append(head, tools, thinkDetails, body);
      $('timeline').appendChild(el);
      liveAssistantEl = el;
      liveToolsEl = tools;
      liveThinkingEl = thinkDetails;
      liveBodyEl = body;
    }

    function handlePiEvent(ev) {
      if (!ev || typeof ev !== 'object') return;
      if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'text_delta') {
        ensureLiveAssistant();
        liveRawText += ev.assistantMessageEvent.delta || '';
        liveBodyEl.innerHTML = renderMarkdown(liveRawText);
        $('timeline').scrollTop = $('timeline').scrollHeight;
      } else if (ev.type === 'text_delta' && typeof ev.delta === 'string') {
        ensureLiveAssistant();
        liveRawText += ev.delta;
        liveBodyEl.innerHTML = renderMarkdown(liveRawText);
        $('timeline').scrollTop = $('timeline').scrollHeight;
      } else if (ev.type === 'message_update' && ev.assistantMessageEvent?.type === 'thinking_delta') {
        ensureLiveAssistant();
        liveThinkingEl.style.display = 'block';
        liveThinkingEl.querySelector('pre').textContent += ev.assistantMessageEvent.delta || '';
      } else if (ev.type === 'tool_execution_start') {
        ensureLiveAssistant();
        const chip = document.createElement('span');
        chip.className = 'tool-chip';
        chip.textContent = '⚙ ' + (ev.toolName || ev.name || 'tool') + '…';
        liveToolsEl.appendChild(chip);
      } else if (ev.type === 'tool_execution_end') {
        ensureLiveAssistant();
        const chip = document.createElement('span');
        chip.className = 'tool-chip';
        chip.textContent = '✓ ' + (ev.toolName || ev.name || 'tool');
        liveToolsEl.appendChild(chip);
      } else if (ev.type === 'stop_condition_triggered') {
        appendMessage('system', '触发停止条件：' + (ev.reason || ''), new Date().toTimeString().slice(0, 8));
      } else if (ev.type === 'auto_approved_ui') {
        appendMessage('system', '无人值守自动放行：' + (ev.title || ev.id || ''), new Date().toTimeString().slice(0, 8));
      } else if (ev.type === 'agent_settled') {
        setStatus('idle');
        liveAssistantEl = null; liveBodyEl = null; liveThinkingEl = null; liveToolsEl = null; liveRawText = '';
      }
    }

    async function connectStream() {
      if (!getAdminKey()) return;
      if (sseAbort) sseAbort.abort();
      sseAbort = new AbortController();
      try {
        const url = adminBase + '/stream?afterSeq=' + lastSeq;
        const resp = await fetch(url, { headers: adminHeaders(false), signal: sseAbort.signal });
        if (!resp.ok || !resp.body) return;
        const reader = resp.body.getReader();
        const dec = new TextDecoder('utf-8');
        let buf = '';
        let eventName = 'message';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\\n')) !== -1) {
            const line = buf.slice(0, idx).replace(/\\r$/, '');
            buf = buf.slice(idx + 1);
            if (!line) { eventName = 'message'; continue; }
            if (line.startsWith(':')) continue;
            if (line.startsWith('id:')) {
              const n = Number(line.slice(3).trim());
              if (Number.isFinite(n) && n > lastSeq) lastSeq = n;
            } else if (line.startsWith('event:')) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              try {
                const parsed = JSON.parse(line.slice(5).trim());
                if (eventName === 'pi_event') handlePiEvent(parsed);
                else if (eventName === 'session_exit') setStatus('exited');
              } catch (_) {}
            }
          }
        }
      } catch (_) {}
    }

    async function loadSessionRefs() {
      if (!getAdminKey()) return;
      const r = await fetch('/pi/admin/sessions', { headers: adminHeaders(false) }).then((x) => x.json()).catch(() => null);
      const sel = $('refSessionSelect');
      sel.innerHTML = '<option value=""># 引用其他会话（可选）</option>';
      for (const s of (r?.sessions || [])) {
        if (s.room === BOOT.room && s.nodeId === BOOT.nodeId) continue;
        const opt = document.createElement('option');
        opt.value = JSON.stringify({ room: s.room, nodeId: s.nodeId });
        opt.textContent = '# ' + s.room + '/' + s.nodeId + ' (' + s.status + ')';
        sel.appendChild(opt);
      }
    }

    async function loadFiles(rel = '') {
      if (!getAdminKey()) return;
      curRelDir = rel;
      $('cwdLabel').textContent = rel || '.';
      const r = await fetch(adminBase + '/files?path=' + encodeURIComponent(rel), { headers: adminHeaders(false) }).then((x) => x.json()).catch(() => null);
      const list = $('fileList');
      list.innerHTML = '';
      if (!r || !r.ok) { list.textContent = r?.error || '无法读取工作区'; return; }
      for (const ent of (r.entries || [])) {
        const row = document.createElement('div');
        row.className = 'list-item';
        row.innerHTML = '<span>' + (ent.type === 'dir' ? '📁 ' : '📄 ') + esc(ent.name) + '</span><span style="color:var(--muted);">' + (ent.type === 'file' ? ent.size + 'B' : '') + '</span>';
        row.onclick = () => {
          if (ent.type === 'dir') void loadFiles(ent.path);
          else void previewFile(ent.path);
        };
        list.appendChild(row);
      }
    }

    async function previewFile(relPath) {
      $('previewPath').textContent = relPath;
      const r = await fetch(adminBase + '/file?path=' + encodeURIComponent(relPath), { headers: adminHeaders(false) }).then((x) => x.json()).catch(() => null);
      $('filePreview').textContent = !r || !r.ok ? (r?.error || '读取失败') : r.isBinary ? '(二进制文件)' : (r.content || '(空文件)');
    }

    async function loadGit() {
      if (!getAdminKey()) return;
      const r = await fetch(adminBase + '/git', { headers: adminHeaders(false) }).then((x) => x.json()).catch(() => null);
      if (!r || !r.ok || !r.isGitRepo) {
        $('gitBranchPill').textContent = '非 Git 仓库';
        $('gitStatusBox').textContent = '当前工作区不是 Git 仓库';
        $('gitDiffBox').textContent = '';
        return;
      }
      $('gitBranchPill').textContent = 'Branch: ' + (r.branch || 'HEAD');
      $('gitStatusBox').textContent = (r.status || []).join('\\n') || 'Working tree clean';
      $('gitWorktreeList').innerHTML = (r.worktrees || []).map((w) => '<div class="list-item"><span>' + esc(w.branch || 'detached') + '</span><span style="color:var(--muted);">' + esc(w.path) + '</span></div>').join('');
      const diffHtml = (r.diff || '暂无未提交 Diff').split('\\n').map((line) => {
        if (line.startsWith('+') && !line.startsWith('+++')) return '<span class="diff-add">' + esc(line) + '</span>';
        if (line.startsWith('-') && !line.startsWith('---')) return '<span class="diff-del">' + esc(line) + '</span>';
        if (line.startsWith('@@')) return '<span class="diff-hunk">' + esc(line) + '</span>';
        return esc(line);
      }).join('\\n');
      $('gitDiffBox').innerHTML = diffHtml;
    }

    async function loadStateAndMessages() {
      if (!getAdminKey()) return;
      const st = await fetch(adminBase + '/state', { headers: adminHeaders(false) }).then((r) => r.json()).catch(() => null);
      if (st && st.ok) {
        setStatus(st.status || (st.active ? 'idle' : 'inactive'));
        setMcpBadge(st.atlasMcpInjected);
        if (typeof st.lastEventSeq === 'number' && st.lastEventSeq > lastSeq) lastSeq = st.lastEventSeq;
      }
      const msgRes = await fetch(adminBase + '/messages', { headers: adminHeaders(false) }).then((r) => r.json()).catch(() => null);
      $('timeline').innerHTML = '';
      liveAssistantEl = null;
      const messages = msgRes?.data?.messages || msgRes?.messages || [];
      if (Array.isArray(messages) && messages.length > 0) {
        for (const m of messages) {
          const text = typeof m.content === 'string' ? m.content : Array.isArray(m.content) ? m.content.map((p) => p?.text || '').join('\\n') : JSON.stringify(m.content || '');
          appendMessage(m.role === 'user' ? 'user' : m.role === 'assistant' ? 'assistant' : 'system', text, m.timestamp || '');
        }
      } else {
        appendMessage('system', '单会话 Harness 已就绪。支持完整对话流、文件预览、Git Diff、# 引用其他会话与断线续流。', '');
      }
      void loadSessionRefs();
    }

    async function sendComposer() {
      const text = $('promptInput').value.trim();
      if (!text) return;
      if (!getAdminKey()) { alert('请先填入 PI_ADMIN_KEY'); return; }
      const mode = $('sendMode').value;
      const payload = { message: text };
      if (mode === 'prompt') {
        const refVal = $('refSessionSelect').value;
        if (refVal) {
          try { payload.referenceSessions = [JSON.parse(refVal)]; } catch (_) {}
        }
        const stopCondition = { autoApproveUi: $('autoApproveCheck').checked };
        if (Number($('maxTurnsInput').value) > 0) stopCondition.maxTurns = Number($('maxTurnsInput').value);
        if (Number($('maxDurInput').value) > 0) stopCondition.maxDurationMs = Number($('maxDurInput').value) * 1000;
        if ($('stopRegexInput').value.trim()) stopCondition.stopRegex = $('stopRegexInput').value.trim();
        payload.stopCondition = stopCondition;
        if ($('providerInput').value.trim()) payload.provider = $('providerInput').value.trim();
        if ($('modelInput').value.trim()) payload.model = $('modelInput').value.trim();
        if ($('llmKeyInput').value.trim()) {
          payload.llmApiKey = $('llmKeyInput').value.trim();
          payload.llmApiKeyEnv = $('llmEnvSelect').value;
        }
        appendMessage('user', text, new Date().toTimeString().slice(0, 8));
        setStatus('running');
        if (!sseAbort) void connectStream();
      }
      $('promptInput').value = '';
      const resp = await fetch(adminBase + '/' + mode, {
        method: 'POST', headers: adminHeaders(true), body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => ({ ok: false, error: 'HTTP ' + resp.status }));
      if (!resp.ok || !data.ok) {
        setStatus('failed');
        appendMessage('system', '错误：' + (data.error || ('HTTP ' + resp.status)), '');
      }
    }

    $('sendBtn').onclick = () => void sendComposer();
    $('promptInput').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void sendComposer(); } });
    $('connectBtn').onclick = async () => { await loadStateAndMessages(); void connectStream(); };
    $('refreshBtn').onclick = () => void loadStateAndMessages();
    $('reloadFilesBtn').onclick = () => void loadFiles(curRelDir);
    $('parentDirBtn').onclick = () => {
      const parts = curRelDir.split('/').filter(Boolean);
      parts.pop();
      void loadFiles(parts.join('/'));
    };
    $('reloadGitBtn').onclick = () => void loadGit();
    $('abortBtn').onclick = async () => { await fetch(adminBase + '/abort', { method: 'POST', headers: adminHeaders(true), body: '{}' }); setStatus('aborted'); };
    $('toggleMcpBtn').onclick = async () => {
      const r = await fetch(adminBase + '/mcp', { method: 'POST', headers: adminHeaders(true), body: JSON.stringify({ enable: !mcpInjected, restart: true }) }).then((x) => x.json());
      if (r.ok) { setMcpBadge(r.atlasMcpInjected); void connectStream(); }
    };
    $('applyModelBtn').onclick = async () => {
      const r = await fetch(adminBase + '/model', { method: 'POST', headers: adminHeaders(true), body: JSON.stringify({ provider: $('providerInput').value.trim(), modelId: $('modelInput').value.trim(), thinkingLevel: $('thinkingSelect').value }) }).then((x) => x.json());
      appendMessage('system', r.ok ? '已更新模型/思考级别' : ('失败: ' + r.error), '');
    };
    $('compactBtn').onclick = async () => { await fetch(adminBase + '/compact', { method: 'POST', headers: adminHeaders(true), body: '{}' }); appendMessage('system', '已触发上下文压缩', ''); };
    $('forkBtn').onclick = async () => { await fetch(adminBase + '/fork', { method: 'POST', headers: adminHeaders(true), body: '{}' }); appendMessage('system', '已创建会话分支', ''); };
    $('renameBtn').onclick = async () => {
      const name = prompt('输入新的会话名称：');
      if (!name) return;
      await fetch(adminBase + '/rename', { method: 'POST', headers: adminHeaders(true), body: JSON.stringify({ name }) });
      appendMessage('system', '已重命名会话：' + name, '');
    };
    $('exportBtn').onclick = async () => {
      const r = await fetch(adminBase + '/export', { method: 'POST', headers: adminHeaders(true), body: '{}' }).then((x) => x.json());
      appendMessage('system', '导出结果：' + JSON.stringify(r.response?.data ?? r), '');
    };
    $('statsBtn').onclick = async () => {
      const r = await fetch(adminBase + '/stats', { headers: adminHeaders(false) }).then((x) => x.json());
      $('statsBox').textContent = JSON.stringify(r.data ?? r, null, 2);
    };
    $('treeBtn').onclick = async () => {
      const r = await fetch(adminBase + '/tree', { headers: adminHeaders(false) }).then((x) => x.json());
      $('treeList').textContent = JSON.stringify(r.data ?? r, null, 2).slice(0, 800);
    };
    $('resetSoftBtn').onclick = async () => { await fetch(adminBase + '/reset', { method: 'POST', headers: adminHeaders(true), body: JSON.stringify({ clearHistory: false }) }); setStatus('reset'); };
    $('resetHardBtn').onclick = async () => { if (!confirm('确认清空会话历史？')) return; await fetch(adminBase + '/reset', { method: 'POST', headers: adminHeaders(true), body: JSON.stringify({ clearHistory: true }) }); $('timeline').innerHTML = ''; setStatus('reset'); };
    $('elyfnInstallBtn').onclick = async () => {
      const r = await fetch(elyfnInstallPath, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ package: '@earendil-works/pi-coding-agent' }) }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
      appendMessage('system', 'elyfn 安装返回：' + JSON.stringify(r), '');
    };

    fetch('/pi/health').then((r) => r.json()).then((h) => {
      if (h && h.piInstalled === false) {
        elyfnInstallPath = h.elyfnInstallPath || elyfnInstallPath;
        $('piMissingText').textContent = h.piInstallHint || '宿主机未检测到 Pi Agent';
        $('piMissingBanner').classList.add('show');
      }
    }).catch(() => {});

    if (getAdminKey()) { void loadStateAndMessages(); void connectStream(); }
  </script>
</body>
</html>`;
}
