#!/usr/bin/env node
/**
 * @file index.js
 * @description Entrypoint for pi-runner (4th persistent service in atlas-workshop).
 * Enforces fail-closed startup: refuses to bind if PI_ADMIN_KEY is missing, placeholder, or < 16 chars.
 */

import { loadConfig, validateAdminKey } from './src/config.js';
import { createPiRunnerServer } from './src/server.js';

const config = loadConfig(process.env);
const keyCheck = validateAdminKey(config.adminKey);
if (!keyCheck.ok) {
  console.error(`[pi-runner] FATAL: ${keyCheck.error}`);
  process.exit(1);
}

let instance;
try {
  instance = createPiRunnerServer(config);
} catch (err) {
  console.error(`[pi-runner] FATAL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const { server, closeAll } = instance;

server.listen(config.port, config.host, () => {
  console.log(
    `[pi-runner] listening on http://${config.host}:${config.port} (atlas=${config.atlasBaseUrl}, sandbox=${config.sandboxMode}, publicEnabled=${config.publicEnabled}, adminAuth=enforced)`
  );
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[pi-runner] admin console: http://${config.host}:${config.port}/pi/admin-ui`);
  console.log(`[pi-runner] received ${signal}, shutting down gracefully...`);
  await closeAll();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
