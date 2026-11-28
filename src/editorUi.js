/**
 * @file src/editorUi.js
 * @description Standalone browser Code Editor & Git Diff site (v0.6.0) served at
 * `GET /pi/editor/:room/:nodeId` (zero external CDN dependencies).
 *
 * Features:
 * - Zero-dependency syntax highlighting (TS/JS/JSON/HTML/CSS/Python/Bash/Markdown/YAML/SQL)
 *   via scroll-synced transparent-textarea overlay + line-number gutter + Ln/Col status bar.
 * - Tab / Shift+Tab indentation, Ctrl+S save with SHA-256 optimistic lock (409 conflict banner),
 *   word-wrap toggle, and in-file quick find.
 * - Rich Git Diff view with Unified & Side-by-Side Split modes, parsed old/new line numbers,
 *   colorized +/- bands, hunk headers, clickable changed-file chips, and unsaved-buffer diff.
 */

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function renderStandaloneEditorHtml({ room, nodeId }) {
  const safeRoom = escapeHtml(room);
  const safeNode = escapeHtml(nodeId);
  const bootstrapJson = JSON.stringify({ room, nodeId }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Workspace Editor & Diff · ${safeRoom} / ${safeNode}</title>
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
      --danger: #dc2626; --ok: #059669; --warn-bg: #fffbeb; --warn-border: #f59e0b; --warn-text: #92400e;
      --ed-bg: #ffffff; --ed-text: #1e293b; --ed-gutter-bg: #f8fafc; --ed-gutter-text: #94a3b8; --ed-caret: #0f172a;
      --tok-kw: #7c3aed; --tok-str: #047857; --tok-num: #c2410c; --tok-com: #94a3b8;
      --tok-fn: #1d4ed8; --tok-type: #0e7490; --tok-key: #0369a1; --tok-tag: #be123c;
      --diff-add-bg: rgba(16, 185, 129, 0.14); --diff-add-gutter: rgba(16, 185, 129, 0.28); --diff-add-text: #065f46;
      --diff-del-bg: rgba(239, 68, 68, 0.13); --diff-del-gutter: rgba(239, 68, 68, 0.25); --diff-del-text: #991b1b;
      --diff-hunk-bg: rgba(37, 99, 235, 0.10); --diff-hunk-text: #1d4ed8;
      --code-bg: #0f172a; --code-text: #e2e8f0;
    }
    [data-theme="dark"] {
      --bg: #0b1120; --panel: #0f172a; --panel-alt: #1e293b; --border: #334155;
      --text: #f1f5f9; --muted: #94a3b8; --accent: #3b82f6; --accent-hover: #60a5fa;
      --danger: #ef4444; --ok: #10b981; --warn-bg: rgba(120, 53, 15, 0.35); --warn-border: #d97706; --warn-text: #fde68a;
      --ed-bg: #0d1321; --ed-text: #e2e8f0; --ed-gutter-bg: #0a0f1c; --ed-gutter-text: #64748b; --ed-caret: #f8fafc;
      --tok-kw: #c084fc; --tok-str: #86efac; --tok-num: #fdba74; --tok-com: #64748b;
      --tok-fn: #60a5fa; --tok-type: #22d3ee; --tok-key: #7dd3fc; --tok-tag: #fb7185;
      --diff-add-bg: rgba(16, 185, 129, 0.16); --diff-add-gutter: rgba(16, 185, 129, 0.32); --diff-add-text: #86efac;
      --diff-del-bg: rgba(239, 68, 68, 0.16); --diff-del-gutter: rgba(239, 68, 68, 0.32); --diff-del-text: #fca5a5;
      --diff-hunk-bg: rgba(59, 130, 246, 0.16); --diff-hunk-text: #93c5fd;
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
    /* Syntax-highlighted editor with line-number gutter */
    .editor-shell { flex: 1; display: flex; min-height: 0; position: relative; background: var(--ed-bg); overflow: hidden; }
    .gutter {
      width: 50px; flex-shrink: 0; overflow: hidden; padding: 12px 8px 12px 4px; text-align: right;
      background: var(--ed-gutter-bg); color: var(--ed-gutter-text); border-right: 1px solid var(--border);
      font: 13px/1.6 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; user-select: none; white-space: pre;
    }
    .code-stage { flex: 1; position: relative; min-width: 0; min-height: 0; overflow: hidden; }
    .code-hl, .code-input {
      position: absolute; inset: 0; margin: 0; padding: 12px 14px; border: none; outline: none;
      font: 13px/1.6 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      tab-size: 2; letter-spacing: 0; white-space: pre; overflow: auto;
    }
    .code-stage.wrap .code-hl, .code-stage.wrap .code-input { white-space: pre-wrap; word-break: break-word; overflow-x: hidden; }
    .code-hl { pointer-events: none; color: var(--ed-text); z-index: 1; }
    .code-input {
      background: transparent; color: transparent; caret-color: var(--ed-caret);
      resize: none; z-index: 2; -webkit-text-fill-color: transparent;
    }
    .code-input::selection { background: rgba(59, 130, 246, 0.35); }
    .tok-kw { color: var(--tok-kw); font-weight: 600; }
    .tok-str { color: var(--tok-str); }
    .tok-num { color: var(--tok-num); }
    .tok-com { color: var(--tok-com); font-style: italic; }
    .tok-fn { color: var(--tok-fn); }
    .tok-type { color: var(--tok-type); }
    .tok-key { color: var(--tok-key); }
    .tok-tag { color: var(--tok-tag); }
    .status-bar { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 4px 12px; background: var(--panel-alt); border-top: 1px solid var(--border); font-size: 11px; font-family: ui-monospace, monospace; color: var(--muted); }
    /* Rich Diff View (Unified + Split) */
    .diff-files-bar { display: flex; flex-wrap: wrap; gap: 6px; padding: 6px 12px; background: var(--panel-alt); border-bottom: 1px solid var(--border); max-height: 76px; overflow-y: auto; }
    .diff-file-chip { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 6px; border: 1px solid var(--border); background: var(--panel); font: 11px ui-monospace, monospace; cursor: pointer; }
    .diff-file-chip:hover { border-color: var(--accent); }
    .stat-add { color: var(--ok); font-weight: 700; }
    .stat-del { color: var(--danger); font-weight: 700; }
    .diff-container { flex: 1; overflow: auto; background: var(--ed-bg); font: 12.5px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
    .diff-file-block { border-bottom: 1px solid var(--border); }
    .diff-file-header { position: sticky; top: 0; z-index: 3; display: flex; align-items: center; justify-content: space-between; padding: 6px 12px; background: var(--panel-alt); border-bottom: 1px solid var(--border); font-weight: 700; font-size: 12px; }
    table.diff-table { width: 100%; border-collapse: collapse; table-layout: fixed; }
    table.diff-table td { padding: 0 8px; vertical-align: top; white-space: pre-wrap; word-break: break-all; }
    td.ln { width: 46px; text-align: right; color: var(--ed-gutter-text); background: var(--ed-gutter-bg); border-right: 1px solid var(--border); user-select: none; padding: 0 6px !important; }
    td.sign { width: 20px; text-align: center; user-select: none; padding: 0 2px !important; font-weight: 700; }
    tr.d-add td.code, tr.d-add td.sign { background: var(--diff-add-bg); color: var(--diff-add-text); }
    tr.d-add td.ln { background: var(--diff-add-gutter); color: var(--diff-add-text); }
    tr.d-del td.code, tr.d-del td.sign { background: var(--diff-del-bg); color: var(--diff-del-text); }
    tr.d-del td.ln { background: var(--diff-del-gutter); color: var(--diff-del-text); }
    tr.d-hunk td { background: var(--diff-hunk-bg); color: var(--diff-hunk-text); font-weight: 600; padding: 2px 8px !important; }
    tr.d-split td.split-div { width: 1px; padding: 0 !important; background: var(--border); }
    td.cell-add { background: var(--diff-add-bg); color: var(--diff-add-text); }
    td.cell-del { background: var(--diff-del-bg); color: var(--diff-del-text); }
    td.cell-empty { background: var(--ed-gutter-bg); opacity: 0.45; }
    .exec-bar { display: flex; gap: 6px; padding: 7px 12px; background: var(--panel); border-top: 1px solid var(--border); }
    .exec-bar input { flex: 1; padding: 5px 8px; font-family: ui-monospace, monospace; font-size: 12px; }
    .exec-out { max-height: 150px; overflow: auto; margin: 0; padding: 8px 12px; background: var(--code-bg); color: var(--code-text); font: 11.5px/1.45 ui-monospace, monospace; border-top: 1px solid var(--border); display: none; white-space: pre-wrap; }
    .exec-out.show { display: block; }
  </style>
</head>
<body>
  <header>
    <div class="brand">
      <span>Workspace Editor & Diff</span>
      <span class="pill">${safeRoom} / ${safeNode}</span>
      <span class="pill" id="saveStatePill">就绪</span>
    </div>
    <div class="toolbar">
      <input id="adminKeyInput" type="password" placeholder="PI_ADMIN_KEY" style="padding:4px 8px;width:155px;font-family:ui-monospace,monospace;font-size:11px;" />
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
          <button class="active" data-tab="editor" type="button">代码编辑</button>
          <button data-tab="diff" type="button">Git Diff 视图</button>
        </div>
        <span class="pill" id="gitBranchPill">Git: -</span>
      </div>

      <!-- Tab 1: Syntax-highlighted Code Editor -->
      <div class="pane active" id="pane-editor">
        <div class="editor-bar">
          <span id="activeFilePath" style="font-family:ui-monospace,monospace;font-weight:600;">未选择文件</span>
          <div style="display:flex;flex-wrap:wrap;gap:5px;align-items:center;">
            <input id="findInput" type="text" placeholder="查找 (Enter)" style="padding:3px 7px;width:130px;font-size:11px;" />
            <button id="wrapBtn" type="button">换行</button>
            <button id="unsavedDiffBtn" type="button">未保存 Diff</button>
            <button id="reloadFileBtn" type="button">重载</button>
            <button id="saveFileBtn" class="primary" type="button">保存 (Ctrl+S)</button>
            <button id="deleteFileBtn" class="danger" type="button">删除</button>
          </div>
        </div>
        <div class="editor-shell">
          <div class="gutter" id="lineGutter">1</div>
          <div class="code-stage" id="codeStage">
            <pre class="code-hl" id="codeHighlight" aria-hidden="true"></pre>
            <textarea id="editorArea" class="code-input" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off" placeholder="在左侧点击文件开始编辑，或点「+ 新建」创建文件…"></textarea>
          </div>
        </div>
        <div class="status-bar">
          <span id="cursorPos">Ln 1, Col 1</span>
          <span id="langBadge">Plain Text</span>
        </div>
      </div>

      <!-- Tab 2: Rich Unified / Side-by-Side Diff Viewer -->
      <div class="pane" id="pane-diff">
        <div class="editor-bar">
          <span id="diffHeaderText" style="font-family:ui-monospace,monospace;font-weight:600;">工作区全部 Git Diff</span>
          <div style="display:flex;flex-wrap:wrap;gap:5px;">
            <button id="modeUnifiedBtn" class="active-btn" type="button">Unified</button>
            <button id="modeSplitBtn" type="button">Split 并排</button>
            <button id="diffAllBtn" type="button">全部 Diff</button>
            <button id="diffCurBtn" type="button">当前文件</button>
            <button id="refreshDiffBtn" class="primary" type="button">刷新</button>
          </div>
        </div>
        <div class="diff-files-bar" id="diffFilesBar" style="display:none;"></div>
        <div id="diffContainer" class="diff-container">
          <div style="padding:14px;color:var(--muted);">点击「刷新」查看彩色行号 Diff（支持 Unified 与 Split 左右并排）…</div>
        </div>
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
    const encRoom = BOOT.room.split('/').map(encodeURIComponent).join('/');
    const encNode = encodeURIComponent(BOOT.nodeId);
    const adminBase = '/pi/admin/' + encRoom + '/' + encNode;

    const $ = (id) => document.getElementById(id);
    $('backCanvasLink').href = '/room/' + encRoom;
    $('openSessionLink').href = '/pi/ui/' + encRoom + '/' + encNode;

    let curDir = '';
    let activeFile = '';
    let activeEtag = '';
    let savedContent = '';
    let isDirty = false;
    let diffViewMode = 'unified'; // 'unified' | 'split'
    let lastRawDiff = '';
    let gitStatusMap = new Map();

    $('adminKeyInput').value = sessionStorage.getItem(KEY_ADMIN) || '';
    $('adminKeyInput').addEventListener('input', (e) => sessionStorage.setItem(KEY_ADMIN, e.target.value));
    $('themeBtn').onclick = () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('atlas-hybrid-canvas:theme', next); } catch (_) {}
    };

    function adminHeaders(json = false) {
      const h = { 'X-Pi-Admin-Key': $('adminKeyInput').value.trim() };
      if (json) h['Content-Type'] = 'application/json';
      return h;
    }

    function esc(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }

    function detectLang(filePath) {
      const ext = (String(filePath || '').split('.').pop() || '').toLowerCase();
      const map = {
        ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript',
        js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
        json: 'JSON', md: 'Markdown', markdown: 'Markdown',
        html: 'HTML', htm: 'HTML', xml: 'HTML', svg: 'HTML',
        css: 'CSS', scss: 'CSS', py: 'Python', sh: 'Bash', bash: 'Bash', zsh: 'Bash',
        yml: 'YAML', yaml: 'YAML', sql: 'SQL', rs: 'Rust', go: 'Go',
      };
      return map[ext] || 'Plain Text';
    }

    // Zero-dependency single-pass regex syntax highlighter
    const KW_SET = new Set([
      'import','export','from','default','const','let','var','function','async','await','return',
      'if','else','for','while','do','switch','case','break','continue','try','catch','finally',
      'throw','new','class','extends','implements','interface','type','enum','public','private',
      'protected','readonly','static','typeof','instanceof','in','of','void','null','undefined',
      'true','false','def','elif','None','True','False','lambda','with','as','pass','yield',
      'raise','and','or','not','fn','pub','struct','impl','match','mut','use','mod','package',
      'func','defer','select','SELECT','FROM','WHERE','INSERT','UPDATE','DELETE','JOIN','CREATE',
      'TABLE','INDEX','AND','OR','NOT','NULL','ORDER','GROUP','BY','LIMIT','fi','then','done','esac'
    ]);

    function highlightCode(src, lang) {
      const text = String(src || '');
      if (!text) return '';
      if (lang === 'Plain Text') return esc(text);

      // Single-pass tokenizer avoids corrupting already-inserted HTML tags
      const tokenRe =
        lang === 'HTML'
          ? /(<!--[\s\S]*?-->|<\/?[a-zA-Z][a-zA-Z0-9-]*|"[^"\n]*"|'[^'\n]*')/g
          : lang === 'Python' || lang === 'Bash' || lang === 'YAML'
            ? /(#[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/g
            : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\`(?:\\.|[^\`\\])*\`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g;

      let out = '';
      let lastIdx = 0;
      let m;
      while ((m = tokenRe.exec(text)) !== null) {
        if (m.index > lastIdx) out += esc(text.slice(lastIdx, m.index));
        const tok = m[0];
        if (tok.startsWith('//') || tok.startsWith('/*') || tok.startsWith('#') || tok.startsWith('<!--')) {
          out += '<span class="tok-com">' + esc(tok) + '</span>';
        } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('\`')) {
          const isJsonKey = lang === 'JSON' && text.slice(m.index + tok.length).match(/^\s*:/);
          out += '<span class="' + (isJsonKey ? 'tok-key' : 'tok-str') + '">' + esc(tok) + '</span>';
        } else if (tok.startsWith('<')) {
          out += '<span class="tok-tag">' + esc(tok) + '</span>';
        } else if (/^\d/.test(tok)) {
          out += '<span class="tok-num">' + esc(tok) + '</span>';
        } else if (KW_SET.has(tok)) {
          out += '<span class="tok-kw">' + esc(tok) + '</span>';
        } else if (/^[A-Z][A-Za-z0-9_]*$/.test(tok)) {
          out += '<span class="tok-type">' + esc(tok) + '</span>';
        } else if (text[m.index + tok.length] === '(') {
          out += '<span class="tok-fn">' + esc(tok) + '</span>';
        } else {
          out += esc(tok);
        }
        lastIdx = m.index + tok.length;
      }
      if (lastIdx < text.length) out += esc(text.slice(lastIdx));
      return out + (text.endsWith('\n') ? ' ' : '');
    }

    function updateEditorRender() {
      const val = $('editorArea').value;
      const lang = detectLang(activeFile);
      $('langBadge').textContent = lang;
      $('codeHighlight').innerHTML = highlightCode(val, lang);
      const lineCount = Math.max(1, val.split('\n').length);
      let nums = '';
      for (let i = 1; i <= lineCount; i++) nums += i + (i < lineCount ? '\n' : '');
      $('lineGutter').textContent = nums;
    }

    function updateCursorPos() {
      const ta = $('editorArea');
      const before = ta.value.slice(0, ta.selectionStart || 0);
      const lines = before.split('\n');
      $('cursorPos').textContent = 'Ln ' + lines.length + ', Col ' + (lines[lines.length - 1].length + 1);
    }

    function syncScroll() {
      const ta = $('editorArea');
      $('codeHighlight').scrollTop = ta.scrollTop;
      $('codeHighlight').scrollLeft = ta.scrollLeft;
      $('lineGutter').scrollTop = ta.scrollTop;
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
      if (tabName === 'diff' && !lastRawDiff) void loadDiff(false);
    }
    document.querySelectorAll('.tab-btns button').forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });

    // ── Rich Unified & Split Diff Parser & Renderer ───────────────────────
    function parseUnifiedDiff(rawDiff) {
      const files = [];
      let curFile = null;
      let oldLn = 0;
      let newLn = 0;
      const lines = String(rawDiff || '').split('\n');
      for (const line of lines) {
        if (line.startsWith('diff --git ')) {
          const m = line.match(/diff --git a\/(.+?) b\/(.+)$/);
          curFile = { path: m ? m[2] : line.slice(11), adds: 0, dels: 0, rows: [] };
          files.push(curFile);
          continue;
        }
        if (!curFile) {
          if (line.startsWith('@@ ') || line.startsWith('+') || line.startsWith('-')) {
            curFile = { path: activeFile || 'Diff', adds: 0, dels: 0, rows: [] };
            files.push(curFile);
          } else continue;
        }
        if (line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('new file') || line.startsWith('deleted file')) {
          continue;
        }
        if (line.startsWith('@@ ')) {
          const hm = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
          oldLn = hm ? Number(hm[1]) : 1;
          newLn = hm ? Number(hm[2]) : 1;
          curFile.rows.push({ kind: 'hunk', text: line });
        } else if (line.startsWith('+')) {
          curFile.adds++;
          curFile.rows.push({ kind: 'add', oldLn: '', newLn: newLn++, text: line.slice(1) });
        } else if (line.startsWith('-')) {
          curFile.dels++;
          curFile.rows.push({ kind: 'del', oldLn: oldLn++, newLn: '', text: line.slice(1) });
        } else if (line.startsWith(' ')) {
          curFile.rows.push({ kind: 'ctx', oldLn: oldLn++, newLn: newLn++, text: line.slice(1) });
        }
      }
      return files;
    }

    function renderDiffFiles(rawDiff) {
      lastRawDiff = rawDiff;
      const container = $('diffContainer');
      const chipsBar = $('diffFilesBar');
      const files = parseUnifiedDiff(rawDiff);
      if (files.length === 0) {
        chipsBar.style.display = 'none';
        container.innerHTML = '<div style="padding:14px;color:var(--muted);">暂无未提交的 Diff 改动</div>';
        return;
      }

      chipsBar.style.display = 'flex';
      chipsBar.innerHTML = '';
      container.innerHTML = '';

      files.forEach((f, idx) => {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'diff-file-chip';
        chip.innerHTML = '<span>' + esc(f.path) + '</span><span class="stat-add">+' + f.adds + '</span><span class="stat-del">-' + f.dels + '</span>';
        chip.onclick = () => document.getElementById('diff-file-' + idx)?.scrollIntoView({ behavior: 'smooth' });
        chipsBar.appendChild(chip);

        const block = document.createElement('div');
        block.className = 'diff-file-block';
        block.id = 'diff-file-' + idx;

        const hdr = document.createElement('div');
        hdr.className = 'diff-file-header';
        hdr.innerHTML = '<span>' + esc(f.path) + ' <span class="stat-add">+' + f.adds + '</span> <span class="stat-del">-' + f.dels + '</span></span>';
        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.textContent = '在编辑器打开';
        editBtn.onclick = () => void openFile(f.path);
        hdr.appendChild(editBtn);
        block.appendChild(hdr);

        const tbl = document.createElement('table');
        tbl.className = 'diff-table';
        const tbody = document.createElement('tbody');

        if (diffViewMode === 'unified') {
          for (const r of f.rows) {
            const tr = document.createElement('tr');
            if (r.kind === 'hunk') {
              tr.className = 'd-hunk';
              tr.innerHTML = '<td colspan="4">' + esc(r.text) + '</td>';
            } else {
              tr.className = r.kind === 'add' ? 'd-add' : r.kind === 'del' ? 'd-del' : '';
              const sign = r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' ';
              tr.innerHTML =
                '<td class="ln">' + r.oldLn + '</td>' +
                '<td class="ln">' + r.newLn + '</td>' +
                '<td class="sign">' + sign + '</td>' +
                '<td class="code">' + esc(r.text) + '</td>';
            }
            tbody.appendChild(tr);
          }
        } else {
          // Side-by-side split view pairing contiguous del/add runs
          let i = 0;
          while (i < f.rows.length) {
            const r = f.rows[i];
            if (r.kind === 'hunk') {
              const tr = document.createElement('tr');
              tr.className = 'd-hunk';
              tr.innerHTML = '<td colspan="5">' + esc(r.text) + '</td>';
              tbody.appendChild(tr);
              i++;
            } else if (r.kind === 'ctx') {
              const tr = document.createElement('tr');
              tr.className = 'd-split';
              tr.innerHTML =
                '<td class="ln">' + r.oldLn + '</td><td>' + esc(r.text) + '</td>' +
                '<td class="split-div"></td>' +
                '<td class="ln">' + r.newLn + '</td><td>' + esc(r.text) + '</td>';
              tbody.appendChild(tr);
              i++;
            } else {
              const dels = [];
              const adds = [];
              while (i < f.rows.length && f.rows[i].kind === 'del') dels.push(f.rows[i++]);
              while (i < f.rows.length && f.rows[i].kind === 'add') adds.push(f.rows[i++]);
              const maxLen = Math.max(dels.length, adds.length);
              for (let k = 0; k < maxLen; k++) {
                const d = dels[k];
                const a = adds[k];
                const tr = document.createElement('tr');
                tr.className = 'd-split';
                tr.innerHTML =
                  '<td class="ln">' + (d ? d.oldLn : '') + '</td>' +
                  '<td class="' + (d ? 'cell-del' : 'cell-empty') + '">' + (d ? esc(d.text) : '') + '</td>' +
                  '<td class="split-div"></td>' +
                  '<td class="ln">' + (a ? a.newLn : '') + '</td>' +
                  '<td class="' + (a ? 'cell-add' : 'cell-empty') + '">' + (a ? esc(a.text) : '') + '</td>';
                tbody.appendChild(tr);
              }
            }
          }
        }
        tbl.appendChild(tbody);
        block.appendChild(tbl);
        container.appendChild(block);
      });
    }

    // Simple line diff for unsaved buffer vs last saved file content
    function buildLocalUnsavedDiff(fileName, oldText, newText) {
      const a = oldText.split('\n');
      const b = newText.split('\n');
      const out = ['diff --git a/' + fileName + ' b/' + fileName, '@@ -1,' + a.length + ' +1,' + b.length + ' @@ (unsaved buffer)'];
      const max = Math.max(a.length, b.length);
      let changed = false;
      for (let i = 0; i < max; i++) {
        if (a[i] === b[i]) {
          if (a[i] !== undefined) out.push(' ' + a[i]);
        } else {
          changed = true;
          if (a[i] !== undefined) out.push('-' + a[i]);
          if (b[i] !== undefined) out.push('+' + b[i]);
        }
      }
      return changed ? out.join('\n') : '';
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
      activeEtag = r.etag || '';
      savedContent = r.content || '';
      isDirty = false;
      $('activeFilePath').textContent = relPath;
      $('editorArea').value = savedContent;
      $('conflictBar').classList.remove('show');
      updateEditorRender();
      updateCursorPos();
      setSaveState('已加载', 'ok');
      switchTab('editor');
      void loadTree(curDir);
    }

    async function saveFile(force = false) {
      if (!activeFile) return;
      setSaveState('保存中…');
      const resp = await fetch(adminBase + '/file', {
        method: 'PUT',
        headers: adminHeaders(true),
        body: JSON.stringify({ path: activeFile, content: $('editorArea').value, expectedEtag: activeEtag, force }),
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
      savedContent = $('editorArea').value;
      isDirty = false;
      $('conflictBar').classList.remove('show');
      setSaveState('已保存 ' + new Date().toTimeString().slice(0, 8), 'ok');
      void refreshGitMeta();
    }

    async function loadDiff(onlyActiveFile = false) {
      const q = onlyActiveFile && activeFile ? '?file=' + encodeURIComponent(activeFile) : '';
      $('diffHeaderText').textContent = onlyActiveFile && activeFile ? ('单文件 Git Diff: ' + activeFile) : '工作区全部 Git Diff';
      const r = await fetch(adminBase + '/git' + q, { headers: adminHeaders(false) }).then((x) => x.json()).catch(() => null);
      if (!r || !r.ok || !r.isGitRepo) {
        $('diffFilesBar').style.display = 'none';
        $('diffContainer').innerHTML = '<div style="padding:14px;color:var(--muted);">当前工作区不是 Git 仓库（可在编辑器点「未保存 Diff」对比本地改动）</div>';
        return;
      }
      renderDiffFiles(r.diff || '');
    }

    async function runExec() {
      const cmd = $('execInput').value.trim();
      if (!cmd) return;
      const out = $('execOut');
      out.classList.add('show');
      out.textContent = '$ ' + cmd + '\n执行中…';
      const r = await fetch(adminBase + '/exec', {
        method: 'POST', headers: adminHeaders(true), body: JSON.stringify({ command: cmd }),
      }).then((x) => x.json()).catch((e) => ({ ok: false, error: String(e) }));
      out.textContent = '$ ' + cmd + ' (exit=' + r.exitCode + ')\n' + (r.stdout || '') + (r.stderr ? '\n[stderr]\n' + r.stderr : '') + (r.error ? '\n[error] ' + r.error : '');
    }

    const ta = $('editorArea');
    ta.addEventListener('input', () => {
      updateEditorRender();
      updateCursorPos();
      if (!isDirty) { isDirty = true; setSaveState('未保存 *', 'dirty'); }
    });
    ta.addEventListener('scroll', syncScroll);
    ta.addEventListener('click', updateCursorPos);
    ta.addEventListener('keyup', updateCursorPos);
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        ta.value = ta.value.slice(0, start) + '  ' + ta.value.slice(end);
        ta.selectionStart = ta.selectionEnd = start + 2;
        updateEditorRender();
        if (!isDirty) { isDirty = true; setSaveState('未保存 *', 'dirty'); }
      }
    });

    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void saveFile(false); }
    });
    $('wrapBtn').onclick = () => {
      const wrapped = $('codeStage').classList.toggle('wrap');
      $('wrapBtn').classList.toggle('active-btn', wrapped);
    };
    $('findInput').addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      const needle = $('findInput').value;
      if (!needle) return;
      const pos = ta.value.indexOf(needle, (ta.selectionEnd || 0));
      const idx = pos !== -1 ? pos : ta.value.indexOf(needle, 0);
      if (idx !== -1) {
        ta.focus();
        ta.setSelectionRange(idx, idx + needle.length);
        updateCursorPos();
      }
    });
    $('unsavedDiffBtn').onclick = () => {
      if (!activeFile) return;
      $('diffHeaderText').textContent = '未保存缓冲 Diff: ' + activeFile;
      switchTab('diff');
      renderDiffFiles(buildLocalUnsavedDiff(activeFile, savedContent, ta.value));
    };
    $('modeUnifiedBtn').onclick = () => {
      diffViewMode = 'unified';
      $('modeUnifiedBtn').classList.add('active-btn');
      $('modeSplitBtn').classList.remove('active-btn');
      if (lastRawDiff) renderDiffFiles(lastRawDiff);
    };
    $('modeSplitBtn').onclick = () => {
      diffViewMode = 'split';
      $('modeSplitBtn').classList.add('active-btn');
      $('modeUnifiedBtn').classList.remove('active-btn');
      if (lastRawDiff) renderDiffFiles(lastRawDiff);
    };
    $('saveFileBtn').onclick = () => void saveFile(false);
    $('forceSaveBtn').onclick = () => void saveFile(true);
    $('reloadConflictBtn').onclick = () => { if (activeFile) void openFile(activeFile); };
    $('reloadFileBtn').onclick = () => { if (activeFile) void openFile(activeFile); };
    $('deleteFileBtn').onclick = async () => {
      if (!activeFile || !confirm('确认删除 ' + activeFile + ' ？')) return;
      await fetch(adminBase + '/file?path=' + encodeURIComponent(activeFile), { method: 'DELETE', headers: adminHeaders(false) });
      activeFile = ''; activeEtag = ''; savedContent = ''; $('activeFilePath').textContent = '未选择文件'; ta.value = ''; updateEditorRender();
      void loadTree(curDir);
    };
    $('newFileBtn').onclick = async () => {
      const name = prompt('输入新文件路径（相对于当前目录 ' + (curDir || '.') + '）：');
      if (!name) return;
      const full = curDir ? (curDir + '/' + name.replace(/^\/+/, '')) : name.replace(/^\/+/, '');
      const r = await fetch(adminBase + '/file/create', {
        method: 'POST', headers: adminHeaders(true), body: JSON.stringify({ path: full, kind: 'file', content: '' }),
      }).then((x) => x.json());
      if (r.ok) { await loadTree(curDir); await openFile(full); }
      else alert(r.error || '创建失败');
    };
    $('parentDirBtn').onclick = () => { const p = curDir.split('/').filter(Boolean); p.pop(); void loadTree(p.join('/')); };
    $('refreshTreeBtn').onclick = () => void loadTree(curDir);
    $('diffAllBtn').onclick = () => void loadDiff(false);
    $('diffCurBtn').onclick = () => void loadDiff(true);
    $('refreshDiffBtn').onclick = () => void loadDiff(false);
    $('execRunBtn').onclick = () => void runExec();
    $('execInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void runExec(); } });

    updateEditorRender();
    const qs = new URLSearchParams(location.search);
    const initFile = qs.get('file') || '';
    const initTab = qs.get('tab') || '';
    void loadTree('').then(() => {
      if (initFile) void openFile(initFile);
      if (initTab === 'diff') switchTab('diff');
    });
  </script>
</body>
</html>`;
}
