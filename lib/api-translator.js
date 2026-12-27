'use strict';

const { createEnvProxyFetcher } = require('./free-translator.js');

const DEFAULT_SYSTEM_PROMPT =
  'You are a faithful technical translator. Follow the user prompt instructions strictly, never invoke tools, and output only the requested translation.';
const DEFAULT_COMPLETE_TIMEOUT_MS = 90 * 1000;
const DEFAULT_MODELS_TIMEOUT_MS = 12 * 1000;
const DEFAULT_TEST_TIMEOUT_MS = 45 * 1000;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function resolveApiFetcher({ fetcher, env = process.env } = {}) {
  if (typeof fetcher === 'function') return fetcher;
  const proxyFetcher = createEnvProxyFetcher({ env });
  return async (url, options = {}) => {
    try {
      const u = new URL(String(url));
      if (isLoopbackHost(u.hostname)) {
        return await globalThis.fetch(url, options);
      }
    } catch {}
    return await proxyFetcher(url, options);
  };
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
      const err = new Error(`自定义 API 请求超时（${Math.round(timeoutMs / 1000)}s）`);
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
        try { parentSignal.removeEventListener('abort', onParentAbort); } catch {}
        onParentAbort = null;
      }
    }
  };
}

function resolveApiEndpoints(rawBaseUrl) {
  const trimmed = String(rawBaseUrl || '').trim();
  if (!trimmed) {
    throw new Error('请先配置自定义 API 地址 (Base URL)');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('自定义 API 地址格式无效，请以 http:// 或 https:// 开头');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('自定义 API 地址格式无效，请以 http:// 或 https:// 开头');
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const search = parsed.search || '';
  if (/\/chat\/completions$/i.test(cleanPath)) {
    const modelsPath = cleanPath.replace(/\/chat\/completions$/i, '/models');
    return {
      chatUrl: `${parsed.origin}${cleanPath}${search}`,
      modelsUrl: `${parsed.origin}${modelsPath}${search}`
    };
  }
  if (!cleanPath) {
    return {
      chatUrl: `${parsed.origin}/v1/chat/completions${search}`,
      modelsUrl: `${parsed.origin}/v1/models${search}`
    };
  }
  return {
    chatUrl: `${parsed.origin}${cleanPath}/chat/completions${search}`,
    modelsUrl: `${parsed.origin}${cleanPath}/models${search}`
  };
}

function toNonNegativeInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function normalizeApiUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const promptTokens = toNonNegativeInt(raw.prompt_tokens ?? raw.input_tokens);
  const rawCached = toNonNegativeInt(
    raw.prompt_tokens_details?.cached_tokens ??
    raw.prompt_cache_hit_tokens ??
    raw.cache_read_tokens
  );
  const cacheReadTokens = Math.min(promptTokens || rawCached, rawCached);
  const inputTokens = Math.max(0, promptTokens - cacheReadTokens);
  const outputTokens = toNonNegativeInt(raw.completion_tokens ?? raw.output_tokens);
  const thinkingTokens = toNonNegativeInt(
    raw.completion_tokens_details?.reasoning_tokens ??
    raw.thinking_tokens
  );
  if (!inputTokens && !cacheReadTokens && !outputTokens && !thinkingTokens) return null;
  return {
    input_tokens: inputTokens,
    cache_read_tokens: cacheReadTokens,
    output_tokens: outputTokens,
    thinking_tokens: thinkingTokens
  };
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let out = '';
    for (const part of content) {
      if (typeof part === 'string') {
        out += part;
      } else if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
        out += part.text;
      }
    }
    return out;
  }
  return '';
}

function redactSecrets(text, apiKey = '') {
  let s = String(text || '');
  if (apiKey && apiKey.length >= 4) {
    s = s.split(apiKey).join('***');
  }
  return s
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***');
}

function formatApiHttpError(status, bodyText, apiKey = '') {
  const code = Number(status) || 0;
  let detail = '';
  const rawBody = String(bodyText || '').trim();
  if (rawBody) {
    try {
      const parsed = JSON.parse(rawBody);
      detail = String(
        parsed?.error?.message ||
        (typeof parsed?.error === 'string' ? parsed.error : '') ||
        parsed?.message ||
        parsed?.detail ||
        ''
      ).trim();
    } catch {
      detail = rawBody.replace(/\s+/g, ' ');
    }
  }
  const safeDetail = redactSecrets(detail, apiKey).slice(0, 240);
  let prefix = `自定义 API 请求失败 (HTTP ${code})`;
  if (code === 401 || code === 403) prefix = `API 鉴权失败 (HTTP ${code})`;
  else if (code === 404) prefix = `API 接口或模型不存在 (HTTP ${code})`;
  else if (code === 429) prefix = `API 请求过于频繁 (HTTP ${code})`;
  else if (code >= 500) prefix = `API 服务端异常 (HTTP ${code})`;
  return safeDetail ? `${prefix}: ${safeDetail}` : prefix;
}

