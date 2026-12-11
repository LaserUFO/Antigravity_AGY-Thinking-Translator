import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join } from 'node:path';

const require = createRequire(import.meta.url);
const { PLUGIN_VERSION } = require('./tt-core.js');
const { getAntigravityConfigDir, getDevToolsPort } = require('./tt-env.js');

const CORE_PATH = new URL('./tt-core.js', import.meta.url);
const RENDERER_PATH = new URL('./tt-renderer.js', import.meta.url);

let cachedBundleParts = null;
function getBundleParts() {
  if (!cachedBundleParts) {
    cachedBundleParts = {
      coreCode: readFileSync(CORE_PATH, 'utf8'),
      rendererCode: readFileSync(RENDERER_PATH, 'utf8'),
    };
  }
  return cachedBundleParts;
}

/**
 * Builds the self-contained browser injection bundle, including the live bridge config
 * and a heartbeat watchdog that auto-disposes injected UI if the sidecar stops.
 */
export function buildInjectionBundle({ port, token, version = PLUGIN_VERSION, includeWatchdog = true }) {
  const { coreCode, rendererCode } = getBundleParts();
  const liveHeader = `window.__AGThinkingTranslatorLive = ${JSON.stringify({
    port,
    token,
    version,
    sidecarManaged: true,
  })};`;

  const watchdog = includeWatchdog
    ? `
;(function () {
  var myToken = ${JSON.stringify(token)};
  var statusUrl = ${JSON.stringify(`http://127.0.0.1:${port}/status`)};
  try {
    if (window.__AGThinkingTranslatorWatchdog) {
      clearInterval(window.__AGThinkingTranslatorWatchdog);
    }
  } catch {}
  var failures = 0;
  window.__AGThinkingTranslatorWatchdog = setInterval(async function () {
    var live = window.__AGThinkingTranslatorLive;
    if (!live || live.token !== myToken) {
      try { clearInterval(window.__AGThinkingTranslatorWatchdog); } catch {}
      return;
    }
    try {
      var res = await fetch(statusUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AG-TT-Token': myToken
        },
        body: '{}'
      });
      if (res.ok) {
        failures = 0;
        return;
      }
    } catch {}
    failures += 1;
    if (failures >= 3) {
      try { clearInterval(window.__AGThinkingTranslatorWatchdog); } catch {}
      try { delete window.__AGThinkingTranslatorWatchdog; } catch {}
      if (window.__AGThinkingTranslatorLive && window.__AGThinkingTranslatorLive.token === myToken) {
        try { globalThis.__AGThinkingTranslator?.dispose?.(); } catch {}
        try { delete window.__AGThinkingTranslatorLive; } catch {}
      }
    }
  }, 4000);
})();`
    : '';

  return `${liveHeader}\n${coreCode}\n${rendererCode}\n${watchdog}\ntrue;`;
}

/**
 * Builds the token-guarded cleanup snippet evaluated in renderer pages when detaching.
 */
export function buildCleanupExpression(token) {
  return `(() => {
    const live = window.__AGThinkingTranslatorLive;
    if (live && live.token !== ${JSON.stringify(token)}) return false;
    try {
      if (window.__AGThinkingTranslatorWatchdog) {
        clearInterval(window.__AGThinkingTranslatorWatchdog);
        delete window.__AGThinkingTranslatorWatchdog;
      }
    } catch {}
    try { globalThis.__AGThinkingTranslator?.dispose?.(); } catch {}
    try { delete window.__AGThinkingTranslatorLive; } catch {}
    return true;
  })()`;
}

/**
 * Lightweight persistent CDP WebSocket session over `globalThis.WebSocket`.
 */
export class CdpSession {
  constructor(wsUrl, { WebSocketImpl = globalThis.WebSocket, timeoutMs = 5000, onClose = () => {} } = {}) {
    this.wsUrl = wsUrl;
    this.WebSocketImpl = WebSocketImpl;
    this.timeoutMs = timeoutMs;
    this.onClose = onClose;
    this.ws = null;
    this.nextId = 0;
    this.pending = new Map();
    this.closed = false;
  }

  async open() {
    if (!this.WebSocketImpl) throw new Error('WebSocket is unavailable in this Node runtime');
    this.ws = new this.WebSocketImpl(this.wsUrl);
    this.ws.addEventListener('message', (event) => {
      if (typeof event.data !== 'string' || event.data.length > 2 * 1024 * 1024) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || `CDP error ${msg.error.code || ''}`));
        } else if (msg.result?.exceptionDetails) {
          entry.reject(new Error(msg.result.exceptionDetails.text || 'CDP evaluation exception'));
        } else {
          entry.resolve(msg.result?.result?.value);
        }
      }
    });
    this.ws.addEventListener('close', () => this.disconnect());

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.close();
        reject(new Error('CDP connection timeout'));
      }, this.timeoutMs);
      this.ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve();
      }, { once: true });
      this.ws.addEventListener('error', () => {
        clearTimeout(timer);
        this.close();
        reject(new Error('CDP connection failed'));
      }, { once: true });
    });
    return this;
  }

  evaluate(expression) {
    if (this.closed || this.ws?.readyState !== 1) {
      return Promise.reject(new Error('CDP session is closed'));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP evaluate timeout'));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({
          id,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise: true },
        }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  disconnect() {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error('CDP disconnected'));
    }
    this.pending.clear();
    this.onClose();
  }

  close() {
    this.disconnect();
    try { this.ws?.close(); } catch {}
  }
}

export function isValidRendererPage(target) {
  if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
  try {
    const pageUrl = new URL(target.url);
    return (
      (pageUrl.protocol === 'https:' || pageUrl.protocol === 'http:') &&
      (pageUrl.hostname === '127.0.0.1' || pageUrl.hostname === 'localhost')
    );
  } catch {
    return false;
  }
}

/**
 * Checks whether the plugin is present on disk and not marked disabled in config.json.
 */
export function checkPluginActiveOnDisk({ pluginRoot, configDir = getAntigravityConfigDir() }) {
  const dirName = basename(pluginRoot);
  const pluginJsonPath = join(pluginRoot, 'plugin.json');
  if (!existsSync(pluginJsonPath)) return false;
  const configPath = join(configDir, 'config.json');
  if (!existsSync(configPath)) return true;
  try {
    const raw = readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (parsed?.plugins?.[dirName]?.enabled === false) {
      return false;
    }
  } catch {
    // Fail open on transient partial read/parse
  }
  return true;
}

export async function defaultDiscoverTargets() {
  const port = getDevToolsPort();
  if (!port) return { port: null, pages: [] };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 2500);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: ctrl.signal });
    if (!res.ok) {
      throw new Error(`CDP /json/list returned HTTP ${res.status}`);
    }
    const targets = await res.json();
    const pages = Array.isArray(targets) ? targets.filter(isValidRendererPage) : [];
    return { port, pages };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Polls Antigravity CDP targets and keeps the Thinking Translator UI attached while enabled.
 */
export class CdpRuntimeManager {
  constructor({
    bridge,
    pluginRoot,
    configDir = getAntigravityConfigDir(),
    intervalMs = 3000,
    discover = defaultDiscoverTargets,
    connect = (wsUrl) => new CdpSession(wsUrl),
    owns = () => true,
    onStateChange = null,
  }) {
    this.bridge = bridge;
    this.pluginRoot = pluginRoot;
    this.configDir = configDir;
    this.intervalMs = intervalMs;
    this.discover = discover;
    this.connect = connect;
    this.owns = owns;
    this.onStateChange = onStateChange;
    this.sessions = new Map();
    this.timer = null;
    this.running = false;
    this.stopping = false;
    this.paused = false;
    this.busy = false;
    this.health = {
      state: 'waiting',
      cdpPort: null,
      attachedCount: 0,
      pages: [],
      lastError: null,
      checkedAt: null,
    };
  }

  isPluginActive() {
    return checkPluginActiveOnDisk({ pluginRoot: this.pluginRoot, configDir: this.configDir });
  }

  setHealth(next) {
    this.health = {
      ...next,
      checkedAt: new Date().toISOString(),
    };
    try { this.onStateChange?.(this.health); } catch {}
  }

  getHealth() {
    return this.health;
  }

  async ensureSession(target) {
    let session = this.sessions.get(target.webSocketDebuggerUrl);
    if (session && !session.closed) return session;
    session = this.connect(target.webSocketDebuggerUrl);
    await session.open();
    this.sessions.set(target.webSocketDebuggerUrl, session);
    return session;
  }

  async tick({ forceReinject = false } = {}) {
    if (this.busy || this.stopping) return this.health;
    this.busy = true;
    try {
      if (!(await this.owns())) {
        await this.detachAll();
        return this.health;
      }

      if (!this.isPluginActive()) {
        await this.detachAll();
        this.setHealth({
          state: 'disabled',
          cdpPort: null,
          attachedCount: 0,
          pages: [],
          lastError: null,
        });
        return this.health;
      }

      if (this.paused) {
        await this.detachAll();
        this.setHealth({
          state: 'paused',
          cdpPort: this.health.cdpPort,
          attachedCount: 0,
          pages: [],
          lastError: null,
        });
        return this.health;
      }

      const discovered = await this.discover();
      const port = discovered?.port || null;
      const pages = Array.isArray(discovered?.pages) ? discovered.pages : [];

      if (!port) {
        await this.detachAll();
        this.bridge.setAllowedOrigins([]);
        this.setHealth({
          state: 'no-cdp',
          cdpPort: null,
          attachedCount: 0,
          pages: [],
          lastError: null,
        });
        return this.health;
      }

      const origins = Array.from(new Set(pages.map((p) => new URL(p.url).origin)));
      this.bridge.setAllowedOrigins(origins);

      const activeUrls = new Set(pages.map((p) => p.webSocketDebuggerUrl));
      for (const [wsUrl, session] of this.sessions.entries()) {
        if (!activeUrls.has(wsUrl) || session.closed) {
          session.close();
          this.sessions.delete(wsUrl);
        }
      }

      if (!pages.length) {
        this.setHealth({
          state: 'waiting',
          cdpPort: port,
          attachedCount: 0,
          pages: [],
          lastError: null,
        });
        return this.health;
      }

      const pageSnapshots = [];
      let attachedCount = 0;
      let lastError = null;

      for (const page of pages) {
        const wsUrl = page.webSocketDebuggerUrl;
        try {
          const session = await this.ensureSession(page);
          const probeRaw = await session.evaluate(`JSON.stringify({
            token: window.__AGThinkingTranslatorLive?.token || null,
            status: globalThis.__AGThinkingTranslator?.getStatus?.() || null
          })`);
          const probe = JSON.parse(probeRaw || '{}');
          const needsInject =
            forceReinject ||
            !probe.status?.active ||
            probe.token !== this.bridge.token;

          if (needsInject) {
            const bundle = buildInjectionBundle({
              port: this.bridge.port,
              token: this.bridge.token,
              version: PLUGIN_VERSION,
              includeWatchdog: true,
            });
            await session.evaluate(bundle);
          }

          const postRaw = await session.evaluate(
            'JSON.stringify(globalThis.__AGThinkingTranslator?.getStatus?.() || null)',
          );
          const postStatus = JSON.parse(postRaw || 'null');
          if (postStatus?.active) attachedCount++;
          pageSnapshots.push({
            title: page.title || '',
            origin: new URL(page.url).origin,
            active: Boolean(postStatus?.active),
            enabled: postStatus?.enabled ?? null,
            trackedBlocks: postStatus?.trackedBlocks ?? 0,
          });
        } catch (err) {
          lastError = err?.message || String(err);
          const existing = this.sessions.get(wsUrl);
          if (existing) {
            existing.close();
            this.sessions.delete(wsUrl);
          }
          pageSnapshots.push({
            title: page.title || '',
            origin: new URL(page.url).origin,
            active: false,
            error: lastError,
          });
        }
      }

      this.setHealth({
        state: attachedCount > 0 ? 'attached' : 'waiting',
        cdpPort: port,
        attachedCount,
        pages: pageSnapshots,
        lastError,
      });
      return this.health;
    } catch (err) {
      this.setHealth({
        state: 'waiting',
        cdpPort: this.health.cdpPort,
        attachedCount: 0,
        pages: [],
        lastError: err?.message || String(err),
      });
      return this.health;
    } finally {
      this.busy = false;
    }
  }

  async detachAll() {
    const cleanupExpr = buildCleanupExpression(this.bridge.token);
    const targetsToClean = [];

    for (const [wsUrl, session] of this.sessions.entries()) {
      if (!session.closed) {
        targetsToClean.push({ wsUrl, session, temporary: false });
      }
    }

    if (targetsToClean.length === 0) {
      try {
        const discovered = await this.discover();
        for (const page of discovered?.pages || []) {
          try {
            const temp = this.connect(page.webSocketDebuggerUrl);
            await temp.open();
            targetsToClean.push({ wsUrl: page.webSocketDebuggerUrl, session: temp, temporary: true });
          } catch {}
        }
      } catch {}
    }

    for (const item of targetsToClean) {
      try {
        await item.session.evaluate(cleanupExpr);
      } catch {}
      item.session.close();
    }
    this.sessions.clear();
  }

  async pause() {
    this.paused = true;
    await this.detachAll();
    this.setHealth({
      state: 'paused',
      cdpPort: this.health.cdpPort,
      attachedCount: 0,
      pages: [],
      lastError: null,
    });
    return this.health;
  }

  async resume() {
    this.paused = false;
    return this.tick({ forceReinject: true });
  }

  async reattachNow() {
    this.paused = false;
    return this.tick({ forceReinject: true });
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.stopping = false;
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async stop() {
    this.running = false;
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.detachAll();
  }
}
