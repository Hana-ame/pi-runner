/**
 * @file src/editorUi.js
 * @description Standalone browser File Editor & Git Diff site served at
 * `GET /pi/editor/:room/:nodeId` (decoupled from the single-session chat UI at `/pi/ui/:room/:nodeId`
 * to prevent state/focus conflicts).
 *
 * Features:
 * - Zero external dependencies, zero embedded secrets (shares `atlas-pi-admin-key` in sessionStorage).
 * - Deep-link support: `?file=path/to/file.ts` and `?tab=diff`.
 * - Optimistic concurrency lock (`expectedEtag`) with 409 conflict banner ("Reload latest" vs "Force overwrite")
 *   so edits never silently clobber Pi Agent's concurrent writes.
 * - Colorized Git Diff tab, Worktrees display, file create/delete, and optional bounded workspace command runner.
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
      --code-bg: #0f172a; --code-text: #e2e8f0;
    }
    [data-theme="dark"] {
      --bg: #0b1120; --panel: #0f172a; --panel-alt: #1e293b; --border: #334155;
      --text: #f1f5f9; --muted: #94a3b8; --accent: #3b82f6; --accent-hover: #60a5fa;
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
    button.danger { border-color: var(--danger); color: var(--danger); }
    a.link-btn { text-decoration: none; color: var(--text); padding: 4px 9px; border: 1px solid var(--border); border-radius: 6px; font-size: 12px; background: var(--panel); }
    .conflict-bar { display: none; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 14px; background: var(--warn-bg); border-bottom: 1px solid var(--warn-border); color: var(--warn-text); font-size: 12px; }
    .conflict-bar.show { display: flex; }
    main { flex: 1; display: grid; grid-template-columns: 270px 1fr; min-height: 0; }
    @media (max-width: 820px) { main { grid-template-columns: 1fr; } .tree-col { max-height: 200px; border-right: none; border-bottom: 1px solid var(--border); } }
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
    .editor-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 12px; background: var(--panel); border-bottom: 1px solid var(--border); font-size: 12px; }
    .editor-area { flex: 1; width: 100%; border: none; border-radius: 0; padding: 12px 14px; resize: none; outline: none; background: var(--code-bg); color: var(--code-text); font: 13px/1.55 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; tab-size: 2; }
    .diff-view { flex: 1; margin: 0; padding: 12px 14px; overflow: auto; background: var(--code-bg); color: var(--code-text); font: 12.5px/1.55 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; word-break: break-word; }
    .diff-add { color: #4ade80; }
    .diff-del { color: #f87171; }
    .diff-hunk { color: #60a5fa; font-weight: 600; }
    .exec-bar { display: flex; gap: 6px; padding: 8px 12px; background: var(--panel); border-top: 1px solid var(--border); }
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
      <input id="adminKeyInput" type="password" placeholder="PI_ADMIN_KEY" style="padding:4px 8px;width:160px;font-family:ui-monospace,monospace;font-size:11px;" />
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
          <button class="active" data-tab="editor" type="button">文件编辑</button>
          <button data-tab="diff" type="button">Git Diff</button>
        </div>
        <span class="pill" id="gitBranchPill">Git: -</span>
      </div>

      <div class="pane active" id="pane-editor">
        <div class="editor-bar">
          <span id="activeFilePath" style="font-family:ui-monospace,monospace;font-weight:600;">未选择文件</span>
          <div style="display:flex;gap:6px;">
            <button id="reloadFileBtn" type="button">重载</button>
            <button id="saveFileBtn" class="primary" type="button">保存 (Ctrl+S)</button>
            <button id="deleteFileBtn" class="danger" type="button">删除</button>
          </div>
        </div>
        <textarea id="editorArea" class="editor-area" spellcheck="false" placeholder="在左侧点击文件开始编辑，或点「+ 新建」创建文件…"></textarea>
      </div>

      <div class="pane" id="pane-diff">
        <div class="editor-bar">
          <span id="diffHeaderText" style="font-family:ui-monospace,monospace;">工作区全部 Git Diff</span>
          <div style="display:flex;gap:6px;">
            <button id="diffAllBtn" type="button">全部 Diff</button>
            <button id="diffCurBtn" type="button">当前文件 Diff</button>
            <button id="refreshDiffBtn" class="primary" type="button">刷新 Diff</button>
          </div>
        </div>
        <pre id="diffView" class="diff-view">点击「刷新 Diff」查看工作区改动…</pre>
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
    let isDirty = false;
    let gitStatusMap = new Map();

    $('adminKeyInput').value = sessionStorage.getItem(KEY_ADMIN) || '';
    $('adminKeyInput').addEventListener('input', (e) => {
      sessionStorage.setItem(KEY_ADMIN, e.target.value);
    });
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

    function setSaveState(text, cls = '') {
      const p = $('saveStatePill');
      p.textContent = text;
      p.className = 'pill ' + cls;
    }

    function switchTab(tabName) {
      document.querySelectorAll('.tab-btns button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
      document.querySelectorAll('.pane').forEach((p) => p.classList.remove('active'));
      $('pane-' + tabName).classList.add('active');
      if (tabName === 'diff') void loadDiff(false);
    }
    document.querySelectorAll('.tab-btns button').forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });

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
      isDirty = false;
      $('activeFilePath').textContent = relPath;
      $('editorArea').value = r.content || '';
      $('conflictBar').classList.remove('show');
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
      isDirty = false;
      $('conflictBar').classList.remove('show');
      setSaveState('已保存 ' + new Date().toTimeString().slice(0, 8), 'ok');
      void refreshGitMeta();
    }

    async function loadDiff(onlyActiveFile = false) {
      const q = onlyActiveFile && activeFile ? '?file=' + encodeURIComponent(activeFile) : '';
      $('diffHeaderText').textContent = onlyActiveFile && activeFile ? ('单文件 Diff: ' + activeFile) : '工作区全部 Git Diff';
      const r = await fetch(adminBase + '/git' + q, { headers: adminHeaders(false) }).then((x) => x.json()).catch(() => null);
      if (!r || !r.ok || !r.isGitRepo) {
        $('diffView').textContent = '当前工作区不是 Git 仓库';
        return;
      }
      const raw = r.diff || '暂无未提交的 Diff 改动';
      $('diffView').innerHTML = raw.split('\\n').map((line) => {
        if (line.startsWith('+') && !line.startsWith('+++')) return '<span class="diff-add">' + esc(line) + '</span>';
        if (line.startsWith('-') && !line.startsWith('---')) return '<span class="diff-del">' + esc(line) + '</span>';
        if (line.startsWith('@@')) return '<span class="diff-hunk">' + esc(line) + '</span>';
        return esc(line);
      }).join('\\n');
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

    $('editorArea').addEventListener('input', () => {
      if (!isDirty) { isDirty = true; setSaveState('未保存 *', 'dirty'); }
    });
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void saveFile(false); }
    });
    $('saveFileBtn').onclick = () => void saveFile(false);
    $('forceSaveBtn').onclick = () => void saveFile(true);
    $('reloadConflictBtn').onclick = () => { if (activeFile) void openFile(activeFile); };
    $('reloadFileBtn').onclick = () => { if (activeFile) void openFile(activeFile); };
    $('deleteFileBtn').onclick = async () => {
      if (!activeFile || !confirm('确认删除 ' + activeFile + ' ？')) return;
      await fetch(adminBase + '/file?path=' + encodeURIComponent(activeFile), { method: 'DELETE', headers: adminHeaders(false) });
      activeFile = ''; activeEtag = ''; $('activeFilePath').textContent = '未选择文件'; $('editorArea').value = '';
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
    $('diffAllBtn').onclick = () => void loadDiff(false);
    $('diffCurBtn').onclick = () => void loadDiff(true);
    $('refreshDiffBtn').onclick = () => void loadDiff(false);
    $('execRunBtn').onclick = () => void runExec();
    $('execInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); void runExec(); } });

    // Handle deep links: ?file=src/a.ts or ?tab=diff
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