function buildHeaders(apiKey, includeJsonContentType = true) {
  const headers = {};
  if (includeJsonContentType) headers['Content-Type'] = 'application/json';
  const key = String(apiKey || '').trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  return headers;
}

async function readTextSafe(res) {
  if (typeof res?.text === 'function') {
    return String(await res.text() || '');
  }
  if (typeof res?.json === 'function') {
    return JSON.stringify(await res.json());
  }
  return '';
}

async function parseSseStream(res, { onDelta, signal } = {}) {
  let accumulated = '';
  let usage = null;
  let sawDone = false;

  const processLine = (rawLine) => {
    const line = String(rawLine || '').trim();
    if (!line || line.startsWith(':') || !line.startsWith('data:')) return;
    const dataStr = line.slice(5).trim();
    if (!dataStr) return;
    if (dataStr === '[DONE]') {
      sawDone = true;
      return;
    }
    let obj;
    try {
      obj = JSON.parse(dataStr);
    } catch {
      return;
    }
    if (obj?.error) {
      const errMsg = typeof obj.error === 'string'
        ? obj.error
        : (obj.error.message || 'Stream error');
      throw new Error(redactSecrets(errMsg).slice(0, 240));
    }
    if (obj?.usage && typeof obj.usage === 'object') {
      const normUsage = normalizeApiUsage(obj.usage);
      if (normUsage) usage = normUsage;
    }
    const choice = Array.isArray(obj?.choices) ? obj.choices[0] : null;
    if (!choice) return;
    if (choice.usage && typeof choice.usage === 'object') {
      const normUsage = normalizeApiUsage(choice.usage);
      if (normUsage) usage = normUsage;
    }
    const deltaObj = choice.delta || choice.message || null;
    // Intentionally ignore reasoning_content / reasoning fields
    let piece = '';
    if (deltaObj && deltaObj.content !== undefined && deltaObj.content !== null) {
      piece = extractMessageText(deltaObj.content);
    } else if (typeof choice.text === 'string') {
      piece = choice.text;
    }
    if (piece) {
      accumulated += piece;
      if (typeof onDelta === 'function') {
        try { onDelta(accumulated, piece); } catch {}
      }
    }
  };

  if (res?.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    try {
      while (!sawDone) {
        if (signal?.aborted) throw createAbortError(signal.reason);
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        buf = buf.replace(/\r\n/g, '\n');
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          processLine(line);
          if (sawDone) break;
        }
      }
      buf += decoder.decode();
      if (!sawDone && buf.trim()) {
        for (const line of buf.replace(/\r\n/g, '\n').split('\n')) {
          processLine(line);
          if (sawDone) break;
        }
      }
    } finally {
      try { reader.releaseLock?.(); } catch {}
    }
  } else {
    const raw = await readTextSafe(res);
    for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
      processLine(line);
      if (sawDone) break;
    }
  }

  return { text: accumulated, usage };
}

