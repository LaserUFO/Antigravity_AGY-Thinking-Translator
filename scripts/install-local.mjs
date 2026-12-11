#!/usr/bin/env node
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { getAntigravityConfigDir } = require('../lib/tt-env.js');

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');

export const RUNTIME_FILES = ['plugin.json', 'package.json', 'LICENSE', 'README.md'];
export const RUNTIME_DIRS = ['assets', 'skills', 'lib', 'sidecars'];

const PLUGIN_DIR_NAME = 'agy-thinking-translator';

function parseDestArg(argv) {
  const idx = argv.indexOf('--dest');
  if (idx >= 0 && argv[idx + 1]) return resolve(argv[idx + 1]);
  return join(getAntigravityConfigDir(), 'plugins', PLUGIN_DIR_NAME);
}

function copyTree(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyTree(srcPath, destPath);
    } else if (entry.isFile()) {
      copyFileSafe(srcPath, destPath);
    }
  }
}

function copyFileSafe(srcPath, destPath) {
  mkdirSync(dirname(destPath), { recursive: true });
  try {
    copyFileSync(srcPath, destPath);
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES') {
      const retired = `${destPath}.old.${Date.now()}`;
      try {
        if (existsSync(destPath)) renameSync(destPath, retired);
        copyFileSync(srcPath, destPath);
        return;
      } catch {
        // Ignore if identically locked by active process
      }
    }
    throw err;
  }
}

function removeStaleOldFiles(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      removeStaleOldFiles(full);
    } else if (entry.isFile() && /\.old\.\d+$/.test(entry.name)) {
      try { rmSync(full, { force: true }); } catch {}
    }
  }
}

export function installLocalPlugin(destDir = parseDestArg(process.argv.slice(2))) {
  mkdirSync(destDir, { recursive: true });
  removeStaleOldFiles(destDir);

  for (const dirName of RUNTIME_DIRS) {
    const src = join(PROJECT_ROOT, dirName);
    if (existsSync(src) && statSync(src).isDirectory()) {
      copyTree(src, join(destDir, dirName));
    }
  }

  for (const fileName of RUNTIME_FILES) {
    const src = join(PROJECT_ROOT, fileName);
    if (existsSync(src) && statSync(src).isFile()) {
      copyFileSafe(src, join(destDir, fileName));
    }
  }

  return destDir;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dest = installLocalPlugin();
  console.log(`Installed ${PLUGIN_DIR_NAME} -> ${dest}`);
}
