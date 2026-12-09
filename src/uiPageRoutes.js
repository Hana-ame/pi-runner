/**
 * @file src/uiPageRoutes.js
 * @description Read-only standalone HTML UI & overview static asset routes extracted from `src/server.js`.
 * Pure leaf sub-router (0 internal imports): all renderers and CSP helpers are injected via deps.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '../public');
const overviewAssetCache = new Map();

const OVERVIEW_ASSET_MIME = {
  'overview.css': 'text/css; charset=utf-8',
  'overview-demo.js': 'application/javascript; charset=utf-8',
  'overview-render.js': 'application/javascript; charset=utf-8',
  'overview-app.js': 'application/javascript; charset=utf-8',
};

export function createUiPageRouteHandler(deps) {
  const {
    config,
    sanitizeIdentifier,
    sendJson,
    buildUiCsp,
    generateCspNonce,
    applyCspNonce,
    renderOverviewHtml,
    renderAdminDashboardHtml,
    renderTerminalHtml,
    renderStandaloneEditorHtml,
    renderSingleSessionHtml,
  } = deps;

  function sendHtmlPage(res, html, csp) {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': csp,
    });
    res.end(html);
    return true;
  }

  return function handleUiPageRoutes(req, res, pathname, method) {
    if (method !== 'GET') return false;

    // ── Static Assets for Split Overview Console (`/pi/overview/assets/*`) ──
    if (pathname.startsWith('/pi/overview/assets/')) {
      const assetName = pathname.slice('/pi/overview/assets/'.length);
      const mime = Object.prototype.hasOwnProperty.call(OVERVIEW_ASSET_MIME, assetName)
        ? OVERVIEW_ASSET_MIME[assetName]
        : null;
      if (!mime) {
        sendJson(res, 404, { ok: false, error: 'Unknown overview asset' }, config.corsOrigin);
        return true;
      }
      let body = overviewAssetCache.get(assetName);
      if (!body) {
        try {
          const assetPath = path.join(PUBLIC_DIR, assetName);
          body = fs.readFileSync(assetPath);
          overviewAssetCache.set(assetName, body);
        } catch {
          sendJson(res, 500, { ok: false, error: 'Failed to load overview asset' }, config.corsOrigin);
          return true;
        }
      }
      res.writeHead(200, {
        'Content-Type': mime,
        'Cache-Control': 'public, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(body);
      return true;
    }

    // ── Session Overview & Multi-Lane Timeline Console (`/pi/overview`) ──
    if (
      pathname === '/pi/overview' ||
      pathname === '/pi/overview/' ||
      pathname === '/pi/timeline' ||
      pathname === '/pi/timeline/' ||
      pathname === '/pi/traces'
    ) {
      const nonce = generateCspNonce();
      const html = applyCspNonce(renderOverviewHtml({ standalonePreview: false }), nonce);
      return sendHtmlPage(res, html, buildUiCsp(config.frameAncestors, { nonce }));
    }

    // ── Room-Scoped Session Overview & Timeline Console (`/room/:room`, `/pi/room/:room`) ──
    const roomViewMatch = pathname.match(/^\/(?:pi\/)?room\/(.+?)\/?$/);
    if (roomViewMatch) {
      const room = sanitizeIdentifier(roomViewMatch[1], true);
      if (!room) {
        sendJson(res, 400, { ok: false, error: 'Invalid room' }, config.corsOrigin);
        return true;
      }
      const nonce = generateCspNonce();
      const html = applyCspNonce(renderOverviewHtml({ standalonePreview: false, room }), nonce);
      return sendHtmlPage(res, html, buildUiCsp(config.frameAncestors, { nonce }));
    }

    // ── Standalone Agent Gateway Management Console (`/pi/admin-ui`) ───
    if (pathname === '/pi/admin-ui' || pathname === '/pi/admin-ui/' || pathname === '/pi/backends') {
      const nonce = generateCspNonce();
      const html = applyCspNonce(renderAdminDashboardHtml(), nonce);
      return sendHtmlPage(res, html, buildUiCsp(config.frameAncestors, { nonce }));
    }

    // ── Standalone Web Terminal Passthrough Page (`/pi/terminal/:room/:nodeId`) ──
    const termMatch = pathname.match(/^\/pi\/terminal\/(.+)\/([^/]+)\/?$/);
    if (termMatch) {
      const room = sanitizeIdentifier(termMatch[1], true);
      const nodeId = sanitizeIdentifier(termMatch[2], false);
      if (!room || !nodeId) {
        sendJson(res, 400, { ok: false, error: 'Invalid room or nodeId' }, config.corsOrigin);
        return true;
      }
      const nonce = generateCspNonce();
      const html = applyCspNonce(renderTerminalHtml({ room, nodeId }), nonce);
      return sendHtmlPage(res, html, buildUiCsp(config.frameAncestors, { nonce }));
    }

    // ── Standalone Browser File Editor & Git Diff Site ──
    const editorMatch = pathname.match(/^\/pi\/editor\/(.+)\/([^/]+)\/?$/);
    if (editorMatch) {
      const room = sanitizeIdentifier(editorMatch[1], true);
      const nodeId = sanitizeIdentifier(editorMatch[2], false);
      if (!room || !nodeId) {
        sendJson(res, 400, { ok: false, error: 'Invalid room or nodeId' }, config.corsOrigin);
        return true;
      }
      const nonce = generateCspNonce();
      const html = applyCspNonce(
        renderStandaloneEditorHtml({
          room,
          nodeId,
          monacoBaseUrl: config.monacoBaseUrl,
          vscodeRemoteHost: config.vscodeRemoteHost,
        }),
        nonce
      );
      return sendHtmlPage(
        res,
        html,
        buildUiCsp(config.frameAncestors, { monacoBaseUrl: config.monacoBaseUrl, nonce })
      );
    }

    // ── Single-Session Harness HTML UI (zero embedded secrets) ──────────
    const uiMatch = pathname.match(/^\/pi\/(?:ui|session)\/(.+)\/([^/]+)\/?$/);
    if (uiMatch) {
      const room = sanitizeIdentifier(uiMatch[1], true);
      const nodeId = sanitizeIdentifier(uiMatch[2], false);
      if (!room || !nodeId) {
        sendJson(res, 400, { ok: false, error: 'Invalid room or nodeId' }, config.corsOrigin);
        return true;
      }
      const nonce = generateCspNonce();
      const html = applyCspNonce(renderSingleSessionHtml({ room, nodeId }), nonce);
      return sendHtmlPage(res, html, buildUiCsp(config.frameAncestors, { nonce }));
    }

    return false;
  };
}
