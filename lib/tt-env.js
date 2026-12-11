'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

/**
 * Returns the Antigravity config root directory (`~/.gemini/config` or `ANTIGRAVITY_CONFIG_DIR`).
 */
function getAntigravityConfigDir() {
  if (process.env.ANTIGRAVITY_CONFIG_DIR && String(process.env.ANTIGRAVITY_CONFIG_DIR).trim()) {
    return path.resolve(String(process.env.ANTIGRAVITY_CONFIG_DIR).trim());
  }
  const home = process.env.USERPROFILE || os.homedir();
  return path.join(home, '.gemini', 'config');
}

/**
 * Returns the persistent state directory for settings, model cache, and translation cache.
 */
function getStateDir() {
  const candidates = [
    process.env.AG_TT_STATE_DIR,
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
  ];
  for (const raw of candidates) {
    if (raw && String(raw).trim()) {
      const dir = path.resolve(String(raw).trim());
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    }
  }

  const home = process.env.USERPROFILE || os.homedir();
  let base;
  if (process.platform === 'win32') {
    base = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  } else if (process.platform === 'darwin') {
    base = path.join(home, 'Library', 'Application Support');
  } else {
    base = process.env.XDG_STATE_HOME || path.join(home, '.local', 'state');
  }
  const dir = path.join(base, 'AntigravityThinkingTranslator');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Returns the Antigravity Electron user data directory containing `DevToolsActivePort`.
 */
function getAntigravityUserDataDir() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Antigravity');
  }
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Antigravity');
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Antigravity');
}

/**
 * Reads the active Chrome DevTools Protocol port from Antigravity's `DevToolsActivePort` file.
 */
function getDevToolsPort() {
  try {
    const portFile = path.join(getAntigravityUserDataDir(), 'DevToolsActivePort');
    if (!fs.existsSync(portFile)) return null;
    const raw = fs.readFileSync(portFile, 'utf8').split(/\r?\n/)[0].trim();
    const port = Number(raw);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
  } catch {
    return null;
  }
}

module.exports = {
  getAntigravityConfigDir,
  getStateDir,
  getAntigravityUserDataDir,
  getDevToolsPort
};
