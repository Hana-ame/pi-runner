import crypto from 'node:crypto';
// src/httpUtils.js — HTTP/CORS/CSP/SSE helpers for pi-runner
const MAX_TEXT_CHARS = 240_000;
const MAX_SSE_BUFFER_BYTES = 512 * 1024;

export function appendBounded(current, delta, maxChars = MAX_TEXT_CHARS) {
  const next = current + delta;
  if (next.length <= maxChars) return next;
  return next.slice(next.length - maxChars);
}

export function corsHeaders(corsOrigin) {
  const h = {
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Pi-Admin-Key, Last-Event-ID, X-Elyfn-Async, Prefer',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  };
  if (corsOrigin) {
    h['Access-Control-Allow-Origin'] = corsOrigin;
  }
  return h;
}

export function generateCspNonce() {
  return crypto.randomBytes(16).toString('base64');
}

export function applyCspNonce(html, nonce) {
  const safeNonce = String(nonce || '').replace(/[^A-Za-z0-9+/=_-]/g, '');
  if (!safeNonce) return String(html || '');
  return String(html || '').replace(/<script\b(?![^>]*\bnonce=)([^>]*)>/gi, `<script nonce="${safeNonce}"$1>`);
}

export function buildUiCsp(frameAncestors, { monacoBaseUrl = '', nonce = '' } = {}) {
  let monacoOrigin = '';
  if (monacoBaseUrl) {
    try {
      monacoOrigin = new URL(monacoBaseUrl).origin;
    } catch {
      monacoOrigin = '';
    }
  }
  const extraOrigin = monacoOrigin ? ` ${monacoOrigin}` : '';
  const workerDirective = monacoOrigin ? ` worker-src 'self' blob:${extraOrigin};` : '';
  const safeNonce = String(nonce || '').replace(/[^A-Za-z0-9+/=_-]/g, '');
  const scriptToken = safeNonce ? `'nonce-${safeNonce}'` : "'unsafe-inline'";
  return [
    "default-src 'self'",
    `script-src 'self' ${scriptToken}${extraOrigin}`,
    `style-src 'self' 'unsafe-inline'${extraOrigin}`,
    "img-src 'self' data:",
    `font-src 'self' data:${extraOrigin}`,
    "connect-src 'self'",
    ...(workerDirective ? [workerDirective.trim().replace(/;$/, '')] : []),
    "object-src 'none'",
    "base-uri 'none'",
    `frame-ancestors ${frameAncestors || "'self'"}`,
  ].join('; ');
}

export function parseHostHeaderHostname(rawHost) {
  if (rawHost === undefined || rawHost === null) return '';
  const s = String(rawHost).trim();
  if (!s) return '';
  if (/[\s\r\n/\\@]/.test(s)) return null;
  if (s.startsWith('[')) {
    const m = s.match(/^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/);
    if (!m) return null;
    if (m[2] !== undefined) {
      const port = Number(m[2]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
    return m[1].toLowerCase();
  }
  const colonCount = (s.match(/:/g) || []).length;
  if (colonCount > 1) {
    // Bare IPv6 without brackets
    if (!/^[0-9a-fA-F:.]+$/.test(s)) return null;
    return s.toLowerCase();
  }
  const [hostPart, portPart] = s.split(':');
  if (!hostPart) return null;
  if (portPart !== undefined) {
    if (!/^\d{1,5}$/.test(portPart)) return null;
    const port = Number(portPart);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  if (!/^[a-zA-Z0-9.-]+$/.test(hostPart)) return null;
  return hostPart.toLowerCase();
}

export function sendJson(res, status, payload, corsOrigin = '') {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...corsHeaders(corsOrigin),
  });
  res.end(body);
}

export function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function writeSseEvent(res, eventName, data, seqId = null) {
  if (res.writableEnded || res.destroyed) return false;
  if (typeof res.writableLength === 'number' && res.writableLength > MAX_SSE_BUFFER_BYTES) {
    try { res.end(); } catch {}
    return false;
  }
  const idPrefix = seqId !== null && seqId !== undefined ? `id: ${seqId}\n` : '';
  try {
    res.write(`${idPrefix}event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    try { res.destroy(); } catch {}
    return false;
  }
}


export function parseAfterSeq(req, urlObj) {
  const hdr = req.headers['last-event-id'];
  const q = urlObj.searchParams.get('afterSeq');
  const raw = q !== null ? q : typeof hdr === 'string' ? hdr : '';
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

