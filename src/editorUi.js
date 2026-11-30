/**
 * @file src/editorUi.js
 * @description Standalone browser Code Editor & Diff site (v0.7.0 — L1 + L2):
 * - L1 (0 MB server memory): 1-click native VS Code deep-link (`vscode://file/...` or
 *   `vscode://vscode-remote/ssh-remote+<host>/...`) opening the workspace or exact file:line:col.
 * - L2 (0 MB server memory): Real Monaco Editor + Real Monaco DiffEditor (VS Code core,
 *   character-level Side-by-Side / Inline Diff against `git HEAD` or unsaved buffer,
 *   multi-cursor, Ctrl+S optimistic ETag lock with 409 conflict banner, dark/light sync),
 *   with automatic lightweight offline fallback if CDN is unreachable.
 */

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderStandaloneEditorHtml({
  room,
  nodeId,
  monacoBaseUrl = 'https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs',
  vscodeRemoteHost = '',
}) {
  const safeRoom = escapeHtml(room);
  const safeNode = escapeHtml(nodeId);
  const bootstrapJson = JSON.stringify({
    room,
    nodeId,
    monacoBaseUrl,
    vscodeRemoteHost,
  }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Workspace Editor (Monaco + VS Code) · ${safeRoom} / ${safeNode}</title>
  <script>
    (function () {
      try {
        var pref = localStorage.getItem('atlas-hybrid-canvas:theme') || 'system';
        var sysDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
        document.documentElement.dataset.theme = (pref === 'dark' || (pref !== 'light' && sysDark)) ? 'dark' : 'light';
      } catch (_) {}
    })();
  </script>
  <style>
    :root {
      --bg: #f8fafc; --panel: #ffffff; --panel-alt: #f1f5f9; --border: #cbd5e1;
      --text: #0f172a; --muted: #64748b; --accent: #2563eb; --accent-hover: #1d4ed8;
      --vsc: #007acc; --vsc-hover: #005f9e;
      --danger: #dc2626; --ok: #059669; --warn-bg: #fffbeb; --warn-border: #f59e0b; --warn-text: #92400e;
      --code-bg: #0f172a; --code-text: #e2e8f0;
    }
    [data-theme="dark"] {
      --bg: #0b1120; --panel: #0f172a; --panel-alt: #1e293b; --border: #334155;
      --text: #f1f5f9; --muted: #94a3b8; --accent: #3b82f6; --accent-hover: #60a5fa;
      --vsc: #0e8ce0; --vsc-hover: #259df0;
      --danger: #ef4444; --ok: #10b981; --warn-bg: rgba(120, 53, 15, 0.35); --warn-border: #d97706; --warn-text: #fde68a;
      --code-bg: #020617; --code-text: #e2e8f0;
    }
    * { box-sizing: border-box; }
    html, body { margin: 0; height: 100%; background: var(--bg); color: var(--text); font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; }
    body { display: flex; flex-direction: column; overflow: hidden; }
    header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 14px; background: var(--panel); border-bottom: 1px solid var(--border); }
    .brand { display: flex; align-items: center; gap: 8px; font-weight: 700; }
    .pill { display: inline-flex; align-items: center; gap: 4px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); background: var(--panel-alt); font-size: 11px; font-family: ui-monospace, monospace; }
    .pill.dirty { border-color: var(--warn-border); color: var(--warn-text); background: var(--warn-bg); }
    .pill.ok { border-color: var(--ok); color: var(--ok); }
    .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    button, input { font: inherit; color: var(--text); background: var(--panel); border: 1px solid var(--border); border-radius: 6px; }
    button { padding: 4px 10px; cursor: pointer; font-size: 12px; font-weight: 500; }
    button:hover { background: var(--panel-alt); }
    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    button.primary:hover { background: var(--accent-hover); }
    button.vsc { background: var(--vsc); border-color: var(--vsc); color: #fff; }
    button.vsc:hover { background: var(--vsc-hover); }
    button.danger { border-color: var(--danger); color: var(--danger); }
    button.active-btn { border-color: var(--accent); color: var(--accent); background: var(--panel-alt); font-weight: 600; }
    a.link-btn { text-decoration: none; color: var(--text); padding: 4px 9px; border: 1px solid var(--border); border-radius: 6px; font-size: 12px; background: var(--panel); }
    .conflict-bar { display: none; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 14px; background: var(--warn-bg); border-bottom: 1px solid var(--warn-border); color: var(--warn-text); font-size: 12px; }
    .conflict-bar.show { display: flex; }
    main { flex: 1; display: grid; grid-template-columns: 265px 1fr; min-height: 0; }
    @media (max-width: 820px) { main { grid-template-columns: 1fr; } .tree-col { max-height: 190px; border-right: none; border-bottom: 1px solid var(--border); } }
    .tree-col { border-right: 1px solid var(--border); background: var(--panel); display: flex; flex-direction: column; min-height: 0; }
    .tree-head { padding: 8px 10px; border-bottom: 1px solid var(--border); display: flex; flex-direction: column; gap: 6px; }
    .tree-list { flex: 1; overflow-y: auto; padding: 6px; display: flex; flex-direction: column; gap: 3px; font-family: ui-monospace, monospace; font-size: 12px; }
    .tree-item { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 5px 8px; border-radius: 6px; cursor: pointer; border: 1px solid transparent; }
    .tree-item:hover { background: var(--panel-alt); }
    .tree-item.active { background: var(--panel-alt); border-color: var(--accent); font-weight: 600; }
    .git-badge { font-size: 10px; padding: 0 5px; border-radius: 4px; background: var(--warn-bg); color: var(--warn-text); border: 1px solid var(--warn-border); }
    .work-col { display: flex; flex-direction: column; min-height: 0; }
    .tabs { display: flex; align-items: center; justify-content: space-between; border-bottom: 1px solid var(--border); background: var(--panel-alt); padding: 0 12px; }
    .tab-btns { display: flex; gap: 4px; }
    .tab-btns button { border: none; border-radius: 0; background: transparent; padding: 8px 14px; border-bottom: 2px solid transparent; }
    .tab-btns button.active { border-bottom-color: var(--accent); color: var(--accent); font-weight: 700; background: var(--panel); }
    .pane { flex: 1; display: none; flex-direction: column; min-height: 0; }
    .pane.active { display: flex; }
    .editor-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 12px; background: var(--panel); border-bottom: 1px solid var(--border); font-size: 12px; }
    .monaco-host { flex: 1; width: 100%; min-height: 0; position: relative; }
    .fallback-area { display: none; flex: 1; width: 100%; border: none; padding: 12px 14px; resize: none; outline: none; background: var(--code-bg); color: var(--code-text); font: 13px/1.55 ui-monospace, Menlo, Consolas, monospace; }
    .fallback-area.show { display: block; }
    .status-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 4px 12px; background: var(--panel-alt); border-top: 1px solid var(--border); font-size: 11px; font-family: ui-monospace, monospace; color: var(--muted); }
    .diff-files-bar { display: flex; flex-wrap: wrap; gap: 6px; padding: 6px 12px; background: var(--panel-alt); border-bottom: 1px solid var(--border); max-height: 76px; overflow-y: auto; }
    .diff-file-chip { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--panel); font: 11px ui-monospace, monospace; cursor: pointer; }
    .diff-file-chip:hover { border-color: var(--accent); }
    .exec-bar { display: flex; gap: 6px; padding: 7px 12px; background: var(--panel); border-top: 1px solid var(--border); }
    .exec-bar input { flex: 1; padding: 5px 8px; font-family: ui-monospace, monospace; font-size: 12px; }
    .exec-out { max-height: 150px; overflow: auto; margin: 0; padding: 8px 12px; background: var(--code-bg); color: var(--code-text); font: 11.5px/1.45 ui-monospace, monospace; border-top: 1px solid var(--border); display: none; white-space: pre-wrap; }
    .exec-out.show { display: block; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span>Workspace Editor</span>
      <span class="pill">${safeRoom} / ${safeNode}</span>
      <span class="pill" id="enginePill">Monaco 加载中…</span>
      <span class="pill" id="saveStatePill">就绪</span>
    </div>
    <div class="toolbar">
      <input id="adminKeyInput" type="password" placeholder="PI_ADMIN_KEY" style="padding:4px 8px;width:140px;font-family:ui-monospace,monospace;font-size:11px;" />
      <input id="sshHostInput" type="text" placeholder="可选 SSH Host (留空本机)" title="配置后「在 VS Code 打开」将走 vscode-remote/ssh-remote+<host>" style="padding:4px 8px;width:150px;font-family:ui-monospace,monospace;font-size:11px;" />
      <button id="openVscBtn" class="vsc" type="button" title="零服务端内存，直接唤起本机 VS Code 打开当前文件或工作区">在 VS Code 打开 ↗</button>
      <a class="link-btn" id="openSessionLink" href="#">会话页 ↗</a>
      <a class="link-btn" id="backCanvasLink" href="/">← 画布</a>
      <button id="themeBtn" type="button">深浅</button>
    </div>
  </header>

  <div class="conflict-bar" id="conflictBar">
    <span id="conflictMsg">检测到文件已被外部（如 Pi Agent）修改，直接保存会覆盖最新改动。</span>
    <div style="display:flex;gap:6px;">
      <button id="reloadConflictBtn" class="primary" type="button">加载最新版本</button>
      <button id="forceSaveBtn" class="danger" type="button">强制覆盖</button>
    </div>
  </div>

  <main>
    <section class="tree-col">
      <div class="tree-head">
        <div style="display:flex;gap:6px;align-items:center;">
          <button id="parentDirBtn" type="button">↑ 上级</button>
          <button id="newFileBtn" type="button">+ 新建</button>
          <button id="refreshTreeBtn" type="button">刷新</button>
        </div>
        <div id="cwdText" style="font-family:ui-monospace,monospace;font-size:11px;color:var(--muted);">.</div>
      </div>
      <div class="tree-list" id="fileTree"></div>
    </section>

    <section class="work-col">
      <div class="tabs">
        <div class="tab-btns">
          <button class="active" data-tab="editor" type="button">Monaco 代码编辑</button>
          <button data-tab="diff" type="button">Monaco Diff 视图</button>
        </div>
        <span class="pill" id="gitBranchPill">Git: -</span>
      </div>

      <!-- Tab 1: Monaco Code Editor -->
      <div class="pane active" id="pane-editor">
        <div class="editor-bar">
          <span id="activeFilePath" style="font-family:ui-monospace,monospace;font-weight:600;">未选择文件</span>
          <div style="display:flex;flex-wrap:wrap;gap:5px;">
            <button id="unsavedDiffBtn" type="button">对比 HEAD / 未保存</button>
            <button id="reloadFileBtn" type="button">重载</button>
            <button id="saveFileBtn" class="primary" type="button">保存 (Ctrl+S)</button>
            <button id="deleteFileBtn" class="danger" type="button">删除</button>
          </div>
        </div>
        <div id="monacoEditorHost" class="monaco-host"></div>
        <textarea id="fallbackEditor" class="fallback-area" spellcheck="false" placeholder="离线兜底编辑器…"></textarea>
        <div class="status-bar">
          <span id="cursorPos">Ln 1, Col 1</span>
          <span id="langBadge">plaintext</span>
        </div>
      </div>

      <!-- Tab 2: Monaco Native DiffEditor -->
      <div class="pane" id="pane-diff">
        <div class="editor-bar">
          <span id="diffHeaderText" style="font-family:ui-monospace,monospace;font-weight:600;">Monaco 字符级 Diff</span>
          <div style="display:flex;flex-wrap:wrap;gap:5px;">
            <button id="diffSplitBtn" class="active-btn" type="button">Split 并排</button>
            <button id="diffInlineBtn" type="button">Inline 行内</button>
            <button id="diffRefreshBtn" class="primary" type="button">刷新 Git 变更</button>
          </div>
        </div>
        <div class="diff-files-bar" id="diffFilesBar" style="display:none;"></div>
        <div id="monacoDiffHost" class="monaco-host"></div>
        <pre id="fallbackDiff" class="fallback-area" style="white-space:pre-wrap;overflow:auto;"></pre>
      </div>

      <div class="exec-bar">
        <input id="execInput" type="text" placeholder="工作区快捷命令（如 npm test / git status），回车执行…" />
        <button id="execRunBtn" type="button">执行</button>
      </div>
      <pre id="execOut" class="exec-out"></pre>
    </section>
  </main>

  <script>
    const BOOT = ${bootstrapJson};
    const KEY_ADMIN = 'atlas-pi-admin-key';
    const KEY_SSH = 'atlas-pi-vscode-ssh-host';
    const encRoom = BOOT.room.split('/').map(encodeURIComponent).join('/');
    const encNode = encodeURIComponent(BOOT.nodeId);
    const adminBase = '/pi/admin/' + encRoom + '/' + encNode;

    const $ = (id) => document.getElementById(id);
    $('backCanvasLink').href = '/room/' + encRoom;
    $('openSessionLink').href = '/pi/ui/' + encRoom + '/' + encNode;

    let curDir = '';
    let workspaceAbsDir = '';
    let activeFile = '';
    let activeAbsPath = '';
    let activeEtag = '';
    let savedContent = '';
    let isDirty = false;
    let gitStatusMap = new Map();
    let monacoApi = null;
    let codeEditor = null;
    let diffEditor = null;
    let diffSideBySide = true;

    $('adminKeyInput').value = sessionStorage.getItem(KEY_ADMIN) || sessionStorage.getItem('pi_runner_admin_key') || '';
    $('sshHostInput').value = sessionStorage.getItem(KEY_SSH) || BOOT.vscodeRemoteHost || '';
    $('adminKeyInput').addEventListener('input', (e) => sessionStorage.setItem(KEY_ADMIN, e.target.value));
    $('sshHostInput').addEventListener('input', (e) => sessionStorage.setItem(KEY_SSH, e.target.value));

    function isDarkTheme() { return document.documentElement.dataset.theme === 'dark'; }
    function getMonacoTheme() { return isDarkTheme() ? 'vs-dark' : 'vs'; }

    $('themeBtn').onclick = () => {
      const next = isDarkTheme() ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('atlas-hybrid-canvas:theme', next); } catch (_) {}
      if (monacoApi) monacoApi.editor.setTheme(getMonacoTheme());
    };

    function adminHeaders(json = false) {
      const h = { 'X-Pi-Admin-Key': $('adminKeyInput').value.trim() };
      if (json) h['Content-Type'] = 'application/json';
      return h;
    }

    function esc(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function mapMonacoLang(filePath) {
      const ext = (String(filePath || '').split('.').pop() || '').toLowerCase();
      const map = {
        ts: 'typescript', tsx: 'typescript', mts: 'typescript',
        js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
        json: 'json', md: 'markdown', markdown: 'markdown',
        html: 'html', htm: 'html', xml: 'xml', svg: 'xml',
        css: 'css', scss: 'scss', less: 'less',
        py: 'python', sh: 'shell', bash: 'shell', zsh: 'shell',
        yml: 'yaml', yaml: 'yaml', sql: 'sql', rs: 'rust', go: 'go',
        java: 'java', c: 'c', cpp: 'cpp', h: 'cpp', dockerfile: 'dockerfile',
      };
      return map[ext] || 'plaintext';
    }

    // ── L1: Native VS Code Deep-Link Builder (0 MB server memory) ─────────
    function buildVsCodeUrl(absPath, line = 1, col = 1) {
      const normalized = String(absPath || '').replace(/\\\\/g, '/');
      if (!normalized) return '';
      const sshHost = $('sshHostInput').value.trim();
      const suffix = activeFile ? (':' + line + ':' + col) : '';
      if (sshHost) {
        return 'vscode://vscode-remote/ssh-remote+' + encodeURIComponent(sshHost) + (normalized.startsWith('/') ? normalized : '/' + normalized) + suffix;
      }
      return 'vscode://file' + (normalized.startsWith('/') ? normalized : '/' + normalized) + suffix;
    }

    $('openVscBtn').onclick = () => {
      const target = activeAbsPath || workspaceAbsDir;
      if (!target) { alert('请先连接工作区（填入 PI_ADMIN_KEY 并刷新文件树）'); return; }
      const pos = codeEditor ? codeEditor.getPosition() : { lineNumber: 1, column: 1 };
      const url = buildVsCodeUrl(target, pos?.lineNumber || 1, pos?.column || 1);
      window.location.href = url;
    };

    function getEditorValue() {
      return codeEditor ? codeEditor.getValue() : $('fallbackEditor').value;
    }

    function setEditorValue(text, lang = 'plaintext') {
      $('langBadge').textContent = lang;
      if (codeEditor && monacoApi) {
        const model = codeEditor.getModel();
        if (model) {
          monacoApi.editor.setModelLanguage(model, lang);
          codeEditor.setValue(text);
        }
      } else {
        $('fallbackEditor').value = text;
      }
    }

    function setSaveState(text, cls = '') {
      const p = $('saveStatePill');
      p.textContent = text;
      p.className = 'pill ' + cls;
    }

    function switchTab(tabName) {
      document.querySelectorAll('.tab-btns button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
      document.querySelectorAll('.pane').forEach((p) => p.classList.remove('active'));
      $('pane-' + tabName).classList.add('active');
      if (tabName === 'diff') {
        void loadChangedFileChips();
        if (activeFile) void openMonacoDiffForFile(activeFile);
      }
      if (codeEditor) codeEditor.layout();
      if (diffEditor) diffEditor.layout();
    }
    document.querySelectorAll('.tab-btns button').forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });

    // ── L2: Load Real Monaco Editor + DiffEditor with offline fallback ────
    function loadMonaco() {
      return new Promise((resolve) => {
        const base = BOOT.monacoBaseUrl.replace(/\\/+$/, '');
        const timer = setTimeout(() => resolve(null), 7000);
        const script = document.createElement('script');
        script.src = base + '/loader.js';
        script.onload = () => {
          try {
            window.MonacoEnvironment = {
              getWorkerUrl: function () {
                const code = 'self.MonacoEnvironment={baseUrl:' + JSON.stringify(base + '/') + '};importScripts(' + JSON.stringify(base + '/base/worker/workerMain.js') + ');';
                return URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
              },
            };
            window.require.config({ paths: { vs: base } });
            window.require(['vs/editor/editor.main'], (m) => {
              clearTimeout(timer);
              resolve(m);
            }, () => {
              clearTimeout(timer);
              resolve(null);
            });
          } catch {
            clearTimeout(timer);
            resolve(null);
          }
        };
        script.onerror = () => { clearTimeout(timer); resolve(null); };
        document.head.appendChild(script);
      });
    }

    async function initMonaco() {
      const m = await loadMonaco();
      if (!m) {
        $('enginePill').textContent = 'Offline Fallback';
        $('monacoEditorHost').style.display = 'none';
        $('monacoDiffHost').style.display = 'none';
        $('fallbackEditor').classList.add('show');
        $('fallbackDiff').classList.add('show');
        return;
      }
      monacoApi = m;
      $('enginePill').textContent = 'Monaco Ready';
      $('enginePill').classList.add('ok');

      codeEditor = m.editor.create($('monacoEditorHost'), {
        value: savedContent || '',
        language: mapMonacoLang(activeFile),
        theme: getMonacoTheme(),
        automaticLayout: true,
        fontSize: 13,
        tabSize: 2,
        minimap: { enabled: true },
        bracketPairColorization: { enabled: true },
        smoothScrolling: true,
      });

      codeEditor.onDidChangeModelContent(() => {
        if (activeFile && codeEditor.getValue() !== savedContent && !isDirty) {
          isDirty = true;
          setSaveState('未保存 *', 'dirty');
        }
      });
      codeEditor.onDidChangeCursorPosition((e) => {
        $('cursorPos').textContent = 'Ln ' + e.position.lineNumber + ', Col ' + e.position.column;
      });
      codeEditor.addCommand(m.KeyMod.CtrlCmd | m.KeyCode.KeyS, () => { void saveFile(false); });

      diffEditor = m.editor.createDiffEditor($('monacoDiffHost'), {
        theme: getMonacoTheme(),
        automaticLayout: true,
        renderSideBySide: diffSideBySide,
        readOnly: true,
        fontSize: 13,
      });
    }

    async function refreshGitMeta() {
      const r = await fetch(adminBase + '/git', { headers: adminHeaders(false) }).then((x) => x.json()).catch(() => null);
      gitStatusMap.clear();
      if (!r || !r.ok || !r.isGitRepo) {
        $('gitBranchPill').textContent = '非 Git 仓库';
        return r;
      }
      $('gitBranchPill').textContent = 'Git: ' + (r.branch || 'HEAD') + ' (' + (r.status?.length || 0) + ' 变更)';
      for (const line of (r.status || [])) {
        const code = line.slice(0, 2).trim() || 'M';
        const f = line.slice(3).trim();
        if (f) gitStatusMap.set(f, code);
      }
      return r;
    }

    async function loadChangedFileChips() {
      const r = await refreshGitMeta();
      const bar = $('diffFilesBar');
      const entries = Array.from(gitStatusMap.entries());
      if (entries.length === 0) {
        bar.style.display = 'none';
        if (!activeFile && !diffEditor) {
          $('fallbackDiff').textContent = r?.diff || '暂无未提交的 Git 变更';
        }
        return;
      }
      bar.style.display = 'flex';
      bar.innerHTML = '';
      for (const [f, code] of entries) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'diff-file-chip';
        btn.innerHTML = '<span class="git-badge">' + esc(code) + '</span><span>' + esc(f) + '</span>';
        btn.onclick = () => void openMonacoDiffForFile(f);
        bar.appendChild(btn);
      }
      if (!activeFile && entries.length > 0) {
        void openMonacoDiffForFile(entries[0][0]);
      }
    }

    async function openMonacoDiffForFile(relPath) {
      $('diffHeaderText').textContent = 'Monaco Diff (HEAD vs 当前): ' + relPath;
      const [baseRes, curRes] = await Promise.all([
        fetch(adminBase + '/file/base?path=' + encodeURIComponent(relPath), { headers: adminHeaders(false) }).then((r) => r.json()).catch(() => ({ ok: false, content: '' })),
        relPath === activeFile
          ? Promise.resolve({ ok: true, content: getEditorValue() })
          : fetch(adminBase + '/file?path=' + encodeURIComponent(relPath), { headers: adminHeaders(false) }).then((r) => r.json()).catch(() => ({ ok: false, content: '' })),
      ]);
      const originalText = baseRes?.ok ? (baseRes.content || '') : (relPath === activeFile ? savedContent : '');
      const modifiedText = curRes?.ok ? (curRes.content || '') : '';
      const lang = mapMonacoLang(relPath);

      if (diffEditor && monacoApi) {
        const origModel = monacoApi.editor.createModel(originalText, lang);
        const modModel = monacoApi.editor.createModel(modifiedText, lang);
        const prev = diffEditor.getModel();
        diffEditor.setModel({ original: origModel, modified: modModel });
        if (prev?.original) prev.original.dispose();
        if (prev?.modified) prev.modified.dispose();
      } else {
        const gitRes = await fetch(adminBase + '/git?file=' + encodeURIComponent(relPath), { headers: adminHeaders(false) }).then((r) => r.json()).catch(() => null);
        $('fallbackDiff').textContent = gitRes?.diff || '(离线模式：无 Git Diff 输出)';
      }
    }

    async function loadTree(rel = '') {
      if (!$('adminKeyInput').value.trim()) {
        $('fileTree').textContent = '请先在右上角填入 PI_ADMIN_KEY';
        return;
      }
      curDir = rel;
      $('cwdText').textContent = rel || '.';
      await refreshGitMeta();
      const r = await fetch(adminBase + '/files?path=' + encodeURIComponent(rel), { headers: adminHeaders(false) }).then((x) => x.json()).catch(() => null);
      const box = $('fileTree');
      box.innerHTML = '';
      if (!r || !r.ok) { box.textContent = r?.error || '读取失败'; return; }
      if (r.workspaceDir) workspaceAbsDir = r.workspaceDir;
      for (const ent of (r.entries || [])) {
        const row = document.createElement('div');
        row.className = 'tree-item' + (ent.path === activeFile ? ' active' : '');
        const badge = gitStatusMap.get(ent.path);
        row.innerHTML = '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + (ent.type === 'dir' ? '📁 ' : '📄 ') + esc(ent.name) + '</span>' + (badge ? '<span class="git-badge">' + esc(badge) + '</span>' : '');
        row.onclick = () => {
          if (ent.type === 'dir') void loadTree(ent.path);
          else void openFile(ent.path);
        };
        box.appendChild(row);
      }
    }

    async function openFile(relPath) {
      const r = await fetch(adminBase + '/file?path=' + encodeURIComponent(relPath), { headers: adminHeaders(false) }).then((x) => x.json()).catch(() => null);
      if (!r || !r.ok) { setSaveState(r?.error || '打开失败'); return; }
      if (r.isBinary) { setSaveState('二进制文件不可编辑'); return; }
      activeFile = relPath;
      activeAbsPath = r.absPath || '';
      activeEtag = r.etag || '';
      savedContent = r.content || '';
      isDirty = false;
      $('activeFilePath').textContent = relPath;
      setEditorValue(savedContent, mapMonacoLang(relPath));
      $('conflictBar').classList.remove('show');
      setSaveState('已加载', 'ok');
      switchTab('editor');
      void loadTree(curDir);
    }

    async function saveFile(force = false) {
      if (!activeFile) return;
      setSaveState('保存中…');
      const content = getEditorValue();
      const resp = await fetch(adminBase + '/file', {
        method: 'PUT',
        headers: adminHeaders(true),
        body: JSON.stringify({ path: activeFile, content, expectedEtag: activeEtag, force }),
      });
      const data = await resp.json().catch(() => ({ ok: false, error: 'HTTP ' + resp.status }));
      if (resp.status === 409) {
        $('conflictMsg').textContent = data.error || '文件已被外部修改（409 冲突）';
        $('conflictBar').classList.add('show');
        setSaveState('保存冲突 (409)', 'dirty');
        return;
      }
      if (!resp.ok || !data.ok) {
        setSaveState(data.error || '保存失败', 'dirty');
        return;
      }
      activeEtag = data.etag || '';
      savedContent = content;
      isDirty = false;
      $('conflictBar').classList.remove('show');
      setSaveState('已保存 ' + new Date().toTimeString().slice(0, 8), 'ok');
      void refreshGitMeta();
    }

    async function runExec() {
      const cmd = $('execInput').value.trim();
      if (!cmd) return;
      const out = $('execOut');
      out.classList.add('show');
      out.textContent = '$ ' + cmd + '\\n执行中…';
      const r = await fetch(adminBase + '/exec', {
        method: 'POST', headers: adminHeaders(true), body: JSON.stringify({ command: cmd }),
      }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
      out.textContent = '$ ' + cmd + ' (exit=' + r.exitCode + ')\\n' + (r.stdout || '') + (r.stderr ? '\\n[stderr]\\n' + r.stderr : '') + (r.error ? '\\n[error] ' + r.error : '');
    }

    $('fallbackEditor').addEventListener('input', () => {
      if (!isDirty) { isDirty = true; setSaveState('未保存 *', 'dirty'); }
    });
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void saveFile(false); }
    });
    $('unsavedDiffBtn').onclick = () => {
      if (!activeFile) return;
      switchTab('diff');
      void openMonacoDiffForFile(activeFile);
    };
    $('diffSplitBtn').onclick = () => {
      diffSideBySide = true;
      $('diffSplitBtn').classList.add('active-btn');
      $('diffInlineBtn').classList.remove('active-btn');
      if (diffEditor) diffEditor.updateOptions({ renderSideBySide: true });
    };
    $('diffInlineBtn').onclick = () => {
      diffSideBySide = false;
      $('diffInlineBtn').classList.add('active-btn');
      $('diffSplitBtn').classList.remove('active-btn');
      if (diffEditor) diffEditor.updateOptions({ renderSideBySide: false });
    };
    $('diffRefreshBtn').onclick = () => void loadChangedFileChips();
    $('saveFileBtn').onclick = () => void saveFile(false);
    $('forceSaveBtn').onclick = () => void saveFile(true);
    $('reloadConflictBtn').onclick = () => { if (activeFile) void openFile(activeFile); };
    $('reloadFileBtn').onclick = () => { if (activeFile) void openFile(activeFile); };
    $('deleteFileBtn').onclick = async () => {
      if (!activeFile || !confirm('确认删除 ' + activeFile + ' ？')) return;
      await fetch(adminBase + '/file?path=' + encodeURIComponent(activeFile), { method: 'DELETE', headers: adminHeaders(false) });
      activeFile = ''; activeAbsPath = ''; activeEtag = ''; savedContent = ''; $('activeFilePath').textContent = '未选择文件'; setEditorValue('', 'plaintext');
      void loadTree(curDir);
    };
    $('newFileBtn').onclick = async () => {
      const name = prompt('输入新文件路径（相对于当前目录 ' + (curDir || '.') + '）：');
      if (!name) return;
      const full = curDir ? (curDir + '/' + name.replace(/^\\/+/, '')) : name.replace(/^\\/+/, '');
      const r = await fetch(adminBase + '/file/create', {
        method: 'POST', headers: adminHeaders(true), body: JSON.stringify({ path: full, kind: 'file', content: '' }),
      }).then((x) => x.json());
      if (r.ok) { await loadTree(curDir); await openFile(full); }
      else alert(r.error || '创建失败');
    };
    $('parentDirBtn').onclick = () => { const p = curDir.split('/').filter(Boolean); p.pop(); void loadTree(p.join('/')); };
    $('refreshTreeBtn').onclick = () => void loadTree(curDir);
    $('execRunBtn').onclick = () => void runExec();
    $('execInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void runExec(); } });

    void initMonaco().then(() => {
      const qs = new URLSearchParams(location.search);
      const initFile = qs.get('file') || '';
      const initTab = qs.get('tab') || '';
      void loadTree('').then(() => {
        if (initFile) void openFile(initFile);
        if (initTab === 'diff') switchTab('diff');
      });
    });
  </script>
</body>
</html>`;
}
