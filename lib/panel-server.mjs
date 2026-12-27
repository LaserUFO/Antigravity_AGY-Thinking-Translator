import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const {
  PLUGIN_VERSION,
  COLOR_THEMES,
  SUPPORTED_LANGUAGES,
  TRANSLATION_ENGINES,
  API_REASONING_EFFORTS,
  ENGINE_API,
  ENGINE_FREE,
  FREE_LANGUAGE_CATALOG,
  FALLBACK_MODELS,
} = require('./tt-core.js');
const {
  getSettings,
  saveSettings,
  listAvailableModels,
  resolveAgyExecutable,
} = require('./tt-backend.js');

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_INDEX_PATH = resolve(__dirname, '..', 'sidecars', 'translator', 'index.html');
const MAX_JSON_BODY = 256 * 1024;

const PRELOAD_SHIM_JS = `(function() {
  var params = new URLSearchParams(window.location.search);
  var boot = window.__SIDECAR_BOOT__ || {};
  var token = params.get('token') || boot.token || '';
  var conversationId = params.get('conversationId') || boot.conversationId || '';

  window.addEventListener('message', function(event) {
    if (!event.data || typeof event.data !== 'object') return;
    if (event.data.type === 'theme-change') {
      var vars = (event.data.payload && event.data.payload.cssVariables) || {};
      Object.keys(vars).forEach(function(k) {
        document.documentElement.style.setProperty(k, vars[k]);
      });
      if (event.data.payload && event.data.payload.theme) {
        document.documentElement.setAttribute('data-theme', event.data.payload.theme);
      }
    }
  });

  function secureFetch(url, options) {
    var init = Object.assign({}, options || {});
    var headers = new Headers(init.headers || {});
    if (token) headers.set('X-Sidecar-Token', token);
    if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    init.headers = headers;
    return window.fetch(url, init);
  }

  if (!window.sidecar) {
    window.sidecar = {
      conversationId: conversationId,
      fetch: secureFetch
    };
  }
})();`;

function safeTokenCompare(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_JSON_BODY) {
        req.destroy();
        rejectPromise(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolvePromise(JSON.parse(raw || '{}'));
      } catch {
        rejectPromise(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', rejectPromise);
  });
}

function injectBootIntoHtml(rawHtml, bootToken, conversationId) {
  const boot = `<script>window.__SIDECAR_BOOT__=${JSON.stringify({
    token: bootToken,
    conversationId: conversationId || '',
  })};</script>`;
  if (rawHtml.includes('</head>')) {
    return rawHtml.replace('</head>', `${boot}</head>`);
  }
  return `${boot}${rawHtml}`;
}

/**
 * Starts the Sidecar web UI + control API server for the Antigravity Auxiliary Pane.
 */
