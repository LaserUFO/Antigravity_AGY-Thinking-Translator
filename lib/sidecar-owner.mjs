import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  watch as watchDirectory,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

function isAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function isValidRecord(record) {
  return Boolean(
    record &&
      Number.isSafeInteger(record.pid) &&
      record.pid > 0 &&
      Number.isFinite(record.startedAt) &&
      typeof record.token === 'string' &&
      record.token.length > 0,
  );
}

function isNewerRecord(a, b) {
  return a.startedAt > b.startedAt || (a.startedAt === b.startedAt && a.token > b.token);
}

/**
 * Ensures only the newest sidecar instance for a given data directory owns runtime injection.
 */
export class SidecarOwner {
  constructor(dataDir, { pid = process.pid, startedAt = Math.floor(Date.now() - process.uptime() * 1000), token = randomUUID(), intervalMs = 2000 } = {}) {
    this.dataDir = dataDir;
    this.file = join(dataDir, 'active-sidecar.json');
    this.pid = pid;
    this.startedAt = startedAt;
    this.token = token;
    this.intervalMs = intervalMs;
    this.running = false;
    this.owned = false;
    this.generation = 0;
    this.checking = null;
    this.timer = null;
    this.watcher = null;
    this.watchToken = null;
  }

  owns() {
    return this.running === true && this.owned === true;
  }

  invalidate() {
    this.generation++;
    this.owned = false;
    this.checking = null;
  }

  async readRecord() {
    return JSON.parse(await readFile(this.file, 'utf8'));
  }

  async isOwner() {
    if (!this.running) return false;
    if (this.checking) return this.checking;
    const gen = this.generation;
    const pending = (async () => {
      let ok = false;
      try {
        const rec = await this.readRecord();
        ok = Boolean(isValidRecord(rec) && rec.pid === this.pid && rec.token === this.token);
      } catch {}
      if (!this.running || gen !== this.generation) return false;
      this.owned = ok;
      return ok;
    })();
    this.checking = pending;
    try {
      return await pending;
    } finally {
      if (this.checking === pending) this.checking = null;
    }
  }

  async claim() {
    this.stop();
    mkdirSync(this.dataDir, { recursive: true });
    const lockPath = `${this.file}.lock`;
    const deadline = Date.now() + 5000;

    while (true) {
      try {
        writeFileSync(lockPath, JSON.stringify({ pid: this.pid, token: this.token }), { flag: 'wx', mode: 0o600 });
        break;
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        try {
          let rec = null;
          try {
            rec = JSON.parse(readFileSync(lockPath, 'utf8'));
          } catch {}
          const stale = rec?.pid ? !isAlive(rec.pid) : Date.now() - statSync(lockPath).mtimeMs > 10000;
          if (stale) {
            unlinkSync(lockPath);
            continue;
          }
        } catch (inner) {
          if (inner.code === 'ENOENT') continue;
          throw inner;
        }
        if (Date.now() > deadline) {
          throw new Error('Sidecar ownership lock timed out');
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    }

    const tmpPath = `${this.file}.${this.token}.tmp`;
    try {
      const nextRecord = { pid: this.pid, startedAt: this.startedAt, token: this.token };
      try {
        const prior = JSON.parse(readFileSync(this.file, 'utf8'));
        if (isValidRecord(prior) && isNewerRecord(prior, nextRecord) && isAlive(prior.pid)) {
          return false;
        }
      } catch (err) {
        if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
      }

      writeFileSync(tmpPath, `${JSON.stringify(nextRecord)}\n`, { flag: 'wx', mode: 0o600 });
      const replaceDeadline = Date.now() + 1000;
      while (true) {
        try {
          renameSync(tmpPath, this.file);
          break;
        } catch (err) {
          if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || Date.now() >= replaceDeadline) throw err;
          await new Promise((r) => setTimeout(r, 20));
        }
      }
    } finally {
      try { unlinkSync(tmpPath); } catch {}
      try {
        if (JSON.parse(readFileSync(lockPath, 'utf8')).token === this.token) {
          unlinkSync(lockPath);
        }
      } catch {}
    }

    this.running = true;
    return this.isOwner();
  }

  watch(onLost) {
    clearInterval(this.timer);
    this.watcher?.close();
    const watchToken = Symbol('sidecar-watch');
    this.watchToken = watchToken;
    let checking = false;

    const verify = async () => {
      if (checking || !this.running || this.watchToken !== watchToken) return;
      checking = true;
      try {
        while (this.running && this.watchToken === watchToken) {
          const gen = this.generation;
          const owned = await this.isOwner();
          if (!this.running || this.watchToken !== watchToken) return;
          if (gen !== this.generation) continue;
          if (!owned) {
            this.stop();
            await onLost();
          }
          return;
        }
      } finally {
        checking = false;
      }
    };

    const trigger = () => void verify().catch(() => this.stop());
    const onFsEvent = (_event, filename) => {
      if (this.watchToken !== watchToken) return;
      if (filename === null || String(filename) === basename(this.file)) {
        this.invalidate();
        trigger();
      }
    };

    try {
      this.watcher = watchDirectory(this.dataDir, onFsEvent);
      this.watcher.unref?.();
      this.watcher.on('error', () => {
        if (this.watchToken !== watchToken) return;
        this.watcher?.close();
        this.watcher = null;
        this.invalidate();
        trigger();
      });
    } catch {}

    this.timer = setInterval(trigger, this.intervalMs);
    this.timer.unref?.();
    trigger();
  }

  stop() {
    this.running = false;
    this.watchToken = null;
    this.invalidate();
    clearInterval(this.timer);
    this.timer = null;
    try { this.watcher?.close(); } catch {}
    this.watcher = null;
  }
}
