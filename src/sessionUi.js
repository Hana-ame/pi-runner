import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = fs.readFileSync(path.join(__dirname, '../public/session.html'), 'utf8');

function escapeHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function safeJson(s) {
  return JSON.stringify(String(s || '')).replace(/</g, '\\u003c');
}

export function renderSingleSessionHtml({ room, nodeId }) {
  return TEMPLATE
    .replaceAll(JSON.stringify('__PI_ROOM_RAW__'), safeJson(room))
    .replaceAll(JSON.stringify('__PI_NODE_RAW__'), safeJson(nodeId))
    .replaceAll('__PI_ROOM_RAW__', escapeHtml(room))
    .replaceAll('__PI_NODE_RAW__', escapeHtml(nodeId));
}