export async function createPanelServer({
  stateDir,
  bridge,
  cdpManager,
  indexHtmlPath = DEFAULT_INDEX_PATH,
  port,
  sideToken,
}) {
  const generatedToken = sideToken || randomBytes(32).toString('hex');
  const hostEnvToken = String(
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ||
      process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ||
      process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN ||
      '',
  ).trim();
  const validTokens = [generatedToken, hostEnvToken].filter(Boolean);

  const envPort = parseInt(
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ||
      process.env.ANTIGRAVITY_SIDECAR_PORT ||
      process.env.PORT ||
      '',
    10,
  );
  const listenPort = port !== undefined ? Number(port) : Number.isFinite(envPort) ? envPort : 0;

  async function buildStateSnapshot(forceModels = false) {
    const settingsRes = getSettings({ stateDir });
    const isFreeEngine = settingsRes.settings?.engine === ENGINE_FREE;
    const isApiEngine = settingsRes.settings?.engine === ENGINE_API;
    const agy = resolveAgyExecutable();
    const modelsRes = (!forceModels && (isFreeEngine || isApiEngine))
      ? { models: FALLBACK_MODELS, source: 'fallback', warning: null }
      : await listAvailableModels({ stateDir, force: forceModels });
    return {
      ok: true,
      pluginVersion: PLUGIN_VERSION,
      stateDir,
      agy,
      cdp: cdpManager.getHealth(),
      bridgePort: bridge.port,
      settings: settingsRes.settings,
      cacheStats: bridge.service.cache.stats(),
      usageStats: bridge.service.getUsageStats(),
      models: modelsRes.models || [],
      modelsSource: modelsRes.source || 'fallback',
      modelsWarning: modelsRes.warning || null,
      translationEngines: TRANSLATION_ENGINES,
      apiReasoningEfforts: API_REASONING_EFFORTS,
      supportedLanguages: SUPPORTED_LANGUAGES,
      freeLanguages: FREE_LANGUAGE_CATALOG.map(item => ({
        id: item.lang,
        zh: item.zh,
        en: item.en,
        google: item.google,
        edge: item.edge,
        aliases: item.aliases,
      })),
      colorThemes: COLOR_THEMES.map((t) => ({ id: t.id, label: t.label, title: t.title, swatch: t.swatch })),
    };
  }

  const server = createServer(async (req, res) => {
    const hostHeader = req.headers.host || '';
    if (!/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i.test(hostHeader)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden host' });
      return;
    }

    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/healthz') {
      sendJson(res, 200, { ok: true, plugin: 'agy-thinking-translator', version: PLUGIN_VERSION });
      return;
    }

    if (req.method === 'GET' && pathname === '/preload.js') {
      res.writeHead(200, {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(PRELOAD_SHIM_JS);
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const rawHtml = existsSync(indexHtmlPath)
        ? readFileSync(indexHtmlPath, 'utf8')
        : '<!doctype html><html><body><p>Thinking Translator UI missing.</p></body></html>';
      const convId = urlObj.searchParams.get('conversationId') || '';
      const qToken = String(urlObj.searchParams.get('token') || '').trim();
      const hToken = typeof req.headers['x-sidecar-token'] === 'string' ? req.headers['x-sidecar-token'].trim() : '';
      const verified = [qToken, hToken].find((tk) => validTokens.some((exp) => safeTokenCompare(tk, exp))) || '';
      const bootToken = hostEnvToken || verified || generatedToken;
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(injectBootIntoHtml(rawHtml, bootToken, convId));
      return;
    }

    if (pathname.startsWith('/api/')) {
      const headerToken = Array.isArray(req.headers['x-sidecar-token'])
        ? req.headers['x-sidecar-token'][0]
        : req.headers['x-sidecar-token'];
      if (!validTokens.some((exp) => safeTokenCompare(headerToken, exp))) {
        sendJson(res, 403, { ok: false, error: 'Unauthorized sidecar token' });
        return;
      }

      try {
        if (req.method === 'GET' && pathname === '/api/state') {
          sendJson(res, 200, await buildStateSnapshot(false));
          return;
        }
        if (req.method === 'POST' && pathname === '/api/settings') {
          const body = await readJsonBody(req);
          const saved = saveSettings(body, { stateDir });
          if (saved?.settings?.enabled === false) {
            bridge.service.closeWorkers();
          }
          await cdpManager.reattachNow();
          sendJson(res, 200, await buildStateSnapshot(false));
          return;
        }
        if (req.method === 'POST' && pathname === '/api/models/refresh') {
          sendJson(res, 200, await buildStateSnapshot(true));
          return;
        }
        if (req.method === 'POST' && pathname === '/api/custom-api/models') {
          const body = await readJsonBody(req);
          sendJson(res, 200, await bridge.service.listCustomApiModels(body || {}));
          return;
        }
        if (req.method === 'POST' && pathname === '/api/custom-api/test') {
          const body = await readJsonBody(req);
          sendJson(res, 200, await bridge.service.testCustomApiConnection(body || {}));
          return;
        }
        if (req.method === 'POST' && pathname === '/api/cache/clear') {
          bridge.service.cache.clear();
          await cdpManager.reattachNow();
          sendJson(res, 200, await buildStateSnapshot(false));
          return;
        }
        if (req.method === 'POST' && pathname === '/api/reattach') {
          await cdpManager.reattachNow();
          sendJson(res, 200, await buildStateSnapshot(false));
          return;
        }
        if (req.method === 'POST' && pathname === '/api/detach') {
          await cdpManager.pause();
          sendJson(res, 200, await buildStateSnapshot(false));
          return;
        }
      } catch (err) {
        sendJson(res, err.statusCode || 500, { ok: false, error: err?.message || String(err) });
        return;
      }
    }

    sendJson(res, 404, { ok: false, error: `Not found: ${req.method} ${pathname}` });
  });

  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(listenPort, '127.0.0.1', resolvePromise);
  });

  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : listenPort;

  return {
    port: actualPort,
    origin: `http://127.0.0.1:${actualPort}`,
    token: hostEnvToken || generatedToken,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    },
  };
}
