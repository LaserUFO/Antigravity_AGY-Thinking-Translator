'use strict';

const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const { resolveFreeTargetLang } = require('./tt-core.js');

const DEFAULT_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const GOOGLE_HTML_URL = 'https://translate-pa.googleapis.com/v1/translateHtml';
const GOOGLE_HTML_API_KEY = 'AIzaSyATBXajvzQLTDHEQbcpq0Ihe0vWDHmO520';
const GOOGLE_GTX_BASE_URL = 'https://translate.googleapis.com/translate_a/single';
const EDGE_TRANSLATE_BASE_URL = 'https://edge.microsoft.com/translate/translatetext';

const DEFAULT_MAX_CHUNK_CHARS = 3500;
const TRANSPORT_STICKY_MS = 10 * 60 * 1000;
const FREE_TRANSPORTS = Object.freeze(['google-html', 'google-gtx', 'edge']);
const FREE_TRANSPORT_FALLBACK_TIMEOUT_MS = 4500;
const FREE_SEGMENT_CONCURRENCY = 2;

function mapTargetLang(lang) {
  return resolveFreeTargetLang(lang);
}

function escapeHtml(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const NAMED_HTML_ENTITIES = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' '
});

function unescapeHtmlOnce(text) {
  return String(text || '').replace(/&(amp|lt|gt|quot|apos|nbsp|#(\d+)|#x([0-9a-fA-F]+));/gi, (full, body, dec, hex) => {
    if (dec !== undefined) {
      const code = Number.parseInt(dec, 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return full; }
      }
      return full;
    }
    if (hex !== undefined) {
      const code = Number.parseInt(hex, 16);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return full; }
      }
      return full;
    }
    const lower = String(body || '').toLowerCase();
    return Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, lower)
      ? NAMED_HTML_ENTITIES[lower]
      : full;
  });
}

function createAbortError(reason) {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new Error(typeof reason === 'string' && reason ? reason : 'Request aborted');
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function createScopedSignal(parentSignal, timeoutMs) {
  const controller = new AbortController();
  let timer = null;
  let onParentAbort = null;

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(createAbortError(parentSignal.reason));
    } else {
      onParentAbort = () => controller.abort(createAbortError(parentSignal.reason));
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      const err = new Error(`Translation request timed out after ${timeoutMs}ms`);
      err.name = 'TimeoutError';
      err.code = 'TIMEOUT';
      controller.abort(err);
    }, timeoutMs);
    timer.unref?.();
  }

  return {
    signal: controller.signal,
    cleanup() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (parentSignal && onParentAbort) {
        parentSignal.removeEventListener('abort', onParentAbort);
        onParentAbort = null;
      }
    }
  };
}

function shouldBypassProxy(targetUrl, noProxyRaw) {
  if (!noProxyRaw) return false;
  let hostname = '';
  try {
    hostname = new URL(targetUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  const rules = String(noProxyRaw)
    .split(',')
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);
  for (const rule of rules) {
    if (rule === '*') return true;
    const clean = rule.replace(/^\./, '').split(':')[0];
    if (hostname === clean || hostname.endsWith(`.${clean}`)) return true;
  }
  return false;
}

function resolveEnvProxyUrl(targetUrl, env = process.env) {
  const noProxy = env.NO_PROXY || env.no_proxy || '';
  if (shouldBypassProxy(targetUrl, noProxy)) return '';
  const isHttps = /^https:/i.test(String(targetUrl || ''));
  const raw = isHttps
    ? (env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || '')
    : (env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '');
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

function combineAbortSignals(a, b) {
  if (!a) return b;
  if (!b) return a;
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
    return AbortSignal.any([a, b]);
  }
  const controller = new AbortController();
  const onAbort = (src) => {
    if (!controller.signal.aborted) {
      controller.abort(createAbortError(src.reason));
    }
  };
  if (a.aborted) { onAbort(a); return controller.signal; }
  if (b.aborted) { onAbort(b); return controller.signal; }
  a.addEventListener('abort', () => onAbort(a), { once: true });
  b.addEventListener('abort', () => onAbort(b), { once: true });
  return controller.signal;
}

function createHeaderAccessor(rawHeaders = {}) {
  const map = new Map();
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (v === undefined) continue;
    map.set(String(k).toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v));
  }
  return {
    get(name) {
      const val = map.get(String(name || '').toLowerCase());
      return val === undefined ? null : val;
    },
    has(name) {
      return map.has(String(name || '').toLowerCase());
    }
  };
}

