import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { PLUGIN_VERSION } = require('./tt-core.js');
const {
  getSettings,
  saveSettings,
  listAvailableModels,
  AgyTranslationService,
} = require('./tt-backend.js');

const MAX_BODY_BYTES = 1024 * 1024;
const ALLOWED_ROUTES = new Set([
  '/get-settings',
  '/save-settings',
  '/list-models',
  '/api-models',
  '/api-test',
  '/check-cache',
  '/clear-cache',
  '/reset-usage',
  '/status',
  '/translate',
  '/translate-batch',
]);

function safeTokenMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isLoopbackOrigin(rawOrigin) {
  if (typeof rawOrigin !== 'string' || !rawOrigin) return false;
  try {
    const u = new URL(rawOrigin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  } catch {
    return false;
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch {
        reject(Object.assign(new Error('Invalid JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

/**
 * Starts the loopback HTTP + NDJSON translation bridge consumed by injected renderer windows.
 */
export async function createLiveBridgeServer(options = {}) {
  const stateDir = options.stateDir;
  const secret = options.token || randomBytes(32).toString('hex');
  const service = new AgyTranslationService({
    stateDir,
    agyPath: options.agyPath,
    sandbox: options.sandbox,
    apiFetcher: options.apiFetcher,
  });

  const allowedOrigins = new Set();
  if (Array.isArray(options.initialOrigins)) {
    for (const origin of options.initialOrigins) {
      if (isLoopbackOrigin(origin)) allowedOrigins.add(origin);
    }
  }

  function setAllowedOrigins(origins = []) {
    allowedOrigins.clear();
    for (const origin of origins) {
      if (isLoopbackOrigin(origin)) allowedOrigins.add(origin);
    }
  }

  const server = createServer(async (req, res) => {
    const reqOrigin = req.headers.origin;
    if (!reqOrigin || !allowedOrigins.has(reqOrigin)) {
      res.writeHead(403);
      res.end();
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', reqOrigin);
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Vary', 'Origin');

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'POST');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-AG-TT-Token');
      res.writeHead(204);
      res.end();
      return;
    }

    const tokenHeader = Array.isArray(req.headers['x-ag-tt-token'])
      ? req.headers['x-ag-tt-token'][0]
      : req.headers['x-ag-tt-token'];

    if (req.method !== 'POST' || !ALLOWED_ROUTES.has(req.url) || !safeTokenMatch(tokenHeader, secret)) {
      res.writeHead(403);
      res.end();
      return;
    }

    let payload;
    try {
      payload = await readJsonBody(req);
    } catch (err) {
      sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
      return;
    }

    try {
      if (req.url === '/get-settings') {
        sendJson(res, 200, {
          ...getSettings({ stateDir }),
          cacheStats: service.cache.stats(),
          usageStats: service.getUsageStats(),
        });
        return;
      }
      if (req.url === '/save-settings') {
        const saved = saveSettings(payload, { stateDir });
        if (saved?.settings?.enabled === false) {
          service.closeWorkers();
        }
        sendJson(res, 200, {
          ...saved,
          cacheStats: service.cache.stats(),
          usageStats: service.getUsageStats(),
        });
        return;
      }
      if (req.url === '/list-models') {
        const result = await listAvailableModels({
          stateDir,
          agyPath: options.agyPath,
          force: Boolean(payload.force),
        });
        sendJson(res, 200, result);
        return;
      }
      if (req.url === '/api-models') {
        sendJson(res, 200, await service.listCustomApiModels(payload || {}));
        return;
      }
      if (req.url === '/api-test') {
        sendJson(res, 200, await service.testCustomApiConnection(payload || {}));
        return;
      }
      if (req.url === '/check-cache') {
        sendJson(res, 200, service.checkCache(payload || {}));
        return;
      }
      if (req.url === '/clear-cache') {
        service.cache.clear();
        sendJson(res, 200, {
          ok: true,
          cacheStats: service.cache.stats(),
          usageStats: service.getUsageStats(),
        });
        return;
      }
      if (req.url === '/reset-usage') {
        sendJson(res, 200, {
          ...service.resetUsageStats(),
          cacheStats: service.cache.stats(),
        });
        return;
      }
      if (req.url === '/status') {
        sendJson(res, 200, {
          ok: true,
          version: PLUGIN_VERSION,
          cacheStats: service.cache.stats(),
          usageStats: service.getUsageStats(),
        });
        return;
      }
      if (req.url === '/translate') {
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        const abortController = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) {
            abortController.abort(new Error('Client disconnected'));
          }
        };
        res.on('close', onClose);
        try {
          const result = await service.translate({
            text: payload.text,
            targetLang: payload.targetLang,
            engine: payload.engine,
            model: payload.model,
            force: payload.force === true,
            signal: abortController.signal,
            onProgress: (prog) => {
              try {
                if (!res.writableEnded) {
                  res.write(`${JSON.stringify({ event: 'progress', ...prog })}\n`);
                }
              } catch {}
            },
          });
          if (!res.writableEnded) {
            res.write(`${JSON.stringify({ event: 'result', result })}\n`);
            res.end();
          }
        } finally {
          res.off('close', onClose);
        }
        return;
      }
      if (req.url === '/translate-batch') {
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        const abortController = new AbortController();
        const onClose = () => {
          if (!res.writableEnded) {
            abortController.abort(new Error('Client disconnected'));
          }
        };
        res.on('close', onClose);
        try {
          const result = await service.translateBatch({
            items: payload.items,
            targetLang: payload.targetLang,
            engine: payload.engine,
            model: payload.model,
            translationMode: payload.translationMode,
            force: payload.force === true,
            signal: abortController.signal,
            onItemProgress: (prog) => {
              try {
                if (!res.writableEnded) {
                  res.write(`${JSON.stringify({ event: 'item_progress', ...prog })}\n`);
                }
              } catch {}
            },
          });
          if (!res.writableEnded) {
            res.write(`${JSON.stringify({ event: 'result', result })}\n`);
            res.end();
          }
        } finally {
          res.off('close', onClose);
        }
      }
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err?.message || String(err) });
      } else if (!res.writableEnded) {
        res.write(`${JSON.stringify({ event: 'result', result: { ok: false, error: err?.message || String(err) } })}\n`);
        res.end();
      }
    }
  });

  server.requestTimeout = 0;

  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(Number(options.port || 0), '127.0.0.1', resolvePromise);
  });

  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : Number(options.port || 0);

  return {
    port: actualPort,
    token: secret,
    service,
    setAllowedOrigins,
    getAllowedOrigins: () => Array.from(allowedOrigins),
    getStats: () => ({
      port: actualPort,
      cacheStats: service.cache.stats(),
      usageStats: service.getUsageStats(),
    }),
    async close() {
      service.dispose();
      server.closeAllConnections?.();
      await new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    },
  };
}
