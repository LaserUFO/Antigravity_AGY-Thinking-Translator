#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RUNTIME_DIRS, RUNTIME_FILES } from './install-local.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const DIST_DIR = join(PROJECT_ROOT, 'dist');
const PLUGIN_SLUG = 'agy-thinking-translator';
const TAR_NAME = `${PLUGIN_SLUG}.tar.gz`;
const ZIP_NAME = `${PLUGIN_SLUG}.zip`;

function buildZipArchive(stagingRoot, outZip) {
  if (process.platform === 'win32') {
    execFileSync('tar', ['-a', '-cf', outZip, '-C', stagingRoot, PLUGIN_SLUG], {
      stdio: 'inherit',
    });
    return;
  }
  try {
    execFileSync('zip', ['-rq', outZip, PLUGIN_SLUG], {
      cwd: stagingRoot,
      stdio: 'inherit',
    });
  } catch {
    execFileSync('tar', ['-a', '-cf', outZip, '-C', stagingRoot, PLUGIN_SLUG], {
      stdio: 'inherit',
    });
  }
}

function writeSha256(filePath, archiveName) {
  const digest = createHash('sha256').update(readFileSync(filePath)).digest('hex').toLowerCase();
  const shaPath = `${filePath}.sha256`;
  writeFileSync(shaPath, `${digest}  ${archiveName}\n`, 'utf8');
  return { shaPath, sha256: digest };
}

export function packRelease() {
  mkdirSync(DIST_DIR, { recursive: true });
  const stagingRoot = mkdtempSync(join(tmpdir(), 'ag-tt-pack-'));
  const bundleDir = join(stagingRoot, PLUGIN_SLUG);
  mkdirSync(bundleDir, { recursive: true });

  try {
    for (const fileName of RUNTIME_FILES) {
      const src = join(PROJECT_ROOT, fileName);
      if (existsSync(src) && statSync(src).isFile()) {
        cpSync(src, join(bundleDir, fileName));
      }
    }
    for (const dirName of RUNTIME_DIRS) {
      const src = join(PROJECT_ROOT, dirName);
      if (existsSync(src) && statSync(src).isDirectory()) {
        cpSync(src, join(bundleDir, dirName), { recursive: true });
      }
    }

    const outTar = join(DIST_DIR, TAR_NAME);
    const outZip = join(DIST_DIR, ZIP_NAME);
    if (existsSync(outTar)) rmSync(outTar, { force: true });
    if (existsSync(outZip)) rmSync(outZip, { force: true });

    execFileSync('tar', ['-czf', outTar, '-C', stagingRoot, PLUGIN_SLUG], {
      stdio: 'inherit',
    });
    buildZipArchive(stagingRoot, outZip);

    const tarHash = writeSha256(outTar, TAR_NAME);
    const zipHash = writeSha256(outZip, ZIP_NAME);

    return {
      outTar,
      shaPath: tarHash.shaPath,
      sha256: tarHash.sha256,
      outZip,
      zipShaPath: zipHash.shaPath,
      zipSha256: zipHash.sha256,
    };
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = packRelease();
  console.log(`Built ${res.outTar}`);
  console.log(`SHA-256: ${res.sha256} (${res.shaPath})`);
  console.log(`Built ${res.outZip}`);
  console.log(`SHA-256: ${res.zipSha256} (${res.zipShaPath})`);
}
