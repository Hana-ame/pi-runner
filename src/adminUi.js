import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = fs.readFileSync(path.join(__dirname, '../public/admin.html'), 'utf8');

export function renderAdminDashboardHtml() {
  return TEMPLATE;
}
