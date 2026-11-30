import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = fs.readFileSync(path.join(__dirname, '../public/editor.html'), 'utf8');

function escapeHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function safeJson(s) {
  return JSON.stringify(String(s || '')).replace(/</g, '\\u003c');
}

export function renderStandaloneEditorHtml({
  room,
  nodeId,
  monacoBaseUrl = 'https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/vs',
  vscodeRemoteHost = '',
  workspaceDir = '',
}) {
  return TEMPLATE
    .replaceAll(JSON.stringify('__PI_ROOM_RAW__'), safeJson(room))
    .replaceAll(JSON.stringify('__PI_NODE_RAW__'), safeJson(nodeId))
    .replaceAll(JSON.stringify('__PI_MONACO_BASE__'), safeJson(monacoBaseUrl))
    .replaceAll(JSON.stringify('__PI_VSCODE_HOST__'), safeJson(vscodeRemoteHost))
    .replaceAll(JSON.stringify('__PI_WORKSPACE_DIR__'), safeJson(workspaceDir))
    .replaceAll('__PI_ROOM_RAW__', escapeHtml(room))
    .replaceAll('__PI_NODE_RAW__', escapeHtml(nodeId))
    .replaceAll('__PI_MONACO_BASE__', escapeHtml(monacoBaseUrl))
    .replaceAll('__PI_VSCODE_HOST__', escapeHtml(vscodeRemoteHost))
    .replaceAll('__PI_WORKSPACE_DIR__', escapeHtml(workspaceDir));
}
