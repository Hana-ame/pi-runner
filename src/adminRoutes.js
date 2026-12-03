/**
 * @file adminRoutes.js
 * @description High-privilege /pi/admin/* route handlers extracted from server.js.
 */
import fs from 'node:fs';
import path from 'node:path';

export function createAdminRouteHandler(deps) {
  const {
    config,
    SCOPED_TRIGGER_FORBIDDEN_PARAMS,
    adminAuthGuard,
    adminSessions,
    allowedWorkdirRoots,
    backendManager,
    buildReferenceContext,
    clearSessionStopTimer,
    getAdminWorkspaceDir,
    getAllBackendStatuses,
    getClientIp,
    getOrCreateAdminSession,
    getSessionDir,
    getSessionConfigDir,
    getSessionConfigRoot,
    getSessionKey,
    loadSessionConfig,
    saveSessionConfig,
    listPersistedSessions,
    resolveRemotePeer,
    runRemoteRunnerOnce,
    proxyRemoteWorkspaceRequest,
    parseHopCount,
    MAX_REMOTE_HOPS,
    fetcher,
    getTerminalPtyBackend,
    globalMuxEvents,
    globalMuxSubscribers,
    handleSseStream,
    isAuthorizedAdmin,
    normalizeBackend,
    normalizeStopCondition,
    parseAfterSeq,
    pushSessionEvent,
    readJsonBody,
    resolveAllowedWorkdir,
    sanitizeIdentifier,
    sendJson,
    triggerStopCondition,
    buildHostCliChildEnv,
    buildSessionOverviewItem,
    buildSessionTraceDetail,
    compileStopRegex,
    createWorkspaceEntry,
    deleteWorkspaceFile,
    hasWorkspaceMcpConfig,
    inspectWorkspaceGit,
    listHostPiSessions,
    listWorkspaceFiles,
    loadSavedStreamSessionId,
    readGitHeadFile,
    readWorkspaceFilePreview,
    recordPrompt,
    recordSessionEvent,
    removeWorkspaceMcpConfig,
    runStreamJsonOnce,
    runWorkspaceCommand,
    saveStreamSessionId,
    setTraceModel,
    setTraceTitle,
    writeWorkspaceFile,
    writeWorkspaceMcpConfig,
  } = deps;

  return async function handleAdminRoutes(req, res, urlObj, pathname, method) {
    if (!pathname.startsWith('/pi/admin/')) return false;
    await (async () => {
    if (pathname.startsWith('/pi/admin/')) {
      let isFullAdmin = false;
      let isScopedFnTrigger = false;
      if (config.noAuth === true) {
        isFullAdmin = true;
      } else {
        if (!config.adminKey) {
          return sendJson(
            res,
            403,
            { ok: false, error: 'PI_ADMIN_KEY is not configured on server (separated from PI_ATLAS_AGENT_API_KEY)' },
            config.corsOrigin
          );
        }
        const adminIp = getClientIp(req, {
          trustProxyHops: config.trustProxyHops,
          trustedProxies: config.trustedProxies,
          trustXRealIp: config.trustXRealIp,
        });
        const lockState = adminAuthGuard.checkLocked(adminIp);
        if (lockState.locked) {
          res.setHeader('Retry-After', String(lockState.retryAfterSec));
          return sendJson(
            res,
            429,
            {
              ok: false,
              error: `Too many failed admin authentication attempts; IP locked for ${lockState.retryAfterSec}s`,
              retryAfterSec: lockState.retryAfterSec,
            },
            config.corsOrigin
          );
        }
        isFullAdmin = isAuthorizedAdmin(req, config.adminKey);
        isScopedFnTrigger =
          !isFullAdmin &&
          Boolean(config.fnTriggerKey) &&
          isAuthorizedAdmin(req, config.fnTriggerKey);
        if (!isFullAdmin && !isScopedFnTrigger) {
          const failRes = adminAuthGuard.recordFailure(adminIp);
          if (failRes.locked) {
            res.setHeader('Retry-After', String(failRes.retryAfterSec));
            return sendJson(
              res,
              429,
              {
                ok: false,
                error: `Too many failed admin authentication attempts; IP locked for ${failRes.retryAfterSec}s`,
                retryAfterSec: failRes.retryAfterSec,
              },
              config.corsOrigin
            );
          }
          return sendJson(
            res,
            401,
            {
              ok: false,
              error: 'Unauthorized: invalid or missing X-Pi-Admin-Key',
              remainingAttempts: failRes.remainingAttempts,
            },
            config.corsOrigin
          );
        }
        adminAuthGuard.recordSuccess(adminIp);
      }

      // Scoped function-worker key (`PI_FN_TRIGGER_KEY`) may only trigger/observe existing sessions,
      // never create new sessions, pass high-risk params, execute arbitrary shell commands,
      // mutate workspace files, or alter backends.
      if (isScopedFnTrigger) {
        const allowedScoped =
          (method === 'GET' && pathname === '/pi/admin/sessions') ||
          /^\/pi\/admin\/sessions\/[^/]+\/[^/]+\/(prompt|steer|follow-up|state|messages|stream|trace)$/.test(pathname) ||
          /^\/pi\/admin\/[^/]+\/[^/]+\/(prompt|steer|follow-up|state|messages|stream|trace)$/.test(pathname);
        if (!allowedScoped) {
          return sendJson(
            res,
            403,
            { ok: false, error: 'Forbidden: scoped PI_FN_TRIGGER_KEY is not permitted on this admin endpoint' },
            config.corsOrigin
          );
        }
      }

      // List all 6 unified CLI backends and their host availability
      if (method === 'GET' && pathname === '/pi/admin/backends') {
        return sendJson(
          res,
          200,
          {
            ok: true,
            version: '1.5.0',
            defaultBackend: backendManager.getDefaultBackend(),
            backends: await getAllBackendStatuses(false),
          },
          config.corsOrigin
        );
      }

      // Force re-probe all 6 host CLIs & protocol capabilities
      if (method === 'POST' && pathname === '/pi/admin/backends/probe') {
        return sendJson(
          res,
          200,
          {
            ok: true,
            version: '1.5.0',
            defaultBackend: backendManager.getDefaultBackend(),
            backends: await getAllBackendStatuses(true),
          },
          config.corsOrigin
        );
      }

      // Persist runtime backend/protocol overrides (`<dataDir>/backends.json`)
      if (method === 'PUT' && pathname === '/pi/admin/backends') {
        let body;
        try {
          body = await readJsonBody(req, config.maxBodyBytes);
          const updated = await backendManager.updateSettings(body);
          return sendJson(res, 200, { ok: true, ...updated }, config.corsOrigin);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : 'Invalid settings' }, config.corsOrigin);
        }
      }

      // List active admin sessions (unified for Canvas, Overview Timeline & Management Console)
      if (method === 'GET' && pathname === '/pi/admin/sessions') {
        const rawRoomFilter = urlObj.searchParams.get('room');
        let roomFilter = '';
        if (rawRoomFilter !== null && rawRoomFilter !== '') {
          roomFilter = sanitizeIdentifier(rawRoomFilter, true);
          if (!roomFilter) {
            return sendJson(res, 400, { ok: false, error: 'Invalid room filter' }, config.corsOrigin);
          }
        }
        const now = Date.now();
        const activeKeys = new Set();
        const list = Array.from(adminSessions.values())
          .filter((s) => !roomFilter || s.room === roomFilter)
          .map((s) => {
            activeKeys.add(s.key);
            return buildSessionOverviewItem(
              s.trace,
              {
                backend: s.backend,
                protocol: s.protocol,
                remotePeerId: s.remotePeerId || '',
                remoteBackend: s.remoteBackend || '',
                remoteProtocol: s.remoteProtocol || '',
                status: s.status,
                isolated: s.isolated,
                turnCount: s.turnCount,
                atlasMcpInjected: hasWorkspaceMcpConfig(s.workspaceDir),
                pendingUiCount: s.pendingUiRequests.size,
                lastActivityAt: s.lastActivityAt,
                modifiedFiles: Array.from(s.modifiedFiles),
              },
              now
            );
          });
        const persisted = listPersistedSessions(getSessionConfigRoot(), roomFilter);
        for (const cfg of persisted) {
          const pKey = getSessionKey(cfg.room, cfg.nodeId);
          if (activeKeys.has(pKey)) continue;
          const ts = Date.parse(cfg.updatedAt || '') || now;
          list.push({
            key: pKey,
            room: cfg.room,
            nodeId: cfg.nodeId,
            title: cfg.nodeId,
            backend: cfg.backend || backendManager.getDefaultBackend() || 'pi',
            protocol: cfg.protocol || '',
            remotePeerId: cfg.remotePeerId || '',
            remoteBackend: cfg.remoteBackend || '',
            remoteProtocol: cfg.remoteProtocol || '',
            model: cfg.model || '',
            provider: cfg.provider || '',
            status: 'sleeping',
            active: false,
            isolated: cfg.protocol === 'remote-http' ? 'remote' : 'direct',
            turnCount: 0,
            toolCallCount: 0,
            createdAt: ts,
            lastActivityAt: ts,
            timing: { activeMs: 0, idleMs: 0, wallMs: 0 },
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, costUsd: 0 },
            segments: [],
            modifiedFiles: [],
          });
        }
        return sendJson(res, 200, { ok: true, sessions: list }, config.corsOrigin);
      }

      // Explicitly create/configure a session under a room (`POST /pi/admin/rooms/:room/sessions`)
      const roomSessionsMatch = pathname.match(/^\/pi\/admin\/rooms\/(.+)\/sessions$/);
      if (method === 'POST' && roomSessionsMatch) {
        const room = sanitizeIdentifier(roomSessionsMatch[1], true);
        if (!room) {
          return sendJson(res, 400, { ok: false, error: 'Invalid room' }, config.corsOrigin);
        }
        let body;
        try {
          body = await readJsonBody(req, config.maxBodyBytes);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' }, config.corsOrigin);
        }
        const rawNodeId = String(body.nodeId || body.sessionId || '').trim() || `session-${Date.now().toString(36)}`;
        const nodeId = sanitizeIdentifier(rawNodeId, false);
        if (!nodeId) {
          return sendJson(res, 400, { ok: false, error: 'Invalid nodeId / sessionId' }, config.corsOrigin);
        }
        const backend = normalizeBackend(body.backend, backendManager.getDefaultBackend() || 'pi');
        const backendCfg = backendManager.getBackendConfig(backend);
        if (backendCfg && backendCfg.enabled === false) {
          return sendJson(res, 403, { ok: false, error: `Backend '${backend}' is currently disabled` }, config.corsOrigin);
        }
        if (typeof body.workdir === 'string' && body.workdir.trim()) {
          const checkedWorkdir = resolveAllowedWorkdir(body.workdir, allowedWorkdirRoots);
          if (!checkedWorkdir.ok) {
            return sendJson(res, checkedWorkdir.status, { ok: false, error: checkedWorkdir.error }, config.corsOrigin);
          }
        }
        const configDir = getSessionConfigDir(room, nodeId);
        const saved = saveSessionConfig(configDir, {
          room,
          nodeId,
          backend,
          protocol: typeof body.protocol === 'string' && body.protocol.trim() ? body.protocol.trim().toLowerCase() : (backendCfg?.protocol || ''),
          provider: typeof body.provider === 'string' ? body.provider : '',
          model: typeof body.model === 'string' ? body.model : '',
          effort: typeof body.effort === 'string' ? body.effort : '',
          agent: typeof body.agent === 'string' ? body.agent : '',
          permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : (typeof body.agyMode === 'string' ? body.agyMode : ''),
          autoApprove: typeof body.autoApprove === 'boolean' ? body.autoApprove : (typeof body.dangerouslySkipPermissions === 'boolean' ? body.dangerouslySkipPermissions : undefined),
          workdir: typeof body.workdir === 'string' ? body.workdir : '',
          remotePeerId: typeof body.remotePeerId === 'string' ? body.remotePeerId : '',
          remoteBackend: typeof body.remoteBackend === 'string' ? body.remoteBackend : '',
          remoteProtocol: typeof body.remoteProtocol === 'string' ? body.remoteProtocol : '',
        });
        let started = false;
        if (body.start === true) {
          const resSession = getOrCreateAdminSession(room, nodeId, {
            ...saved,
            hopCount: parseHopCount(req),
          });
          if (!resSession.ok) {
            return sendJson(res, resSession.status, { ok: false, error: resSession.error }, config.corsOrigin);
          }
          started = true;
        }
        return sendJson(res, 201, { ok: true, room, nodeId, started, config: saved }, config.corsOrigin);
      }

      // Unified synchronous one-shot CLI endpoint (`/pi/admin/run` + legacy alias `/pi/admin/agy/run`)
      if (method === 'POST' && (pathname === '/pi/admin/run' || pathname === '/pi/admin/agy/run')) {
        let body;
        try {
          body = await readJsonBody(req, config.maxBodyBytes);
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' }, config.corsOrigin);
        }
        const rawMsg = String(body.message ?? '').trim();
        if (!rawMsg) {
          return sendJson(res, 400, { ok: false, error: 'Missing non-empty `message`' }, config.corsOrigin);
        }
        const refPrefix = buildReferenceContext(body.referenceSessions);
        const message = refPrefix ? `${refPrefix}${rawMsg}` : rawMsg;

        const room = body.room ? sanitizeIdentifier(body.room, true) : '';
        const nodeId = body.nodeId ? sanitizeIdentifier(body.nodeId, false) : '';
        const sessionDir = room && nodeId ? getSessionDir(room, nodeId) : '';
        let workspaceDir;
        if (body.workdir) {
          const checkedWorkdir = resolveAllowedWorkdir(body.workdir, allowedWorkdirRoots);
          if (!checkedWorkdir.ok) {
            return sendJson(res, checkedWorkdir.status, { ok: false, error: checkedWorkdir.error }, config.corsOrigin);
          }
          workspaceDir = checkedWorkdir.dir;
        } else {
          workspaceDir = room && nodeId
            ? getAdminWorkspaceDir(room, nodeId)
            : path.join(config.workspacesDir, 'agy-oneshot');
        }
        fs.mkdirSync(workspaceDir, { recursive: true });

        const targetBackend =
          pathname === '/pi/admin/agy/run'
            ? 'agy'
            : normalizeBackend(body.backend, config.defaultBackend === 'pi' ? 'agy' : config.defaultBackend);
        if (targetBackend === 'pi') {
          return sendJson(
            res,
            400,
            { ok: false, error: 'For pi backend, use /pi/admin/sessions/:room/:nodeId/prompt or /pi/public/:room/:nodeId/run.' },
            config.corsOrigin
          );
        }
        const hopCount = parseHopCount(req);
        if (targetBackend === 'remote-runner') {
          if (hopCount >= MAX_REMOTE_HOPS) {
            return sendJson(res, 508, { ok: false, error: `Loop detected: X-Pi-Runner-Hop (${hopCount}) reached limit (${MAX_REMOTE_HOPS})` }, config.corsOrigin);
          }
          const bCfgRemote = backendManager.getBackendConfig('remote-runner') || {};
          const peer = resolveRemotePeer(config, typeof body.remotePeerId === 'string' ? body.remotePeerId : '');
          const remoteUrl = peer.url || bCfgRemote.binPath || config.remoteRunnerUrl || '';
          const remoteBackend =
            typeof body.remoteBackend === 'string' && body.remoteBackend.trim()
              ? body.remoteBackend.trim().toLowerCase()
              : peer.targetBackend || bCfgRemote.remoteBackend || config.remoteRunnerTargetBackend || '';
          const remoteProtocol =
            typeof body.remoteProtocol === 'string' && body.remoteProtocol.trim()
              ? body.remoteProtocol.trim().toLowerCase()
              : peer.targetProtocol || bCfgRemote.remoteProtocol || config.remoteRunnerTargetProtocol || '';
          const result = await runRemoteRunnerOnce({
            remoteUrl,
            remoteAdminKey: peer.adminKey || config.remoteRunnerAdminKey || '',
            message,
            remoteBackend,
            remoteProtocol,
            model: typeof body.model === 'string' ? body.model.trim() : '',
            effort: typeof body.effort === 'string' ? body.effort.trim() : '',
            agent: typeof body.agent === 'string' ? body.agent.trim() : '',
            mode: typeof body.mode === 'string' ? body.mode.trim() : '',
            permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode.trim() : '',
            dangerouslySkipPermissions: Boolean(body.dangerouslySkipPermissions),
            sandbox: Boolean(body.sandbox),
            printTimeout: typeof body.printTimeout === 'string' ? body.printTimeout.trim() : '',
            maxTurns: Number(body.maxTurns) > 0 ? Math.floor(Number(body.maxTurns)) : 0,
            room,
            nodeId,
            workdir: typeof body.workdir === 'string' ? body.workdir.trim() : '',
            newSession: Boolean(body.newSession),
            conversationId: typeof body.conversationId === 'string' ? body.conversationId.trim() : '',
            hopCount,
            timeoutMs: config.remoteRunnerTimeoutMs || 30_000,
            fetcher,
          });
          return sendJson(
            res,
            result.ok ? 200 : 502,
            {
              ok: result.ok,
              backend: 'remote-runner',
              remotePeerId: peer.peerId,
              remoteBackend: result.remoteBackend || remoteBackend || null,
              conversationId: result.conversationId || null,
              status: result.status,
              response: result.response,
              error: result.error || null,
              durationSeconds: result.durationSeconds,
              numTurns: result.numTurns,
              usage: result.usage,
              structuredOutput: result.structuredOutput,
            },
            config.corsOrigin
          );
        }
        const bCfg = backendManager.getBackendConfig(targetBackend) || {};
        const binMap = { [targetBackend]: bCfg.binPath || targetBackend };
        const modelMap = { [targetBackend]: bCfg.model || '' };
        const skipMap = { [targetBackend]: Boolean(bCfg.autoApprove) };
        const permMap = { [targetBackend]: bCfg.permissionMode || '' };

        const savedConvId = !body.newSession && sessionDir ? loadSavedStreamSessionId(sessionDir, targetBackend) : '';
        const conversationId =
          typeof body.conversationId === 'string' && body.conversationId.trim()
            ? body.conversationId.trim()
            : savedConvId;

        const runtimeLlmOverride =
          typeof body.llmApiKey === 'string' && body.llmApiKey.trim()
            ? {
                apiKey: body.llmApiKey.trim(),
                apiKeyEnv: typeof body.llmApiKeyEnv === 'string' ? body.llmApiKeyEnv : 'GEMINI_API_KEY',
              }
            : null;

        const result = await runStreamJsonOnce({
          backend: targetBackend,
          binPath: binMap[targetBackend],
          message,
          cwd: workspaceDir,
          env: buildHostCliChildEnv(process.env, workspaceDir, config.allowEnvKeys, runtimeLlmOverride, true),
          conversationId,
          model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : modelMap[targetBackend],
          effort: typeof body.effort === 'string' && body.effort.trim() ? body.effort.trim() : config.agyEffort,
          agent:
            typeof body.agent === 'string' && body.agent.trim()
              ? body.agent.trim()
              : targetBackend === 'agy'
                ? config.agyAgent
                : targetBackend === 'codebuddy'
                  ? config.codebuddyAgent
                  : '',
          mode: typeof body.mode === 'string' && body.mode.trim() ? body.mode.trim() : config.agyMode,
          permissionMode:
            typeof body.permissionMode === 'string' && body.permissionMode.trim()
              ? body.permissionMode.trim()
              : permMap[targetBackend],
          dangerouslySkipPermissions:
            body.dangerouslySkipPermissions !== undefined
              ? Boolean(body.dangerouslySkipPermissions)
              : Boolean(skipMap[targetBackend]),
          sandbox: Boolean(body.sandbox),
          printTimeout:
            typeof body.printTimeout === 'string' && body.printTimeout.trim()
              ? body.printTimeout.trim()
              : config.agyPrintTimeout,
          maxTurns: Number(body.maxTurns) > 0 ? Math.floor(Number(body.maxTurns)) : 0,
        });

        if (sessionDir && result.conversationId) {
          saveStreamSessionId(sessionDir, result.conversationId, targetBackend, {
            model: body.model || modelMap[targetBackend] || undefined,
            agent: body.agent || undefined,
          });
        }

        return sendJson(
          res,
          result.ok ? 200 : 502,
          {
            ok: result.ok,
            backend: targetBackend,
            conversationId: result.conversationId || null,
            status: result.status,
            response: result.response,
            error: result.error || null,
            stderr: result.stderr || undefined,
            durationSeconds: result.durationSeconds,
            numTurns: result.numTurns,
            usage: result.usage,
            structuredOutput: result.structuredOutput,
            workdir: workspaceDir,
          },
          config.corsOrigin
        );
      }


      // Global multiplexed SSE stream across ALL admin sessions with Last-Event-ID / afterSeq replay
      if (method === 'GET' && pathname === '/pi/admin/events/stream') {
        const afterSeq = parseAfterSeq(req, urlObj);
        return handleSseStream(req, res, globalMuxSubscribers, globalMuxEvents, afterSeq, null);
      }

      // Discover native host `~/.pi/agent/sessions/**/*.jsonl` files
      if (method === 'GET' && pathname === '/pi/admin/host-sessions') {
        return sendJson(res, 200, listHostPiSessions(config.piCodingAgentDir), config.corsOrigin);
      }

      const adminMatch = pathname.match(
        /^\/pi\/admin\/(?:sessions\/)?(.+)\/([^/]+)\/(stream|state|messages|files|file\/create|file\/base|file|git|exec|prompt|steer|follow-up|abort|compact|stats|tree|fork|rename|export|models|model|mcp|ui-response|reset|terminal-input|terminal-resize|trace)$/
      );
      if (!adminMatch) {
        return sendJson(res, 404, { ok: false, error: 'Unknown admin endpoint' }, config.corsOrigin);
      }

      const room = sanitizeIdentifier(adminMatch[1], true);
      const nodeId = sanitizeIdentifier(adminMatch[2], false);
      const action = adminMatch[3];
      if (!room || !nodeId) {
        return sendJson(res, 400, { ok: false, error: 'Invalid room or nodeId' }, config.corsOrigin);
      }

      const key = getSessionKey(room, nodeId);

      const reqHopCount = parseHopCount(req);
      if (reqHopCount >= MAX_REMOTE_HOPS) {
        return sendJson(res, 508, { ok: false, error: `Loop detected: X-Pi-Runner-Hop (${reqHopCount}) reached limit (${MAX_REMOTE_HOPS})` }, config.corsOrigin);
      }

      // Per-session independent agent configuration (`GET/PUT /pi/admin/:room/:nodeId/config`)
      if (action === 'config') {
        const configDir = getSessionConfigDir(room, nodeId);
        const existing = adminSessions.get(key);
        if (method === 'GET') {
          const saved = loadSessionConfig(configDir);
          const effectiveBackend = existing?.backend || saved?.backend || backendManager.getDefaultBackend() || 'pi';
          const bCfg = backendManager.getBackendConfig(effectiveBackend) || {};
          return sendJson(
            res,
            200,
            {
              ok: true,
              room,
              nodeId,
              active: Boolean(existing && existing.proc && !existing.proc.closed),
              config: {
                room,
                nodeId,
                backend: effectiveBackend,
                protocol: existing?.protocol || saved?.protocol || bCfg.protocol || '',
                provider: saved?.provider || '',
                model: saved?.model || bCfg.model || '',
                effort: saved?.effort || bCfg.effort || '',
                agent: saved?.agent || bCfg.agent || '',
                permissionMode: saved?.permissionMode || bCfg.permissionMode || '',
                autoApprove: saved?.autoApprove !== undefined ? saved.autoApprove : Boolean(bCfg.autoApprove),
                workdir: saved?.workdir || '',
                remotePeerId: existing?.remotePeerId || saved?.remotePeerId || '',
                remoteBackend: existing?.remoteBackend || saved?.remoteBackend || '',
                remoteProtocol: existing?.remoteProtocol || saved?.remoteProtocol || '',
                updatedAt: saved?.updatedAt || null,
              },
            },
            config.corsOrigin
          );
        }
        if (method === 'PUT') {
          let body;
          try {
            body = await readJsonBody(req, config.maxBodyBytes);
          } catch (err) {
            return sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' }, config.corsOrigin);
          }
          if (typeof body.workdir === 'string' && body.workdir.trim()) {
            const checkedWorkdir = resolveAllowedWorkdir(body.workdir, allowedWorkdirRoots);
            if (!checkedWorkdir.ok) {
              return sendJson(res, checkedWorkdir.status, { ok: false, error: checkedWorkdir.error }, config.corsOrigin);
            }
          }
          const prev = loadSessionConfig(configDir) || {};
          const nextBackend =
            typeof body.backend === 'string' && body.backend.trim()
              ? normalizeBackend(body.backend, null)
              : (prev.backend || existing?.backend || backendManager.getDefaultBackend() || 'pi');
          if (!nextBackend) {
            return sendJson(res, 400, { ok: false, error: `Unsupported backend '${body.backend}'` }, config.corsOrigin);
          }
          const bCfg = backendManager.getBackendConfig(nextBackend);
          if (bCfg && bCfg.enabled === false) {
            return sendJson(res, 403, { ok: false, error: `Backend '${nextBackend}' is currently disabled` }, config.corsOrigin);
          }
          const patch = { room, nodeId, backend: nextBackend };
          if (body.protocol !== undefined) patch.protocol = String(body.protocol || '').trim().toLowerCase();
          else if (nextBackend !== prev.backend) patch.protocol = bCfg?.protocol || '';
          if (body.provider !== undefined) patch.provider = body.provider;
          if (body.model !== undefined) patch.model = body.model;
          if (body.effort !== undefined) patch.effort = body.effort;
          if (body.agent !== undefined) patch.agent = body.agent;
          if (body.permissionMode !== undefined) patch.permissionMode = body.permissionMode;
          else if (body.agyMode !== undefined) patch.permissionMode = body.agyMode;
          if (typeof body.autoApprove === 'boolean') patch.autoApprove = body.autoApprove;
          else if (typeof body.dangerouslySkipPermissions === 'boolean') patch.autoApprove = body.dangerouslySkipPermissions;
          if (body.workdir !== undefined) patch.workdir = body.workdir;
          if (body.remotePeerId !== undefined) patch.remotePeerId = body.remotePeerId;
          if (body.remoteBackend !== undefined) patch.remoteBackend = body.remoteBackend;
          if (body.remoteProtocol !== undefined) patch.remoteProtocol = body.remoteProtocol;

          const saved = saveSessionConfig(configDir, patch);
          let restarted = false;
          if (existing && existing.proc && !existing.proc.closed && body.restart !== false) {
            clearSessionStopTimer(existing);
            await existing.proc.shutdown(1000);
            adminSessions.delete(key);
            restarted = true;
          }
          if (body.start === true || (restarted && body.restart === true)) {
            const resSession = getOrCreateAdminSession(room, nodeId, { ...saved, hopCount: reqHopCount });
            if (!resSession.ok) {
              return sendJson(res, resSession.status, { ok: false, error: resSession.error }, config.corsOrigin);
            }
          }
          return sendJson(res, 200, { ok: true, room, nodeId, restarted, config: saved }, config.corsOrigin);
        }
      }

      // Workspace file browser, optimistic-locked editor CRUD, Git diff, and bounded exec
      if (action === 'files' || action === 'file' || action === 'file/base' || action === 'file/create' || action === 'git' || action === 'exec') {
        const existing = adminSessions.get(key);
        const savedForWs = existing ? null : loadSessionConfig(getSessionConfigDir(room, nodeId));
        const isRemoteWs =
          existing?.protocol === 'remote-http' ||
          (!existing && savedForWs?.backend === 'remote-runner' && (savedForWs?.protocol || 'remote-http') === 'remote-http');
        if (isRemoteWs) {
          const peerId = existing?.remotePeerId || savedForWs?.remotePeerId || 'default';
          const peer = resolveRemotePeer(config, peerId);
          const bCfgRemote = backendManager.getBackendConfig('remote-runner') || {};
          const remoteUrl = existing?.remoteUrl || peer.url || bCfgRemote.binPath || config.remoteRunnerUrl || '';
          let fwdBody = null;
          if (method === 'PUT' || method === 'POST') {
            try {
              fwdBody = await readJsonBody(req, Math.max(config.maxBodyBytes, 2 * 1024 * 1024));
            } catch (err) {
              return sendJson(res, err.status || 400, { ok: false, error: err.message }, config.corsOrigin);
            }
          }
          const proxied = await proxyRemoteWorkspaceRequest({
            remoteUrl,
            remoteAdminKey: peer.adminKey || config.remoteRunnerAdminKey || '',
            room,
            nodeId,
            method,
            action,
            search: urlObj.search || '',
            body: fwdBody,
            hopCount: reqHopCount,
            timeoutMs: config.remoteRunnerTimeoutMs || 30_000,
            fetcher,
          });
          return sendJson(res, proxied.status, proxied.data, config.corsOrigin);
        }
        const workspaceDir = existing ? existing.workspaceDir : getAdminWorkspaceDir(room, nodeId);
        if (method === 'GET' && action === 'files') {
          const relPath = urlObj.searchParams.get('path') || '';
          const r = listWorkspaceFiles(workspaceDir, relPath);
          return sendJson(res, r.ok ? 200 : r.status || 400, r, config.corsOrigin);
        }
        if (method === 'GET' && action === 'file') {
          const relPath = urlObj.searchParams.get('path') || '';
          const r = readWorkspaceFilePreview(workspaceDir, relPath);
          return sendJson(res, r.ok ? 200 : r.status || 400, r, config.corsOrigin);
        }
        if (method === 'GET' && action === 'file/base') {
          const relPath = urlObj.searchParams.get('path') || '';
          const r = await readGitHeadFile(workspaceDir, relPath);
          return sendJson(res, r.ok ? 200 : r.status || 400, r, config.corsOrigin);
        }
        if (method === 'PUT' && action === 'file') {
          let body;
          try { body = await readJsonBody(req, Math.max(config.maxBodyBytes, 2 * 1024 * 1024)); }
          catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }, config.corsOrigin); }
          const r = writeWorkspaceFile(workspaceDir, body.path, body.content, {
            expectedEtag: typeof body.expectedEtag === 'string' ? body.expectedEtag : '',
            force: body.force === true,
          });
          if (r.ok && existing) {
            existing.modifiedFiles.add(body.path);
            pushSessionEvent(existing, 'pi_event', {
              type: 'workspace_files_changed',
              files: Array.from(existing.modifiedFiles),
              lastFile: body.path,
            });
          }
          return sendJson(res, r.ok ? 200 : r.status || 400, r, config.corsOrigin);
        }
        if (method === 'POST' && action === 'file/create') {
          let body;
          try { body = await readJsonBody(req, config.maxBodyBytes); }
          catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }, config.corsOrigin); }
          const r = createWorkspaceEntry(workspaceDir, body.path, body.kind || 'file', body.content || '');
          return sendJson(res, r.ok ? 200 : r.status || 400, r, config.corsOrigin);
        }
        if (method === 'DELETE' && action === 'file') {
          const relPath = urlObj.searchParams.get('path') || '';
          const r = deleteWorkspaceFile(workspaceDir, relPath);
          return sendJson(res, r.ok ? 200 : r.status || 400, r, config.corsOrigin);
        }
        if (method === 'GET' && action === 'git') {
          const fileFilter = urlObj.searchParams.get('file') || '';
          return sendJson(res, 200, await inspectWorkspaceGit(workspaceDir, fileFilter), config.corsOrigin);
        }
        if (method === 'POST' && action === 'exec') {
          if (config.noAuth && process.env.PI_ALLOW_WORKSPACE_EXEC !== 'true') {
            return sendJson(
              res,
              403,
              { ok: false, error: 'Workspace command execution is disabled when PI_NO_AUTH=true unless PI_ALLOW_WORKSPACE_EXEC=true is set' },
              config.corsOrigin
            );
          }
          let body;
          try { body = await readJsonBody(req, config.maxBodyBytes); }
          catch (err) { return sendJson(res, err.status || 400, { ok: false, error: err.message }, config.corsOrigin); }
          const r = await runWorkspaceCommand(workspaceDir, body.command, body.timeoutMs);
          return sendJson(res, r.status || 200, r, config.corsOrigin);
        }
      }

      if (method === 'GET' && action === 'stream') {
        if (isScopedFnTrigger && !config.noAuth) {
          const existing = adminSessions.get(key);
          if (!existing || !existing.proc || existing.proc.closed) {
            return sendJson(res, 403, { ok: false, error: 'Forbidden: scoped PI_FN_TRIGGER_KEY cannot create new sessions' }, config.corsOrigin);
          }
          const afterSeq = parseAfterSeq(req, urlObj);
          return handleSseStream(req, res, existing.subscribers, existing.events, afterSeq);
        }
        const resSession = getOrCreateAdminSession(room, nodeId, {
          backend: urlObj.searchParams.get('backend') || '',
          protocol: urlObj.searchParams.get('protocol') || '',
          remotePeerId: urlObj.searchParams.get('remotePeerId') || '',
          remoteBackend: urlObj.searchParams.get('remoteBackend') || '',
          remoteProtocol: urlObj.searchParams.get('remoteProtocol') || '',
          hopCount: reqHopCount,
        });
        if (!resSession.ok) {
          return sendJson(res, resSession.status, { ok: false, error: resSession.error }, config.corsOrigin);
        }
        const afterSeq = parseAfterSeq(req, urlObj);
        return handleSseStream(req, res, resSession.session.subscribers, resSession.session.events, afterSeq);
      }

      if (method === 'GET' && action === 'trace') {
        const session = adminSessions.get(key);
        if (!session) {
          return sendJson(
            res,
            404,
            { ok: false, error: 'Session not found' },
            config.corsOrigin
          );
        }
        const trace = buildSessionTraceDetail(
          session.trace,
          {
            backend: session.backend,
            protocol: session.protocol,
            status: session.status,
            isolated: session.isolated,
            turnCount: session.turnCount,
            atlasMcpInjected: hasWorkspaceMcpConfig(session.workspaceDir),
            pendingUiCount: session.pendingUiRequests.size,
            lastActivityAt: session.lastActivityAt,
            modifiedFiles: Array.from(session.modifiedFiles),
          },
          Date.now()
        );
        return sendJson(res, 200, { ok: true, trace }, config.corsOrigin);
      }

      if (method === 'GET' && action === 'state') {
        const session = adminSessions.get(key);
        const workspaceDir = session ? session.workspaceDir : getAdminWorkspaceDir(room, nodeId);
        const atlasMcpInjected = hasWorkspaceMcpConfig(workspaceDir);
        if (!session || !session.proc || session.proc.closed) {
          const savedStateCfg = loadSessionConfig(getSessionConfigDir(room, nodeId));
          return sendJson(
            res,
            200,
            {
              ok: true,
              active: false,
              room,
              nodeId,
              backend: savedStateCfg?.backend || backendManager.getDefaultBackend() || 'pi',
              protocol: savedStateCfg?.protocol || '',
              remotePeerId: savedStateCfg?.remotePeerId || '',
              remoteBackend: savedStateCfg?.remoteBackend || '',
              remoteProtocol: savedStateCfg?.remoteProtocol || '',
              sessionConfig: savedStateCfg || null,
              workspaceDir,
              sessionDir: getSessionDir(room, nodeId),
              atlasMcpInjected,
            },
            config.corsOrigin
          );
        }
        try {
          const rpcResp = await session.proc.sendCommand({ type: 'get_state' }, 10_000);
          return sendJson(
            res,
            200,
            {
              ok: true,
              active: true,
              room,
              nodeId,
              backend: session.backend,
              protocol: session.protocol,
              remotePeerId: session.remotePeerId || '',
              remoteBackend: session.remoteBackend || '',
              remoteProtocol: session.remoteProtocol || '',
              outputText: session.outputText,
              workspaceDir: session.workspaceDir,
              status: session.status,
              isolated: session.isolated,
              turnCount: session.turnCount,
              lastEventSeq: session.eventSeq,
              stopCondition: session.stopCondition,
              lastStopReason: session.lastStopReason,
              atlasMcpInjected,
              modifiedFiles: Array.from(session.modifiedFiles),
              pendingUiRequests: Array.from(session.pendingUiRequests.values()),
              state: rpcResp.data ?? rpcResp,
            },
            config.corsOrigin
          );
        } catch (err) {
          return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
        }
      }

      if (method === 'GET' && (action === 'messages' || action === 'stats' || action === 'tree' || action === 'models')) {
        if (isScopedFnTrigger && !config.noAuth) {
          const existing = adminSessions.get(key);
          if (!existing || !existing.proc || existing.proc.closed) {
            return sendJson(res, 403, { ok: false, error: 'Forbidden: scoped PI_FN_TRIGGER_KEY cannot create new sessions' }, config.corsOrigin);
          }
        }
        const resSession = getOrCreateAdminSession(room, nodeId);
        if (!resSession.ok) {
          return sendJson(res, resSession.status, { ok: false, error: resSession.error }, config.corsOrigin);
        }
        const rpcType =
          action === 'messages'
            ? 'get_messages'
            : action === 'stats'
              ? 'get_session_stats'
              : action === 'tree'
                ? 'get_tree'
                : 'get_available_models';
        try {
          const rpcResp = await resSession.session.proc.sendCommand({ type: rpcType }, 15_000);
          return sendJson(res, 200, { ok: true, data: rpcResp.data ?? rpcResp }, config.corsOrigin);
        } catch (err) {
          return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
        }
      }

      if (method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req, config.maxBodyBytes);
        } catch (err) {
          return sendJson(res, err.status || 400, { ok: false, error: err.message }, config.corsOrigin);
        }

        if (action === 'mcp') {
          const existing = adminSessions.get(key);
          let workspaceDir;
          if (body.workdir) {
            const checkedWorkdir = resolveAllowedWorkdir(body.workdir, allowedWorkdirRoots);
            if (!checkedWorkdir.ok) {
              return sendJson(res, checkedWorkdir.status, { ok: false, error: checkedWorkdir.error }, config.corsOrigin);
            }
            workspaceDir = checkedWorkdir.dir;
          } else {
            workspaceDir = existing ? existing.workspaceDir : getAdminWorkspaceDir(room, nodeId);
          }
          fs.mkdirSync(workspaceDir, { recursive: true });

          const enable = body.enable !== false;
          let mcpPath = '';
          if (enable) {
            mcpPath = writeWorkspaceMcpConfig(workspaceDir, config);
          } else {
            removeWorkspaceMcpConfig(workspaceDir);
          }

          let restarted = false;
          if (body.restart !== false && existing?.proc && !existing.proc.closed) {
            clearSessionStopTimer(existing);
            await existing.proc.shutdown(2000);
            adminSessions.delete(key);
            restarted = true;
          }

          return sendJson(
            res,
            200,
            { ok: true, room, nodeId, atlasMcpInjected: enable, mcpPath, restarted },
            config.corsOrigin
          );
        }

        if (action === 'prompt') {
          const rawMsg = String(body.message ?? '').trim();
          if (!rawMsg) {
            return sendJson(res, 400, { ok: false, error: 'Missing non-empty `message`' }, config.corsOrigin);
          }

          let session;
          let stopCondition;
          if (isScopedFnTrigger && !config.noAuth) {
            // PI-P0-1: Scoped PI_FN_TRIGGER_KEY must NEVER create new sessions or supply high-risk params
            for (const forbiddenKey of SCOPED_TRIGGER_FORBIDDEN_PARAMS) {
              if (body[forbiddenKey] !== undefined) {
                return sendJson(
                  res,
                  403,
                  { ok: false, error: `Forbidden: scoped PI_FN_TRIGGER_KEY cannot specify '${forbiddenKey}'` },
                  config.corsOrigin
                );
              }
            }
            const existingSession = adminSessions.get(key);
            if (!existingSession || !existingSession.proc || existingSession.proc.closed) {
              return sendJson(
                res,
                403,
                { ok: false, error: 'Forbidden: scoped PI_FN_TRIGGER_KEY cannot create new sessions; only existing active sessions may be prompted' },
                config.corsOrigin
              );
            }
            session = existingSession;
            stopCondition = session.stopCondition;
          } else {
            if (typeof body.workdir === 'string' && body.workdir.trim()) {
              const checkedWorkdir = resolveAllowedWorkdir(body.workdir, allowedWorkdirRoots);
              if (!checkedWorkdir.ok) {
                return sendJson(res, checkedWorkdir.status, { ok: false, error: checkedWorkdir.error }, config.corsOrigin);
              }
            }
            stopCondition = normalizeStopCondition(body.stopCondition);
            const runtimeLlmOverride =
              typeof body.llmApiKey === 'string' && body.llmApiKey.trim()
                ? {
                    apiKey: body.llmApiKey.trim(),
                    apiKeyEnv: typeof body.llmApiKeyEnv === 'string' ? body.llmApiKeyEnv : 'DEEPSEEK_API_KEY',
                  }
                : null;

            const resSession = getOrCreateAdminSession(room, nodeId, {
              backend: typeof body.backend === 'string' ? body.backend : '',
              protocol: typeof body.protocol === 'string' ? body.protocol : '',
              provider: typeof body.provider === 'string' ? body.provider : '',
              model: typeof body.model === 'string' ? body.model : '',
              effort: typeof body.effort === 'string' ? body.effort : '',
              agent: typeof body.agent === 'string' ? body.agent : '',
              agyMode: typeof body.agyMode === 'string' ? body.agyMode : '',
              permissionMode: typeof body.permissionMode === 'string' ? body.permissionMode : '',
              zcodeProtocol: typeof body.zcodeProtocol === 'string' ? body.zcodeProtocol : '',
              dangerouslySkipPermissions: body.dangerouslySkipPermissions,
              sandbox: body.sandbox,
              printTimeout: typeof body.printTimeout === 'string' ? body.printTimeout : '',
              workdir: typeof body.workdir === 'string' ? body.workdir : '',
              toolProfile: typeof body.toolProfile === 'string' ? body.toolProfile : 'full',
              remotePeerId: typeof body.remotePeerId === 'string' ? body.remotePeerId : '',
              remoteBackend: typeof body.remoteBackend === 'string' ? body.remoteBackend : '',
              remoteProtocol: typeof body.remoteProtocol === 'string' ? body.remoteProtocol : '',
              hopCount: reqHopCount,
              stopCondition,
              runtimeLlmOverride,
            });
            if (!resSession.ok) {
              return sendJson(res, resSession.status, { ok: false, error: resSession.error }, config.corsOrigin);
            }
            session = resSession.session;
            session.stopCondition = stopCondition;
            session.stopRegexCompiled = compileStopRegex(stopCondition.stopRegex);
            if (body.provider || body.model) {
              setTraceModel(session.trace, { provider: body.provider, model: body.model });
            }
          }

          const refPrefix = buildReferenceContext(body.referenceSessions);
          const message = refPrefix ? `${refPrefix}${rawMsg}` : rawMsg;

          session.stopTriggered = false;
          session.lastStopReason = '';
          session.turnCount = 0;
          session.outputText = '';
          session.thinkingText = '';
          session.status = 'running';
          recordPrompt(session.trace, { kind: 'prompt', message: rawMsg });

          clearSessionStopTimer(session);
          if (stopCondition.maxDurationMs > 0) {
            session.stopTimer = setTimeout(() => {
              triggerStopCondition(session, `Reached maxDurationMs (${stopCondition.maxDurationMs}ms)`);
            }, stopCondition.maxDurationMs);
            session.stopTimer.unref?.();
          }

          try {
            const rpcResp = await session.proc.sendCommand({ type: 'prompt', message }, 30_000);
            if (rpcResp?.data?.disposition === 'handled') {
              session.status = 'idle';
              clearSessionStopTimer(session);
            }
            return sendJson(
              res,
              200,
              {
                ok: true,
                room,
                nodeId,
                backend: session.backend,
                protocol: session.protocol,
                remotePeerId: session.remotePeerId || '',
                remoteBackend: session.remoteBackend || '',
                remoteProtocol: session.remoteProtocol || '',
                status: session.status,
                stopCondition: session.stopCondition,
                atlasMcpInjected: hasWorkspaceMcpConfig(session.workspaceDir),
                response: rpcResp,
              },
              config.corsOrigin
            );
          } catch (err) {
            session.status = 'idle';
            clearSessionStopTimer(session);
            return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
          }
        }

        if (action === 'steer' || action === 'follow-up') {
          const session = adminSessions.get(key);
          if (!session || !session.proc || session.proc.closed) {
            return sendJson(res, 409, { ok: false, error: `No active admin session for ${action}` }, config.corsOrigin);
          }
          const message = String(body.message ?? '').trim();
          if (!message) {
            return sendJson(res, 400, { ok: false, error: 'Missing non-empty `message`' }, config.corsOrigin);
          }
          const rpcType = action === 'steer' ? 'steer' : 'follow_up';
          recordPrompt(session.trace, { kind: action, message });
          try {
            const rpcResp = await session.proc.sendCommand({ type: rpcType, message }, 15_000);
            return sendJson(res, 200, { ok: true, response: rpcResp }, config.corsOrigin);
          } catch (err) {
            return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
          }
        }

        if (action === 'compact' || action === 'fork' || action === 'rename' || action === 'export') {
          const resSession = getOrCreateAdminSession(room, nodeId);
          if (!resSession.ok) {
            return sendJson(res, resSession.status, { ok: false, error: resSession.error }, config.corsOrigin);
          }
          let cmd;
          if (action === 'compact') {
            cmd = { type: 'compact' };
            if (typeof body.instructions === 'string' && body.instructions.trim()) {
              cmd.customInstructions = body.instructions.trim();
            }
          } else if (action === 'fork') {
            cmd = { type: 'fork' };
            if (typeof body.entryId === 'string' && body.entryId.trim()) {
              cmd.entryId = body.entryId.trim();
            }
          } else if (action === 'rename') {
            const name = String(body.name || '').trim();
            if (!name) return sendJson(res, 400, { ok: false, error: 'Missing `name`' }, config.corsOrigin);
            setTraceTitle(resSession.session.trace, name);
            cmd = { type: 'set_session_name', name };
          } else {
            cmd = { type: 'export_html' };
          }
          try {
            const rpcResp = await resSession.session.proc.sendCommand(cmd, action === 'compact' ? 60_000 : 15_000);
            return sendJson(res, 200, { ok: true, response: rpcResp }, config.corsOrigin);
          } catch (err) {
            return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
          }
        }

        if (action === 'model') {
          const resSession = getOrCreateAdminSession(room, nodeId);
          if (!resSession.ok) {
            return sendJson(res, resSession.status, { ok: false, error: resSession.error }, config.corsOrigin);
          }
          const results = {};
          try {
            if (typeof body.modelId === 'string' && body.modelId.trim() && (resSession.session.backend !== 'pi' || (typeof body.provider === 'string' && body.provider.trim()))) {
              setTraceModel(resSession.session.trace, {
                provider: typeof body.provider === 'string' ? body.provider.trim() : '',
                model: body.modelId.trim(),
              });
              results.model = await resSession.session.proc.sendCommand(
                { type: 'set_model', provider: typeof body.provider === 'string' ? body.provider.trim() : '', modelId: body.modelId.trim() },
                15_000
              );
            }
            if (typeof body.thinkingLevel === 'string' && body.thinkingLevel.trim()) {
              results.thinkingLevel = await resSession.session.proc.sendCommand(
                { type: 'set_thinking_level', level: body.thinkingLevel.trim() },
                15_000
              );
            }
            return sendJson(res, 200, { ok: true, results }, config.corsOrigin);
          } catch (err) {
            return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
          }
        }

        if (action === 'terminal-input') {
          const resSession = getOrCreateAdminSession(room, nodeId, {
            backend: typeof body.backend === 'string' ? body.backend : '',
            protocol: 'terminal',
          });
          if (!resSession.ok) {
            return sendJson(res, resSession.status, { ok: false, error: resSession.error }, config.corsOrigin);
          }
          const rawData = typeof body.data === 'string' ? body.data : '';
          if (!rawData) {
            return sendJson(res, 400, { ok: false, error: 'Missing `data` string for terminal-input' }, config.corsOrigin);
          }
          try {
            if (typeof resSession.session.proc?.writeRaw !== 'function') {
              return sendJson(res, 409, { ok: false, error: 'Active session is not running in terminal passthrough mode' }, config.corsOrigin);
            }
            resSession.session.proc.writeRaw(rawData);
            return sendJson(res, 200, { ok: true, bytes: Buffer.byteLength(rawData, 'utf8') }, config.corsOrigin);
          } catch (err) {
            return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
          }
        }

        if (action === 'terminal-resize') {
          const session = adminSessions.get(key);
          if (!session || !session.proc || session.proc.closed) {
            return sendJson(res, 409, { ok: false, error: 'No active terminal session' }, config.corsOrigin);
          }
          if (typeof session.proc.resize !== 'function') {
            return sendJson(res, 409, { ok: false, error: 'Active session is not running in terminal passthrough mode' }, config.corsOrigin);
          }
          const cols = Number(body.cols);
          const rows = Number(body.rows);
          if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) {
            return sendJson(res, 400, { ok: false, error: 'Invalid `cols` or `rows` for terminal-resize' }, config.corsOrigin);
          }
          const resized = session.proc.resize(cols, rows);
          return sendJson(
            res,
            200,
            {
              ok: true,
              resized,
              cols: session.proc.cols,
              rows: session.proc.rows,
              pty: Boolean(session.proc.ptyActive),
              ptyBackend: session.proc.ptyBackend || getTerminalPtyBackend(),
            },
            config.corsOrigin
          );
        }

        if (action === 'abort') {
          const session = adminSessions.get(key);
          if (!session || !session.proc || session.proc.closed) {
            return sendJson(res, 200, { ok: true, aborted: false, reason: 'Session not active' }, config.corsOrigin);
          }
          clearSessionStopTimer(session);
          try {
            const rpcResp = await session.proc.sendCommand({ type: 'abort' }, 10_000);
            session.status = 'idle';
            recordSessionEvent(session.trace, { type: 'agent_settled' });
            return sendJson(res, 200, { ok: true, aborted: true, response: rpcResp }, config.corsOrigin);
          } catch (err) {
            return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
          }
        }

        if (action === 'ui-response') {
          const session = adminSessions.get(key);
          if (!session || !session.proc || session.proc.closed) {
            return sendJson(res, 409, { ok: false, error: 'No active admin session' }, config.corsOrigin);
          }
          const reqId = String(body.id ?? '').trim();
          if (!reqId) {
            return sendJson(res, 400, { ok: false, error: 'Missing `id` for extension_ui_response' }, config.corsOrigin);
          }
          try {
            session.proc.sendUiResponse(body);
            session.pendingUiRequests.delete(reqId);
            return sendJson(res, 200, { ok: true, id: reqId }, config.corsOrigin);
          } catch (err) {
            return sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) }, config.corsOrigin);
          }
        }

        if (action === 'reset') {
          const session = adminSessions.get(key);
          if (session) {
            clearSessionStopTimer(session);
            if (session.proc) {
              await session.proc.shutdown(2000);
            }
            adminSessions.delete(key);
          }
          if (body.clearHistory === true && !config.useHostSessions) {
            fs.rmSync(getSessionDir(room, nodeId), { recursive: true, force: true });
          }
          return sendJson(
            res,
            200,
            { ok: true, room, nodeId, clearedHistory: body.clearHistory === true && !config.useHostSessions },
            config.corsOrigin
          );
        }
      }
    }
    })();
    return true;
  };
}
