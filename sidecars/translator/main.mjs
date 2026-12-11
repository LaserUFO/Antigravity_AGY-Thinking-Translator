#!/usr/bin/env node
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpRuntimeManager } from '../../lib/cdp-injector.mjs';
import { createLiveBridgeServer } from '../../lib/live-bridge.mjs';
import { createPanelServer } from '../../lib/panel-server.mjs';
import { SidecarOwner } from '../../lib/sidecar-owner.mjs';

const require = createRequire(import.meta.url);
const { getAntigravityConfigDir, getStateDir } = require('../../lib/tt-env.js');

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..', '..');

const dataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
  ? resolve(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR)
  : join(getStateDir(), 'sidecar-runtime');
const stateDir = getStateDir();
const configDir = getAntigravityConfigDir();

const ownership = new SidecarOwner(dataDir);
const claimed = await ownership.claim();
if (!claimed) {
  console.log('[agy-thinking-translator] Superseded by newer sidecar instance; exiting.');
  process.exit(0);
}

const bridge = await createLiveBridgeServer({ stateDir });
const cdpManager = new CdpRuntimeManager({
  bridge,
  pluginRoot: PLUGIN_ROOT,
  configDir,
  owns: () => ownership.isOwner(),
});
const panelServer = await createPanelServer({
  stateDir,
  bridge,
  cdpManager,
});

console.log(
  `[agy-thinking-translator] panel=${panelServer.origin} bridge=http://127.0.0.1:${bridge.port} pid=${process.pid}`,
);

cdpManager.start();

let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceTimer = setTimeout(() => process.exit(code), 2500);
  forceTimer.unref?.();
  try { await cdpManager.stop(); } catch {}
  try { await bridge.close(); } catch {}
  try { await panelServer.close(); } catch {}
  ownership.stop();
  process.exit(code);
}

ownership.watch(() => shutdown(0));
process.once('SIGINT', () => void shutdown(0));
process.once('SIGTERM', () => void shutdown(0));
