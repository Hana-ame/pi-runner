// overview-app.js — State, auth, event bindings & polling for pi-runner overview
  (() => {
    const BOOT = window.__PI_OVERVIEW_BOOT__ || {"standalonePreview":false,"room":"__PI_ROOM_RAW__"};
    const KEY_STORAGES = ['atlas-pi-admin-key', 'pi_runner_admin_key'];
    const $ = (id) => document.getElementById(id);

    let alignMode = 'aligned'; // 'aligned' | 'independent'
    let scaleMode = 'duration'; // 'duration' | 'turns' | 'calls'
    let statusFilter = 'all';
    let globalQuery = '';
    let useDemo = BOOT.standalonePreview;
    let sessions = []; // overview session items
    let expandedKeys = new Set();
    let detailCache = new Map(); // key -> full detail with entries
    let rowSearchMap = new Map(); // key -> search text
    let rowKindFilterMap = new Map(); // key -> 'all'|'tool'|'assistant'|'input'|'context'|'idle'
    let expandedEntryIds = new Set();
    let sseAbort = null;
    let refreshTimer = null;

    // ── Helpers ──
    function esc(s) {
      return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function fmtDuration(ms) {
      const n = Math.max(0, Math.round(Number(ms || 0)));
      if (n < 1000) return n + 'ms';
      const sec = Math.floor(n / 1000);
      if (sec < 60) return (n / 1000).toFixed(1) + 's';
      const m = Math.floor(sec / 60);
      const s = sec % 60;
      if (m < 60) return m + 'm ' + String(s).padStart(2, '0') + 's';
      const h = Math.floor(m / 60);
      return h + 'h ' + String(m % 60).padStart(2, '0') + 'm';
    }

    function fmtClock(ms) {
      const d = new Date(ms);
      return d.toTimeString().slice(0, 8);
    }

    function fmtTokens(n) {
      const v = Number(n || 0);
      if (v >= 1_000_000) return (v / 1_000_000).toFixed(2) + 'M';
      if (v >= 1_000) return (v / 1_000).toFixed(1) + 'k';
      return String(v);
    }

    function fmtCost(usd) {
      const v = Number(usd || 0);
      if (v <= 0) return '$0.00';
      if (v < 0.01) return '$' + v.toFixed(4);
      return '$' + v.toFixed(2);
    }

    function sessionKey(s) { return s.room + '::' + s.nodeId; }
    function roomViewUrl(roomName) {
      const encRoom = String(roomName || '').split('/').map(encodeURIComponent).join('/');
      return '/room/' + encRoom;
    }
    function sessionChatUrl(s) {
      const encRoom = s.room.split('/').map(encodeURIComponent).join('/');
      return '/pi/ui/' + encRoom + '/' + encodeURIComponent(s.nodeId);
    }
    function sessionEditorUrl(s) {
      const encRoom = s.room.split('/').map(encodeURIComponent).join('/');
      return '/pi/editor/' + encRoom + '/' + encodeURIComponent(s.nodeId);
    }
    function sessionTerminalUrl(s) {
      const encRoom = s.room.split('/').map(encodeURIComponent).join('/');
      return '/pi/terminal/' + encRoom + '/' + encodeURIComponent(s.nodeId);
    }

    function getAdminKey() {
      const val = ($('adminKeyInput').value || '').trim();
      if (val) return val;
      for (const k of KEY_STORAGES) {
        const s = sessionStorage.getItem(k);
        if (s && s.trim()) return s.trim();
      }
      return '';
    }
    function saveAdminKey(k) {
      for (const keyName of KEY_STORAGES) {
        if (k) sessionStorage.setItem(keyName, k);
      }
    }

    // ── Built-in Demo Dataset (realistic multi-session traces with idle gaps) ──

    function bindDynamicEvents() {
      // Expand / collapse session row
      document.querySelectorAll('[data-toggle-expand]').forEach((el) => {
        el.addEventListener('click', async (ev) => {
          if (ev.target.closest('[data-open-chat]') || ev.target.closest('.tl-seg')) return;
          const key = el.getAttribute('data-toggle-expand');
          if (expandedKeys.has(key)) {
            expandedKeys.delete(key);
            renderAll();
          } else {
            expandedKeys.add(key);
            renderAll();
            if (!useDemo) await fetchSessionTraceDetail(key);
          }
        });
      });

      // Abort / Reset session actions
      document.querySelectorAll('[data-session-action]').forEach((btn) => {
        btn.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          const action = btn.getAttribute('data-session-action');
          const key = btn.getAttribute('data-skey');
          const s = sessions.find((x) => sessionKey(x) === key);
          if (!s) return;
          const adminKey = getAdminKey();
          if (!adminKey) return;
          if (action === 'reset' && !confirm('确定要重置会话 ' + s.room + '/' + s.nodeId + ' 吗？')) return;
          const encRoom = s.room.split('/').map(encodeURIComponent).join('/');
          const url = '/pi/admin/' + encRoom + '/' + encodeURIComponent(s.nodeId) + '/' + action;
          btn.disabled = true;
          try {
            await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': adminKey },
              body: JSON.stringify({}),
            });
            await fetchLiveSessions();
          } catch (_) {
          } finally {
            btn.disabled = false;
          }
        });
      });

      // Open single-session chat UI
      document.querySelectorAll('[data-open-chat]').forEach((a) => {
        a.addEventListener('click', (ev) => {
          if (useDemo) {
            ev.preventDefault();
            ev.stopPropagation();
            const key = a.getAttribute('data-open-chat');
            openDemoChatModal(key);
          }
        });
      });

      // Per-session kind filter chips
      document.querySelectorAll('[data-kf-skey]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const key = btn.getAttribute('data-kf-skey');
          rowKindFilterMap.set(key, btn.getAttribute('data-kf'));
          renderAll();
        });
      });

      // Per-session search input
      document.querySelectorAll('[data-rsearch]').forEach((inp) => {
        inp.addEventListener('input', () => {
          const key = inp.getAttribute('data-rsearch');
          rowSearchMap.set(key, inp.value);
          const s = sessions.find((x) => sessionKey(x) === key);
          const listBox = document.querySelector('[data-trace-list="' + CSS.escape(key) + '"]');
          if (s && listBox) {
            listBox.innerHTML = renderTraceRows(s, detailCache.get(key) || s);
            bindTraceRowClicks(listBox);
          }
        });
      });

      // Click trace row to expand JSON args / full output
      document.querySelectorAll('.trace-list').forEach(bindTraceRowClicks);

      // Timeline segment hover tooltip + click to jump to entry
      const tip = $('tooltip');
      document.querySelectorAll('.tl-seg').forEach((seg) => {
        seg.addEventListener('mouseenter', (ev) => {
          const lane = seg.getAttribute('data-lane');
          const laneNames = { input: '输入', model: '模型', tool: '工具', idle: '空闲 (idle)' };
          const label = seg.getAttribute('data-label') || '';
          const summary = seg.getAttribute('data-summary') || '';
          const st = Number(seg.getAttribute('data-start'));
          const en = Number(seg.getAttribute('data-end'));
          const dur = Number(seg.getAttribute('data-dur'));
          tip.innerHTML =
            '<div class="tooltip-title"><span class="swatch ' + lane + '"></span>' + esc(laneNames[lane] || lane) + ' · ' + esc(label) + '</div>'
            + '<div class="tooltip-line">' + fmtClock(st) + ' → ' + fmtClock(en) + ' (' + fmtDuration(dur) + ')</div>'
            + (summary ? '<div class="tooltip-line" style="margin-top:3px;color:var(--text);">' + esc(summary.slice(0, 140)) + '</div>' : '');
          tip.style.display = 'block';
          positionTooltip(ev);
        });
        seg.addEventListener('mousemove', positionTooltip);
        seg.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
        seg.addEventListener('click', async (ev) => {
          ev.stopPropagation();
          const key = seg.getAttribute('data-skey');
          const eid = seg.getAttribute('data-eid');
          if (!expandedKeys.has(key)) {
            expandedKeys.add(key);
            renderAll();
            if (!useDemo) await fetchSessionTraceDetail(key);
          }
          if (eid) {
            const row = document.querySelector('.trace-row[data-entry-id="' + CSS.escape(eid) + '"]');
            if (row) {
              row.scrollIntoView({ behavior: 'smooth', block: 'center' });
              row.classList.add('highlight', 'detail-open');
              expandedEntryIds.add(eid);
              setTimeout(() => row.classList.remove('highlight'), 2200);
            }
          }
        });
      });

      // Synchronized crosshair across all timelines in aligned mode
      document.querySelectorAll('.tl-widget').forEach((box) => {
        box.addEventListener('mousemove', (ev) => {
          const track = box.querySelector('.tl-track');
          if (!track) return;
          const rect = track.getBoundingClientRect();
          const relX = ev.clientX - rect.left;
          if (relX < 0 || relX > rect.width) return;
          const pct = (relX / rect.width) * 100;
          const targets = alignMode === 'aligned' ? document.querySelectorAll('.tl-widget.compact') : [box];
          targets.forEach((tBox) => {
            const tr = tBox.querySelector('.tl-track');
            const ch = tBox.querySelector('.tl-crosshair');
            if (!tr || !ch) return;
            const trLeft = tr.offsetLeft;
            const trWidth = tr.offsetWidth;
            ch.style.left = (trLeft + (pct / 100) * trWidth) + 'px';
            ch.style.display = 'block';
          });
        });
        box.addEventListener('mouseleave', () => {
          document.querySelectorAll('.tl-crosshair').forEach((ch) => { ch.style.display = 'none'; });
        });
      });
    }

    function bindTraceRowClicks(container) {
      container.querySelectorAll('.trace-row').forEach((row) => {
        row.addEventListener('click', () => {
          const eid = row.getAttribute('data-entry-id');
          if (expandedEntryIds.has(eid)) {
            expandedEntryIds.delete(eid);
            row.classList.remove('detail-open');
          } else {
            expandedEntryIds.add(eid);
            row.classList.add('detail-open');
          }
        });
      });
    }

    function positionTooltip(ev) {
      const tip = $('tooltip');
      const pad = 14;
      let left = ev.clientX + pad;
      let top = ev.clientY + pad;
      if (left + 320 > window.innerWidth) left = Math.max(10, ev.clientX - 330);
      if (top + 120 > window.innerHeight) top = Math.max(10, ev.clientY - 120);
      tip.style.left = left + 'px';
      tip.style.top = top + 'px';
    }

    // ── Demo Single-Session Chat Modal (standalone preview only) ──


    // ── Static Event Listeners ──
    $('alignModeGroup').querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('alignModeGroup').querySelectorAll('button').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        alignMode = btn.getAttribute('data-align');
        renderAll();
      });
    });

    $('scaleModeGroup').querySelectorAll('button').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('scaleModeGroup').querySelectorAll('button').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        scaleMode = btn.getAttribute('data-scale');
        renderAll();
      });
    });

    $('statusFilter').addEventListener('change', (e) => { statusFilter = e.target.value; renderAll(); });
    $('globalSearch').addEventListener('input', (e) => { globalQuery = e.target.value; renderAll(); });
    $('btnRefresh').addEventListener('click', () => {
      if (useDemo) enableDemoMode();
      else void fetchLiveSessions();
    });

    $('btnConnect').addEventListener('click', async () => {
      const k = $('adminKeyInput').value.trim();
      if (k) saveAdminKey(k);
      useDemo = false;
      const ok = await fetchLiveSessions();
      if (ok) void connectMuxStream();
    });

    $('btnToggleDemo').addEventListener('click', () => {
      if (useDemo && getAdminKey()) {
        useDemo = false;
        void fetchLiveSessions().then((ok) => { if (ok) void connectMuxStream(); });
      } else {
        enableDemoMode();
      }
    });

    $('btnTheme').addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('atlas-hybrid-canvas:theme', next); } catch (_) {}
    });

    $('chatModalClose').addEventListener('click', () => $('chatModal').classList.remove('open'));
    $('chatModal').addEventListener('click', (e) => { if (e.target === $('chatModal')) $('chatModal').classList.remove('open'); });
    $('chatModalSend').addEventListener('click', () => {
      const txt = $('chatModalInput').value.trim();
      if (!txt) return;
      const b = document.createElement('div');
      b.className = 'chat-bubble user';
      b.innerHTML = '<div class="chat-bubble-meta">USER · ' + fmtClock(Date.now()) + '</div><div>' + esc(txt) + '</div>';
      $('chatModalBody').appendChild(b);
      $('chatModalBody').scrollTop = $('chatModalBody').scrollHeight;
      $('chatModalInput').value = '';
    });

    const newBackendEl = $('newBackend');
    const newRemoteBackendEl = $('newRemoteBackend');
    if (newBackendEl && newRemoteBackendEl) {
      const syncRemoteVis = () => {
        newRemoteBackendEl.style.display = newBackendEl.value === 'remote-runner' ? '' : 'none';
      };
      newBackendEl.addEventListener('change', syncRemoteVis);
      syncRemoteVis();
    }
    const btnCreateSession = $('btnCreateSession');
    if (btnCreateSession && BOOT.room) {
      btnCreateSession.addEventListener('click', async () => {
        const nodeId = ($('newNodeId')?.value || '').trim() || ('node-' + String(sessions.length + 1));
        const backend = $('newBackend')?.value || 'pi';
        const remoteBackend = backend === 'remote-runner' ? ($('newRemoteBackend')?.value || '') : '';
        const promptText = ($('newPrompt')?.value || '').trim();
        const encRoom = BOOT.room.split('/').map(encodeURIComponent).join('/');
        const targetChatUrl = '/pi/ui/' + encRoom + '/' + encodeURIComponent(nodeId);

        if (useDemo) {
          const now = Date.now();
          const newDemo = {
            room: BOOT.room,
            nodeId,
            title: promptText || ('新会话 · ' + nodeId),
            backend,
            protocol: backend === 'pi' ? 'pi-rpc' : 'acp',
            model: backend === 'pi' ? 'deepseek-reasoner' : 'claude-sonnet-4',
            provider: backend === 'pi' ? 'deepseek' : 'anthropic',
            status: 'running',
            turnCount: 1,
            toolCallCount: 0,
            createdAt: now - 3000,
            lastActivityAt: now,
            timing: { activeMs: 3000, idleMs: 0, wallMs: 3000 },
            usage: { totalTokens: 420, costUsd: 0.002 },
            segments: [
              { id: 'in-' + now, lane: 'input', startMs: now - 3000, endMs: now - 2600, label: '用户输入', detail: promptText || '已启动会话' },
              { id: 'md-' + now, lane: 'model', startMs: now - 2600, endMs: now, label: '模型思考中', detail: backend + ' 正在处理…' },
            ],
            entries: [
              { id: 'e-in-' + now, kind: 'input', ts: now - 3000, text: promptText || ('在 Room ' + BOOT.room + ' 启动节点 ' + nodeId) },
              { id: 'e-as-' + now, kind: 'assistant', ts: now - 2000, text: '（预览模式）已为 ' + BOOT.room + '/' + nodeId + ' 创建演示会话，实际运行会直接接入 ' + targetChatUrl + '。' },
            ],
          };
          sessions = [newDemo, ...sessions];
          expandedKeys.add(sessionKey(newDemo));
          if ($('newNodeId')) $('newNodeId').value = '';
          if ($('newPrompt')) $('newPrompt').value = '';
          renderAll();
          return;
        }

        const adminKey = getAdminKey();
        if (promptText && adminKey) {
          btnCreateSession.disabled = true;
          try {
            await fetch('/pi/admin/' + encRoom + '/' + encodeURIComponent(nodeId) + '/prompt', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Pi-Admin-Key': adminKey },
              body: JSON.stringify(remoteBackend ? { message: promptText, backend, remoteBackend } : { message: promptText, backend }),
            });
            if ($('newNodeId')) $('newNodeId').value = '';
            if ($('newPrompt')) $('newPrompt').value = '';
            await fetchLiveSessions();
            expandedKeys.add(BOOT.room + '::' + nodeId);
            renderAll();
          } finally {
            btnCreateSession.disabled = false;
          }
        } else {
          window.open(targetChatUrl, '_blank');
        }
      });
    }

    // ── Init ──
    const saved = getAdminKey();
    if (saved) $('adminKeyInput').value = saved;

    if (BOOT.standalonePreview) {
      $('adminLink').style.display = 'none';
      enableDemoMode();
    } else if (saved) {
      void fetchLiveSessions().then((ok) => {
        if (ok) void connectMuxStream();
        else enableDemoMode();
      });
    } else {
      enableDemoMode();
    }

    // Periodic tick so running session bars & timers update smoothly
    refreshTimer = setInterval(() => {
      if (!useDemo && getAdminKey()) {
        void fetchLiveSessions();
      }
    }, 5000);
  })();
