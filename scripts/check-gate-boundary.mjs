#!/usr/bin/env node
// Strict mechanical gate/feature boundary check for pi-runner.
import fs from 'node:fs';
import path from 'node:path';

const checks = [
  { file: 'src/adminRoutes.js', forbidden: [/\btimingSafeSecretEqual\b/, /\bisAuthorizedAdmin\b/, /\bcreateAuthFailureGuard\b/, /\bRetry-After\b/, /config\.noAuth/] },
  { file: 'src/routes/fn.js', forbidden: [/\btimingSafeSecretEqual\b/, /\bisAuthorizedAdmin\b/, /\bcreateAuthFailureGuard\b/, /\bRetry-After\b/] },
  { file: 'src/dshPluginBridge.js', forbidden: [/\btimingSafeSecretEqual\b/, /\bisAuthorizedAdmin\b/, /\bcreateAuthFailureGuard\b/, /\bRetry-After\b/] },
  { file: 'src/config.js', forbidden: [/env\.PI_NO_AUTH/, /env\.PI_ADMIN_KEY/, /env\.PI_FN_ADMIN_KEY/, /env\.PI_FN_EXEC_KEY/, /env\.PI_TRUSTED_PROXIES/] },
];

const violations = [];
for (const { file, forbidden } of checks) {
  const lines = fs.readFileSync(path.join(process.cwd(), file), 'utf8').split(/\r?\n/);
  lines.forEach((line, idx) => {
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*')) return;
    for (const re of forbidden) {
      if (re.test(line)) violations.push(`${file}:${idx + 1} matches ${re}`);
    }
  });
}
if (violations.length > 0) {
  console.error('✗ Gate boundary violation outside src/gate/:');
  for (const v of violations) console.error('  -', v);
  process.exit(1);
}
console.log('✓ pi-runner strict gate/feature boundary check passed (0 violations).');
