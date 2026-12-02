/**
 * @file runRoutes.js
 * @description Public run dispatch and SSE run-status routes extracted from server.js.
 */

export function createRunRouteHandler(deps) {
  const {
    config,
    publicRuns,
    sanitizeIdentifier,
    sendJson,
    handlePublicRun,
    parseAfterSeq,
    handleSseStream,
  } = deps;

  return async function handleRunRoutes(req, res, urlObj, pathname, method) {
    const pubRunMatch = pathname.match(/^\/pi\/public\/(.+)\/([^/]+)\/run$/);
    if (method === 'POST' && pubRunMatch) {
      const room = sanitizeIdentifier(pubRunMatch[1], true);
      const nodeId = sanitizeIdentifier(pubRunMatch[2], false);
      if (!room || !nodeId) {
        sendJson(res, 400, { ok: false, error: 'Invalid room or nodeId' }, config.corsOrigin);
        return true;
      }
      await handlePublicRun(req, res, room, nodeId);
      return true;
    }

    const runStreamMatch = pathname.match(/^\/pi\/runs\/([a-zA-Z0-9_-]+)\/stream$/);
    if (method === 'GET' && runStreamMatch) {
      const run = publicRuns.get(runStreamMatch[1]);
      if (!run) {
        sendJson(res, 404, { ok: false, error: 'Run not found' }, config.corsOrigin);
        return true;
      }
      const afterSeq = parseAfterSeq(req, urlObj);
      handleSseStream(
        req,
        res,
        run.subscribers,
        run.events,
        afterSeq,
        run.finishedAt
          ? { runId: run.runId, status: run.status, outputText: run.outputText, error: run.error }
          : null
      );
      return true;
    }

    const runStatusMatch = pathname.match(/^\/pi\/runs\/([a-zA-Z0-9_-]+)$/);
    if (method === 'GET' && runStatusMatch) {
      const run = publicRuns.get(runStatusMatch[1]);
      if (!run) {
        sendJson(res, 404, { ok: false, error: 'Run not found' }, config.corsOrigin);
        return true;
      }
      sendJson(
        res,
        200,
        {
          ok: true,
          runId: run.runId,
          mode: run.mode,
          room: run.room,
          nodeId: run.nodeId,
          status: run.status,
          isolated: run.isolated,
          outputText: run.outputText,
          error: run.error,
          createdAt: run.createdAt,
          finishedAt: run.finishedAt,
        },
        config.corsOrigin
      );
      return true;
    }

    return false;
  };
}
