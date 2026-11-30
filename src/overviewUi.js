/**
 * @file src/overviewUi.js
 * @description Self-contained Overview + Multi-Lane Timeline & Expandable Trace Console
 * served by pi-runner at `GET /pi/overview` (aliases: `/pi/timeline`, `/pi/traces`).
 *
 * Features:
 * - Overview list: Title + Model + Runtime (active/idle) + Usage (tokens/cost) + Mini Timeline
 * - Two timeline alignment modes:
 *   1. `aligned` — Align all sessions on a shared global clock (fills leading, gap & trailing idle)
 *   2. `independent` — Normalize each session to its own [start, end] span (DeepSeek Harness style, with internal idle)
 * - Three x-axis scale modes: 时长 (Duration) | 轮次 (Turns) | 调用 (Calls)
 * - Inline expand reveals full DeepSeek Harness-style trace view: top multi-lane timeline (输入/模型/工具/空闲)
 *   + chronological trace rows (工具 / 助手 / 输入 / 上下文 / 空闲) with search & click-to-inspect
 * - Click session title or "进入对话 ↗" opens the existing single-session chat UI (`/pi/ui/:room/:nodeId`)
 */

function escapeHtmlAttr(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderOverviewHtml({ standalonePreview = false, room = '' } = {}) {
  const scopedRoom = typeof room === 'string' ? room.trim() : '';
  const safeRoom = escapeHtmlAttr(scopedRoom);
  const bootJson = JSON.stringify({
    standalonePreview: Boolean(standalonePreview),
    room: scopedRoom,
  }).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${scopedRoom ? `pi-runner · Room: ${safeRoom} · Timeline` : 'pi-runner · 会话总览 & Timeline'}</title>
  <script>
    (function () {
      try {
        var pref = localStorage.getItem('atlas-hybrid-canvas:theme');
        if (pref === 'light' || pref === 'dark') {
          document.documentElement.dataset.theme = pref;
        }
      } catch (_) {}
    })();
  </script>
  <style>
    :root {
      --bg: #121215;
      --bg-elev: #18181c;
      --bg-card: #1b1b20;
      --bg-hover: #222228;
      --bg-sub: #141418;
      --border: #2a2a32;
      --border-strong: #3a3a46;
      --text: #ececf1;
      --text-dim: #a1a1aa;
      --text-muted: #71717a;
      --accent: #6366f1;
      --accent-soft: rgba(99, 102, 241, 0.16);

      /* DeepSeek Harness inspired lane colors */
      --lane-input: #34d399;
      --lane-input-bg: rgba(52, 211, 153, 0.16);
      --lane-model: #8b7cf6;
      --lane-model-bg: rgba(139, 124, 246, 0.18);
      --lane-tool: #e58932;
      --lane-tool-bg: rgba(229, 137, 50, 0.18);
      --lane-ctx: #22c55e;
      --lane-ctx-bg: rgba(34, 197, 94, 0.16);
      --lane-idle: rgba(148, 163, 184, 0.22);
      --lane-idle-pad: rgba(100, 116, 139, 0.12);
      --lane-idle-stripe: rgba(148, 163, 184, 0.16);
      --lane-err: #ef4444;

      --track-bg: #202026;
      --code-bg: #101014;
      --shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
    }

    [data-theme="light"] {
      --bg: #f6f7f9;
      --bg-elev: #ffffff;
      --bg-card: #ffffff;
      --bg-hover: #f1f3f7;
      --bg-sub: #f8fafc;
      --border: #e2e5ec;
      --border-strong: #cbd2df;
      --text: #111827;
      --text-dim: #4b5563;
      --text-muted: #6b7280;
      --accent: #4f46e5;
      --accent-soft: rgba(79, 70, 229, 0.1);

      --lane-input: #059669;
      --lane-input-bg: rgba(5, 150, 105, 0.12);
      --lane-model: #7c3aed;
      --lane-model-bg: rgba(124, 58, 237, 0.12);
      --lane-tool: #d97706;
      --lane-tool-bg: rgba(217, 119, 6, 0.12);
      --lane-ctx: #16a34a;
      --lane-ctx-bg: rgba(22, 163, 74, 0.12);
      --lane-idle: rgba(148, 163, 184, 0.28);
      --lane-idle-pad: rgba(148, 163, 184, 0.16);
      --lane-idle-stripe: rgba(100, 116, 139, 0.18);

      --track-bg: #eef1f6;
      --code-bg: #f3f4f6;
      --shadow: 0 10px 28px rgba(15, 23, 42, 0.12);
    }

    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      min-height: 100%;
      background: var(--bg);
      color: var(--text);
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif;
      -webkit-font-smoothing: antialiased;
    }

    /* ── Header ── */
    .topbar {
      position: sticky;
      top: 0;
      z-index: 30;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 18px;
      background: var(--bg-elev);
      border-bottom: 1px solid var(--border);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 700;
      font-size: 14px;
      letter-spacing: -0.01em;
    }
    .brand-badge {
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.06em;
      padding: 2px 6px;
      border-radius: 4px;
      background: var(--text);
      color: var(--bg);
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 2px 8px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--bg-sub);
      color: var(--text-dim);
      font-size: 11px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      white-space: nowrap;
    }
    .pill.live { border-color: rgba(52, 211, 153, 0.45); color: var(--lane-input); background: var(--lane-input-bg); }
    .pill.demo { border-color: rgba(139, 124, 246, 0.45); color: var(--lane-model); background: var(--lane-model-bg); }

    .topbar-right {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }

    input, select, button {
      font: inherit;
      color: var(--text);
      background: var(--bg-sub);
      border: 1px solid var(--border);
      border-radius: 6px;
      outline: none;
    }
    input:focus, select:focus { border-color: var(--accent); }
    input { padding: 5px 9px; font-size: 12px; }
    button, a.btn {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 5px 10px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      text-decoration: none;
      color: var(--text);
      background: var(--bg-sub);
      border: 1px solid var(--border);
      border-radius: 6px;
      transition: background 0.12s, border-color 0.12s;
      white-space: nowrap;
    }
    button:hover, a.btn:hover { background: var(--bg-hover); border-color: var(--border-strong); }
    button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
    button.primary:hover { filter: brightness(1.08); }

    /* ── Main container ── */
    .container {
      max-width: 1520px;
      margin: 0 auto;
      padding: 16px 18px 40px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    /* ── Controls & KPI Bar ── */
    .controls-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      padding: 10px 14px;
      background: var(--bg-elev);
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    .controls-left, .controls-right {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
    }

    .seg-group {
      display: inline-flex;
      background: var(--bg-sub);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 2px;
      gap: 2px;
    }
    .seg-btn {
      border: none;
      background: transparent;
      color: var(--text-dim);
      padding: 4px 10px;
      border-radius: 5px;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
    }
    .seg-btn:hover { color: var(--text); background: var(--bg-hover); }
    .seg-btn.active {
      background: var(--bg-hover);
      color: var(--text);
      font-weight: 600;
      box-shadow: inset 0 0 0 1px var(--border-strong);
    }

    .legend {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 12px;
      font-size: 11px;
      color: var(--text-dim);
    }
    .legend-item { display: inline-flex; align-items: center; gap: 5px; }
    .swatch {
      width: 10px;
      height: 8px;
      border-radius: 2px;
      display: inline-block;
    }
    .swatch.input { background: var(--lane-input); }
    .swatch.model { background: var(--lane-model); }
    .swatch.tool { background: var(--lane-tool); }
    .swatch.idle {
      background: repeating-linear-gradient(
        -45deg,
        var(--lane-idle),
        var(--lane-idle) 3px,
        transparent 3px,
        transparent 6px
      );
      border: 1px solid var(--border-strong);
    }

    /* ── Summary Stats Strip ── */
    .kpi-strip {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 10px;
    }
    .kpi-card {
      background: var(--bg-elev);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 9px 13px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .kpi-label { font-size: 11px; color: var(--text-muted); }
    .kpi-val {
      font-size: 16px;
      font-weight: 700;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      letter-spacing: -0.02em;
    }
    .kpi-sub { font-size: 11px; color: var(--text-dim); }

    /* ── Overview Table / List Container ── */
    .overview-box {
      background: var(--bg-elev);
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
    }

    /* Grid columns: Chevron | Title | Model | Runtime | Usage | Timeline | Open */
    .ov-grid-head, .ov-row-main {
      display: grid;
      grid-template-columns: 28px minmax(200px, 1.35fr) minmax(130px, 0.72fr) minmax(122px, 0.65fr) minmax(118px, 0.62fr) minmax(300px, 2.35fr) 82px;
      align-items: center;
      gap: 10px;
      padding: 10px 14px;
    }
    .ov-grid-head {
      background: var(--bg-sub);
      border-bottom: 1px solid var(--border);
      font-size: 11px;
      font-weight: 600;
      color: var(--text-muted);
      user-select: none;
    }
    .global-ruler {
      position: relative;
      height: 18px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 10px;
      color: var(--text-muted);
      padding: 0 2px;
    }
    .global-ruler::after {
      content: '';
      position: absolute;
      left: 0;
      right: 0;
      bottom: 0;
      height: 1px;
      background: var(--border);
    }

    @media (max-width: 1160px) {
      .ov-grid-head { display: none; }
      .ov-row-main {
        grid-template-columns: 26px minmax(0, 1.3fr) minmax(88px, auto) minmax(88px, auto) auto;
        grid-template-areas:
          "chev title title title open"
          "chev model runtime usage open"
          "tl tl tl tl tl";
      }
      .col-chev { grid-area: chev; }
      .col-title { grid-area: title; }
      .col-model { grid-area: model; }
      .col-runtime { grid-area: runtime; }
      .col-usage { grid-area: usage; }
      .col-timeline { grid-area: tl; }
      .col-open { grid-area: open; }
      .ov-session.expanded > .ov-row-main .col-timeline { display: none; }
    }

    .ov-session {
      border-bottom: 1px solid var(--border);
    }
    .ov-session:last-child { border-bottom: none; }

    .ov-row-main {
      cursor: pointer;
      transition: background 0.12s;
    }
    .ov-row-main:hover { background: var(--bg-hover); }
    .ov-session.expanded > .ov-row-main {
      background: var(--bg-hover);
      border-bottom: 1px solid var(--border);
    }

    .chev {
      width: 22px;
      height: 22px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border-radius: 5px;
      color: var(--text-muted);
      font-size: 12px;
      transition: transform 0.15s, color 0.15s;
    }
    .ov-session.expanded .chev { transform: rotate(90deg); color: var(--text); }

    .title-wrap { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
    .title-top { display: flex; align-items: center; gap: 7px; min-width: 0; }
    .status-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      flex-shrink: 0;
      background: var(--text-muted);
    }
    .status-dot.running {
      background: var(--lane-input);
      box-shadow: 0 0 0 3px rgba(52, 211, 153, 0.22);
      animation: pulse 1.6s infinite;
    }
    .status-dot.idle { background: #60a5fa; }
    .status-dot.exited { background: var(--text-muted); }
    @keyframes pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.4; }
    }

    .session-title {
      font-weight: 600;
      font-size: 13px;
      color: var(--text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .session-sub {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      color: var(--text-muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .tag-mini {
      padding: 0 5px;
      border-radius: 4px;
      border: 1px solid var(--border);
      background: var(--bg-sub);
      color: var(--text-dim);
      font-size: 10px;
    }

    .model-cell {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }
    .model-name {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px;
      color: var(--text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .model-prov { font-size: 10.5px; color: var(--text-muted); }

    .metric-cell {
      display: flex;
      flex-direction: column;
      gap: 2px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .metric-main { font-size: 12px; font-weight: 600; color: var(--text); }
    .metric-sub { font-size: 10.5px; color: var(--text-muted); }

    /* ── Multi-lane Timeline Component (shared between Overview & Expanded) ── */
    .tl-widget {
      position: relative;
      display: flex;
      flex-direction: column;
      gap: 2px;
      background: var(--track-bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 5px 6px;
      overflow: hidden;
      user-select: none;
    }
    .tl-widget.large {
      padding: 8px 10px;
      border-radius: 8px;
      gap: 4px;
      background: var(--bg-sub);
    }
    .tl-lane-row {
      display: grid;
      grid-template-columns: 32px 1fr;
      align-items: center;
      gap: 6px;
    }
    .tl-widget.compact .tl-lane-row {
      grid-template-columns: 24px 1fr;
      gap: 4px;
    }
    .tl-lane-label {
      font-size: 10px;
      color: var(--text-muted);
      text-align: right;
      line-height: 1;
      white-space: nowrap;
    }
    .tl-widget.compact .tl-lane-label { font-size: 9px; }

    .tl-track {
      position: relative;
      height: 11px;
      background: rgba(255, 255, 255, 0.025);
      border-radius: 2px;
      overflow: hidden;
    }
    .tl-widget.compact .tl-track { height: 7px; }
    .tl-track.lane-idle-track {
      height: 8px;
    }
    .tl-widget.compact .tl-track.lane-idle-track { height: 5px; }

    .tl-seg {
      position: absolute;
      top: 0;
      bottom: 0;
      border-radius: 1.5px;
      min-width: 2px;
      cursor: pointer;
      transition: filter 0.1s, opacity 0.1s;
    }
    .tl-seg:hover { filter: brightness(1.22); z-index: 4; }
    .tl-seg.input { background: var(--lane-input); min-width: 2.5px; }
    .tl-seg.model { background: var(--lane-model); }
    .tl-seg.tool { background: var(--lane-tool); }
    .tl-seg.idle {
      background: repeating-linear-gradient(
        -45deg,
        var(--lane-idle),
        var(--lane-idle) 4px,
        transparent 4px,
        transparent 8px
      );
      border-left: 1px solid rgba(148, 163, 184, 0.25);
      border-right: 1px solid rgba(148, 163, 184, 0.25);
    }
    .tl-seg.idle.padding {
      background: repeating-linear-gradient(
        -45deg,
        var(--lane-idle-pad),
        var(--lane-idle-pad) 4px,
        transparent 4px,
        transparent 8px
      );
      opacity: 0.78;
    }
    .tl-seg.active-live {
      animation: segPulse 1.4s ease-in-out infinite;
    }
    @keyframes segPulse {
      0%, 100% { filter: brightness(1); }
      50% { filter: brightness(1.3); }
    }

    /* Crosshair line for synchronized aligned mode */
    .tl-crosshair {
      position: absolute;
      top: 0;
      bottom: 0;
      width: 1px;
      background: rgba(255, 255, 255, 0.45);
      pointer-events: none;
      display: none;
      z-index: 6;
    }
    [data-theme="light"] .tl-crosshair { background: rgba(15, 23, 42, 0.35); }

    .tl-axis-footer {
      display: flex;
      justify-content: space-between;
      font-size: 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      color: var(--text-muted);
      padding-left: 38px;
      margin-top: 2px;
    }

    /* ── Expanded Trace Drawer (DeepSeek Harness Style) ── */
    .trace-drawer {
      display: none;
      background: var(--bg-sub);
      padding: 12px 16px 16px;
      flex-direction: column;
      gap: 10px;
    }
    .ov-session.expanded > .trace-drawer { display: flex; }

    .trace-toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .trace-toolbar-left, .trace-toolbar-right {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
    }
    .filter-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 4px;
    }
    .f-chip {
      padding: 3px 8px;
      border-radius: 5px;
      font-size: 11px;
      border: 1px solid var(--border);
      background: var(--bg-card);
      color: var(--text-dim);
      cursor: pointer;
    }
    .f-chip.active {
      border-color: var(--accent);
      background: var(--accent-soft);
      color: var(--text);
      font-weight: 600;
    }

    /* ── Chronological Trace Event Rows (matching screenshot) ── */
    .trace-list {
      display: flex;
      flex-direction: column;
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--bg-card);
      max-height: 520px;
      overflow-y: auto;
    }
    .trace-row {
      display: grid;
      grid-template-columns: 22px 46px 1fr auto;
      align-items: baseline;
      gap: 8px;
      padding: 7px 12px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.04);
      font-size: 12.5px;
      cursor: pointer;
      transition: background 0.1s;
    }
    [data-theme="light"] .trace-row { border-bottom-color: var(--border); }
    .trace-row:last-child { border-bottom: none; }
    .trace-row:hover { background: var(--bg-hover); }
    .trace-row.highlight {
      background: var(--accent-soft);
      box-shadow: inset 3px 0 0 var(--accent);
    }

    .rail-dot {
      display: flex;
      align-items: center;
      justify-content: center;
      position: relative;
    }
    .rail-dot::before {
      content: '';
      width: 5px;
      height: 5px;
      border-radius: 50%;
      background: var(--text-muted);
    }
    .trace-row.kind-tool .rail-dot::before { background: var(--lane-tool); }
    .trace-row.kind-assistant .rail-dot::before { background: var(--lane-model); }
    .trace-row.kind-input .rail-dot::before { background: var(--lane-input); }
    .trace-row.kind-context .rail-dot::before { background: var(--lane-ctx); }
    .trace-row.kind-idle .rail-dot::before { background: var(--text-muted); opacity: 0.5; }

    .kind-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 1px 6px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 600;
      white-space: nowrap;
    }
    .kind-badge.tool { background: var(--lane-tool-bg); color: var(--lane-tool); }
    .kind-badge.assistant { background: var(--lane-model-bg); color: var(--lane-model); }
    .kind-badge.input { background: var(--lane-input-bg); color: var(--lane-input); }
    .kind-badge.context { background: var(--lane-ctx-bg); color: var(--lane-ctx); }
    .kind-badge.idle { background: var(--lane-idle); color: var(--text-dim); }

    .trace-content {
      min-width: 0;
      display: flex;
      align-items: baseline;
      gap: 8px;
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
    }
    .tool-name {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-weight: 700;
      color: var(--text);
      flex-shrink: 0;
    }
    .tool-args {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px;
      color: var(--text-dim);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1 1 40%;
    }
    .tool-arrow { color: var(--text-muted); flex-shrink: 0; }
    .tool-res {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px;
      color: var(--text-dim);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1 1 45%;
    }
    .tool-res.err { color: var(--lane-err); }
    .asst-text {
      color: var(--text);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .asst-text.muted { color: var(--text-muted); font-style: italic; }

    .trace-meta {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11px;
      color: var(--text-muted);
      white-space: nowrap;
    }

    .trace-detail-expand {
      grid-column: 2 / -1;
      margin-top: 6px;
      padding: 8px 10px;
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 11.5px;
      white-space: pre-wrap;
      word-break: break-word;
      color: var(--text-dim);
      max-height: 260px;
      overflow: auto;
      display: none;
    }
    .trace-row.detail-open .trace-detail-expand { display: block; }

    /* ── Floating Tooltip ── */
    .tooltip {
      position: fixed;
      z-index: 100;
      pointer-events: none;
      background: var(--bg-elev);
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      padding: 8px 10px;
      box-shadow: var(--shadow);
      font-size: 11.5px;
      max-width: 320px;
      display: none;
    }
    .tooltip-title { font-weight: 700; margin-bottom: 3px; display: flex; align-items: center; gap: 6px; }
    .tooltip-line { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: var(--text-dim); }

    /* ── Empty State ── */
    .empty-state {
      padding: 44px 20px;
      text-align: center;
      color: var(--text-dim);
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 10px;
    }

    /* ── Standalone Preview Chat Modal (only when opened as standalone HTML file) ── */
    .chat-modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.65);
      z-index: 80;
      display: none;
      align-items: center;
      justify-content: center;
      padding: 20px;
    }
    .chat-modal-backdrop.open { display: flex; }
    .chat-modal {
      width: min(920px, 96vw);
      height: min(680px, 88vh);
      background: var(--bg-elev);
      border: 1px solid var(--border-strong);
      border-radius: 12px;
      box-shadow: var(--shadow);
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .chat-modal-head {
      padding: 10px 14px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .chat-modal-body {
      flex: 1;
      overflow-y: auto;
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .chat-bubble {
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 10px 12px;
      background: var(--bg-card);
      max-width: 85%;
    }
    .chat-bubble.user {
      align-self: flex-end;
      background: var(--accent-soft);
      border-color: var(--accent);
    }
    .chat-bubble-meta {
      font-size: 10.5px;
      color: var(--text-muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      margin-bottom: 4px;
    }
    .chat-modal-foot {
      padding: 10px 14px;
      border-top: 1px solid var(--border);
      display: flex;
      gap: 8px;
    }
    .chat-modal-foot input { flex: 1; }
    /* ── Room Bar & Session Actions ── */
    .room-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 10px;
      border-radius: 999px;
      background: var(--accent-soft);
      border: 1px solid rgba(99, 102, 241, 0.45);
      color: var(--text);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      font-weight: 600;
    }
    .room-create-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      padding: 10px 12px;
      margin-bottom: 12px;
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    .room-create-bar .room-bar-label {
      font-size: 12px;
      font-weight: 600;
      color: var(--text-dim);
      margin-right: 4px;
    }
    .room-link {
      color: var(--accent);
      text-decoration: none;
    }
    .room-link:hover {
      text-decoration: underline;
    }
    .btn.danger {
      border-color: rgba(239, 68, 68, 0.45);
      color: #f87171;
    }
    .btn.danger:hover {
      background: rgba(239, 68, 68, 0.14);
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span>pi-runner</span>
      <span class="brand-badge">${scopedRoom ? 'ROOM' : 'HARNESS'}</span>
      ${scopedRoom
        ? `<span class="room-pill" id="roomBadge">/room/${safeRoom}</span><span style="color:var(--text-dim);font-weight:500;">下属会话 &amp; Timeline</span>`
        : '<span style="color:var(--text-dim);font-weight:500;">会话总览 &amp; Timeline</span>'}
      <span class="pill" id="connPill">未连接</span>
    </div>
    <div class="topbar-right">
      ${scopedRoom ? '<a class="btn" id="allOverviewLink" href="/pi/overview">← 全局总览</a>' : ''}
      <input type="password" id="adminKeyInput" placeholder="PI_ADMIN_KEY" style="width:165px;" />
      <button id="btnConnect" class="primary" type="button">连接</button>
      <button id="btnToggleDemo" type="button">演示数据</button>
      <a class="btn" id="adminLink" href="/pi/admin-ui">网关管理</a>
      <button id="btnTheme" type="button">深/浅</button>
    </div>
  </header>

  <main class="container">
${scopedRoom ? `    <!-- Room Session Management Bar -->
    <section class="room-create-bar" id="roomCreateBar">
      <span class="room-bar-label">新建下属 Session</span>
      <input id="newNodeId" placeholder="nodeId（如 worker-1）" style="width:170px;" />
      <select id="newBackend" title="选择 Agent 后端">
        <option value="pi">pi</option>
        <option value="agy">agy</option>
        <option value="claude">claude</option>
        <option value="codex">codex</option>
        <option value="dsh">dsh</option>
        <option value="opencode">opencode</option>
        <option value="cursor">cursor</option>
        <option value="kiro">kiro</option>
        <option value="codebuddy">codebuddy</option>
        <option value="qoder">qoder</option>
        <option value="zcode">zcode</option>
        <option value="muse">muse</option>
      </select>
      <input id="newPrompt" placeholder="可选：首条 Prompt（留空则仅打开对话页）" style="flex:1;min-width:200px;" />
      <button id="btnCreateSession" class="primary" type="button">启动 / 进入 ↗</button>
    </section>
` : ''}    <!-- Controls Bar -->
    <section class="controls-bar">
      <div class="controls-left">
        <div class="seg-group" id="alignModeGroup" title="切换时间轴对齐模式">
          <button class="seg-btn active" data-align="aligned" type="button">对齐所有时间轴（填充 idle）</button>
          <button class="seg-btn" data-align="independent" type="button">分别对齐各自时间轴（DSH）</button>
        </div>

        <div class="seg-group" id="scaleModeGroup" title="切换时间轴横轴维度">
          <button class="seg-btn active" data-scale="duration" type="button">时长</button>
          <button class="seg-btn" data-scale="turns" type="button">轮次</button>
          <button class="seg-btn" data-scale="calls" type="button">调用</button>
        </div>

        <div class="legend">
          <span class="legend-item"><span class="swatch input"></span>输入</span>
          <span class="legend-item"><span class="swatch model"></span>模型</span>
          <span class="legend-item"><span class="swatch tool"></span>工具</span>
          <span class="legend-item"><span class="swatch idle"></span>空闲 (idle)</span>
        </div>
      </div>

      <div class="controls-right">
        <select id="statusFilter">
          <option value="all">全部状态</option>
          <option value="running">运行中</option>
          <option value="idle">空闲</option>
          <option value="exited">已退出</option>
        </select>
        <input id="globalSearch" type="search" placeholder="${scopedRoom ? '搜索当前 Room 下的会话 / 节点 / 模型…' : '搜索标题 / 模型 / Room…'}" style="width:210px;" />
        <button id="btnRefresh" type="button">刷新</button>
      </div>
    </section>

    <!-- Summary KPI Strip -->
    <section class="kpi-strip" id="kpiStrip"></section>

    <!-- Overview List -->
    <section class="overview-box">
      <div class="ov-grid-head" id="overviewHead">
        <div></div>
        <div>会话标题</div>
        <div>模型 / 后端</div>
        <div>运行时间</div>
        <div>消耗</div>
        <div id="timelineHeadCell">时间轴（对齐全局时钟 · 填充 idle）</div>
        <div style="text-align:right;">对话</div>
      </div>
      <div id="overviewList"></div>
    </section>
  </main>

  <div class="tooltip" id="tooltip"></div>

  <!-- Standalone Preview Modal for single-session chat (used only when opened as standalone HTML preview) -->
  <div class="chat-modal-backdrop" id="chatModal">
    <div class="chat-modal">
      <div class="chat-modal-head">
        <div style="display:flex;align-items:center;gap:8px;">
          <strong id="chatModalTitle">单会话对话界面</strong>
          <span class="pill" id="chatModalRoute">/pi/ui/...</span>
        </div>
        <button id="chatModalClose" type="button">关闭</button>
      </div>
      <div class="chat-modal-body" id="chatModalBody"></div>
      <div class="chat-modal-foot">
        <input id="chatModalInput" placeholder="预览模式：实际运行在 pi-runner 中会直接打开 /pi/ui/:room/:nodeId 完整单会话界面…" />
        <button class="primary" id="chatModalSend" type="button">发送（预览）</button>
      </div>
    </div>
  </div>

  <script>
  (() => {
    const BOOT = ${bootJson};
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
    function createDemoData() {
      const now = Date.now();
      const base = now - 16 * 60 * 1000; // 16 min ago

      function buildDemoSession(cfg) {
        const segs = [];
        const entries = [];
        let segIdx = 1;
        let entIdx = 1;
        let t = cfg.startMs;

        for (const step of cfg.steps) {
          if (step.gapMs && step.gapMs > 0) {
            const idleId = 'ent-' + cfg.nodeId + '-' + (entIdx++);
            entries.push({
              id: idleId,
              ts: t,
              endTs: t + step.gapMs,
              durationMs: step.gapMs,
              kind: 'idle',
              turnIndex: step.turn || 1,
              text: step.gapLabel || '空闲等待用户输入',
            });
            segs.push({
              id: 'seg-' + cfg.nodeId + '-' + (segIdx++),
              lane: 'idle',
              startMs: t,
              endMs: t + step.gapMs,
              active: false,
              label: step.gapLabel || '空闲等待',
              turnIndex: step.turn || 1,
              entryId: idleId,
            });
            t += step.gapMs;
          }

          const eid = 'ent-' + cfg.nodeId + '-' + (entIdx++);
          const dur = step.durMs || 1500;
          const endTs = t + dur;
          const lane = step.kind === 'tool' ? 'tool' : step.kind === 'assistant' ? 'model' : 'input';
          entries.push({
            id: eid,
            ts: t,
            endTs,
            durationMs: dur,
            kind: step.kind,
            turnIndex: step.turn || 1,
            toolName: step.toolName || '',
            argsPreview: step.args || '',
            argsFull: step.args || '',
            resultPreview: step.res || '',
            resultFull: step.resFull || step.res || '',
            isError: Boolean(step.isError),
            text: step.text || '',
            thinking: step.thinking || '',
            isToolOnly: Boolean(step.isToolOnly),
            running: Boolean(step.running),
          });
          segs.push({
            id: 'seg-' + cfg.nodeId + '-' + (segIdx++),
            lane,
            startMs: t,
            endMs: endTs,
            active: Boolean(step.running),
            label: step.toolName || step.text || step.kind,
            toolName: step.toolName || '',
            summary: step.args || step.text || '',
            turnIndex: step.turn || 1,
            entryId: eid,
          });
          t = endTs;
        }

        if (cfg.trailingIdleMs && cfg.trailingIdleMs > 0) {
          const idleId = 'ent-' + cfg.nodeId + '-' + (entIdx++);
          entries.push({
            id: idleId,
            ts: t,
            endTs: t + cfg.trailingIdleMs,
            durationMs: cfg.trailingIdleMs,
            kind: 'idle',
            turnIndex: cfg.turnCount,
            text: '等待下一轮指令',
            running: cfg.status === 'idle',
          });
          segs.push({
            id: 'seg-' + cfg.nodeId + '-' + (segIdx++),
            lane: 'idle',
            startMs: t,
            endMs: t + cfg.trailingIdleMs,
            active: cfg.status === 'idle',
            label: '等待用户输入',
            turnIndex: cfg.turnCount,
            entryId: idleId,
          });
          t += cfg.trailingIdleMs;
        }

        let activeMs = 0, idleMs = 0, modelMs = 0, toolMs = 0, inputMs = 0;
        for (const s of segs) {
          const d = Math.max(0, s.endMs - s.startMs);
          if (s.lane === 'idle') idleMs += d;
          else {
            activeMs += d;
            if (s.lane === 'model') modelMs += d;
            else if (s.lane === 'tool') toolMs += d;
            else inputMs += d;
          }
        }

        return {
          room: cfg.room,
          nodeId: cfg.nodeId,
          title: cfg.title,
          backend: cfg.backend,
          protocol: cfg.protocol,
          provider: cfg.provider,
          model: cfg.model,
          status: cfg.status,
          turnCount: cfg.turnCount,
          toolCallCount: entries.filter((e) => e.kind === 'tool').length,
          entryCount: entries.length,
          createdAt: cfg.startMs,
          lastActivityAt: t,
          timing: { startMs: cfg.startMs, endMs: t, totalMs: t - cfg.startMs, activeMs, idleMs, modelMs, toolMs, inputMs },
          usage: cfg.usage,
          segments: segs,
          entries,
        };
      }

      return [
        buildDemoSession({
          room: 'atlas-workshop',
          nodeId: 's3proxy-build',
          title: '运行 Atlas Workshop 仓库代码 (5)',
          backend: 'dsh',
          protocol: 'acp',
          provider: 'deepseek',
          model: 'deepseek-reasoner',
          status: 'running',
          turnCount: 6,
          startMs: base + 15 * 1000,
          usage: { inputTokens: 118400, outputTokens: 19200, cacheReadTokens: 64000, totalTokens: 137600, costUsd: 0.38 },
          steps: [
            { kind: 'input', turn: 1, durMs: 3000, text: '把第 5 个服务 s3proxy 写入 changelog v1.6.0，并检查 Docker 镜像构建进度。' },
            { kind: 'assistant', turn: 1, durMs: 28000, text: '先写入 changelog/v1.6.0.md，然后查看后台构建任务。', thinking: '检查已有 changelog 格式并补充 s3proxy 兼容说明。' },
            { kind: 'tool', turn: 1, durMs: 14000, toolName: 'write', args: '{"content": "# v1.6.0 - 第 5 个服务: s3proxy S3 兼..."}', res: '<path>/mnt/e/atlas-workshop/changelog/v1.6.0.md</path> Created file' },
            { kind: 'assistant', turn: 1, durMs: 12000, text: 'changelog 已经写好。现在查看镜像构建进度。' },
            { kind: 'tool', turn: 1, durMs: 18000, toolName: 'job_output', args: '{"job_id": "bash-12021"}', res: '(no new output) [status: running]' },
            { kind: 'assistant', turn: 2, durMs: 15000, text: '镜像还在构建。趁这段时间，我把 S3 接入写进部署文档。' },
            { kind: 'tool', turn: 2, durMs: 42000, toolName: 'bash', args: '{"command": "cd /mnt/e/atlas-workshop\\necho \\"=== 文档末尾 ===\\""}', res: '=== 文档末尾 === 主文件里它压根不是「必填项」，校验器不会报。' },
            { kind: 'assistant', turn: 2, durMs: 10000, isToolOnly: true, text: '(仅工具调用)' },
            { kind: 'tool', turn: 2, durMs: 65000, toolName: 'bash', args: '{"command": "cd /mnt/e/atlas-workshop\\npython3 - <<..."}', res: 'appended 行数: 914 711:## healthcheck 假告警与宿主进程双实例' },
            { kind: 'assistant', turn: 3, durMs: 18000, text: '文档已扩充到 914 行。现在查看构建进度。' },
            { kind: 'tool', turn: 3, durMs: 195000, toolName: 'job_output', args: '{"job_id": "bash-12021", "wait": true, "timeout": 180}', res: '99 | >>> && CGO_ENABLED=0 go build -trimpath -o /out/s3-admin ./cmd/s3-admin 100 | failed...', isError: true },
            { kind: 'assistant', turn: 3, durMs: 22000, text: '构建失败了。现在查看具体错误。' },
            { kind: 'tool', turn: 4, durMs: 55000, toolName: 'bash', args: '{"command": "cd /mnt/e/atlas-workshop\\necho \\"=== Dockerfile 里 s3proxy 构建段 ===\\""}', res: 'L80 1 L81 ARG PI_RUNNER_CACHEBUST=latest L82 WORKDIR /src/pi-runner' },
            { kind: 'assistant', turn: 4, durMs: 26000, text: '构建用的是 golang:1.24-alpine，而 s3proxy 的 go.mod 要求 go1.26.5。这就是之前在本地遇到的同一个版本问题。' },
            { kind: 'tool', turn: 4, durMs: 38000, toolName: 'bash', args: '{"command": "cd /mnt/e/atlas-workshop\\necho \\"=== s3proxy go.mod 要求 ===\\""}', res: 'module s3proxy go 1.26.5 require ( github.com/aws/aws-sdk-go-v2 v1.43.7 )' },
            { kind: 'context', turn: 5, gapMs: 75000, gapLabel: '等待用户确认升级基础镜像', durMs: 2000, text: 'Time sampled while preparing turn 5: 2026-11-30T20:03:03+08:00 [Asia/Shanghai]' },
            { kind: 'assistant', turn: 5, durMs: 24000, text: '根因已确认：Dockerfile 使用 golang:1.24-alpine，但 s3proxy 的 go.mod 要求 go 1.26.5。把构建镜像版本提高到 1.26。' },
            { kind: 'tool', turn: 5, durMs: 110000, toolName: 'bash', args: '{"command": "for tag in 1.26-alpine 1.25-alpine; do docker manifest inspect golang:$tag; done"}', res: '确认 golang:1.26-alpine 镜像存在 ✓' },
            { kind: 'assistant', turn: 6, durMs: 32000, isToolOnly: true, text: '(仅工具调用)' },
            { kind: 'tool', turn: 6, durMs: 95000, toolName: 'bash', args: '{"command": "docker compose build s3proxy"}', res: 'Building s3proxy image (step 7/12)…', running: true },
          ],
        }),
        buildDemoSession({
          room: 'agent',
          nodeId: 'git-status-check',
          title: '看一下当前 branch git status 与冲突检查',
          backend: 'pi',
          protocol: 'pi-rpc',
          provider: 'anthropic',
          model: 'claude-sonnet-4-5',
          status: 'idle',
          turnCount: 3,
          startMs: base + 190 * 1000,
          trailingIdleMs: 145 * 1000,
          usage: { inputTokens: 42300, outputTokens: 6850, cacheReadTokens: 21000, totalTokens: 49150, costUsd: 0.19 },
          steps: [
            { kind: 'input', turn: 1, durMs: 2000, text: '看一下当前 branch 的 git status 和未提交 diff，确认没有误改 .env。' },
            { kind: 'assistant', turn: 1, durMs: 16000, isToolOnly: true, text: '(仅工具调用)' },
            { kind: 'tool', turn: 1, durMs: 24000, toolName: 'bash', args: '{"command": "git status -sb && git diff --stat"}', res: '## feat/timeline-ui  M src/server.js  M src/sessionUi.js  ?? src/traceTracker.js' },
            { kind: 'assistant', turn: 1, durMs: 28000, text: '当前在 feat/timeline-ui 分支，共有 2 个已修改文件、1 个新增文件，未检测到 .env 改动。' },
            { kind: 'input', turn: 2, gapMs: 130000, gapLabel: '空闲 2m 10s · 等待用户 review diff', durMs: 2000, text: '顺便跑一下 npm test 确认 15 个原有测试全绿。' },
            { kind: 'tool', turn: 2, durMs: 52000, toolName: 'bash', args: '{"command": "npm test"}', res: '# tests 15 / # pass 15 / # fail 0 (48.9s)' },
            { kind: 'assistant', turn: 2, durMs: 19000, text: '全部 15 项测试均已通过，无回归错误。' },
          ],
        }),
        buildDemoSession({
          room: 'EI',
          nodeId: 'paper-revision',
          title: '根据 EI11 补测内容修改论文实验章节',
          backend: 'claude',
          protocol: 'stream-json',
          provider: 'anthropic',
          model: 'claude-opus-4-1',
          status: 'idle',
          turnCount: 4,
          startMs: base + 410 * 1000,
          trailingIdleMs: 90 * 1000,
          usage: { inputTokens: 89600, outputTokens: 14900, cacheReadTokens: 41200, totalTokens: 104500, costUsd: 0.84 },
          steps: [
            { kind: 'input', turn: 1, durMs: 2500, text: '读取 experiments/ei11_metrics.csv 并更新 Section 4.2 消融实验表格。' },
            { kind: 'tool', turn: 1, durMs: 18000, toolName: 'read', args: '{"path": "experiments/ei11_metrics.csv"}', res: 'model,f1,latency_ms\\nbaseline,0.841,42.3\\nours,0.912,38.1' },
            { kind: 'assistant', turn: 1, durMs: 44000, text: '已读取补测结果，F1 从 0.841 提升至 0.912，延迟降低 9.9%。准备更新 LaTeX 表格。' },
            { kind: 'tool', turn: 2, durMs: 28000, toolName: 'edit', args: '{"path": "sections/04_experiments.tex", "replace": "Table 2"}', res: 'Updated 18 lines in sections/04_experiments.tex' },
            { kind: 'input', turn: 3, gapMs: 115000, gapLabel: '空闲 1m 55s · 等待作者核对数值', durMs: 2000, text: '把消融分析段落也同步改一下，强调 latency 优势。' },
            { kind: 'assistant', turn: 3, durMs: 39000, text: '已重写 Section 4.2 第二段，补充了吞吐与 P99 延迟对比说明。' },
            { kind: 'tool', turn: 3, durMs: 21000, toolName: 'edit', args: '{"path": "sections/04_experiments.tex"}', res: 'Updated 11 lines' },
          ],
        }),
        buildDemoSession({
          room: 'peerdrive',
          nodeId: 'sync-worker-audit',
          title: '排查 peerdrive 断线重连内存泄漏',
          backend: 'codex',
          protocol: 'app-server',
          provider: 'openai',
          model: 'gpt-5-codex',
          status: 'exited',
          turnCount: 2,
          startMs: base + 50 * 1000,
          usage: { inputTokens: 31200, outputTokens: 5400, cacheReadTokens: 12000, totalTokens: 36600, costUsd: 0.14 },
          steps: [
            { kind: 'input', turn: 1, durMs: 2000, text: '检查 src/syncWorker.ts 里 WebSocket 重连时监听器是否重复注册。' },
            { kind: 'tool', turn: 1, durMs: 22000, toolName: 'grep', args: '{"pattern": "addEventListener|\\.on\\(", "path": "src/syncWorker.ts"}', res: 'L48: ws.on("message", ...)  L112: reconnect() 未清理旧 socket' },
            { kind: 'assistant', turn: 1, durMs: 36000, text: '定位到问题：reconnect() 在重建 WebSocket 前未调用 removeAllListeners()，导致每次断线叠加回调。' },
            { kind: 'tool', turn: 2, durMs: 31000, toolName: 'edit', args: '{"path": "src/syncWorker.ts"}', res: 'Applied cleanup patch + added unit test' },
            { kind: 'tool', turn: 2, durMs: 38000, toolName: 'bash', args: '{"command": "npm test -- syncWorker"}', res: 'PASS tests/syncWorker.test.ts (6 tests)' },
            { kind: 'assistant', turn: 2, durMs: 18000, text: '修复并验证完毕，重连 50 次后堆内存保持平稳。' },
          ],
        }),
      ];
    }

    // ── Projection: Aligned (global clock + idle fill) vs Independent (DSH per-session) ──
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
          detailText = 'ARGS:\\n' + (e.argsFull || e.argsPreview || '{}') + '\\n\\nRESULT:\\n' + (e.resultFull || e.resultPreview || '');
        } else if (e.kind === 'assistant') {
          const isMuted = e.isToolOnly || e.text === '(仅工具调用)';
          contentHtml = '<span class="asst-text' + (isMuted ? ' muted' : '') + '">' + esc(e.text || '(仅工具调用)') + '</span>';
          detailText = (e.thinking ? '[Thinking]\\n' + e.thinking + '\\n\\n' : '') + (e.text || '(仅工具调用)');
        } else if (e.kind === 'idle') {
          contentHtml = '<span class="asst-text muted">' + esc(e.text || '空闲等待') + ' · ' + fmtDuration(e.durationMs) + '</span>';
          detailText = '空闲时段：' + fmtClock(e.ts) + ' → ' + fmtClock(e.endTs || e.ts) + '（' + fmtDuration(e.durationMs) + '）\\n' + (e.text || '');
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
    function openDemoChatModal(key) {
      const s = sessions.find((x) => sessionKey(x) === key);
      if (!s) return;
      $('chatModalTitle').textContent = s.title;
      $('chatModalRoute').textContent = sessionChatUrl(s);
      const body = $('chatModalBody');
      const msgs = (s.entries || []).filter((e) => e.kind === 'input' || e.kind === 'assistant' || e.kind === 'tool');
      body.innerHTML = msgs.map((m) => {
        const cls = m.kind === 'input' ? 'user' : 'assistant';
        const txt = m.kind === 'tool'
          ? '⚙ ' + m.toolName + ' ' + (m.argsPreview || '') + ' → ' + (m.resultPreview || '')
          : (m.text || '');
        return '<div class="chat-bubble ' + cls + '">'
          + '<div class="chat-bubble-meta">' + m.kind.toUpperCase() + ' · ' + fmtClock(m.ts) + '</div>'
          + '<div>' + esc(txt) + '</div>'
          + '</div>';
      }).join('');
      $('chatModal').classList.add('open');
    }

    // ── Live API Integration with pi-runner ──
    async function fetchLiveSessions() {
      const key = getAdminKey();
      if (!key) {
        if (!useDemo) {
          $('connPill').textContent = '需 PI_ADMIN_KEY';
          $('connPill').className = 'pill';
        }
        return false;
      }
      try {
        const sessionsUrl = BOOT.room
          ? '/pi/admin/sessions?room=' + encodeURIComponent(BOOT.room)
          : '/pi/admin/sessions';
        const res = await fetch(sessionsUrl, { headers: { 'X-Pi-Admin-Key': key } });
        const data = await res.json();
        if (!res.ok || !data.ok) throw new Error(data.error || 'HTTP ' + res.status);
        useDemo = false;
        sessions = data.sessions || [];
        $('connPill').textContent = '实时连接 · ' + sessions.length + ' 会话';
        $('connPill').className = 'pill live';
        renderAll();
        // Refresh expanded trace details
        for (const ek of expandedKeys) {
          void fetchSessionTraceDetail(ek);
        }
        return true;
      } catch (err) {
        $('connPill').textContent = '连接失败';
        $('connPill').className = 'pill';
        return false;
      }
    }

    async function fetchSessionTraceDetail(key) {
      const s = sessions.find((x) => sessionKey(x) === key);
      if (!s) return;
      const adminKey = getAdminKey();
      if (!adminKey) return;
      const encRoom = s.room.split('/').map(encodeURIComponent).join('/');
      const url = '/pi/admin/' + encRoom + '/' + encodeURIComponent(s.nodeId) + '/trace';
      try {
        const res = await fetch(url, { headers: { 'X-Pi-Admin-Key': adminKey } });
        const data = await res.json();
        if (res.ok && data.ok && data.trace) {
          detailCache.set(key, data.trace);
          renderAll();
        }
      } catch (_) {}
    }

    async function connectMuxStream() {
      const adminKey = getAdminKey();
      if (!adminKey || useDemo) return;
      if (sseAbort) sseAbort.abort();
      sseAbort = new AbortController();
      try {
        const resp = await fetch('/pi/admin/events/stream', {
          headers: { 'X-Pi-Admin-Key': adminKey },
          signal: sseAbort.signal,
        });
        if (!resp.ok || !resp.body) return;
        const reader = resp.body.getReader();
        const dec = new TextDecoder('utf-8');
        let debounce = null;
        while (true) {
          const { done } = await reader.read();
          if (done) break;
          if (!debounce) {
            debounce = setTimeout(() => {
              debounce = null;
              if (!useDemo) void fetchLiveSessions();
            }, 450);
          }
        }
      } catch (_) {}
    }

    function enableDemoMode() {
      useDemo = true;
      if (sseAbort) { sseAbort.abort(); sseAbort = null; }
      const rawDemo = createDemoData();
      sessions = BOOT.room
        ? rawDemo.map((s, idx) => ({
            ...s,
            room: BOOT.room,
            nodeId: s.nodeId || ('node-' + (idx + 1)),
          }))
        : rawDemo;
      // Expand first session by default so the user immediately sees the expanded trace view
      if (sessions.length > 0 && expandedKeys.size === 0) {
        expandedKeys.add(sessionKey(sessions[0]));
      }
      $('connPill').textContent = '演示模式';
      $('connPill').className = 'pill demo';
      renderAll();
    }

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

    const btnCreateSession = $('btnCreateSession');
    if (btnCreateSession && BOOT.room) {
      btnCreateSession.addEventListener('click', async () => {
        const nodeId = ($('newNodeId')?.value || '').trim() || ('node-' + String(sessions.length + 1));
        const backend = $('newBackend')?.value || 'pi';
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
              body: JSON.stringify({ message: promptText, backend }),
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
  </script>
</body>
</html>`;
}