function fetchViaNodeHttpProxy(targetUrlStr, options = {}, proxyUrlStr = '', redirectCount = 0) {
  const MAX_REDIRECTS = 5;
  const signal = options.signal || null;
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }

  const targetUrl = new URL(targetUrlStr);
  const proxyUrl = new URL(proxyUrlStr);
  const isTargetHttps = targetUrl.protocol === 'https:';
  const proxyIsHttps = proxyUrl.protocol === 'https:';
  const proxyHost = proxyUrl.hostname;
  const proxyPort = Number(proxyUrl.port) || (proxyIsHttps ? 443 : 80);
  const targetHost = targetUrl.hostname;
  const targetPort = Number(targetUrl.port) || (isTargetHttps ? 443 : 80);
  const method = String(options.method || 'GET').toUpperCase();

  const headers = {};
  if (options.headers && typeof options.headers === 'object') {
    if (typeof options.headers.forEach === 'function') {
      options.headers.forEach((v, k) => { headers[k] = v; });
    } else {
      for (const [k, v] of Object.entries(options.headers)) {
        if (v !== undefined && v !== null) headers[k] = String(v);
      }
    }
  }

  let bodyBuf = null;
  if (options.body !== undefined && options.body !== null) {
    if (Buffer.isBuffer(options.body)) {
      bodyBuf = options.body;
    } else if (options.body instanceof Uint8Array) {
      bodyBuf = Buffer.from(options.body);
    } else {
      bodyBuf = Buffer.from(String(options.body), 'utf8');
    }
    if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-length')) {
      headers['Content-Length'] = String(bodyBuf.length);
    }
  }

  const proxyAuth = (proxyUrl.username || proxyUrl.password)
    ? `Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`, 'utf8').toString('base64')}`
    : '';

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let activeReq = null;
    let activeTunnelReq = null;
    let activeSocket = null;

    const cleanup = () => {
      if (signal && onAbort) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
    };
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };
    const onAbort = () => {
      const err = createAbortError(signal?.reason);
      try { activeReq?.destroy(err); } catch {}
      try { activeTunnelReq?.destroy(err); } catch {}
      try { activeSocket?.destroy(err); } catch {}
      finishReject(err);
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const handleResponse = (res) => {
      const status = Number(res.statusCode || 0);
      const location = res.headers?.location;
      if ([301, 302, 303, 307, 308].includes(status) && location && redirectCount < MAX_REDIRECTS) {
        res.resume();
        try {
          const nextUrl = new URL(location, targetUrl).toString();
          const nextMethod = status === 303 || ((status === 301 || status === 302) && method === 'POST') ? 'GET' : method;
          const nextOpts = { ...options, method: nextMethod };
          if (nextMethod === 'GET') delete nextOpts.body;
          cleanup();
          settled = true;
          fetchViaNodeHttpProxy(nextUrl, nextOpts, proxyUrlStr, redirectCount + 1)
            .then(resolvePromise, rejectPromise);
          return;
        } catch (err) {
          finishReject(err);
          return;
        }
      }

      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', finishReject);
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const textStr = buf.toString('utf8');
        finishResolve({
          ok: status >= 200 && status < 300,
          status,
          statusText: res.statusMessage || '',
          url: targetUrlStr,
          headers: createHeaderAccessor(res.headers),
          text: async () => textStr,
          json: async () => JSON.parse(textStr)
        });
      });
    };

    const proxyTransport = proxyIsHttps ? https : http;

    if (!isTargetHttps) {
      const reqHeaders = { Host: targetUrl.host, ...headers };
      if (proxyAuth) reqHeaders['Proxy-Authorization'] = proxyAuth;
      activeReq = proxyTransport.request({
        host: proxyHost,
        port: proxyPort,
        method,
        path: targetUrl.toString(),
        headers: reqHeaders
      }, handleResponse);
      activeReq.on('error', finishReject);
      if (bodyBuf) activeReq.write(bodyBuf);
      activeReq.end();
      return;
    }

    const connectHeaders = { Host: `${targetHost}:${targetPort}` };
    if (proxyAuth) connectHeaders['Proxy-Authorization'] = proxyAuth;
    activeTunnelReq = proxyTransport.request({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: connectHeaders
    });
    activeTunnelReq.on('error', finishReject);
    activeTunnelReq.on('connect', (proxyRes, socket) => {
      activeSocket = socket;
      if (proxyRes.statusCode !== 200) {
        try { socket.destroy(); } catch {}
        finishReject(new Error(`Proxy CONNECT failed with HTTP ${proxyRes.statusCode}`));
        return;
      }
      if (signal?.aborted) {
        try { socket.destroy(); } catch {}
        finishReject(createAbortError(signal.reason));
        return;
      }
      const tlsSocket = tls.connect({ socket, servername: targetHost });
      activeSocket = tlsSocket;
      tlsSocket.on('error', finishReject);

      activeReq = https.request({
        agent: false,
        host: targetHost,
        port: targetPort,
        method,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: { Host: targetUrl.host, ...headers },
        createConnection: () => tlsSocket
      }, handleResponse);
      activeReq.on('error', finishReject);
      if (bodyBuf) activeReq.write(bodyBuf);
      activeReq.end();
    });
    activeTunnelReq.end();
  });
}

function createEnvProxyFetcher({ env = process.env, fallback = globalThis.fetch } = {}) {
  let cachedProxyUrl = '';
  let cachedDispatcher = null;
  let undiciProxyAgentCtor = undefined;

  function getProxyDispatcher(proxyUrl) {
    if (!proxyUrl) return null;
    if (cachedProxyUrl === proxyUrl && cachedDispatcher) return cachedDispatcher;
    if (undiciProxyAgentCtor === undefined) {
      try {
        const undici = require('undici');
        undiciProxyAgentCtor = typeof undici?.ProxyAgent === 'function' ? undici.ProxyAgent : null;
      } catch {
        undiciProxyAgentCtor = null;
      }
    }
    if (!undiciProxyAgentCtor) return null;
    try {
      cachedDispatcher = new undiciProxyAgentCtor(proxyUrl);
      cachedProxyUrl = proxyUrl;
      return cachedDispatcher;
    } catch {
      return null;
    }
  }

  return async (url, options = {}) => {
    const proxyUrl = resolveEnvProxyUrl(url, env);
    if (proxyUrl) {
      const dispatcher = getProxyDispatcher(proxyUrl);
      if (dispatcher) {
        return fallback(url, { ...options, dispatcher });
      }
      if (/^https?:\/\//i.test(proxyUrl)) {
        return fetchViaNodeHttpProxy(url, options, proxyUrl);
      }
    }
    return fallback(url, options);
  };
}

function resolveFreeFetcher({ fetcher, env } = {}) {
  if (typeof fetcher === 'function') return fetcher;
  return createEnvProxyFetcher({ env });
}

async function readJsonSafe(res) {
  if (typeof res?.json === 'function') {
    return await res.json();
  }
  if (typeof res?.text === 'function') {
    return JSON.parse(await res.text());
  }
  throw new Error('Translation response cannot be read as JSON');
}

const HR_LINE_RE = /^[ \t]*(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})[ \t]*\r?$/;
const FENCE_OPEN_RE = /^([ \t]*)(`{3,}|~{3,})([^\n]*)$/;
const INLINE_CODE_RE = /(`+)([^\n]*?)\1/g;
const URL_RE = /https?:\/\/[^\s<>"'`\])]+/g;
const WIN_PATH_RE =
  /\b[A-Za-z]:\\(?:[^\s"'`<>|*?]+\\)*[^\s"'`<>|*?]+|\b[A-Za-z]:\/(?:[^\s"'`<>|*?]+\/)+[^\s"'`<>|*?]+/g;
const POSIX_OR_REL_PATH_RE =
  /(?<![A-Za-z0-9_.:])(?:(?:\.\.?|~)\/[^\s"'`<>),;:!?]+|\/(?:Users|home|etc|var|tmp|opt|usr|bin|lib|src|app|mnt|proc|dev|Applications|Library|System|Volumes)(?:\/[^\s"'`<>),;:!?]+)+|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9]{0,7})(?![A-Za-z0-9_/-])/g;
const TECHNICAL_FILE_EXTENSIONS = [
  'js|mjs|cjs|ts|tsx|jsx|json|jsonc|jsonl|md|txt|yml|yaml|toml|ini|env',
  'sh|ps1|cmd|bat|py|rb|go|mod|rs|java|kt|c|cc|cpp|h|hpp|cs|php|sql',
  'css|scss|less|html|htm|xml|svg|vue|svelte|wasm|lock|cfg|conf|log|db|sqlite',
  'csv|proto|gradle|cmake|mk|plist|lnk'
].join('|');
const SCOPED_PACKAGE = String.raw`[a-z0-9][a-z0-9._-]*/[a-z0-9](?:[a-z0-9._-]*[a-z0-9_-])?`;
const SCOPED_PACKAGE_PATH_RE = new RegExp(`^${SCOPED_PACKAGE}$`);
const TECHNICAL_TOKEN_RE = new RegExp([
  String.raw`(?<![\w\p{Script=Latin}\p{M}.$@%/\\-])(?:`,
  String.raw`[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*\((?:(?!\{\{\s*\d+\s*\}\})[^()\r\n]){0,40}\)|`,
  String.raw`[\w-]+(?:\.[\w-]+)*\.(?:${TECHNICAL_FILE_EXTENSIONS})(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)?|`,
  String.raw`--[A-Za-z0-9][\w-]*|\$[A-Z][A-Z0-9_]+|%[A-Z][A-Z0-9_]+%|@${SCOPED_PACKAGE}|`,
  String.raw`[A-Za-z][A-Za-z0-9]*_\w+|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*`,
  String.raw`)(?![\w\p{Script=Latin}\p{M}$@%/\\-]|\.+\w)`
].join(''), 'gu');

function trimUrlTrailingPunctuation(rawUrl) {
  let url = rawUrl;
  let suffix = '';
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?]/.test(last)) {
      suffix = last + suffix;
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes > opens) {
        suffix = last + suffix;
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return { url, suffix };
}

function maskTechnicalMarkdown(text) {
  const input = String(text ?? '');
  if (!input) {
    return { masked: '', tokens: [] };
  }

  const usedIndices = new Set();
  for (const match of input.matchAll(/\{\{\s*(\d+)\s*\}\}/g)) {
    usedIndices.add(Number(match[1]));
  }

  let nextIdx = 0;
  const tokens = [];
  const register = (value, kind) => {
    while (usedIndices.has(nextIdx)) nextIdx += 1;
    const index = nextIdx;
    usedIndices.add(index);
    nextIdx += 1;
    const placeholder = `{{${index}}}`;
    tokens.push({ index, placeholder, value, kind });
    return placeholder;
  };

  const lines = input.split('\n');
  const outLines = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      const fenceChar = openMatch[2][0];
      const fenceLen = openMatch[2].length;
      const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*\\r?$`);
      const blockLines = [line];
      i += 1;
      while (i < lines.length) {
        blockLines.push(lines[i]);
        if (closeRe.test(lines[i])) {
          i += 1;
          break;
        }
        i += 1;
      }
      outLines.push(register(blockLines.join('\n'), 'fenced-code'));
      continue;
    }
    if (HR_LINE_RE.test(line)) {
      outLines.push(register(line, 'hr'));
      i += 1;
      continue;
    }
    outLines.push(line);
    i += 1;
  }

  let masked = outLines.join('\n');
  masked = masked.replace(INLINE_CODE_RE, match => register(match, 'inline-code'));
  masked = masked.replace(URL_RE, match => {
    const { url, suffix } = trimUrlTrailingPunctuation(match);
    if (!url) return match;
    return `${register(url, 'url')}${suffix}`;
  });
  masked = masked.replace(WIN_PATH_RE, match => register(match, 'file-path'));
  masked = masked.replace(POSIX_OR_REL_PATH_RE, (match, offset) => {
    if (masked[offset - 1] === '@' && SCOPED_PACKAGE_PATH_RE.test(match)) return match;
    return register(match, 'file-path');
  });
  masked = masked.replace(TECHNICAL_TOKEN_RE, match => register(match, 'technical'));

  return { masked, tokens };
}

function unmaskTechnicalMarkdown(text, tokens = []) {
  const input = String(text ?? '');
  const list = Array.isArray(tokens) ? tokens : [];
  if (!list.length) {
    return {
      text: input,
      ok: true,
      intact: true,
      missing: [],
      restoredCount: 0,
      totalCount: 0
    };
  }

  const byIndex = new Map();
  for (const item of list) {
    if (item && Number.isInteger(item.index) && typeof item.value === 'string') {
      byIndex.set(item.index, item);
    }
  }

  const found = new Set();
  const restored = input.replace(
    /(?:\{|｛)\s*(?:\{|｛)\s*([0-9\uFF10-\uFF19]+)\s*(?:\}|｝)\s*(?:\}|｝)/g,
    (full, rawIndex) => {
      const normalizedDigits = rawIndex.replace(/[\uFF10-\uFF19]/g, ch =>
        String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
      );
      const idx = Number(normalizedDigits);
      const entry = byIndex.get(idx);
      if (!entry) return full;
      found.add(idx);
      return entry.value;
    }
  );

  const missing = [];
  for (const item of list) {
    if (!found.has(item.index)) {
      missing.push(item);
    }
  }

  return {
    text: restored,
    ok: missing.length === 0,
    intact: missing.length === 0,
    missing,
    restoredCount: found.size,
    totalCount: list.length
  };
}

const ENGLISH_HINT_RE =
  /\b(?:the|and|that|with|this|from|have|will|should|would|could|into|about|check|need|using|there|their|which|when|where|because|before|after)\b/i;
const FRENCH_HINT_RE =
  /\b(?:les|des|une|pour|dans|avec|nous|vous|est|sont|mais|comme|aussi|être|cette|chez)\b|[àâæçéèêëîïôœùûüÿ]/i;
const GERMAN_HINT_RE =
  /\b(?:der|die|das|und|ist|nicht|mit|auf|für|eine|einen|einem|werden|kann|auch|oder|über)\b|[äöüß]/i;
const SPANISH_HINT_RE =
  /\b(?:los|las|una|para|por|con|como|pero|más|este|esta|entre|sobre|desde|está|son)\b|[áéíóúñ¿¡]/i;
const PORTUGUESE_HINT_RE =
  /\b(?:para|como|mais|uma|isso|este|esta|entre|sobre|desde|pelo|pela|dos|das|nos|nas|sem|mas|porque|quando|onde|pode|aqui|fazer|agora|muito|tudo|cada|outro|outra|ainda)\b|(?<!\.)\bcom\b|[ãõçáéíóúâêôà]/i;
const VIETNAMESE_CHAR_RE =
  /[ăâđêôơưĂÂĐÊÔƠƯàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ]/g;
const VIETNAMESE_UNIQUE_RE = /[ăâđơưĂÂĐƠƯằắẳẵặầấẩẫậềếểễệồốổỗộờớởỡợừứửữự]/;
const TURKISH_UNIQUE_RE = /[ğĞıİşŞ]/;
const TURKISH_HINT_RE =
  /(?<![\p{L}'’.])(?:ve|ile|bir|bu|için|gibi|olarak|daha|olan|veya|ancak|fakat|çünkü|eğer|değil|üzerinde|sonra|önce|hata|dosya|komut|işlem|kontrol|tamamlandı|güncelleme|ayarlar|başarılı|çalışıyor|bekleniyor|yapılandırma|sonuç)(?!\p{L})/iu;

function isTargetLanguage(unmaskedProse, targetLang) {
  const prose = unmaskedProse.replace(/[^\p{L}]+/gu, ' ').trim();
  const hanCount = (prose.match(/\p{Script=Han}/gu) || []).length;
  const kanaCount = (prose.match(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu) || []).length;
  const hangulCount = (prose.match(/\p{Script=Hangul}/gu) || []).length;
  const cyrillicCount = (prose.match(/\p{Script=Cyrillic}/gu) || []).length;
  const thaiCount = (prose.match(/\p{Script=Thai}/gu) || []).length;
  const latinCount = (prose.match(/\p{Script=Latin}/gu) || []).length;
  const totalLetters = hanCount + kanaCount + hangulCount + cyrillicCount + thaiCount + latinCount;
  if (totalLetters === 0) return false;

  const proseNoAcronyms = unmaskedProse
    .replace(/\b[A-Z]{2,6}\b/g, ' ')
    .replace(/[^\p{L}]+/gu, ' ')
    .trim();
  const nonAcronymLatin = (proseNoAcronyms.match(/\p{Script=Latin}/gu) || []).length;
  const effectiveTotalForNonLatin = hanCount + kanaCount + hangulCount + cyrillicCount + thaiCount + nonAcronymLatin;

  const target = mapTargetLang(targetLang).lang;

  if (target === 'zh-CN' || target === 'zh-TW') {
    if (kanaCount > 0 && kanaCount / (hanCount + kanaCount) >= 0.1) return false;
    if (hangulCount > 0 && hangulCount / (hanCount + hangulCount) >= 0.1) return false;
    return hanCount >= 2 && effectiveTotalForNonLatin > 0 && hanCount / effectiveTotalForNonLatin >= 0.4;
  }
  if (target === 'ja') {
    return kanaCount >= 2 && effectiveTotalForNonLatin > 0 && (kanaCount + hanCount) / effectiveTotalForNonLatin >= 0.5;
  }
  if (target === 'ko') {
    return hangulCount >= 2 && effectiveTotalForNonLatin > 0 && hangulCount / effectiveTotalForNonLatin >= 0.45;
  }
  if (target === 'ru') {
    return cyrillicCount >= 3 && effectiveTotalForNonLatin > 0 && cyrillicCount / effectiveTotalForNonLatin >= 0.6;
  }
  if (target === 'th') {
    return thaiCount >= 3 && effectiveTotalForNonLatin > 0 && thaiCount / effectiveTotalForNonLatin >= 0.5;
  }
  if (target === 'vi') {
    const viChars = (prose.match(VIETNAMESE_CHAR_RE) || []).length;
    return latinCount >= 4 && latinCount / totalLetters >= 0.7 && VIETNAMESE_UNIQUE_RE.test(prose) && viChars >= 2;
  }
  if (target === 'en') {
    if (latinCount < 4 || latinCount / totalLetters < 0.85) return false;
    const asciiLatin = (prose.match(/[A-Za-z]/g) || []).length;
    if (asciiLatin / latinCount < 0.97) return false;
    if (VIETNAMESE_UNIQUE_RE.test(prose)) return false;
    if (TURKISH_UNIQUE_RE.test(unmaskedProse)) return false;
    if (ENGLISH_HINT_RE.test(unmaskedProse)) return true;
    return (
      !FRENCH_HINT_RE.test(unmaskedProse) &&
      !GERMAN_HINT_RE.test(unmaskedProse) &&
      !SPANISH_HINT_RE.test(unmaskedProse) &&
      !PORTUGUESE_HINT_RE.test(unmaskedProse) &&
      !TURKISH_HINT_RE.test(unmaskedProse)
    );
  }
  if (target === 'fr') {
    return latinCount >= 8 && latinCount / totalLetters >= 0.85 && FRENCH_HINT_RE.test(unmaskedProse) && !ENGLISH_HINT_RE.test(unmaskedProse);
  }
  if (target === 'de') {
    return latinCount >= 8 && latinCount / totalLetters >= 0.85 && GERMAN_HINT_RE.test(unmaskedProse) && !ENGLISH_HINT_RE.test(unmaskedProse);
  }
  if (target === 'es') {
    return latinCount >= 8 && latinCount / totalLetters >= 0.85 && SPANISH_HINT_RE.test(unmaskedProse) && !ENGLISH_HINT_RE.test(unmaskedProse);
  }
  if (target === 'pt-BR') {
    return latinCount >= 8 && latinCount / totalLetters >= 0.85 && PORTUGUESE_HINT_RE.test(unmaskedProse) && !ENGLISH_HINT_RE.test(unmaskedProse);
  }
  if (target === 'tr') {
    if (latinCount < 4 || latinCount / totalLetters < 0.75) return false;
    if (ENGLISH_HINT_RE.test(unmaskedProse)) return false;
    if (TURKISH_UNIQUE_RE.test(unmaskedProse)) return true;
    return latinCount >= 6 && TURKISH_HINT_RE.test(unmaskedProse);
  }
  return false;
}

function shouldSkipTranslation(text, targetLang = 'zh-CN') {
  if (typeof text !== 'string') return true;
  const trimmed = text.trim();
  if (!trimmed) return true;

  const { masked, tokens } = maskTechnicalMarkdown(trimmed);
  const unmaskedProse = masked.replace(/\{\{\d+\}\}/g, ' ');
  if (!/\p{L}/u.test(unmaskedProse)) return true;
  if (!isTargetLanguage(unmaskedProse, targetLang)) return false;

  const technicalTokens = tokens.filter(token => token.kind === 'technical');
  return (
    !technicalTokens.length ||
    isTargetLanguage(unmaskTechnicalMarkdown(masked, technicalTokens).text, targetLang)
  );
}

async function translateGoogleHtml(text, targetLang, { fetcher, env, signal, timeoutMs = 10000 } = {}) {
  const { google: googleLang } = mapTargetLang(targetLang);
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  const escapedHtml = escapeHtml(normalized).replace(/\n/g, '<br>');
  const fetchFn = resolveFreeFetcher({ fetcher, env });
  const scoped = createScopedSignal(signal, timeoutMs);

  try {
    if (scoped.signal.aborted) throw createAbortError(scoped.signal.reason);
    const res = await fetchFn(GOOGLE_HTML_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json+protobuf',
        'X-Goog-API-Key': GOOGLE_HTML_API_KEY,
        'User-Agent': DEFAULT_BROWSER_UA
      },
      body: JSON.stringify([[[escapedHtml], 'auto', googleLang], 'wt_lib']),
      signal: scoped.signal
    });
    if (!res?.ok) {
      throw new Error(`Google translateHtml failed with HTTP ${Number(res?.status) || 0}`);
    }
    const data = await readJsonSafe(res);
    const rawTranslated = Array.isArray(data?.[0])
      ? data[0][0]
      : (typeof data?.[0] === 'string' ? data[0] : null);
    if (typeof rawTranslated !== 'string') {
      throw new Error('Google translateHtml returned an unexpected payload');
    }
    return unescapeHtmlOnce(rawTranslated.replace(/<br\s*\/?>/gi, '\n'));
  } catch (err) {
    if (scoped.signal.reason?.code === 'TIMEOUT') throw scoped.signal.reason;
    if (err?.name === 'AbortError' || scoped.signal.aborted) {
      throw createAbortError(scoped.signal.reason || err);
    }
    throw err;
  } finally {
    scoped.cleanup();
  }
}

async function translateGoogleHtmlBatch(texts, targetLang, { fetcher, env, signal, timeoutMs = 10000 } = {}) {
  if (!Array.isArray(texts) || texts.length === 0) return [];
  const { google: googleLang } = mapTargetLang(targetLang);
  const escapedList = texts.map(t => escapeHtml(String(t ?? '').replace(/\r\n/g, '\n')).replace(/\n/g, '<br>'));
  const fetchFn = resolveFreeFetcher({ fetcher, env });
  const scoped = createScopedSignal(signal, timeoutMs);

  try {
    if (scoped.signal.aborted) throw createAbortError(scoped.signal.reason);
    const res = await fetchFn(GOOGLE_HTML_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json+protobuf',
        'X-Goog-API-Key': GOOGLE_HTML_API_KEY,
        'User-Agent': DEFAULT_BROWSER_UA
      },
      body: JSON.stringify([[escapedList, 'auto', googleLang], 'wt_lib']),
      signal: scoped.signal
    });
    if (!res?.ok) {
      throw new Error(`Google translateHtml batch failed with HTTP ${Number(res?.status) || 0}`);
    }
    const data = await readJsonSafe(res);
    const list = Array.isArray(data?.[0]) ? data[0] : null;
    if (!list || list.length !== texts.length || !list.every(item => typeof item === 'string')) {
      throw new Error('Google translateHtml batch returned an unexpected payload');
    }
    return list.map(raw => unescapeHtmlOnce(raw.replace(/<br\s*\/?>/gi, '\n')));
  } catch (err) {
    if (scoped.signal.reason?.code === 'TIMEOUT') throw scoped.signal.reason;
    if (err?.name === 'AbortError' || scoped.signal.aborted) {
      throw createAbortError(scoped.signal.reason || err);
    }
    throw err;
  } finally {
    scoped.cleanup();
  }
}

async function translateGoogleGtx(text, targetLang, { fetcher, env, signal, timeoutMs = 10000 } = {}) {
  const { google: googleLang } = mapTargetLang(targetLang);
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  const fetchFn = resolveFreeFetcher({ fetcher, env });
  const scoped = createScopedSignal(signal, timeoutMs);
  const url = `${GOOGLE_GTX_BASE_URL}?client=gtx&sl=auto&tl=${encodeURIComponent(googleLang)}&dt=t`;

  try {
    if (scoped.signal.aborted) throw createAbortError(scoped.signal.reason);
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'User-Agent': DEFAULT_BROWSER_UA
      },
      body: `q=${encodeURIComponent(normalized)}`,
      signal: scoped.signal
    });
    if (!res?.ok) {
      throw new Error(`Google GTX translate failed with HTTP ${Number(res?.status) || 0}`);
    }
    const data = await readJsonSafe(res);
    if (!Array.isArray(data?.[0])) {
      throw new Error('Google GTX translate returned an unexpected payload');
    }
    let out = '';
    for (const seg of data[0]) {
      if (Array.isArray(seg) && typeof seg[0] === 'string') {
        out += seg[0];
      }
    }
    return out;
  } catch (err) {
    if (scoped.signal.reason?.code === 'TIMEOUT') throw scoped.signal.reason;
    if (err?.name === 'AbortError' || scoped.signal.aborted) {
      throw createAbortError(scoped.signal.reason || err);
    }
    throw err;
  } finally {
    scoped.cleanup();
  }
}

async function translateMicrosoftEdge(text, targetLang, { fetcher, env, signal, timeoutMs = 10000 } = {}) {
  const { edge: edgeLang } = mapTargetLang(targetLang);
  if (!edgeLang) throw new Error(`Microsoft Edge does not support target language "${targetLang}"`);
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  const escapedText = escapeHtml(normalized);
  const fetchFn = resolveFreeFetcher({ fetcher, env });
  const scoped = createScopedSignal(signal, timeoutMs);
  const url = `${EDGE_TRANSLATE_BASE_URL}?from=&to=${encodeURIComponent(edgeLang)}&isEnterpriseClient=false`;

  try {
    if (scoped.signal.aborted) throw createAbortError(scoped.signal.reason);
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': DEFAULT_BROWSER_UA
      },
      body: JSON.stringify([escapedText]),
      signal: scoped.signal
    });
    if (!res?.ok) {
      throw new Error(`Microsoft Edge translate failed with HTTP ${Number(res?.status) || 0}`);
    }
    const data = await readJsonSafe(res);
    let rawTranslated = null;
    if (Array.isArray(data)) {
      if (typeof data[0] === 'string') {
        rawTranslated = data[0];
      } else if (typeof data[0]?.translations?.[0]?.text === 'string') {
        rawTranslated = data[0].translations[0].text;
      }
    }
    if (typeof rawTranslated !== 'string') {
      throw new Error('Microsoft Edge translate returned an unexpected payload');
    }
    return unescapeHtmlOnce(rawTranslated);
  } catch (err) {
    if (scoped.signal.reason?.code === 'TIMEOUT') throw scoped.signal.reason;
    if (err?.name === 'AbortError' || scoped.signal.aborted) {
      throw createAbortError(scoped.signal.reason || err);
    }
    throw err;
  } finally {
    scoped.cleanup();
  }
}

async function translateMicrosoftEdgeBatch(texts, targetLang, { fetcher, env, signal, timeoutMs = 10000 } = {}) {
  if (!Array.isArray(texts) || texts.length === 0) return [];
  const { edge: edgeLang } = mapTargetLang(targetLang);
  if (!edgeLang) throw new Error(`Microsoft Edge does not support target language "${targetLang}"`);
  const escapedList = texts.map(t => escapeHtml(String(t ?? '').replace(/\r\n/g, '\n')));
  const fetchFn = resolveFreeFetcher({ fetcher, env });
  const scoped = createScopedSignal(signal, timeoutMs);
  const url = `${EDGE_TRANSLATE_BASE_URL}?from=&to=${encodeURIComponent(edgeLang)}&isEnterpriseClient=false`;

  try {
    if (scoped.signal.aborted) throw createAbortError(scoped.signal.reason);
    const res = await fetchFn(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': DEFAULT_BROWSER_UA
      },
      body: JSON.stringify(escapedList),
      signal: scoped.signal
    });
    if (!res?.ok) {
      throw new Error(`Microsoft Edge batch translate failed with HTTP ${Number(res?.status) || 0}`);
    }
    const data = await readJsonSafe(res);
    if (!Array.isArray(data) || data.length !== texts.length) {
      throw new Error('Microsoft Edge batch translate returned an unexpected payload');
    }
    const out = [];
    for (const entry of data) {
      const raw = typeof entry === 'string'
        ? entry
        : (typeof entry?.translations?.[0]?.text === 'string' ? entry.translations[0].text : null);
      if (typeof raw !== 'string') {
        throw new Error('Microsoft Edge batch translate returned an unexpected item');
      }
      out.push(unescapeHtmlOnce(raw));
    }
    return out;
  } catch (err) {
    if (scoped.signal.reason?.code === 'TIMEOUT') throw scoped.signal.reason;
    if (err?.name === 'AbortError' || scoped.signal.aborted) {
      throw createAbortError(scoped.signal.reason || err);
    }
    throw err;
  } finally {
    scoped.cleanup();
  }
}

function splitTextIntoSegments(text, maxChunkChars = DEFAULT_MAX_CHUNK_CHARS) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  const rawParts = normalized.split(/(\n{2,})/);
  const segments = [];

  for (let i = 0; i < rawParts.length; i += 2) {
    const para = rawParts[i] || '';
    const sep = rawParts[i + 1] || '';
    if (para.length <= maxChunkChars) {
      segments.push({ text: para, separator: sep });
      continue;
    }

    const subPieces = [];
    const lines = para.split('\n');
    let current = '';
    for (let li = 0; li < lines.length; li++) {
      const line = lines[li];
      const prefix = current ? '\n' : '';
      if (current.length + prefix.length + line.length <= maxChunkChars) {
        current += prefix + line;
        continue;
      }
      if (current) {
        subPieces.push({ text: current, separator: '\n' });
        current = '';
      }
      if (line.length <= maxChunkChars) {
        current = line;
        continue;
      }
      let pos = 0;
      while (pos < line.length) {
        let end = Math.min(pos + maxChunkChars, line.length);
        if (end < line.length) {
          const openBrace = line.lastIndexOf('{{', end);
          const closeBrace = openBrace !== -1 ? line.indexOf('}}', openBrace) : -1;
          if (openBrace !== -1 && openBrace < end && (closeBrace === -1 || closeBrace + 2 > end)) {
            if (openBrace > pos) end = openBrace;
            else if (closeBrace !== -1) end = closeBrace + 2;
          } else {
            const windowStr = line.slice(pos, end);
            const boundary = Math.max(
              windowStr.lastIndexOf('. '),
              windowStr.lastIndexOf('! '),
              windowStr.lastIndexOf('? '),
              windowStr.lastIndexOf('。'),
              windowStr.lastIndexOf('；'),
              windowStr.lastIndexOf(' ')
            );
            if (boundary > Math.floor(maxChunkChars * 0.4)) {
              end = pos + boundary + 1;
            }
          }
        }
        subPieces.push({ text: line.slice(pos, end), separator: '' });
        pos = end;
      }
      if (li < lines.length - 1 && subPieces.length) {
        subPieces[subPieces.length - 1].separator = '\n';
      }
    }
    if (current) {
      subPieces.push({ text: current, separator: '' });
    }
    if (subPieces.length) {
      subPieces[subPieces.length - 1].separator = sep;
      segments.push(...subPieces);
    }
  }

  return segments;
}

function supportsFreeBatch(name) {
  return name === 'google-html' || name === 'edge';
}

function chunkFreeBatch(items, maxChars) {
  const chunks = [];
  let chunk = [];
  let chars = 0;
  for (const item of items) {
    if (chunk.length >= 16 || (chunk.length > 0 && chars + item.masked.length > maxChars)) {
      chunks.push(chunk);
      chunk = [];
      chars = 0;
    }
    chunk.push(item);
    chars += item.masked.length;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

function createFreeTranslator({
  env = process.env,
  fetcher,
  maxChunkChars = DEFAULT_MAX_CHUNK_CHARS,
  fallbackTimeoutMs = FREE_TRANSPORT_FALLBACK_TIMEOUT_MS,
  now = () => Date.now()
} = {}) {
  let preferredTransport = { name: '', expiresAt: 0 };

  function resetTransportPreference() {
    preferredTransport = { name: '', expiresAt: 0 };
  }

  function getCandidateTransports() {
    if (
      preferredTransport.name &&
      now() < preferredTransport.expiresAt &&
      FREE_TRANSPORTS.includes(preferredTransport.name)
    ) {
      return [
        preferredTransport.name,
        ...FREE_TRANSPORTS.filter(name => name !== preferredTransport.name)
      ];
    }
    return [...FREE_TRANSPORTS];
  }

  async function runFreeTransport(transportName, maskedText, targetLang, signal, timeoutMs) {
    const opts = { fetcher, env, signal, timeoutMs };
    if (transportName === 'google-html') return await translateGoogleHtml(maskedText, targetLang, opts);
    if (transportName === 'google-gtx') return await translateGoogleGtx(maskedText, targetLang, opts);
    return await translateMicrosoftEdge(maskedText, targetLang, opts);
  }

  function runFreeBatchTransport(name, chunk, targetLang, signal, timeoutMs) {
    const opts = { fetcher, env, signal, timeoutMs };
    const maskedTexts = chunk.map(item => item.masked);
    return name === 'google-html'
      ? translateGoogleHtmlBatch(maskedTexts, targetLang, opts)
      : translateMicrosoftEdgeBatch(maskedTexts, targetLang, opts);
  }

  async function translateSegment(segmentText, targetLangCode, signal, { deprioritizeTransport = '' } = {}) {
    if (shouldSkipTranslation(segmentText, targetLangCode)) {
      return { text: segmentText, transport: 'skipped', tokenAudit: { ok: true, missing: [] } };
    }

    const { masked, tokens } = maskTechnicalMarkdown(segmentText);
    const hasEdge = Boolean(mapTargetLang(targetLangCode).edge);
    let candidates = getCandidateTransports().filter(name => name !== 'edge' || hasEdge);
    if (deprioritizeTransport && candidates.includes(deprioritizeTransport)) {
      candidates = [
        ...candidates.filter(name => name !== deprioritizeTransport),
        deprioritizeTransport
      ];
    }

    let lastError = null;
    let bestFallback = null;

    for (const [i, name] of candidates.entries()) {
      if (signal?.aborted) throw createAbortError(signal.reason);
      const timeoutMs = i < candidates.length - 1 ? fallbackTimeoutMs : undefined;
      const previousPreference = preferredTransport;
      try {
        const translatedMasked = await runFreeTransport(name, masked, targetLangCode, signal, timeoutMs);
        if (!translatedMasked.trim()) throw new Error('All free translation transports failed');
        const unmasked = unmaskTechnicalMarkdown(translatedMasked, tokens);
        if (unmasked.ok) {
          preferredTransport = { name, expiresAt: now() + TRANSPORT_STICKY_MS };
          return { text: unmasked.text, transport: name, tokenAudit: unmasked };
        }
        if (!bestFallback) {
          bestFallback = { text: segmentText, transport: name, tokenAudit: unmasked };
        }
      } catch (err) {
        if (err?.name === 'AbortError' || signal?.aborted) {
          throw createAbortError(signal?.reason || err);
        }
        lastError = err;
        if (preferredTransport === previousPreference && preferredTransport.name === name) {
          preferredTransport = { name: '', expiresAt: 0 };
        }
      }
    }

    if (bestFallback) return bestFallback;
    throw lastError || new Error('All free translation transports failed');
  }

  async function translate({ text, targetLang = '简体中文', signal, onDelta } = {}) {
    const source = String(text ?? '');
    const targetInfo = mapTargetLang(targetLang);
    if (!targetInfo.supported) {
      throw new Error(`Google 翻译（免登录）暂不支持自定义目标语言「${targetLang}」，请从支持列表查找或改用 AI 翻译`);
    }

    if (shouldSkipTranslation(source, targetInfo.lang)) {
      return {
        ok: true,
        text: source,
        transport: 'skipped',
        targetLang: targetInfo.lang,
        skipped: true,
        tokensIntact: true
      };
    }

    const { masked: fenceSafeSource, tokens: outerTokens } = maskTechnicalMarkdown(source);
    const segments = splitTextIntoSegments(fenceSafeSource, maxChunkChars);
    let accumulated = '';
    let winningTransport = '';
    let allTokensIntact = true;

    const segmentController = new AbortController();
    const segmentSignal = combineAbortSignals(signal, segmentController.signal);

    const translateSeg = async seg => {
      if (segmentSignal.aborted) throw createAbortError(segmentSignal.reason);
      const segmentOriginal = unmaskTechnicalMarkdown(seg.text, outerTokens).text;
      return segmentOriginal
        ? await translateSegment(segmentOriginal, targetInfo.lang, segmentSignal)
        : { text: '' };
    };

    const emitSegment = (seg, res) => {
      if (segmentSignal.aborted) throw createAbortError(segmentSignal.reason);
      if (res.transport && res.transport !== 'skipped') winningTransport = res.transport;
      if (res.tokenAudit && !res.tokenAudit.ok) allTokensIntact = false;
      const chunkWithSep = `${res.text}${seg.separator}`;
      accumulated += chunkWithSep;
      if (chunkWithSep && typeof onDelta === 'function') {
        onDelta(chunkWithSep, accumulated);
      }
    };

    if (segments.length) emitSegment(segments[0], await translateSeg(segments[0]));
    if (segments.length > 1) {
      const canBatch = supportsFreeBatch(winningTransport || getCandidateTransports()[0]);
      if (segments.length >= 3 && canBatch) {
        const ready = new Map();
        const toBatch = [];
        for (let idx = 1; idx < segments.length; idx++) {
          const segmentOriginal = unmaskTechnicalMarkdown(segments[idx].text, outerTokens).text;
          if (!segmentOriginal || shouldSkipTranslation(segmentOriginal, targetInfo.lang)) {
            ready.set(idx, { text: segmentOriginal, transport: 'skipped', tokenAudit: { ok: true, missing: [] } });
            continue;
          }
          const { masked, tokens } = maskTechnicalMarkdown(segmentOriginal);
          toBatch.push({ idx, source: segmentOriginal, masked, tokens });
        }

        const failedBatchTransports = new Set();
        let nextToEmit = 1;
        const flushReady = () => {
          while (ready.has(nextToEmit)) {
            emitSegment(segments[nextToEmit], ready.get(nextToEmit));
            ready.delete(nextToEmit++);
          }
        };
        flushReady();

        for (const chunk of chunkFreeBatch(toBatch, Math.min(maxChunkChars, 3200))) {
          if (segmentSignal.aborted) throw createAbortError(segmentSignal.reason);
          const preferred = getCandidateTransports()[0];
          const usedTransport = chunk.length > 1 && supportsFreeBatch(preferred) ? preferred : '';
          let translatedList = null;
          if (usedTransport && !failedBatchTransports.has(usedTransport)) {
            try {
              translatedList = await runFreeBatchTransport(
                usedTransport,
                chunk,
                targetInfo.lang,
                segmentSignal,
                fallbackTimeoutMs
              );
              preferredTransport = { name: usedTransport, expiresAt: now() + TRANSPORT_STICKY_MS };
            } catch (err) {
              if (err?.name === 'AbortError' || segmentSignal.aborted) {
                throw createAbortError(segmentSignal.reason || err);
              }
              failedBatchTransports.add(usedTransport);
              if (preferredTransport.name === usedTransport) {
                preferredTransport = { name: '', expiresAt: 0 };
              }
            }
          }

          for (const [i, item] of chunk.entries()) {
            const unmasked = translatedList && unmaskTechnicalMarkdown(translatedList[i], item.tokens);
            const result = unmasked?.ok && unmasked.text.trim()
              ? { text: unmasked.text, transport: usedTransport, tokenAudit: unmasked }
              : await translateSegment(item.source, targetInfo.lang, segmentSignal, {
                  deprioritizeTransport: usedTransport
                });
            ready.set(item.idx, result);
            flushReady();
          }
        }
      } else {
        const ready = new Map();
        let nextToDispatch = 1;
        let nextToEmit = 1;
        const workerCount = Math.min(FREE_SEGMENT_CONCURRENCY, segments.length - 1);
        const runWorker = async () => {
          while (nextToDispatch < segments.length) {
            const index = nextToDispatch++;
            ready.set(index, await translateSeg(segments[index]));
            while (ready.has(nextToEmit)) {
              emitSegment(segments[nextToEmit], ready.get(nextToEmit));
              ready.delete(nextToEmit++);
            }
          }
        };
        try {
          await Promise.all(Array.from({ length: workerCount }, runWorker));
        } catch (err) {
          segmentController.abort(err);
          throw err;
        }
      }
    }

    return {
      ok: true,
      text: accumulated,
      transport: winningTransport || preferredTransport.name || 'google-html',
      targetLang: targetInfo.lang,
      skipped: false,
      tokensIntact: allTokensIntact
    };
  }

  async function translateBatch({ texts, targetLang = '简体中文', signal, onItemComplete } = {}) {
    const list = Array.isArray(texts) ? texts.map(t => String(t ?? '')) : [];
    const targetInfo = mapTargetLang(targetLang);
    if (!targetInfo.supported) {
      throw new Error(`Google 翻译（免登录）暂不支持自定义目标语言「${targetLang}」，请从支持列表查找或改用 AI 翻译`);
    }

    const results = new Array(list.length);
    const pending = [];

    for (let i = 0; i < list.length; i++) {
      const source = list[i];
      if (shouldSkipTranslation(source, targetInfo.lang)) {
        results[i] = { text: source, skipped: true, tokensIntact: true };
        if (typeof onItemComplete === 'function') onItemComplete(i, results[i]);
        continue;
      }
      const { masked, tokens } = maskTechnicalMarkdown(source);
      pending.push({ index: i, source, masked, tokens });
    }

    if (pending.length === 0) {
      return { ok: true, results, targetLang: targetInfo.lang };
    }

    const chunks = chunkFreeBatch(pending, Math.min(maxChunkChars, 3200));
    let winningTransport = '';

    for (const chunk of chunks) {
      if (signal?.aborted) throw createAbortError(signal.reason);
      let translatedBatch = null;
      let batchTransport = '';
      const batchCandidates = getCandidateTransports().filter(
        name => supportsFreeBatch(name) && (name !== 'edge' || Boolean(targetInfo.edge))
      );

      if (chunk.length > 1) {
        for (const [ti, name] of batchCandidates.entries()) {
          if (signal?.aborted) throw createAbortError(signal.reason);
          const timeoutMs = ti < batchCandidates.length - 1 ? fallbackTimeoutMs : undefined;
          try {
            translatedBatch = await runFreeBatchTransport(name, chunk, targetInfo.lang, signal, timeoutMs);
            preferredTransport = { name, expiresAt: now() + TRANSPORT_STICKY_MS };
            winningTransport = name;
            batchTransport = name;
            break;
          } catch (err) {
            if (err?.name === 'AbortError' || signal?.aborted) {
              throw createAbortError(signal?.reason || err);
            }
            if (preferredTransport.name === name) {
              preferredTransport = { name: '', expiresAt: 0 };
            }
          }
        }
      }

      if (translatedBatch) {
        for (let i = 0; i < chunk.length; i++) {
          const item = chunk[i];
          const unmasked = unmaskTechnicalMarkdown(translatedBatch[i], item.tokens);
          let finalText = unmasked.text;
          let intact = unmasked.ok;
          let transport = batchTransport;
          if (!intact || !finalText.trim()) {
            const single = await translateSegment(item.source, targetInfo.lang, signal, {
              deprioritizeTransport: batchTransport
            });
            finalText = single.text;
            intact = Boolean(single.tokenAudit?.ok);
            transport = single.transport;
          }
          results[item.index] = { text: finalText, skipped: false, tokensIntact: intact, transport };
          if (typeof onItemComplete === 'function') onItemComplete(item.index, results[item.index]);
        }
      } else {
        for (const item of chunk) {
          if (signal?.aborted) throw createAbortError(signal.reason);
          const single = await translateSegment(item.source, targetInfo.lang, signal);
          if (single.transport && single.transport !== 'skipped') winningTransport = single.transport;
          results[item.index] = {
            text: single.text,
            skipped: false,
            tokensIntact: Boolean(single.tokenAudit?.ok),
            transport: single.transport
          };
          if (typeof onItemComplete === 'function') onItemComplete(item.index, results[item.index]);
        }
      }
    }

    return {
      ok: true,
      results,
      transport: winningTransport || preferredTransport.name || 'google-html',
      targetLang: targetInfo.lang
    };
  }

  return {
    translate,
    translateBatch,
    resetTransportPreference
  };
}

module.exports = {
  FREE_TRANSPORTS,
  mapTargetLang,
  maskTechnicalMarkdown,
  unmaskTechnicalMarkdown,
  shouldSkipTranslation,
  splitTextIntoSegments,
  translateGoogleHtml,
  translateGoogleHtmlBatch,
  translateGoogleGtx,
  translateMicrosoftEdge,
  translateMicrosoftEdgeBatch,
  createEnvProxyFetcher,
  createFreeTranslator
};
