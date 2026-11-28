#!/usr/bin/env node
/**
 * @file index.js
 * @description Entrypoint for pi-runner (4th persistent service in atlas-workshop).
 */

import { loadConfig } from './src/config.js';
import { createPiRunnerServer } from './src/server.js';

const config = loadConfig(process.env);
const { server, closeAll } = createPiRunnerServer(config);

server.listen(config.port, config.host, () => {
  console.log(
    `[pi-runner] listening on http://${config.host}:${config.port} (atlas=${config.atlasBaseUrl}, pi=${config.piPath}, sandbox=${config.sandboxMode}, adminAuth=${config.adminKey ? 'enabled' : 'disabled'})`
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
