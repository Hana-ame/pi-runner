// overview-render.js — Timeline & trace rendering for pi-runner overview
    function computeProjected(list) {
      const now = Date.now();
      let globalStart = Infinity;
      let globalEnd = -Infinity;
      for (const s of list) {
        const st = s.timing?.startMs ?? s.createdAt ?? now;
        const en = s.timing?.endMs ?? s.lastActivityAt ?? now;
        if (st < globalStart) globalStart = st;
        if (en > globalEnd) globalEnd = en;
      }
      if (!Number.isFinite(globalStart)) globalStart = now - 60000;
      if (!Number.isFinite(globalEnd) || globalEnd <= globalStart) globalEnd = globalStart + 1000;

      const items = list.map((s) => {
        const sStart = s.timing?.startMs ?? s.createdAt ?? globalStart;
        const sEnd = Math.max(sStart + 1, s.timing?.endMs ?? s.lastActivityAt ?? globalEnd);
        const rawSegs = Array.isArray(s.segments) ? s.segments.slice() : [];

        if (scaleMode === 'duration') {
          const wStart = alignMode === 'aligned' ? globalStart : sStart;
          const wEnd = alignMode === 'aligned' ? globalEnd : sEnd;
          const span = Math.max(1, wEnd - wStart);

          const withPad = rawSegs.slice();
          if (alignMode === 'aligned') {
            if (sStart > globalStart) {
              withPad.unshift({
                id: 'pad-pre-' + sessionKey(s),
                lane: 'idle',
                startMs: globalStart,
                endMs: sStart,
                padding: true,
                label: '尚未开始 (对齐 idle 填充)',
              });
            }
            if (sEnd < globalEnd) {
              withPad.push({
                id: 'pad-post-' + sessionKey(s),
                lane: 'idle',
                startMs: sEnd,
                endMs: globalEnd,
                padding: true,
                label: s.status === 'exited' ? '已结束 (对齐 idle 填充)' : '空闲等待 (对齐 idle 填充)',
              });
            }
          }

          const projected = withPad.map((seg) => {
            const a = Math.max(wStart, seg.startMs);
            const b = Math.min(wEnd, seg.endMs ?? wEnd);
            const leftPct = ((a - wStart) / span) * 100;
            const widthPct = Math.max(0.35, ((Math.max(a, b) - a) / span) * 100);
            return { ...seg, leftPct, widthPct: Math.min(100 - leftPct, widthPct) };
          });
          return { session: s, windowStart: wStart, windowEnd: wEnd, projected };
        }

        // 'turns' or 'calls' equal-width index projection
        const filtered = scaleMode === 'calls' ? rawSegs.filter((x) => x.lane !== 'idle' || x.endMs - x.startMs >= 1000) : rawSegs;
        const totalUnits = Math.max(1, alignMode === 'aligned'
          ? Math.max(...list.map((x) => (x.segments || []).length || 1))
          : filtered.length);
        const projected = filtered.map((seg, idx) => {
          const leftPct = (idx / totalUnits) * 100;
          const widthPct = Math.max(0.8, (1 / totalUnits) * 100 - 0.15);
          return { ...seg, leftPct, widthPct: Math.min(100 - leftPct, widthPct) };
        });
        if (alignMode === 'aligned' && filtered.length < totalUnits) {
          const leftPct = (filtered.length / totalUnits) * 100;
          projected.push({
            id: 'pad-unit-' + sessionKey(s),
            lane: 'idle',
            startMs: sEnd,
            endMs: globalEnd,
            padding: true,
            label: '空闲填充 (对齐步数)',
            leftPct,
            widthPct: 100 - leftPct,
          });
        }
        return { session: s, windowStart: sStart, windowEnd: sEnd, projected };
      });

      return { globalStart, globalEnd, items };
    }

    // ── Render Multi-Lane Timeline HTML ──
    function renderTimelineWidget(projItem, { compact = true } = {}) {
      const s = projItem.session;
      const key = sessionKey(s);
      const lanes = [
        { id: 'input', label: '输入' },
        { id: 'model', label: '模型' },
        { id: 'tool', label: '工具' },
        { id: 'idle', label: '空闲' },
      ];

      const laneRows = lanes.map((lane) => {
        const segs = projItem.projected.filter((x) => x.lane === lane.id);
        const bars = segs.map((seg) => {
          const dur = Math.max(0, (seg.endMs || projItem.windowEnd) - seg.startMs);
          const cls = 'tl-seg ' + lane.id + (seg.padding ? ' padding' : '') + (seg.active ? ' active-live' : '');
          return '<div class="' + cls + '" '
            + 'style="left:' + seg.leftPct.toFixed(3) + '%;width:' + seg.widthPct.toFixed(3) + '%;" '
            + 'data-skey="' + esc(key) + '" '
            + 'data-lane="' + lane.id + '" '
            + 'data-label="' + esc(seg.label || lane.label) + '" '
            + 'data-summary="' + esc(seg.summary || '') + '" '
            + 'data-start="' + seg.startMs + '" '
            + 'data-end="' + (seg.endMs || projItem.windowEnd) + '" '
            + 'data-dur="' + dur + '" '
            + 'data-eid="' + esc(seg.entryId || '') + '"'
            + '></div>';
        }).join('');
        return '<div class="tl-lane-row">'
          + '<span class="tl-lane-label">' + lane.label + '</span>'
          + '<div class="tl-track' + (lane.id === 'idle' ? ' lane-idle-track' : '') + '">' + bars + '</div>'
          + '</div>';
      }).join('');

      const footer = !compact
        ? '<div class="tl-axis-footer">'
          + '<span>' + fmtClock(projItem.windowStart) + '</span>'
          + '<span>' + (alignMode === 'aligned' ? '全局对齐 · 总跨度 ' : '会话独立 · 总跨度 ') + fmtDuration(projItem.windowEnd - projItem.windowStart) + '</span>'
          + '<span>' + fmtClock(projItem.windowEnd) + '</span>'
          + '</div>'
        : '';

      return '<div class="tl-widget ' + (compact ? 'compact' : 'large') + '" data-tl-box="' + esc(key) + '">'
        + laneRows
        + '<div class="tl-crosshair"></div>'
        + footer
        + '</div>';
    }

    // ── Render Expanded Trace Rows (DeepSeek Harness style) ──
    function renderTraceRows(s, detail) {
      const key = sessionKey(s);
      const q = (rowSearchMap.get(key) || '').trim().toLowerCase();
      const kf = rowKindFilterMap.get(key) || 'all';
      const entries = (detail?.entries || s.entries || []);

      const filtered = entries.filter((e) => {
        if (kf !== 'all' && e.kind !== kf) return false;
        if (!q) return true;
        const hay = [e.toolName, e.argsPreview, e.resultPreview, e.text, e.label, e.thinking].join(' ').toLowerCase();
        return hay.includes(q);
      });

      if (filtered.length === 0) {
        return '<div class="empty-state" style="padding:20px;">暂无匹配的轨迹记录</div>';
      }

      const kindLabel = { tool: '工具', assistant: '助手', input: '输入', context: '上下文', idle: '空闲' };

      return filtered.map((e) => {
        const isOpen = expandedEntryIds.has(e.id);
        let contentHtml = '';
        let detailText = '';

        if (e.kind === 'tool') {
          contentHtml =
            '<span class="tool-name">' + esc(e.toolName || 'tool') + '</span>'
            + '<span class="tool-args">' + esc(e.argsPreview || '{}') + '</span>'
            + '<span class="tool-arrow">→</span>'
            + '<span class="tool-res' + (e.isError ? ' err' : '') + '">' + esc(e.resultPreview || '') + '</span>';
          detailText = 'ARGS:\n' + (e.argsFull || e.argsPreview || '{}') + '\n\nRESULT:\n' + (e.resultFull || e.resultPreview || '');
        } else if (e.kind === 'assistant') {
          const isMuted = e.isToolOnly || e.text === '(仅工具调用)';
          contentHtml = '<span class="asst-text' + (isMuted ? ' muted' : '') + '">' + esc(e.text || '(仅工具调用)') + '</span>';
          detailText = (e.thinking ? '[Thinking]\n' + e.thinking + '\n\n' : '') + (e.text || '(仅工具调用)');
        } else if (e.kind === 'idle') {
          contentHtml = '<span class="asst-text muted">' + esc(e.text || '空闲等待') + ' · ' + fmtDuration(e.durationMs) + '</span>';
          detailText = '空闲时段：' + fmtClock(e.ts) + ' → ' + fmtClock(e.endTs || e.ts) + '（' + fmtDuration(e.durationMs) + '）\n' + (e.text || '');
        } else {
          contentHtml = '<span class="asst-text">' + esc(e.text || e.label || '') + '</span>';
          detailText = e.fullText || e.text || '';
        }

        const metaStr = fmtClock(e.ts) + (e.durationMs ? ' · ' + fmtDuration(e.durationMs) : '');

        return '<div class="trace-row kind-' + esc(e.kind) + (isOpen ? ' detail-open' : '') + '" data-entry-id="' + esc(e.id) + '" data-skey="' + esc(key) + '">'
          + '<div class="rail-dot"></div>'
          + '<span class="kind-badge ' + esc(e.kind) + '">' + (kindLabel[e.kind] || e.kind) + '</span>'
          + '<div class="trace-content">' + contentHtml + '</div>'
          + '<div class="trace-meta">' + esc(metaStr) + '</div>'
          + '<div class="trace-detail-expand">' + esc(detailText) + '</div>'
          + '</div>';
      }).join('');
    }

    // ── Render Full Page ──
    function renderAll() {
      const q = globalQuery.trim().toLowerCase();
      const visible = sessions.filter((s) => {
        if (statusFilter !== 'all' && s.status !== statusFilter) return false;
        if (!q) return true;
        const hay = [s.title, s.room, s.nodeId, s.model, s.provider, s.backend].join(' ').toLowerCase();
        return hay.includes(q);
      });

      // KPIs
      const runningN = sessions.filter((s) => s.status === 'running').length;
      const totalActive = sessions.reduce((acc, s) => acc + (s.timing?.activeMs || 0), 0);
      const totalIdle = sessions.reduce((acc, s) => acc + (s.timing?.idleMs || 0), 0);
      const totalTokens = sessions.reduce((acc, s) => acc + (s.usage?.totalTokens || 0), 0);
      const totalCost = sessions.reduce((acc, s) => acc + (s.usage?.costUsd || 0), 0);
      const totalTools = sessions.reduce((acc, s) => acc + (s.toolCallCount || 0), 0);

      $('kpiStrip').innerHTML =
        '<div class="kpi-card"><span class="kpi-label">会话总数</span><span class="kpi-val">' + sessions.length + '</span><span class="kpi-sub">运行中 ' + runningN + ' · 空闲 ' + (sessions.length - runningN) + '</span></div>'
        + '<div class="kpi-card"><span class="kpi-label">累计活跃时间</span><span class="kpi-val">' + fmtDuration(totalActive) + '</span><span class="kpi-sub">空闲 idle ' + fmtDuration(totalIdle) + '</span></div>'
        + '<div class="kpi-card"><span class="kpi-label">累计消耗</span><span class="kpi-val">' + fmtTokens(totalTokens) + ' tok</span><span class="kpi-sub">估算费用 ' + fmtCost(totalCost) + '</span></div>'
        + '<div class="kpi-card"><span class="kpi-label">工具调用</span><span class="kpi-val">' + totalTools + '</span><span class="kpi-sub">当前模式：' + (alignMode === 'aligned' ? '全局对齐 + idle 填充' : '各自对齐 (DSH)') + '</span></div>';

      const { globalStart, globalEnd, items } = computeProjected(visible);

      // Update timeline column header ruler
      const tlHead = $('timelineHeadCell');
      if (alignMode === 'aligned' && scaleMode === 'duration' && visible.length > 0) {
        const mid1 = globalStart + (globalEnd - globalStart) * 0.33;
        const mid2 = globalStart + (globalEnd - globalStart) * 0.66;
        tlHead.innerHTML =
          '<div class="global-ruler">'
          + '<span>' + fmtClock(globalStart) + '</span>'
          + '<span>' + fmtClock(mid1) + '</span>'
          + '<span>' + fmtClock(mid2) + '</span>'
          + '<span>' + fmtClock(globalEnd) + '</span>'
          + '</div>';
      } else {
        tlHead.textContent = alignMode === 'aligned'
          ? '时间轴（对齐所有时间轴 · 填充 idle）'
          : '时间轴（分别对齐各自时间轴 · DSH 模式）';
      }

      const listEl = $('overviewList');
      if (items.length === 0) {
        listEl.innerHTML =
          '<div class="empty-state">'
          + '<div>暂无可显示的会话</div>'
          + '<div style="font-size:12px;color:var(--text-muted);">输入 PI_ADMIN_KEY 连接运行中的 pi-runner，或点击右上角「演示数据」预览效果。</div>'
          + '</div>';
        return;
      }

      listEl.innerHTML = items.map((projItem) => {
        const s = projItem.session;
        const key = sessionKey(s);
        const isExpanded = expandedKeys.has(key);
        const detail = detailCache.get(key) || s;
        const activeMs = s.timing?.activeMs || 0;
        const idleMs = s.timing?.idleMs || 0;
        const tok = s.usage?.totalTokens || 0;
        const cost = s.usage?.costUsd || 0;
        const rowQ = rowSearchMap.get(key) || '';
        const rowKf = rowKindFilterMap.get(key) || 'all';

        const filterDefs = [
          ['all', '全部'],
          ['tool', '工具'],
          ['assistant', '助手'],
          ['input', '输入'],
          ['context', '上下文'],
          ['idle', '空闲'],
        ];

        const drawerHtml = isExpanded
          ? '<div class="trace-drawer" data-drawer="' + esc(key) + '">'
            + '<div class="trace-toolbar">'
              + '<div class="trace-toolbar-left">'
                + '<div class="filter-chips">'
                  + filterDefs.map(([id, lbl]) =>
                    '<button type="button" class="f-chip' + (rowKf === id ? ' active' : '') + '" data-kf-skey="' + esc(key) + '" data-kf="' + id + '">' + lbl + '</button>'
                  ).join('')
                + '</div>'
                + '<span class="pill">活跃 ' + fmtDuration(activeMs) + ' · idle ' + fmtDuration(idleMs) + ' · ' + (s.turnCount || 0) + ' 轮 · ' + (s.toolCallCount || 0) + ' 次工具</span>'
              + '</div>'
              + '<div class="trace-toolbar-right">'
                + '<input type="search" placeholder="🔍 搜索工具 / 输出 / 上下文…" value="' + esc(rowQ) + '" data-rsearch="' + esc(key) + '" style="width:220px;" />'
                + '<a class="btn" href="' + esc(sessionChatUrl(s)) + '" data-open-chat="' + esc(key) + '">独立对话 ↗</a>'
                + (!useDemo ? '<a class="btn" href="' + esc(sessionEditorUrl(s)) + '" target="_blank">编辑器</a>' : '')
                + (!useDemo ? '<a class="btn" href="' + esc(sessionTerminalUrl(s)) + '" target="_blank">终端</a>' : '')
                + (!useDemo ? '<button class="btn" type="button" data-session-action="abort" data-skey="' + esc(key) + '">中止</button>' : '')
                + (!useDemo ? '<button class="btn danger" type="button" data-session-action="reset" data-skey="' + esc(key) + '">重置</button>' : '')
              + '</div>'
            + '</div>'
            + renderTimelineWidget(projItem, { compact: false })
            + '<div class="trace-list" data-trace-list="' + esc(key) + '">' + renderTraceRows(s, detail) + '</div>'
          + '</div>'
          : '';

        return '<div class="ov-session' + (isExpanded ? ' expanded' : '') + '" data-skey="' + esc(key) + '">'
          + '<div class="ov-row-main" data-toggle-expand="' + esc(key) + '">'
            + '<div class="col-chev"><span class="chev">▸</span></div>'
            + '<div class="col-title title-wrap">'
              + '<div class="title-top">'
                + '<span class="status-dot ' + esc(s.status || 'idle') + '"></span>'
                + '<span class="session-title" title="' + esc(s.title) + '">' + esc(s.title) + '</span>'
              + '</div>'
              + '<div class="session-sub">'
                + (BOOT.room
                  ? '<span>' + esc(s.nodeId) + '</span>'
                  : '<a class="room-link" href="' + esc(roomViewUrl(s.room)) + '" onclick="event.stopPropagation()" title="进入 Room 视图">' + esc(s.room) + '</a><span>/' + esc(s.nodeId) + '</span>')
                + '<span class="tag-mini">' + esc(s.backend || 'pi') + '</span>'
                + '<span class="tag-mini">' + esc(s.status || 'idle') + '</span>'
              + '</div>'
            + '</div>'
            + '<div class="col-model model-cell">'
              + '<span class="model-name" title="' + esc(s.model || '-') + '">' + esc(s.model || '(默认模型)') + '</span>'
              + '<span class="model-prov">' + esc(s.provider || s.protocol || '-') + '</span>'
            + '</div>'
            + '<div class="col-runtime metric-cell">'
              + '<span class="metric-main">' + fmtDuration(activeMs) + '</span>'
              + '<span class="metric-sub">idle ' + fmtDuration(idleMs) + '</span>'
            + '</div>'
            + '<div class="col-usage metric-cell">'
              + '<span class="metric-main">' + fmtTokens(tok) + ' tok</span>'
              + '<span class="metric-sub">' + fmtCost(cost) + '</span>'
            + '</div>'
            + '<div class="col-timeline">' + (isExpanded ? '<span style="font-size:11px;color:var(--text-muted);">已在下方展开完整时间轴 ↓</span>' : renderTimelineWidget(projItem, { compact: true })) + '</div>'
            + '<div class="col-open" style="text-align:right;">'
              + '<a class="btn" href="' + esc(sessionChatUrl(s)) + '" data-open-chat="' + esc(key) + '" onclick="event.stopPropagation()">对话 ↗</a>'
            + '</div>'
          + '</div>'
          + drawerHtml
        + '</div>';
      }).join('');

      bindDynamicEvents();
    }

    // ── Dynamic Event Binding ──
