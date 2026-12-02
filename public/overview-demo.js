// overview-demo.js — Demo dataset & preview modal for pi-runner overview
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
            { kind: 'tool', turn: 2, durMs: 42000, toolName: 'bash', args: '{"command": "cd /mnt/e/atlas-workshop\necho \"=== 文档末尾 ===\""}', res: '=== 文档末尾 === 主文件里它压根不是「必填项」，校验器不会报。' },
            { kind: 'assistant', turn: 2, durMs: 10000, isToolOnly: true, text: '(仅工具调用)' },
            { kind: 'tool', turn: 2, durMs: 65000, toolName: 'bash', args: '{"command": "cd /mnt/e/atlas-workshop\npython3 - <<..."}', res: 'appended 行数: 914 711:## healthcheck 假告警与宿主进程双实例' },
            { kind: 'assistant', turn: 3, durMs: 18000, text: '文档已扩充到 914 行。现在查看构建进度。' },
            { kind: 'tool', turn: 3, durMs: 195000, toolName: 'job_output', args: '{"job_id": "bash-12021", "wait": true, "timeout": 180}', res: '99 | >>> && CGO_ENABLED=0 go build -trimpath -o /out/s3-admin ./cmd/s3-admin 100 | failed...', isError: true },
            { kind: 'assistant', turn: 3, durMs: 22000, text: '构建失败了。现在查看具体错误。' },
            { kind: 'tool', turn: 4, durMs: 55000, toolName: 'bash', args: '{"command": "cd /mnt/e/atlas-workshop\necho \"=== Dockerfile 里 s3proxy 构建段 ===\""}', res: 'L80 1 L81 ARG PI_RUNNER_CACHEBUST=latest L82 WORKDIR /src/pi-runner' },
            { kind: 'assistant', turn: 4, durMs: 26000, text: '构建用的是 golang:1.24-alpine，而 s3proxy 的 go.mod 要求 go1.26.5。这就是之前在本地遇到的同一个版本问题。' },
            { kind: 'tool', turn: 4, durMs: 38000, toolName: 'bash', args: '{"command": "cd /mnt/e/atlas-workshop\necho \"=== s3proxy go.mod 要求 ===\""}', res: 'module s3proxy go 1.26.5 require ( github.com/aws/aws-sdk-go-v2 v1.43.7 )' },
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
            { kind: 'tool', turn: 1, durMs: 18000, toolName: 'read', args: '{"path": "experiments/ei11_metrics.csv"}', res: 'model,f1,latency_ms\nbaseline,0.841,42.3\nours,0.912,38.1' },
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
            { kind: 'tool', turn: 1, durMs: 22000, toolName: 'grep', args: '{"pattern": "addEventListener|\.on\(", "path": "src/syncWorker.ts"}', res: 'L48: ws.on("message", ...)  L112: reconnect() 未清理旧 socket' },
            { kind: 'assistant', turn: 1, durMs: 36000, text: '定位到问题：reconnect() 在重建 WebSocket 前未调用 removeAllListeners()，导致每次断线叠加回调。' },
            { kind: 'tool', turn: 2, durMs: 31000, toolName: 'edit', args: '{"path": "src/syncWorker.ts"}', res: 'Applied cleanup patch + added unit test' },
            { kind: 'tool', turn: 2, durMs: 38000, toolName: 'bash', args: '{"command": "npm test -- syncWorker"}', res: 'PASS tests/syncWorker.test.ts (6 tests)' },
            { kind: 'assistant', turn: 2, durMs: 18000, text: '修复并验证完毕，重连 50 次后堆内存保持平稳。' },
          ],
        }),
      ];
    }

    // ── Projection: Aligned (global clock + idle fill) vs Independent (DSH per-session) ──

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