function createApiTranslator({
  env = process.env,
  fetcher,
  timeoutMs = DEFAULT_COMPLETE_TIMEOUT_MS
} = {}) {
  const fetchFn = resolveApiFetcher({ fetcher, env });
  const modelQuirks = new Map();

  async function complete({
    baseUrl,
    apiKey = '',
    model,
    prompt,
    systemPrompt = DEFAULT_SYSTEM_PROMPT,
    stream = true,
    maxTokens,
    reasoningEffort = '',
    signal,
    timeoutMs: reqTimeoutMs = timeoutMs,
    onDelta
  } = {}) {
    const { chatUrl } = resolveApiEndpoints(baseUrl);
    const modelName = String(model || '').trim();
    if (!modelName) {
      throw new Error('请先配置自定义 API 模型名称');
    }

    const effort = String(reasoningEffort || '').trim().toLowerCase();
    const quirkKey = `${chatUrl}\u0000${modelName}`;
    const quirk = { ...(modelQuirks.get(quirkKey) || {}) };
    const useStream = Boolean(stream) && !quirk.noStream;
    let ignoredReasoningEffort = false;
    const sysText = String(systemPrompt || '').trim();
    const usrText = String(prompt ?? '');
    const messages = sysText
      ? (quirk.noSystemRole
          ? [{ role: 'user', content: `${sysText}\n\n${usrText}` }]
          : [{ role: 'system', content: sysText }, { role: 'user', content: usrText }])
      : [{ role: 'user', content: usrText }];

    const body = {
      model: modelName,
      messages,
      stream: useStream
    };
    if (!quirk.noTemperature) {
      body.temperature = 0.2;
    }
    if (useStream && !quirk.noStreamOptions) {
      body.stream_options = { include_usage: true };
    }
    if (effort) {
      const rejectedList = Array.isArray(quirk.rejectedEfforts) ? quirk.rejectedEfforts : [];
      if (quirk.noReasoningEffort || rejectedList.includes(effort)) {
        ignoredReasoningEffort = true;
      } else {
        body.reasoning_effort = effort;
      }
    }
    if (Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0) {
      const n = Math.round(Number(maxTokens));
      if (quirk.useMaxCompletionTokens) {
        body.max_completion_tokens = Math.max(n, 256);
      } else {
        body.max_tokens = n;
      }
    }

    const scoped = createScopedSignal(signal, reqTimeoutMs);
    try {
      let res = null;
      let errText = '';
      for (let attempt = 0; attempt < 6; attempt++) {
        if (scoped.signal.aborted) throw createAbortError(scoped.signal.reason);
        res = await fetchFn(chatUrl, {
          method: 'POST',
          headers: buildHeaders(apiKey, true),
          body: JSON.stringify(body),
          signal: scoped.signal
        });
        if (res?.ok) break;
        errText = await readTextSafe(res);
        if (res?.status === 400 && attempt < 5) {
          const lower = errText.toLowerCase();
          if (body.stream_options && lower.includes('stream_options')) {
            delete body.stream_options;
            quirk.noStreamOptions = true;
            modelQuirks.set(quirkKey, quirk);
            continue;
          }
          if (Object.prototype.hasOwnProperty.call(body, 'temperature') && lower.includes('temperature')) {
            delete body.temperature;
            quirk.noTemperature = true;
            modelQuirks.set(quirkKey, quirk);
            continue;
          }
          if (
            Object.prototype.hasOwnProperty.call(body, 'reasoning_effort') &&
            (lower.includes('reasoning_effort') || lower.includes('reasoning effort'))
          ) {
            const rejectedVal = body.reasoning_effort;
            delete body.reasoning_effort;
            ignoredReasoningEffort = true;
            if (/unknown|unrecognized|extra_forbidden|unsupported parameter/i.test(lower)) {
              quirk.noReasoningEffort = true;
            } else {
              const prev = Array.isArray(quirk.rejectedEfforts) ? quirk.rejectedEfforts : [];
              if (!prev.includes(rejectedVal)) quirk.rejectedEfforts = [...prev, rejectedVal];
            }
            modelQuirks.set(quirkKey, quirk);
            continue;
          }
          if (Object.prototype.hasOwnProperty.call(body, 'max_tokens') && lower.includes('max_tokens')) {
            const prevMax = body.max_tokens;
            delete body.max_tokens;
            if (lower.includes('max_completion_tokens')) {
              body.max_completion_tokens = Math.max(prevMax, 256);
              quirk.useMaxCompletionTokens = true;
            }
            modelQuirks.set(quirkKey, quirk);
            continue;
          }
          if (
            body.messages.length > 1 &&
            body.messages[0]?.role === 'system' &&
            lower.includes('system') &&
            (lower.includes('role') || lower.includes('messages'))
          ) {
            const sysContent = String(body.messages[0].content || '').trim();
            const usrContent = String(body.messages[1].content || '');
            body.messages = [{ role: 'user', content: sysContent ? `${sysContent}\n\n${usrContent}` : usrContent }];
            quirk.noSystemRole = true;
            modelQuirks.set(quirkKey, quirk);
            continue;
          }
          if (body.stream && lower.includes('stream')) {
            body.stream = false;
            delete body.stream_options;
            quirk.noStream = true;
            modelQuirks.set(quirkKey, quirk);
            continue;
          }
        }
        throw new Error(formatApiHttpError(res?.status || 0, errText, apiKey));
      }

      const contentType = String(res?.headers?.get?.('content-type') || '').toLowerCase();
      if (body.stream && contentType.includes('text/event-stream')) {
        const sseOut = await parseSseStream(res, { onDelta, signal: scoped.signal });
        return { ...sseOut, ignoredReasoningEffort };
      }

      const rawText = await readTextSafe(res);
      if (body.stream && /^\s*data:/m.test(rawText)) {
        const fakeRes = { text: async () => rawText };
        const sseOut = await parseSseStream(fakeRes, { onDelta, signal: scoped.signal });
        return { ...sseOut, ignoredReasoningEffort };
      }

      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        throw new Error('自定义 API 返回了无效的 JSON 响应');
      }
      const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
      const text = extractMessageText(choice?.message?.content) || (typeof choice?.text === 'string' ? choice.text : '');
      const usage = normalizeApiUsage(data?.usage);
      if (text && typeof onDelta === 'function') {
        try { onDelta(text, text); } catch {}
      }
      return { text, usage, ignoredReasoningEffort };
    } catch (err) {
      if (scoped.signal.reason?.code === 'TIMEOUT') throw scoped.signal.reason;
      if (err?.name === 'AbortError' || scoped.signal.aborted) {
        throw createAbortError(scoped.signal.reason || err);
      }
      throw new Error(redactSecrets(err?.message || String(err), apiKey));
    } finally {
      scoped.cleanup();
    }
  }

  async function listModels({
    baseUrl,
    apiKey = '',
    signal,
    timeoutMs: reqTimeoutMs = DEFAULT_MODELS_TIMEOUT_MS
  } = {}) {
    let modelsUrl;
    try {
      ({ modelsUrl } = resolveApiEndpoints(baseUrl));
    } catch (err) {
      return { ok: false, error: err.message };
    }

    const scoped = createScopedSignal(signal, reqTimeoutMs);
    try {
      if (scoped.signal.aborted) throw createAbortError(scoped.signal.reason);
      const res = await fetchFn(modelsUrl, {
        method: 'GET',
        headers: buildHeaders(apiKey, false),
        signal: scoped.signal
      });
      if (!res?.ok) {
        const errText = await readTextSafe(res);
        return { ok: false, error: formatApiHttpError(res?.status || 0, errText, apiKey) };
      }
      const rawText = await readTextSafe(res);
      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        return { ok: false, error: '模型列表接口返回了无效的 JSON 响应' };
      }
      const arr = Array.isArray(data?.data)
        ? data.data
        : (Array.isArray(data?.models) ? data.models : (Array.isArray(data) ? data : []));
      const seen = new Set();
      for (const item of arr) {
        const id = typeof item === 'string'
          ? item.trim()
          : (typeof item?.id === 'string' ? item.id.trim() : '');
        if (id) seen.add(id);
      }
      const ids = Array.from(seen).sort((a, b) => a.localeCompare(b));
      return {
        ok: true,
        models: ids.map(id => ({ id, label: id }))
      };
    } catch (err) {
      if (scoped.signal.reason?.code === 'TIMEOUT') {
        return { ok: false, error: scoped.signal.reason.message };
      }
      return { ok: false, error: redactSecrets(err?.message || String(err), apiKey) };
    } finally {
      scoped.cleanup();
    }
  }

  async function testConnection({
    baseUrl,
    apiKey = '',
    model = '',
    reasoningEffort = '',
    signal,
    timeoutMs: reqTimeoutMs = DEFAULT_TEST_TIMEOUT_MS
  } = {}) {
    try {
      resolveApiEndpoints(baseUrl);
    } catch (err) {
      return { ok: false, error: err.message };
    }
    const modelName = String(model || '').trim();
    if (!modelName) {
      return { ok: false, error: '请先填写模型名称（或点击「拉取模型」获取）' };
    }
    const startedAt = Date.now();
    try {
      const res = await complete({
        baseUrl,
        apiKey,
        model: modelName,
        prompt: 'Reply with OK.',
        systemPrompt: '',
        stream: true,
        reasoningEffort,
        signal,
        timeoutMs: reqTimeoutMs
      });
      return {
        ok: true,
        latencyMs: Math.max(1, Date.now() - startedAt),
        model: modelName,
        sample: String(res.text || '').trim().slice(0, 40),
        usage: res.usage || null,
        ignoredReasoningEffort: Boolean(res.ignoredReasoningEffort)
      };
    } catch (err) {
      return { ok: false, error: redactSecrets(err?.message || String(err), apiKey) };
    }
  }

  return {
    complete,
    listModels,
    testConnection
  };
}

module.exports = {
  resolveApiEndpoints,
  normalizeApiUsage,
  extractMessageText,
  formatApiHttpError,
  createApiTranslator
};
