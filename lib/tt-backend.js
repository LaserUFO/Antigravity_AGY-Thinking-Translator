'use strict';

let fs;
try {
  fs = require('original-fs');
} catch {
  fs = require('fs');
}
const os = require('os');
const path = require('path');
const readline = require('readline');
const { spawn } = require('child_process');
const { getStateDir } = require('./tt-env');
const { createFreeTranslator } = require('./free-translator');
const { createApiTranslator } = require('./api-translator');
const {
  DEFAULT_MODEL,
  ENGINE_AGY,
  ENGINE_API,
  ENGINE_FREE,
  FREE_ENGINE_MODEL_KEY,
  API_ENGINE_MODEL_PREFIX,
  DEFAULT_SETTINGS,
  FALLBACK_MODELS,
  normalizeSettings,
  getEffectiveTargetLang,
  getApiEngineModelKey,
  normalizeThinkingText,
  computeCacheKey,
  computeCanonicalCacheKey,
  buildTranslationPrompt,
  buildBatchTranslationPrompt,
  cleanModelTranslationOutput,
  parseBatchTranslationStream,
  parseAgyModelsOutput
} = require('./tt-core');

const MAX_CACHE_ENTRIES = 2000;
const TURN_TIMEOUT_MS = 90 * 1000;
const MODELS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MODELS_FAIL_COOLDOWN_MS = 60 * 1000;
const modelsInflightByStateDir = new Map();
const modelsFailCooldownByStateDir = new Map();
const LONG_TEXT_THRESHOLD = 5500;
const CHUNK_MAX_CHARS = 4200;
const DEFAULT_MAX_CONCURRENCY = 1;
const MAX_BATCH_ITEMS = 12;
const MAX_BATCH_CHARS = 4500;
const SEQUENTIAL_MAX_BATCH_ITEMS = 80;
const SEQUENTIAL_MAX_BATCH_CHARS = 32000;
const CUSTOM_TRANSLATOR_AGENT_NAME = 'tt-translator';

function readDirItemNames(dirPath, options = {}) {
  const names = [];
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return names;
  }
  for (const entry of entries) {
    if (!entry || !entry.name || entry.name.startsWith('.')) continue;
    if (options.dirsOnly && !entry.isDirectory()) continue;
    if (options.filesOnly && !entry.isFile()) continue;
    names.push(entry.name);
  }
  return names;
}

function collectManifestEntryExcludes(manifestPath, configDir, options = {}) {
  const out = [];
  const raw = readJsonSafe(manifestPath, null);
  if (!raw || !Array.isArray(raw.entries)) return out;
  for (const item of raw.entries) {
    const rawPath = typeof item === 'string' ? item : item?.path;
    if (typeof rawPath !== 'string' || !rawPath.trim()) continue;
    const resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(configDir, rawPath);
    try {
      const st = fs.statSync(resolved);
      if (st.isFile()) {
        out.push(path.basename(resolved));
      } else if (st.isDirectory()) {
        out.push(path.basename(resolved));
        for (const child of readDirItemNames(resolved, options)) {
          out.push(child);
        }
      }
    } catch {}
  }
  return out;
}

function collectGlobalCustomizationExcludes(homeDir) {
  const home = homeDir || process.env.USERPROFILE || os.homedir();
  const configDir = home ? path.join(home, '.gemini', 'config') : '';
  const plugins = new Set();
  const skills = new Set();
  const rules = new Set();
  const agents = new Set();

  if (configDir) {
    for (const name of readDirItemNames(path.join(configDir, 'plugins'), { dirsOnly: true })) {
      plugins.add(name);
    }
    const cfg = readJsonSafe(path.join(configDir, 'config.json'), null);
    if (cfg && cfg.plugins && typeof cfg.plugins === 'object') {
      for (const name of Object.keys(cfg.plugins)) {
        if (name && !name.startsWith('.')) plugins.add(name);
      }
    }
    for (const name of collectManifestEntryExcludes(path.join(configDir, 'plugins.json'), configDir, { dirsOnly: true })) {
      plugins.add(name);
    }

    const skillsDir = path.join(configDir, 'skills');
    for (const name of readDirItemNames(skillsDir, { dirsOnly: true })) {
      skills.add(name);
      try {
        const md = fs.readFileSync(path.join(skillsDir, name, 'SKILL.md'), 'utf8');
        const m = md.match(/^name:\s*['"]?([^\r\n'"]+)['"]?/m);
        if (m && m[1] && m[1].trim()) skills.add(m[1].trim());
      } catch {}
    }
    for (const name of collectManifestEntryExcludes(path.join(configDir, 'skills.json'), configDir, { dirsOnly: true })) {
      skills.add(name);
    }

    for (const name of readDirItemNames(path.join(configDir, 'rules'), { filesOnly: true })) {
      rules.add(name);
      if (name.toLowerCase().endsWith('.md')) rules.add(name.slice(0, -3));
    }
    for (const name of collectManifestEntryExcludes(path.join(configDir, 'rules.json'), configDir, { filesOnly: true })) {
      rules.add(name);
      if (name.toLowerCase().endsWith('.md')) rules.add(name.slice(0, -3));
    }

    for (const name of readDirItemNames(path.join(configDir, 'agents'))) {
      const stem = name.toLowerCase().endsWith('.md') ? name.slice(0, -3) : name;
      if (stem === CUSTOM_TRANSLATOR_AGENT_NAME) continue;
      agents.add(name);
      agents.add(stem);
    }
  }

  return {
    plugins: Array.from(plugins).sort(),
    skills: Array.from(skills).sort(),
    rules: Array.from(rules).sort(),
    agents: Array.from(agents).sort()
  };
}

function prepareIsolatedWorkerDir(prefix, options = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const agentsDir = path.join(tmpDir, '.agents');
  const translatorAgentDir = path.join(agentsDir, 'agents', CUSTOM_TRANSLATOR_AGENT_NAME);
  fs.mkdirSync(translatorAgentDir, { recursive: true });
  const excludes = collectGlobalCustomizationExcludes(options.homeDir);
  fs.writeFileSync(path.join(agentsDir, 'skills.json'), `${JSON.stringify({ entries: [], exclude: excludes.skills })}\n`, 'utf8');
  fs.writeFileSync(path.join(agentsDir, 'plugins.json'), `${JSON.stringify({ entries: [], exclude: excludes.plugins })}\n`, 'utf8');
  fs.writeFileSync(path.join(agentsDir, 'rules.json'), `${JSON.stringify({ entries: [], exclude: excludes.rules })}\n`, 'utf8');
  fs.writeFileSync(path.join(agentsDir, 'agents.json'), `${JSON.stringify({ entries: [], exclude: excludes.agents })}\n`, 'utf8');
  fs.writeFileSync(
    path.join(translatorAgentDir, 'agent.md'),
    [
      '---',
      `name: ${CUSTOM_TRANSLATOR_AGENT_NAME}`,
      'description: Pure text translation engine without tools.',
      'tools: []',
      'mainAgent: true',
      'subagent: false',
      'commandExecutionPolicy: off',
      'mcpServers: []',
      'skills: []',
      'plugins: []',
      '---',
      'You are a faithful technical translator. Follow the user prompt instructions strictly, never invoke tools, and output only the requested translation.',
      ''
    ].join('\n'),
    'utf8'
  );
  const settingsPath = path.join(tmpDir, 'worker-settings.json');
  fs.writeFileSync(
    settingsPath,
    '{"historySize":0,"notifications":false,"showTips":false,"showFeedbackSurvey":false,"disableSlashCommands":true}\n',
    'utf8'
  );
  return { tmpDir, settingsPath, agentName: CUSTOM_TRANSLATOR_AGENT_NAME, excludes };
}

function buildAugmentedPath() {
  const home = process.env.USERPROFILE || os.homedir();
  const extras = process.platform === 'win32'
    ? [
        path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'agy', 'bin'),
        path.join(home, '.gemini', 'antigravity', 'bin'),
        path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', 'Antigravity', 'bin'),
        path.join(home, '.local', 'bin')
      ]
    : [
        path.join(home, '.local', 'bin'),
        path.join(home, '.gemini', 'antigravity', 'bin'),
        '/opt/homebrew/bin',
        '/opt/homebrew/sbin',
        '/usr/local/bin'
      ];
  const existing = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const merged = [];
  const seen = new Set();
  for (const dir of [...extras, ...existing]) {
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      merged.push(dir);
    }
  }
  return merged.join(path.delimiter);
}

function resolveAgyExecutable(explicitPath) {
  const candidates = [];
  if (explicitPath) candidates.push(String(explicitPath).trim());
  if (process.env.AG_TT_AGY_PATH) candidates.push(String(process.env.AG_TT_AGY_PATH).trim());

  const home = process.env.USERPROFILE || os.homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    candidates.push(
      path.join(localAppData, 'agy', 'bin', 'agy.exe'),
      path.join(localAppData, 'agy', 'bin', 'agy.cmd'),
      path.join(home, '.gemini', 'antigravity', 'bin', 'agy.exe'),
      path.join(home, '.gemini', 'antigravity', 'bin', 'agy.cmd'),
      path.join(appData, 'Antigravity', 'bin', 'agy.exe'),
      path.join(appData, 'Antigravity', 'bin', 'agy.cmd'),
      path.join(localAppData, 'Programs', 'Antigravity', 'bin', 'agy.exe'),
      path.join(home, '.local', 'bin', 'agy.exe')
    );
  } else {
    candidates.push(
      path.join(home, '.local', 'bin', 'agy'),
      path.join(home, '.gemini', 'antigravity', 'bin', 'agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy'
    );
  }

  for (const p of candidates) {
    try {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) {
        return { ok: true, agyPath: p };
      }
    } catch {}
  }

  const binNames = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat'] : ['agy'];
  for (const dir of buildAugmentedPath().split(path.delimiter)) {
    for (const bin of binNames) {
      const full = path.join(dir, bin);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return { ok: true, agyPath: full };
        }
      } catch {}
    }
  }

  return {
    ok: false,
    agyPath: null,
    error: '未找到 Antigravity CLI (agy)。请确认已安装 agy 或通过环境变量 AG_TT_AGY_PATH 指定路径。'
  };
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function getSettingsPath(stateDirOverride) {
  return path.join(stateDirOverride || getStateDir(), 'settings.json');
}

function getSettings(options = {}) {
  const filePath = getSettingsPath(options.stateDir);
  const raw = readJsonSafe(filePath, {});
  return {
    ok: true,
    settings: normalizeSettings({ ...DEFAULT_SETTINGS, ...(raw && typeof raw === 'object' ? raw : {}) })
  };
}

function saveSettings(partial = {}, options = {}) {
  const filePath = getSettingsPath(options.stateDir);
  const current = getSettings(options).settings;
  const merged = normalizeSettings({ ...current, ...(partial && typeof partial === 'object' ? partial : {}) });
  writeJsonAtomic(filePath, merged);
  if (merged.apiKey && process.platform !== 'win32') {
    try { fs.chmodSync(filePath, 0o600); } catch {}
  }
  return { ok: true, settings: merged };
}

class TranslationCache {
  constructor(options = {}) {
    this.stateDir = options.stateDir || getStateDir();
    this.filePath = path.join(this.stateDir, 'translation-cache.json');
    this.maxEntries = Number(options.maxEntries) > 0 ? Number(options.maxEntries) : MAX_CACHE_ENTRIES;
    this.map = new Map();
    this.canonicalIndex = new Map();
    this._loaded = false;
  }

  _ensureLoaded() {
    if (this._loaded) return;
    this._loaded = true;
    const raw = readJsonSafe(this.filePath, null);
    if (raw && Array.isArray(raw.entries)) {
      for (const item of raw.entries) {
        if (item && typeof item.key === 'string' && typeof item.translation === 'string') {
          this.map.set(item.key, item);
          if (typeof item.canonicalKey === 'string' && item.canonicalKey) {
            this.canonicalIndex.set(item.canonicalKey, item.key);
          }
        }
      }
      this._prune();
    }
  }

  _prune() {
    while (this.map.size > this.maxEntries) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (oldest && oldest.canonicalKey && this.canonicalIndex.get(oldest.canonicalKey) === oldestKey) {
        this.canonicalIndex.delete(oldest.canonicalKey);
      }
    }
  }

  _save() {
    try {
      writeJsonAtomic(this.filePath, {
        version: 2,
        updatedAt: new Date().toISOString(),
        entries: Array.from(this.map.values())
      });
    } catch {}
  }

  get(key) {
    this._ensureLoaded();
    const entry = this.map.get(key);
    if (!entry) return null;
    // Refresh LRU recency
    this.map.delete(key);
    this.map.set(key, { ...entry, lastAccessAt: Date.now() });
    return entry;
  }

  lookup(text, targetLang, model) {
    this._ensureLoaded();
    const exactKey = computeCacheKey(text, targetLang, model);
    const exactHit = this.get(exactKey);
    if (exactHit) return exactHit;

    const canonKey = computeCanonicalCacheKey(text, targetLang, model);
    const mappedKey = this.canonicalIndex.get(canonKey);
    if (mappedKey) {
      const canonHit = this.get(mappedKey);
      if (canonHit) return canonHit;
      this.canonicalIndex.delete(canonKey);
    }
    return null;
  }

  checkBatch(items, targetLang, model) {
    this._ensureLoaded();
    const hits = {};
    if (Array.isArray(items)) {
      for (const item of items) {
        if (!item || typeof item.id !== 'string' || typeof item.text !== 'string' || !item.text.trim()) continue;
        const entry = this.lookup(item.text, targetLang, model);
        if (entry && typeof entry.translation === 'string') {
          hits[item.id] = entry.translation;
        }
      }
    }
    return {
      ok: true,
      hits,
      cacheStats: this.stats()
    };
  }

  set(key, value, options = {}) {
    this._ensureLoaded();
    const canonicalKey = value.canonicalKey || '';
    if (canonicalKey) {
      const prevKey = this.canonicalIndex.get(canonicalKey);
      if (prevKey && prevKey !== key) {
        this.map.delete(prevKey);
      }
    }
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, {
      key,
      canonicalKey,
      translation: value.translation,
      targetLang: value.targetLang,
      model: value.model,
      updatedAt: Date.now(),
      lastAccessAt: Date.now()
    });
    if (canonicalKey) {
      this.canonicalIndex.set(canonicalKey, key);
    }
    this._prune();
    if (!options.deferSave) {
      this._save();
    }
  }

  flush() {
    if (this._loaded) {
      this._save();
    }
  }

  clear() {
    this._loaded = true;
    this.map.clear();
    this.canonicalIndex.clear();
    this._save();
    return { ok: true, count: 0 };
  }

  stats() {
    this._ensureLoaded();
    return { count: this.map.size, maxEntries: this.maxEntries };
  }
}

function toNonNegativeInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function normalizeUsageDelta(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const uncachedInputTokens = toNonNegativeInt(raw.input_tokens ?? raw.uncachedInputTokens);
  const cacheReadTokens = toNonNegativeInt(raw.cache_read_tokens ?? raw.cacheReadTokens);
  const outputTokens = toNonNegativeInt(raw.output_tokens ?? raw.outputTokens);
  const thinkingTokens = toNonNegativeInt(raw.thinking_tokens ?? raw.thinkingTokens);
  if (!uncachedInputTokens && !cacheReadTokens && !outputTokens && !thinkingTokens) return null;
  return { uncachedInputTokens, cacheReadTokens, outputTokens, thinkingTokens };
}

class UsageTracker {
  constructor(options = {}) {
    this.stateDir = options.stateDir || getStateDir();
    this.filePath = path.join(this.stateDir, 'usage-stats.json');
    this.data = this._emptyData(null);
    this._loaded = false;
  }

  _emptyData(resetAt = null) {
    return {
      version: 1,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      requests: 0,
      updatedAt: resetAt,
      resetAt
    };
  }

  _ensureLoaded() {
    if (this._loaded) return;
    this._loaded = true;
    const raw = readJsonSafe(this.filePath, null);
    if (raw && typeof raw === 'object') {
      this.data = {
        version: 1,
        uncachedInputTokens: toNonNegativeInt(raw.uncachedInputTokens),
        cacheReadTokens: toNonNegativeInt(raw.cacheReadTokens),
        outputTokens: toNonNegativeInt(raw.outputTokens),
        thinkingTokens: toNonNegativeInt(raw.thinkingTokens),
        requests: toNonNegativeInt(raw.requests),
        updatedAt: raw.updatedAt != null && Number.isFinite(Number(raw.updatedAt)) && Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : null,
        resetAt: raw.resetAt != null && Number.isFinite(Number(raw.resetAt)) && Number(raw.resetAt) > 0 ? Number(raw.resetAt) : null
      };
    }
  }

  _save() {
    try {
      writeJsonAtomic(this.filePath, this.data);
    } catch {}
  }

  record(rawUsage) {
    const delta = normalizeUsageDelta(rawUsage);
    if (!delta) return false;
    this._ensureLoaded();
    this.data.uncachedInputTokens += delta.uncachedInputTokens;
    this.data.cacheReadTokens += delta.cacheReadTokens;
    this.data.outputTokens += delta.outputTokens;
    this.data.thinkingTokens += delta.thinkingTokens;
    this.data.requests += 1;
    this.data.updatedAt = Date.now();
    this._save();
    return true;
  }

  stats() {
    this._ensureLoaded();
    const inputTokens = this.data.uncachedInputTokens + this.data.cacheReadTokens;
    return {
      inputTokens,
      uncachedInputTokens: this.data.uncachedInputTokens,
      cacheReadTokens: this.data.cacheReadTokens,
      cacheHitRate: inputTokens > 0 ? this.data.cacheReadTokens / inputTokens : 0,
      outputTokens: this.data.outputTokens,
      thinkingTokens: this.data.thinkingTokens,
      requests: this.data.requests,
      updatedAt: this.data.updatedAt,
      resetAt: this.data.resetAt
    };
  }

  reset() {
    this._loaded = true;
    this.data = this._emptyData(Date.now());
    this._save();
    return { ok: true, usageStats: this.stats() };
  }
}

function splitLongText(text, maxChars = CHUNK_MAX_CHARS) {
  const norm = normalizeThinkingText(text);
  if (norm.length <= LONG_TEXT_THRESHOLD) return [norm];

  const paragraphs = norm.split(/\n{2,}/);
  const chunks = [];
  let buf = '';

  const pushBuf = () => {
    if (buf.trim()) chunks.push(buf.trim());
    buf = '';
  };

  for (const para of paragraphs) {
    if (para.length > maxChars) {
      pushBuf();
      const lines = para.split('\n');
      let lineBuf = '';
      for (const line of lines) {
        if (line.length > maxChars) {
          if (lineBuf.trim()) {
            chunks.push(lineBuf.trim());
            lineBuf = '';
          }
          for (let i = 0; i < line.length; i += maxChars) {
            chunks.push(line.slice(i, i + maxChars));
          }
        } else if (lineBuf && lineBuf.length + 1 + line.length > maxChars) {
          chunks.push(lineBuf.trim());
          lineBuf = line;
        } else {
          lineBuf = lineBuf ? `${lineBuf}\n${line}` : line;
        }
      }
      if (lineBuf.trim()) chunks.push(lineBuf.trim());
      continue;
    }

    if (buf && buf.length + 2 + para.length > maxChars) {
      pushBuf();
      buf = para;
    } else {
      buf = buf ? `${buf}\n\n${para}` : para;
    }
  }
  pushBuf();
  return chunks.length ? chunks : [norm];
}

/**
 * Build child_process.spawn options for headless agy CLI execution.
 * Sets AGY_CLI_DISABLE_AUTO_UPDATE=true so agy's periodic background self-updater
 * does not spawn visible console helper processes on Windows.
 */
function buildSilentSpawnOptions(options = {}) {
  const baseEnv = options.env || { ...process.env, PATH: buildAugmentedPath() };
  return {
    cwd: options.cwd || os.tmpdir(),
    env: {
      ...baseEnv,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true'
    },
    windowsHide: true,
    stdio: options.stdio || ['ignore', 'pipe', 'pipe']
  };
}

const CONVERSATION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractConversationId(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const cand =
    obj.conversation_id ||
    obj.init?.conversation_id ||
    obj.step_update?.conversation_id ||
    obj.result?.conversation_id ||
    '';
  const trimmed = String(cand || '').trim();
  return CONVERSATION_UUID_RE.test(trimmed) ? trimmed : '';
}

const AGY_AUTH_REQUIRED_MSG = 'agy CLI 未登录，请先在终端运行 agy update / agy 登录后重试';
const AGY_AUTH_ERROR_RE = /please sign in|you are not logged in(?:to antigravity)?|not logged into|authentication required|print mode:\s*auth timed out/i;

function isAgyAuthErrorMessage(text) {
  return AGY_AUTH_ERROR_RE.test(String(text || ''));
}

async function checkAgyAuthAsync(agyPath, options = {}) {
  const exePath = String(agyPath || '').trim();
  if (!exePath) {
    return { ok: false, authRequired: false, error: 'agy executable path is empty' };
  }
  const res = await runCommandAsync(exePath, ['models'], { timeoutMs: options.timeoutMs || 12000 });
  if (res.ok) {
    return { ok: true, authRequired: false, models: parseAgyModelsOutput(res.stdout) };
  }
  const combined = `${res.stderr || ''}\n${res.stdout || ''}`;
  if (isAgyAuthErrorMessage(combined)) {
    return { ok: false, authRequired: true, error: AGY_AUTH_REQUIRED_MSG };
  }
  return {
    ok: false,
    authRequired: false,
    error: combined.trim() || `agy models exited with code ${res.code}`
  };
}

function getCliBrainDir(conversationId) {
  if (!CONVERSATION_UUID_RE.test(String(conversationId || ''))) return null;
  const home = process.env.USERPROFILE || os.homedir();
  if (!home) return null;
  return path.join(home, '.gemini', 'antigravity-cli', 'brain', conversationId);
}

function cleanupCliConversationAsync(agyPath, conversationId) {
  const id = String(conversationId || '').trim();
  if (!agyPath || !CONVERSATION_UUID_RE.test(id)) {
    return Promise.resolve({ ok: false, cleaned: false, skipped: true });
  }
  return runCommandAsync(agyPath, ['conversations', 'clean', '--yes', id], {
    timeoutMs: 15000
  })
    .then(res => {
      const combined = `${res?.stderr || ''}\n${res?.stdout || ''}`;
      const notFound = Boolean(res && !res.ok && /\bnot found\b/i.test(combined));
      const cleaned = Boolean(res && (res.ok || notFound));
      if (cleaned) {
        const brainDir = getCliBrainDir(id);
        if (brainDir) {
          try { fs.rmSync(brainDir, { recursive: true, force: true }); } catch {}
        }
      }
      return { ...(res || { ok: false, code: -1, stdout: '', stderr: '' }), cleaned, notFound };
    })
    .catch(() => ({ ok: false, cleaned: false, notFound: false, code: -1, stdout: '', stderr: '' }));
}

class PendingConversationCleanQueue {
  constructor(stateDir) {
    this.filePath = path.join(stateDir || getStateDir(), 'pending-clean-conversations.json');
    this.ids = new Set();
    this._loaded = false;
  }

  _ensureLoaded() {
    if (this._loaded) return;
    this._loaded = true;
    const raw = readJsonSafe(this.filePath, null);
    if (raw && Array.isArray(raw.ids)) {
      for (const item of raw.ids) {
        const id = String(item || '').trim();
        if (CONVERSATION_UUID_RE.test(id)) this.ids.add(id);
      }
    }
  }

  _save() {
    try {
      if (this.ids.size === 0) {
        if (fs.existsSync(this.filePath)) fs.rmSync(this.filePath, { force: true });
        return;
      }
      writeJsonAtomic(this.filePath, {
        updatedAt: Date.now(),
        ids: Array.from(this.ids)
      });
    } catch {}
  }

  add(conversationId) {
    const id = String(conversationId || '').trim();
    if (!CONVERSATION_UUID_RE.test(id)) return false;
    this._ensureLoaded();
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    this._save();
    return true;
  }

  remove(conversationId) {
    const id = String(conversationId || '').trim();
    if (!id) return false;
    this._ensureLoaded();
    if (!this.ids.delete(id)) return false;
    this._save();
    return true;
  }

  list(excludeIds = null) {
    this._ensureLoaded();
    const out = [];
    for (const id of this.ids) {
      if (excludeIds && excludeIds.has(id)) continue;
      out.push(id);
    }
    return out;
  }
}

function runCommandAsync(cmd, args, options = {}) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, buildSilentSpawnOptions({
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe']
    }));
    let stdout = '';
    let stderr = '';
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      try { child.kill('SIGTERM'); } catch {}
      resolve({ ok: false, code: -1, stdout, stderr: stderr || 'Command timeout' });
    }, options.timeoutMs || 20000);

    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    child.on('error', err => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ ok: false, code: -1, stdout, stderr: err.message });
    });
    child.on('close', code => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout, stderr });
    });
  });
}

async function listAvailableModels(options = {}) {
  const stateDir = options.stateDir || getStateDir();
  const cachePath = path.join(stateDir, 'models-cache.json');
  const readFallback = warning => {
    const stale = readJsonSafe(cachePath, null);
    if (stale && Array.isArray(stale.models) && stale.models.length) {
      return { ok: true, models: stale.models, source: 'stale_cache' };
    }
    return { ok: true, models: FALLBACK_MODELS, source: 'fallback', warning };
  };

  if (!options.force) {
    const cached = readJsonSafe(cachePath, null);
    if (cached && Array.isArray(cached.models) && cached.models.length && (Date.now() - Number(cached.updatedAt || 0) < MODELS_CACHE_TTL_MS)) {
      return { ok: true, models: cached.models, source: 'cache' };
    }
    const lastFailAt = modelsFailCooldownByStateDir.get(stateDir) || 0;
    if (lastFailAt && (Date.now() - lastFailAt < MODELS_FAIL_COOLDOWN_MS)) {
      return readFallback('agy models cooldown');
    }
    const inflight = modelsInflightByStateDir.get(stateDir);
    if (inflight) {
      return inflight;
    }
  }

  const agy = resolveAgyExecutable(options.agyPath);
  if (!agy.ok) {
    modelsFailCooldownByStateDir.set(stateDir, Date.now());
    return { ok: true, models: FALLBACK_MODELS, source: 'fallback', warning: agy.error };
  }

  const promise = (async () => {
    const res = await runCommandAsync(agy.agyPath, ['models'], { timeoutMs: options.timeoutMs || 15000 });
    const parsed = res.ok ? parseAgyModelsOutput(res.stdout) : [];
    if (parsed.length > 0) {
      modelsFailCooldownByStateDir.delete(stateDir);
      try {
        writeJsonAtomic(cachePath, { updatedAt: Date.now(), models: parsed });
      } catch {}
      return { ok: true, models: parsed, source: 'agy' };
    }
    modelsFailCooldownByStateDir.set(stateDir, Date.now());
    return readFallback(res.stderr || 'agy models unavailable');
  })();

  if (!options.force) {
    modelsInflightByStateDir.set(stateDir, promise);
  }
  try {
    return await promise;
  } finally {
    if (modelsInflightByStateDir.get(stateDir) === promise) {
      modelsInflightByStateDir.delete(stateDir);
    }
  }
}

class WarmAgyWorker {
  constructor({
    agyPath,
    model,
    sandbox = true,
    turnTimeoutMs = TURN_TIMEOUT_MS,
    onConversationId = null,
    onUsage = null,
    onClosed = null
  }) {
    this.agyPath = agyPath;
    this.model = model;
    this.sandbox = sandbox;
    this.turnTimeoutMs = turnTimeoutMs;
    this.onConversationId = typeof onConversationId === 'function' ? onConversationId : null;
    this.onUsage = typeof onUsage === 'function' ? onUsage : null;
    this.onClosed = typeof onClosed === 'function' ? onClosed : null;
    this.child = null;
    this.rl = null;
    this.tmpDir = null;
    this.settingsPath = null;
    this.conversationId = '';
    this.recordedUsageSteps = new Set();
    this.lastResultUsage = null;
    this.turns = 0;
    this.lastTargetLang = null;
    this.closing = false;
    this.aborted = false;
    this.activeTurn = null;
    this.stderrTail = '';
  }

  _spawn() {
    const iso = prepareIsolatedWorkerDir('ag-tt-worker-');
    this.tmpDir = iso.tmpDir;
    this.settingsPath = iso.settingsPath;
    const args = [
      '--model', this.model,
      '--agent', iso.agentName,
      '--disable-slash-commands',
      '--settings', this.settingsPath,
      ...(this.sandbox ? ['--sandbox'] : []),
      '--input-format', 'stream-json',
      '--output-format', 'stream-json'
    ];
    this.conversationId = '';
    this.recordedUsageSteps.clear();
    this.lastResultUsage = null;
    this.child = spawn(this.agyPath, args, buildSilentSpawnOptions({
      cwd: this.tmpDir,
      stdio: ['pipe', 'pipe', 'pipe']
    }));
    this.stderrTail = '';
    this.child.stderr.on('data', chunk => {
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-1500);
    });

    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', line => {
      const trimmed = String(line || '').trim();
      if (!trimmed) return;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        return;
      }
      const cid = extractConversationId(obj);
      if (cid && !this.conversationId) {
        this.conversationId = cid;
        if (this.onConversationId) {
          try { this.onConversationId(cid); } catch {}
        }
      }
      if (obj.event === 'step_update') {
        const su = obj.step_update;
        if (su && su.state === 'DONE' && su.usage && typeof su.usage === 'object') {
          const stepKey = `${this.conversationId || 'worker'}:${su.step_index ?? 'unknown'}`;
          if (!this.recordedUsageSteps.has(stepKey)) {
            this.recordedUsageSteps.add(stepKey);
            if (this.activeTurn && !this.activeTurn.settled) {
              this.activeTurn.recordedStepUsage = true;
            }
            if (this.onUsage) {
              try { this.onUsage(su.usage); } catch {}
            }
          }
        }
      }
      if (this.closing || !this.activeTurn || this.activeTurn.settled) return;
      if (obj.event === 'step_update') {
        const su = obj.step_update;
        if (su && su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta.length > 0) {
          this.activeTurn.accumulated += su.text_delta;
          if (typeof this.activeTurn.onDelta === 'function') {
            try {
              this.activeTurn.onDelta(this.activeTurn.accumulated, su.text_delta);
            } catch {}
          }
        }
      } else if (obj.event === 'result') {
        const turn = this.activeTurn;
        turn.settled = true;
        this.activeTurn = null;
        clearTimeout(turn.timer);
        const r = obj.result || {};
        if (r.usage && typeof r.usage === 'object') {
          const curr = normalizeUsageDelta(r.usage);
          const prev = this.lastResultUsage;
          if (curr) {
            this.lastResultUsage = curr;
            if (!turn.recordedStepUsage && this.onUsage) {
              const delta = prev
                ? {
                    uncachedInputTokens: Math.max(0, curr.uncachedInputTokens - prev.uncachedInputTokens),
                    cacheReadTokens: Math.max(0, curr.cacheReadTokens - prev.cacheReadTokens),
                    outputTokens: Math.max(0, curr.outputTokens - prev.outputTokens),
                    thinkingTokens: Math.max(0, curr.thinkingTokens - prev.thinkingTokens)
                  }
                : curr;
              try { this.onUsage(delta); } catch {}
            }
          }
        }
        if (r.status === 'SUCCESS') {
          const finalResp = String(r.response || turn.accumulated || '');
          this.turns++;
          if (turn.targetLang) this.lastTargetLang = turn.targetLang;
          turn.resolve(finalResp);
        } else {
          turn.reject(new Error(r.error || `agy stream-json returned status=${r.status || 'ERROR'}`));
        }
      }
    });

    this.child.on('error', err => {
      this._failActiveTurn(err);
      this.close();
    });

    this.child.on('close', code => {
      if (!this.closing) {
        this._failActiveTurn(new Error(`agy worker exited unexpectedly (code=${code}): ${this.stderrTail.trim()}`));
      }
      this.conversationId = '';
      this._cleanupFiles();
      if (this.onClosed) {
        try { this.onClosed(); } catch {}
      }
    });
  }

  _failActiveTurn(err) {
    if (this.activeTurn && !this.activeTurn.settled) {
      const turn = this.activeTurn;
      turn.settled = true;
      this.activeTurn = null;
      clearTimeout(turn.timer);
      turn.reject(err);
    }
  }

  runTurn(prompt, onDelta, meta = {}) {
    if (this.closing) return Promise.reject(new Error('Worker is closing'));
    if (!this.child) this._spawn();
    if (this.activeTurn) return Promise.reject(new Error('Worker is busy'));

    const promptStr = String(prompt || '');
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.activeTurn && !this.activeTurn.settled) {
          const turn = this.activeTurn;
          turn.settled = true;
          this.activeTurn = null;
          this.close();
          turn.reject(new Error(`Translation timed out after ${Math.round(this.turnTimeoutMs / 1000)}s`));
        }
      }, this.turnTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      this.activeTurn = {
        settled: false,
        recordedStepUsage: false,
        accumulated: '',
        targetLang: meta?.targetLang || null,
        onDelta,
        timer,
        resolve,
        reject
      };

      const payload = JSON.stringify({ event: 'user', message: { content: promptStr } }) + '\n';
      try {
        this.child.stdin.write(payload);
      } catch (err) {
        this._failActiveTurn(err);
        this.close();
      }
    });
  }

  _cleanupFiles() {
    if (this.rl) {
      try { this.rl.close(); } catch {}
      this.rl = null;
    }
    this.settingsPath = null;
    if (this.tmpDir) {
      const dir = this.tmpDir;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        this.tmpDir = null;
      } catch {}
    }
  }

  close() {
    if (this.closing) return;
    this.closing = true;
    this._failActiveTurn(new Error('Worker closed'));
    if (this.child) {
      const c = this.child;
      this.child = null;
      try { c.stdin.end(); } catch {}
      try { c.kill('SIGTERM'); } catch {}
    }
    this._cleanupFiles();
  }
}

class AgyTranslationService {
  constructor(options = {}) {
    this.stateDir = options.stateDir || getStateDir();
    this.agyPathOverride = options.agyPath || null;
    this.sandbox = options.sandbox !== false;
    this.autoCleanConversations = options.autoCleanConversations !== false;
    this.turnTimeoutMs = options.turnTimeoutMs || TURN_TIMEOUT_MS;
    this.maxConcurrency = Math.max(1, Number(options.maxConcurrency) || DEFAULT_MAX_CONCURRENCY);
    this.cache = new TranslationCache({ stateDir: this.stateDir, maxEntries: options.maxCacheEntries });
    this.usageTracker = new UsageTracker({ stateDir: this.stateDir });
    this.pendingCleanQueue = new PendingConversationCleanQueue(this.stateDir);
    this._flushingPendingCleans = false;
    this._pendingCleanAgain = false;
    this.inflight = new Map();
    this.activeWorkers = new Set();
    this.activeOps = 0;
    this.waiters = [];
    this.authVerified = false;
    this._authCheckPromise = null;
    this.authCheckTimeoutMs = options.authCheckTimeoutMs || 12000;
    this.checkAuthFn = typeof options.checkAuth === 'function' ? options.checkAuth : checkAgyAuthAsync;
    this.freeTranslator = options.freeTranslator || createFreeTranslator({ env: process.env, fetcher: options.freeFetcher });
    this.apiTranslator = options.apiTranslator || createApiTranslator({
      env: process.env,
      fetcher: options.apiFetcher,
      timeoutMs: this.turnTimeoutMs
    });
    this.activeApiControllers = new Set();
    this.disposed = false;
  }

  _withApiAbortController(parentSignal, fn) {
    const controller = new AbortController();
    let onParentAbort = null;
    if (parentSignal) {
      if (parentSignal.aborted) {
        controller.abort(parentSignal.reason);
      } else {
        onParentAbort = () => controller.abort(parentSignal.reason);
        parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    this.activeApiControllers.add(controller);
    return Promise.resolve()
      .then(() => fn(controller.signal))
      .finally(() => {
        this.activeApiControllers.delete(controller);
        if (parentSignal && onParentAbort) {
          try { parentSignal.removeEventListener('abort', onParentAbort); } catch {}
        }
      });
  }

  _resolveEngineAndModel(request = {}, currentSettings = DEFAULT_SETTINGS) {
    const reqModel = typeof request.model === 'string' ? request.model.trim() : '';
    const rawEngine = request.engine || (reqModel === FREE_ENGINE_MODEL_KEY
      ? ENGINE_FREE
      : (reqModel.startsWith(API_ENGINE_MODEL_PREFIX) ? ENGINE_API : currentSettings.engine));
    if (rawEngine === ENGINE_FREE || reqModel === FREE_ENGINE_MODEL_KEY) {
      return { engine: ENGINE_FREE, model: FREE_ENGINE_MODEL_KEY, apiConfig: null };
    }
    if (rawEngine === ENGINE_API || reqModel.startsWith(API_ENGINE_MODEL_PREFIX)) {
      const apiBaseUrl = typeof request.apiBaseUrl === 'string'
        ? request.apiBaseUrl.trim()
        : (currentSettings.apiBaseUrl || '');
      const apiKey = typeof request.apiKey === 'string'
        ? request.apiKey.trim()
        : (currentSettings.apiKey || '');
      const reqApiModel = reqModel.startsWith(API_ENGINE_MODEL_PREFIX)
        ? reqModel.slice(API_ENGINE_MODEL_PREFIX.length)
        : '';
      const apiModel = typeof request.apiModel === 'string' && request.apiModel.trim()
        ? request.apiModel.trim()
        : ((currentSettings.apiModel || '').trim() || (reqApiModel === 'unconfigured' ? '' : reqApiModel));
      const reasoningEffort = typeof request.apiReasoningEffort === 'string'
        ? request.apiReasoningEffort.trim().toLowerCase()
        : (currentSettings.apiReasoningEffort || '');
      return {
        engine: ENGINE_API,
        model: getApiEngineModelKey(apiModel),
        apiConfig: { baseUrl: apiBaseUrl, apiKey, model: apiModel, reasoningEffort }
      };
    }
    const model = reqModel || currentSettings.model || DEFAULT_MODEL;
    return { engine: ENGINE_AGY, model, apiConfig: null };
  }

  _validateApiConfig(apiConfig) {
    if (!apiConfig || !apiConfig.baseUrl) {
      return { ok: false, error: '请先配置自定义 API 地址 (Base URL)' };
    }
    if (!apiConfig.model) {
      return { ok: false, error: '请先配置自定义 API 模型名称' };
    }
    return { ok: true };
  }

  async _translateApiSingleChunk(apiConfig, targetLang, chunkText, onChunkDelta, signal) {
    const prompt = buildTranslationPrompt(chunkText, targetLang, { compact: false });
    const res = await this.apiTranslator.complete({
      baseUrl: apiConfig.baseUrl,
      apiKey: apiConfig.apiKey,
      model: apiConfig.model,
      reasoningEffort: apiConfig.reasoningEffort,
      prompt,
      stream: true,
      signal,
      onDelta: onChunkDelta
    });
    if (res?.usage) {
      this.usageTracker.record(res.usage);
    }
    return cleanModelTranslationOutput(res?.text || '', chunkText);
  }

  async _translateApiBatchChunk(apiConfig, targetLang, batchEntries, onBatchUpdate, signal) {
    if (batchEntries.length === 1) {
      const only = batchEntries[0];
      const translated = await this._translateApiSingleChunk(
        apiConfig,
        targetLang,
        only.text,
        partial => {
          if (typeof onBatchUpdate === 'function') {
            const cleaned = cleanModelTranslationOutput(partial, only.text);
            if (cleaned) {
              onBatchUpdate({ completed: {}, activeIndex: 0, activePartialText: cleaned });
            }
          }
        },
        signal
      );
      return [translated];
    }

    const sourceTexts = batchEntries.map(e => e.text);
    const prompt = buildBatchTranslationPrompt(sourceTexts, targetLang, { compact: false });
    const res = await this.apiTranslator.complete({
      baseUrl: apiConfig.baseUrl,
      apiKey: apiConfig.apiKey,
      model: apiConfig.model,
      reasoningEffort: apiConfig.reasoningEffort,
      prompt,
      stream: true,
      signal,
      onDelta: accumulated => {
        if (typeof onBatchUpdate === 'function') {
          const parsed = parseBatchTranslationStream(accumulated, sourceTexts.length, sourceTexts, false);
          onBatchUpdate(parsed);
        }
      }
    });
    if (res?.usage) {
      this.usageTracker.record(res.usage);
    }

    const finalParsed = parseBatchTranslationStream(res?.text || '', sourceTexts.length, sourceTexts, true);
    const outputs = new Array(sourceTexts.length);
    for (let idx = 0; idx < sourceTexts.length; idx++) {
      const cand = finalParsed.completed[idx];
      if (typeof cand === 'string' && cand.trim()) {
        outputs[idx] = cand.trim();
      } else {
        outputs[idx] = await this._translateApiSingleChunk(apiConfig, targetLang, sourceTexts[idx], null, signal);
      }
    }
    return outputs;
  }

  async listCustomApiModels(override = {}) {
    const currentSettings = getSettings({ stateDir: this.stateDir }).settings;
    const baseUrl = override.baseUrl !== undefined ? String(override.baseUrl || '').trim() : currentSettings.apiBaseUrl;
    const apiKey = override.apiKey !== undefined ? String(override.apiKey || '').trim() : currentSettings.apiKey;
    return this.apiTranslator.listModels({ baseUrl, apiKey });
  }

  async testCustomApiConnection(override = {}) {
    const currentSettings = getSettings({ stateDir: this.stateDir }).settings;
    const baseUrl = override.baseUrl !== undefined ? String(override.baseUrl || '').trim() : currentSettings.apiBaseUrl;
    const apiKey = override.apiKey !== undefined ? String(override.apiKey || '').trim() : currentSettings.apiKey;
    const model = override.model !== undefined ? String(override.model || '').trim() : currentSettings.apiModel;
    const reasoningEffort = override.reasoningEffort !== undefined
      ? String(override.reasoningEffort || '').trim().toLowerCase()
      : (currentSettings.apiReasoningEffort || '');
    return this.apiTranslator.testConnection({ baseUrl, apiKey, model, reasoningEffort });
  }

  async _ensureAgyAuthenticated(agyPath) {
    if (this.authVerified) return { ok: true };
    if (this._authCheckPromise) return this._authCheckPromise;
    const promise = (async () => {
      const check = await this.checkAuthFn(agyPath, { timeoutMs: this.authCheckTimeoutMs });
      if (check.ok) {
        this.authVerified = true;
        return { ok: true };
      }
      if (check.authRequired) {
        this.authVerified = false;
        return { ok: false, authRequired: true, error: check.error };
      }
      // Do not block translation on non-auth transient issues (e.g., mock scripts or offline timeouts)
      return { ok: true, warning: check.error };
    })();
    this._authCheckPromise = promise;
    try {
      return await promise;
    } finally {
      if (this._authCheckPromise === promise) {
        this._authCheckPromise = null;
      }
    }
  }

  _getActiveConversationIds() {
    const active = new Set();
    for (const w of this.activeWorkers) {
      if (w && w.conversationId) active.add(w.conversationId);
    }
    return active;
  }

  _flushPendingCleanups(agyPath) {
    if (!this.autoCleanConversations || !agyPath) return;
    if (this._flushingPendingCleans) {
      this._pendingCleanAgain = true;
      return;
    }
    this._flushingPendingCleans = true;
    void (async () => {
      try {
        do {
          this._pendingCleanAgain = false;
          const staleIds = this.pendingCleanQueue.list(this._getActiveConversationIds());
          for (const id of staleIds) {
            if (this.disposed) return;
            if (this._getActiveConversationIds().has(id)) continue;
            const res = await cleanupCliConversationAsync(agyPath, id);
            if (res && res.cleaned) {
              this.pendingCleanQueue.remove(id);
            }
          }
        } while (this._pendingCleanAgain && !this.disposed);
      } finally {
        this._flushingPendingCleans = false;
      }
    })();
  }

  async _acquireOpSlot() {
    while (this.activeOps >= this.maxConcurrency) {
      if (this.disposed) throw new Error('Service disposed');
      await new Promise((resolve, reject) => {
        this.waiters.push({ resolve, reject });
      });
    }
    if (this.disposed) throw new Error('Service disposed');
    this.activeOps++;
  }

  _releaseOpSlot() {
    this.activeOps = Math.max(0, this.activeOps - 1);
    const next = this.waiters.shift();
    if (next) next.resolve();
  }

  async _withOperationWorker(agyPath, model, fn) {
    await this._acquireOpSlot();
    const worker = new WarmAgyWorker({
      agyPath,
      model,
      sandbox: this.sandbox,
      turnTimeoutMs: this.turnTimeoutMs,
      onConversationId: this.autoCleanConversations ? cid => this.pendingCleanQueue.add(cid) : null,
      onUsage: usage => this.usageTracker.record(usage),
      onClosed: this.autoCleanConversations ? () => this._flushPendingCleanups(agyPath) : null
    });
    this.activeWorkers.add(worker);
    try {
      return await fn(worker);
    } finally {
      this.activeWorkers.delete(worker);
      try { worker.close(); } catch {}
      this._releaseOpSlot();
    }
  }

  async _runOneShot(agyPath, model, prompt) {
    const iso = prepareIsolatedWorkerDir('ag-tt-oneshot-');
    try {
      const args = [
        '--model', model,
        '--agent', iso.agentName,
        '--disable-slash-commands',
        '--settings', iso.settingsPath,
        ...(this.sandbox ? ['--sandbox'] : []),
        '--output-format', 'json',
        `-p=${prompt}`
      ];
      const res = await runCommandAsync(agyPath, args, {
        cwd: iso.tmpDir,
        timeoutMs: this.turnTimeoutMs
      });
      let parsed = null;
      try {
        parsed = JSON.parse(res.stdout);
      } catch {}
      const conversationId = extractConversationId(parsed);
      if (conversationId && this.autoCleanConversations) {
        this.pendingCleanQueue.add(conversationId);
      }
      if (parsed && parsed.usage && typeof parsed.usage === 'object') {
        this.usageTracker.record(parsed.usage);
      }
      if (!res.ok) {
        let msg = res.stderr.trim() || `agy exited with code ${res.code}`;
        if (parsed && parsed.error) msg = parsed.error;
        if (isAgyAuthErrorMessage(msg)) {
          this.authVerified = false;
          throw new Error(AGY_AUTH_REQUIRED_MSG);
        }
        throw new Error(msg);
      }
      if (!parsed) {
        throw new Error('Invalid JSON response from agy');
      }
      if (parsed.status !== 'SUCCESS') {
        const errMsg = parsed.error || `agy returned status=${parsed.status}`;
        if (isAgyAuthErrorMessage(errMsg)) {
          this.authVerified = false;
          throw new Error(AGY_AUTH_REQUIRED_MSG);
        }
        throw new Error(errMsg);
      }
      this.authVerified = true;
      return String(parsed.response || '');
    } finally {
      try { fs.rmSync(iso.tmpDir, { recursive: true, force: true }); } catch {}
      this._flushPendingCleanups(agyPath);
    }
  }

  async _runWorkerPromptWithFallback(agyPath, model, worker, { buildPrompt, onDelta, targetLang }) {
    if (worker && !worker.closing) {
      const useCompact = worker.turns > 0 && Boolean(targetLang) && worker.lastTargetLang === targetLang;
      const workerPrompt = buildPrompt({ compact: useCompact });
      try {
        const res = await worker.runTurn(workerPrompt, onDelta, { targetLang });
        this.authVerified = true;
        return res;
      } catch (err) {
        try { worker.close(); } catch {}
        this.authVerified = false;
        if (this.disposed || worker.aborted) throw err;
        if (isAgyAuthErrorMessage(err?.message)) {
          throw new Error(AGY_AUTH_REQUIRED_MSG);
        }
        const auth = await this._ensureAgyAuthenticated(agyPath);
        if (!auth.ok) {
          throw new Error(auth.error);
        }
        // One-shot fallback for models or environments where stream-json fails
      }
    }
    const fullPrompt = buildPrompt({ compact: false });
    const raw = await this._runOneShot(agyPath, model, fullPrompt);
    if (typeof onDelta === 'function') {
      try { onDelta(raw, raw); } catch {}
    }
    return raw;
  }

  async _translateSingleChunk(agyPath, model, targetLang, chunkText, onChunkDelta, worker) {
    const raw = await this._runWorkerPromptWithFallback(agyPath, model, worker, {
      targetLang,
      buildPrompt: opts => buildTranslationPrompt(chunkText, targetLang, opts),
      onDelta: onChunkDelta
    });
    return cleanModelTranslationOutput(raw, chunkText);
  }

  async _translateBatchChunk(agyPath, model, targetLang, batchEntries, onBatchUpdate, worker) {
    if (batchEntries.length === 1) {
      const only = batchEntries[0];
      const translated = await this._translateSingleChunk(
        agyPath,
        model,
        targetLang,
        only.text,
        partial => {
          if (typeof onBatchUpdate === 'function') {
            const cleaned = cleanModelTranslationOutput(partial, only.text);
            if (cleaned) {
              onBatchUpdate({ completed: {}, activeIndex: 0, activePartialText: cleaned });
            }
          }
        },
        worker
      );
      return [translated];
    }

    const sourceTexts = batchEntries.map(e => e.text);
    const raw = await this._runWorkerPromptWithFallback(agyPath, model, worker, {
      targetLang,
      buildPrompt: opts => buildBatchTranslationPrompt(sourceTexts, targetLang, opts),
      onDelta: accumulated => {
        if (typeof onBatchUpdate === 'function') {
          const parsed = parseBatchTranslationStream(accumulated, sourceTexts.length, sourceTexts, false);
          onBatchUpdate(parsed);
        }
      }
    });

    const finalParsed = parseBatchTranslationStream(raw, sourceTexts.length, sourceTexts, true);
    const outputs = new Array(sourceTexts.length);
    for (let idx = 0; idx < sourceTexts.length; idx++) {
      const cand = finalParsed.completed[idx];
      if (typeof cand === 'string' && cand.trim()) {
        outputs[idx] = cand.trim();
      } else {
        // Recover any missing item cleanly without dropping batch members
        outputs[idx] = await this._translateSingleChunk(agyPath, model, targetLang, sourceTexts[idx], null, worker);
      }
    }
    return outputs;
  }

  async _executeChunkedTranslation(agyPath, model, targetLang, text, cacheKey, canonicalKey, listeners, worker) {
    const chunks = splitLongText(text, CHUNK_MAX_CHARS);
    const translatedChunks = [];

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const prefix = translatedChunks.length ? translatedChunks.join('\n\n') + '\n\n' : '';
      const translated = await this._translateSingleChunk(
        agyPath,
        model,
        targetLang,
        chunk,
        partial => {
          const cleanedPartial = cleanModelTranslationOutput(partial, chunk);
          const fullPartial = prefix + cleanedPartial;
          for (const cb of listeners) {
            try { cb({ cacheKey, canonicalKey, text: fullPartial, chunkIndex: i, totalChunks: chunks.length }); } catch {}
          }
        },
        worker
      );
      translatedChunks.push(translated);
      const progressText = translatedChunks.join('\n\n');
      for (const cb of listeners) {
        try { cb({ cacheKey, canonicalKey, text: progressText, chunkIndex: i, totalChunks: chunks.length }); } catch {}
      }
    }

    const finalTranslation = translatedChunks.join('\n\n').trim();
    this.cache.set(cacheKey, {
      canonicalKey,
      translation: finalTranslation,
      targetLang,
      model
    });

    return {
      ok: true,
      cacheKey,
      canonicalKey,
      translation: finalTranslation,
      model,
      targetLang,
      cached: false,
      usageStats: this.usageTracker.stats()
    };
  }

  getUsageStats() {
    return this.usageTracker.stats();
  }

  resetUsageStats() {
    return this.usageTracker.reset();
  }

  checkCache(request = {}) {
    const currentSettings = getSettings({ stateDir: this.stateDir }).settings;
    const targetLang = String(request.targetLang || getEffectiveTargetLang(currentSettings)).trim() || '简体中文';
    const { model } = this._resolveEngineAndModel(request, currentSettings);
    return this.cache.checkBatch(request.items || [], targetLang, model);
  }

  async translate(request = {}) {
    if (this.disposed) {
      return { ok: false, error: 'Translation service has been disposed' };
    }

    const currentSettings = getSettings({ stateDir: this.stateDir }).settings;
    const text = normalizeThinkingText(request.text || '');
    if (!text) {
      return { ok: false, error: '待翻译文本为空' };
    }

    const targetLang = String(request.targetLang || getEffectiveTargetLang(currentSettings)).trim() || '简体中文';
    const { engine, model, apiConfig } = this._resolveEngineAndModel(request, currentSettings);
    const force = request.force === true;
    const onProgress = typeof request.onProgress === 'function' ? request.onProgress : null;
    const cacheKey = computeCacheKey(text, targetLang, model);
    const canonicalKey = computeCanonicalCacheKey(text, targetLang, model);

    if (!force) {
      const cached = this.cache.lookup(text, targetLang, model);
      if (cached) {
        return {
          ok: true,
          cacheKey,
          canonicalKey,
          translation: cached.translation,
          model,
          targetLang,
          cached: true,
          usageStats: this.usageTracker.stats()
        };
      }

      if (this.inflight.has(canonicalKey)) {
        const existing = this.inflight.get(canonicalKey);
        if (onProgress) existing.listeners.add(onProgress);
        return existing.promise;
      }
    }

    const inflightKey = force ? `force:${cacheKey}:${Date.now()}:${Math.random()}` : canonicalKey;
    const listeners = new Set();
    if (onProgress) listeners.add(onProgress);

    if (engine === ENGINE_FREE) {
      const promise = (async () => {
        const res = await this.freeTranslator.translate({
          text,
          targetLang,
          signal: request.signal,
          onDelta: (_delta, fullText) => {
            for (const cb of listeners) {
              try {
                cb({ cacheKey, canonicalKey, text: fullText, chunkIndex: 0, totalChunks: 1 });
              } catch {}
            }
          }
        });
        const finalText = String(res?.text || '').trim();
        if (!finalText) {
          return { ok: false, cacheKey, canonicalKey, error: 'Google 翻译未返回有效译文' };
        }
        if (res.tokensIntact !== false && !res.skipped) {
          this.cache.set(cacheKey, { canonicalKey, translation: finalText, targetLang, model });
        }
        return {
          ok: true,
          cacheKey,
          canonicalKey,
          translation: finalText,
          model,
          engine: ENGINE_FREE,
          transport: res.transport || 'google-html',
          targetLang,
          cached: false,
          usageStats: this.usageTracker.stats()
        };
      })().catch(err => ({
        ok: false,
        cacheKey,
        canonicalKey,
        error: err?.message || String(err)
      })).finally(() => {
        this.inflight.delete(inflightKey);
      });

      this.inflight.set(inflightKey, { promise, listeners });
      return promise;
    }

    if (engine === ENGINE_API) {
      const valid = this._validateApiConfig(apiConfig);
      if (!valid.ok) {
        return { ok: false, cacheKey, canonicalKey, error: valid.error };
      }

      const promise = this._withApiAbortController(request.signal, async apiSignal => {
        const chunks = splitLongText(text, CHUNK_MAX_CHARS);
        const translatedChunks = [];
        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i];
          const prefix = translatedChunks.length ? translatedChunks.join('\n\n') + '\n\n' : '';
          const translated = await this._translateApiSingleChunk(
            apiConfig,
            targetLang,
            chunk,
            partial => {
              const cleanedPartial = cleanModelTranslationOutput(partial, chunk);
              const fullPartial = prefix + cleanedPartial;
              for (const cb of listeners) {
                try { cb({ cacheKey, canonicalKey, text: fullPartial, chunkIndex: i, totalChunks: chunks.length }); } catch {}
              }
            },
            apiSignal
          );
          translatedChunks.push(translated);
          const progressText = translatedChunks.join('\n\n');
          for (const cb of listeners) {
            try { cb({ cacheKey, canonicalKey, text: progressText, chunkIndex: i, totalChunks: chunks.length }); } catch {}
          }
        }
        const finalTranslation = translatedChunks.join('\n\n').trim();
        if (!finalTranslation) {
          return { ok: false, cacheKey, canonicalKey, error: '自定义 API 未返回有效译文' };
        }
        this.cache.set(cacheKey, {
          canonicalKey,
          translation: finalTranslation,
          targetLang,
          model
        });
        return {
          ok: true,
          cacheKey,
          canonicalKey,
          translation: finalTranslation,
          model,
          engine: ENGINE_API,
          targetLang,
          cached: false,
          usageStats: this.usageTracker.stats()
        };
      }).catch(err => ({
        ok: false,
        cacheKey,
        canonicalKey,
        error: err?.message || String(err)
      })).finally(() => {
        this.inflight.delete(inflightKey);
      });

      this.inflight.set(inflightKey, { promise, listeners });
      return promise;
    }

    const agy = resolveAgyExecutable(this.agyPathOverride);
    if (!agy.ok) {
      return { ok: false, cacheKey, canonicalKey, error: agy.error };
    }

    const promise = (async () => {
      const auth = await this._ensureAgyAuthenticated(agy.agyPath);
      if (!auth.ok) {
        return { ok: false, cacheKey, canonicalKey, error: auth.error };
      }
      return this._withOperationWorker(agy.agyPath, model, worker =>
        this._executeChunkedTranslation(
          agy.agyPath,
          model,
          targetLang,
          text,
          cacheKey,
          canonicalKey,
          listeners,
          worker
        )
      );
    })().catch(err => ({
      ok: false,
      cacheKey,
      canonicalKey,
      error: err?.message || String(err)
    })).finally(() => {
      this.inflight.delete(inflightKey);
    });

    this.inflight.set(inflightKey, { promise, listeners });
    return promise;
  }

  async translateBatch(request = {}) {
    if (this.disposed) {
      return { ok: false, error: 'Translation service has been disposed', results: {} };
    }

    const rawItems = Array.isArray(request.items) ? request.items : [];
    const currentSettings = getSettings({ stateDir: this.stateDir }).settings;
    const targetLang = String(request.targetLang || getEffectiveTargetLang(currentSettings)).trim() || '简体中文';
    const { engine, model, apiConfig } = this._resolveEngineAndModel(request, currentSettings);
    const force = request.force === true;
    const onItemProgress = typeof request.onItemProgress === 'function' ? request.onItemProgress : null;
    const emitItem = payload => {
      if (!onItemProgress) return;
      try { onItemProgress(payload); } catch {}
    };

    const results = {};
    const inflightWaiters = [];
    const groupsByKey = new Map();

    for (const item of rawItems) {
      const id = item && typeof item.id === 'string' ? item.id : '';
      const norm = normalizeThinkingText(item?.text || '');
      if (!id || !norm) continue;

      const cacheKey = computeCacheKey(norm, targetLang, model);
      const canonicalKey = computeCanonicalCacheKey(norm, targetLang, model);

      if (!force) {
        const cached = this.cache.lookup(norm, targetLang, model);
        if (cached) {
          results[id] = {
            ok: true,
            cacheKey,
            canonicalKey,
            translation: cached.translation,
            model,
            targetLang,
            cached: true
          };
          emitItem({ id, text: cached.translation, done: true, cached: true });
          continue;
        }
      }

      let group = groupsByKey.get(canonicalKey);
      if (!group && !force && this.inflight.has(canonicalKey)) {
        const existing = this.inflight.get(canonicalKey);
        const relayIds = [id];
        const listener = prog => {
          if (prog && typeof prog.text === 'string') {
            for (const rid of relayIds) {
              emitItem({ id: rid, text: prog.text, done: false, cached: false });
            }
          }
        };
        existing.listeners.add(listener);
        inflightWaiters.push(
          existing.promise.then(res => {
            existing.listeners.delete(listener);
            for (const rid of relayIds) {
              results[rid] = res;
              if (res?.ok && typeof res.translation === 'string') {
                emitItem({ id: rid, text: res.translation, done: true, cached: Boolean(res.cached) });
              }
            }
          })
        );
        // Track relayIds in case duplicate items appear later in the same request
        groupsByKey.set(`relay:${canonicalKey}`, { relayIds });
        continue;
      }

      const existingRelay = groupsByKey.get(`relay:${canonicalKey}`);
      if (!group && existingRelay) {
        existingRelay.relayIds.push(id);
        continue;
      }

      if (!group) {
        group = {
          text: norm,
          cacheKey,
          canonicalKey,
          ids: [id],
          inflightKey: force ? `force:${cacheKey}:${Date.now()}:${Math.random()}` : canonicalKey,
          listeners: new Set(),
          resolveDeferred: null,
          settled: false
        };
        const listeners = group.listeners;
        const p = new Promise(resolve => {
          group.resolveDeferred = val => {
            if (!group.settled) {
              group.settled = true;
              resolve(val);
            }
          };
        });
        this.inflight.set(group.inflightKey, { promise: p, listeners });
        groupsByKey.set(canonicalKey, group);
      } else {
        group.ids.push(id);
      }
    }

    const workEntries = Array.from(groupsByKey.entries())
      .filter(([k]) => !k.startsWith('relay:'))
      .map(([, v]) => v);

    if (workEntries.length === 0) {
      if (inflightWaiters.length > 0) await Promise.all(inflightWaiters);
      return { ok: true, results, model, engine, targetLang, cacheStats: this.cache.stats(), usageStats: this.usageTracker.stats() };
    }

    const finalizeEntrySuccess = (entry, finalText, deferSave = false, skipCache = false) => {
      if (entry.settled) return;
      if (!skipCache) {
        this.cache.set(
          entry.cacheKey,
          { canonicalKey: entry.canonicalKey, translation: finalText, targetLang, model },
          { deferSave }
        );
      }
      const resObj = {
        ok: true,
        cacheKey: entry.cacheKey,
        canonicalKey: entry.canonicalKey,
        translation: finalText,
        model,
        engine,
        targetLang,
        cached: false
      };
      this.inflight.delete(entry.inflightKey);
      entry.resolveDeferred(resObj);
      for (const id of entry.ids) {
        results[id] = resObj;
        emitItem({ id, text: finalText, done: true, cached: false });
      }
    };

    const finalizeEntryError = (entry, errMsg) => {
      if (entry.settled) return;
      const failRes = {
        ok: false,
        cacheKey: entry.cacheKey,
        canonicalKey: entry.canonicalKey,
        error: errMsg
      };
      this.inflight.delete(entry.inflightKey);
      entry.resolveDeferred(failRes);
      for (const id of entry.ids) {
        results[id] = failRes;
        emitItem({ id, error: errMsg, done: true, ok: false });
      }
    };

    if (engine === ENGINE_FREE) {
      try {
        const batchRes = await this.freeTranslator.translateBatch({
          texts: workEntries.map(e => e.text),
          targetLang,
          signal: request.signal,
          onItemComplete: (idx, itemRes) => {
            const entry = workEntries[idx];
            if (!entry || entry.settled) return;
            const finalText = String(itemRes?.text || '').trim();
            if (finalText) {
              for (const cb of entry.listeners) {
                try { cb({ cacheKey: entry.cacheKey, canonicalKey: entry.canonicalKey, text: finalText, chunkIndex: 0, totalChunks: 1 }); } catch {}
              }
              finalizeEntrySuccess(entry, finalText, true, itemRes?.tokensIntact === false || itemRes?.skipped === true);
            } else {
              finalizeEntryError(entry, 'Google 翻译未返回有效译文');
            }
          }
        });
        for (let i = 0; i < workEntries.length; i++) {
          const entry = workEntries[i];
          if (entry.settled) continue;
          const itemRes = batchRes?.results?.[i];
          const finalText = String(itemRes?.text || '').trim();
          if (finalText) {
            finalizeEntrySuccess(entry, finalText, true, itemRes?.tokensIntact === false || itemRes?.skipped === true);
          } else {
            finalizeEntryError(entry, 'Google 翻译未返回有效译文');
          }
        }
        this.cache.flush();
      } catch (err) {
        const msg = err?.message || String(err);
        for (const entry of workEntries) {
          finalizeEntryError(entry, msg);
        }
      }
      if (inflightWaiters.length > 0) await Promise.all(inflightWaiters);
      const anyOk = Object.values(results).some(r => r && r.ok);
      const firstErr = Object.values(results).find(r => r && !r.ok)?.error;
      return {
        ok: anyOk,
        error: anyOk ? undefined : firstErr,
        results,
        model,
        engine,
        targetLang,
        cacheStats: this.cache.stats(),
        usageStats: this.usageTracker.stats()
      };
    }

    if (engine === ENGINE_API) {
      const valid = this._validateApiConfig(apiConfig);
      if (!valid.ok) {
        for (const entry of workEntries) {
          finalizeEntryError(entry, valid.error);
        }
        if (inflightWaiters.length > 0) await Promise.all(inflightWaiters);
        return {
          ok: false,
          error: valid.error,
          results,
          model,
          engine,
          targetLang,
          cacheStats: this.cache.stats(),
          usageStats: this.usageTracker.stats()
        };
      }

      const effectiveTranslationMode =
        (request.translationMode || currentSettings.translationMode) === 'viewport_priority'
          ? 'viewport_priority'
          : 'sequential_batch';
      const batchMaxItems =
        effectiveTranslationMode === 'sequential_batch' ? SEQUENTIAL_MAX_BATCH_ITEMS : MAX_BATCH_ITEMS;
      const batchMaxChars =
        effectiveTranslationMode === 'sequential_batch' ? SEQUENTIAL_MAX_BATCH_CHARS : MAX_BATCH_CHARS;

      const normalEntries = [];
      const oversizeEntries = [];
      for (const entry of workEntries) {
        if (entry.text.length > CHUNK_MAX_CHARS) oversizeEntries.push(entry);
        else normalEntries.push(entry);
      }

      const subBatches = [];
      let curBatch = [];
      let curChars = 0;
      for (const entry of normalEntries) {
        if (
          curBatch.length >= batchMaxItems ||
          (curBatch.length > 0 && curChars + entry.text.length > batchMaxChars)
        ) {
          subBatches.push(curBatch);
          curBatch = [];
          curChars = 0;
        }
        curBatch.push(entry);
        curChars += entry.text.length;
      }
      if (curBatch.length > 0) subBatches.push(curBatch);

      const runApiOp = this._withApiAbortController(request.signal, async apiSignal => {
        for (const batch of subBatches) {
          const emittedDoneIdx = new Set();
          try {
            const translations = await this._translateApiBatchChunk(
              apiConfig,
              targetLang,
              batch,
              parsed => {
                if (!parsed) return;
                for (const [idxStr, doneText] of Object.entries(parsed.completed || {})) {
                  const idx = Number(idxStr);
                  const entry = batch[idx];
                  if (!entry || emittedDoneIdx.has(idx) || typeof doneText !== 'string' || !doneText.trim()) continue;
                  emittedDoneIdx.add(idx);
                  for (const cb of entry.listeners) {
                    try { cb({ cacheKey: entry.cacheKey, canonicalKey: entry.canonicalKey, text: doneText, chunkIndex: 0, totalChunks: 1 }); } catch {}
                  }
                  finalizeEntrySuccess(entry, doneText.trim(), true);
                }
                if (Number.isInteger(parsed.activeIndex) && parsed.activeIndex >= 0 && typeof parsed.activePartialText === 'string' && parsed.activePartialText) {
                  const entry = batch[parsed.activeIndex];
                  if (entry && !emittedDoneIdx.has(parsed.activeIndex)) {
                    for (const cb of entry.listeners) {
                      try { cb({ cacheKey: entry.cacheKey, canonicalKey: entry.canonicalKey, text: parsed.activePartialText, chunkIndex: 0, totalChunks: 1 }); } catch {}
                    }
                    for (const id of entry.ids) {
                      emitItem({ id, text: parsed.activePartialText, done: false, cached: false });
                    }
                  }
                }
              },
              apiSignal
            );
            for (let idx = 0; idx < batch.length; idx++) {
              const entry = batch[idx];
              if (entry && !entry.settled) {
                const finalText = String(translations[idx] || '').trim();
                if (finalText) finalizeEntrySuccess(entry, finalText, true);
                else finalizeEntryError(entry, '自定义 API 未返回有效译文');
              }
            }
          } catch (err) {
            const msg = err?.message || String(err);
            for (const entry of batch) {
              finalizeEntryError(entry, msg);
            }
          }
        }

        for (const entry of oversizeEntries) {
          const chunks = splitLongText(entry.text, CHUNK_MAX_CHARS);
          const translatedChunks = [];
          try {
            for (let i = 0; i < chunks.length; i++) {
              const chunk = chunks[i];
              const prefix = translatedChunks.length ? translatedChunks.join('\n\n') + '\n\n' : '';
              const translated = await this._translateApiSingleChunk(
                apiConfig,
                targetLang,
                chunk,
                partial => {
                  const fullPartial = prefix + cleanModelTranslationOutput(partial, chunk);
                  for (const cb of entry.listeners) {
                    try { cb({ cacheKey: entry.cacheKey, canonicalKey: entry.canonicalKey, text: fullPartial, chunkIndex: i, totalChunks: chunks.length }); } catch {}
                  }
                  for (const id of entry.ids) {
                    emitItem({ id, text: fullPartial, done: false, cached: false });
                  }
                },
                apiSignal
              );
              translatedChunks.push(translated);
            }
            const finalText = translatedChunks.join('\n\n').trim();
            if (finalText) finalizeEntrySuccess(entry, finalText, true);
            else finalizeEntryError(entry, '自定义 API 未返回有效译文');
          } catch (err) {
            finalizeEntryError(entry, err?.message || String(err));
          }
        }
      }).catch(err => {
        const msg = err?.message || String(err);
        for (const entry of workEntries) {
          finalizeEntryError(entry, msg);
        }
      });

      await Promise.all([runApiOp, ...inflightWaiters]);
      this.cache.flush();
      const anyOk = Object.values(results).some(r => r && r.ok);
      const firstErr = Object.values(results).find(r => r && !r.ok)?.error;
      return {
        ok: anyOk,
        error: anyOk ? undefined : firstErr,
        results,
        model,
        engine,
        targetLang,
        cacheStats: this.cache.stats(),
        usageStats: this.usageTracker.stats()
      };
    }

    const agy = resolveAgyExecutable(this.agyPathOverride);
    if (!agy.ok) {
      for (const entry of workEntries) {
        const failRes = { ok: false, cacheKey: entry.cacheKey, canonicalKey: entry.canonicalKey, error: agy.error };
        this.inflight.delete(entry.inflightKey);
        entry.resolveDeferred(failRes);
        for (const id of entry.ids) results[id] = failRes;
      }
      if (inflightWaiters.length > 0) await Promise.all(inflightWaiters);
      return { ok: false, error: agy.error, results, model, engine, targetLang, cacheStats: this.cache.stats(), usageStats: this.usageTracker.stats() };
    }

    const auth = await this._ensureAgyAuthenticated(agy.agyPath);
    if (!auth.ok) {
      for (const entry of workEntries) {
        finalizeEntryError(entry, auth.error);
      }
      if (inflightWaiters.length > 0) await Promise.all(inflightWaiters);
      return { ok: false, error: auth.error, results, model, engine, targetLang, cacheStats: this.cache.stats(), usageStats: this.usageTracker.stats() };
    }

    const effectiveTranslationMode =
      (request.translationMode || currentSettings.translationMode) === 'viewport_priority'
        ? 'viewport_priority'
        : 'sequential_batch';
    const batchMaxItems =
      effectiveTranslationMode === 'sequential_batch' ? SEQUENTIAL_MAX_BATCH_ITEMS : MAX_BATCH_ITEMS;
    const batchMaxChars =
      effectiveTranslationMode === 'sequential_batch' ? SEQUENTIAL_MAX_BATCH_CHARS : MAX_BATCH_CHARS;

    const normalEntries = [];
    const oversizeEntries = [];
    for (const entry of workEntries) {
      if (entry.text.length > CHUNK_MAX_CHARS) oversizeEntries.push(entry);
      else normalEntries.push(entry);
    }

    const subBatches = [];
    let curBatch = [];
    let curChars = 0;
    for (const entry of normalEntries) {
      if (
        curBatch.length >= batchMaxItems ||
        (curBatch.length > 0 && curChars + entry.text.length > batchMaxChars)
      ) {
        subBatches.push(curBatch);
        curBatch = [];
        curChars = 0;
      }
      curBatch.push(entry);
      curChars += entry.text.length;
    }
    if (curBatch.length > 0) subBatches.push(curBatch);

    const runOperation = this._withOperationWorker(agy.agyPath, model, async worker => {
      for (const batch of subBatches) {
        const emittedDoneIdx = new Set();
        try {
          const translations = await this._translateBatchChunk(
            agy.agyPath,
            model,
            targetLang,
            batch,
            parsed => {
              if (!parsed) return;
              for (const [idxStr, doneText] of Object.entries(parsed.completed || {})) {
                const idx = Number(idxStr);
                const entry = batch[idx];
                if (!entry || emittedDoneIdx.has(idx) || typeof doneText !== 'string' || !doneText.trim()) continue;
                emittedDoneIdx.add(idx);
                for (const cb of entry.listeners) {
                  try { cb({ cacheKey: entry.cacheKey, canonicalKey: entry.canonicalKey, text: doneText, chunkIndex: 0, totalChunks: 1 }); } catch {}
                }
                finalizeEntrySuccess(entry, doneText.trim(), true);
              }
              if (Number.isInteger(parsed.activeIndex) && parsed.activeIndex >= 0 && typeof parsed.activePartialText === 'string' && parsed.activePartialText) {
                const entry = batch[parsed.activeIndex];
                if (entry && !emittedDoneIdx.has(parsed.activeIndex)) {
                  for (const cb of entry.listeners) {
                    try { cb({ cacheKey: entry.cacheKey, canonicalKey: entry.canonicalKey, text: parsed.activePartialText, chunkIndex: 0, totalChunks: 1 }); } catch {}
                  }
                  for (const id of entry.ids) {
                    emitItem({ id, text: parsed.activePartialText, done: false, cached: false });
                  }
                }
              }
            },
            worker
          );

          for (let idx = 0; idx < batch.length; idx++) {
            const entry = batch[idx];
            if (entry && !entry.settled) {
              finalizeEntrySuccess(entry, String(translations[idx] || '').trim(), true);
            }
          }
        } catch (err) {
          const msg = err?.message || String(err);
          for (const entry of batch) {
            finalizeEntryError(entry, msg);
          }
        }
      }

      for (const entry of oversizeEntries) {
        const relaySet = new Set(entry.listeners);
        relaySet.add(prog => {
          if (prog && typeof prog.text === 'string') {
            for (const id of entry.ids) {
              emitItem({ id, text: prog.text, done: false, cached: false });
            }
          }
        });
        try {
          const res = await this._executeChunkedTranslation(
            agy.agyPath,
            model,
            targetLang,
            entry.text,
            entry.cacheKey,
            entry.canonicalKey,
            relaySet,
            worker
          );
          this.inflight.delete(entry.inflightKey);
          entry.resolveDeferred(res);
          for (const id of entry.ids) {
            results[id] = res;
            emitItem({ id, text: res.translation, done: true, cached: false });
          }
        } catch (err) {
          finalizeEntryError(entry, err?.message || String(err));
        }
      }
    }).catch(err => {
      const msg = err?.message || String(err);
      for (const entry of workEntries) {
        finalizeEntryError(entry, msg);
      }
    });

    await Promise.all([runOperation, ...inflightWaiters]);
    this.cache.flush();

    return {
      ok: true,
      results,
      model,
      engine,
      targetLang,
      cacheStats: this.cache.stats(),
      usageStats: this.usageTracker.stats()
    };
  }

  closeWorkers() {
    while (this.waiters.length) {
      const w = this.waiters.shift();
      try { w.reject(new Error('Translation paused')); } catch {}
    }
    for (const worker of Array.from(this.activeWorkers)) {
      worker.aborted = true;
      try { worker.close(); } catch {}
    }
    this.activeWorkers.clear();
    for (const ctrl of Array.from(this.activeApiControllers)) {
      try { ctrl.abort(new Error('Translation paused')); } catch {}
    }
    this.activeApiControllers.clear();
  }

  dispose() {
    this.disposed = true;
    while (this.waiters.length) {
      const w = this.waiters.shift();
      try { w.reject(new Error('Service disposed')); } catch {}
    }
    for (const worker of Array.from(this.activeWorkers)) {
      worker.aborted = true;
      try { worker.close(); } catch {}
    }
    this.activeWorkers.clear();
    for (const ctrl of Array.from(this.activeApiControllers)) {
      try { ctrl.abort(new Error('Service disposed')); } catch {}
    }
    this.activeApiControllers.clear();
  }
}

module.exports = {
  collectGlobalCustomizationExcludes,
  prepareIsolatedWorkerDir,
  buildAugmentedPath,
  buildSilentSpawnOptions,
  AGY_AUTH_REQUIRED_MSG,
  isAgyAuthErrorMessage,
  checkAgyAuthAsync,
  extractConversationId,
  cleanupCliConversationAsync,
  PendingConversationCleanQueue,
  resolveAgyExecutable,
  getSettings,
  saveSettings,
  TranslationCache,
  normalizeUsageDelta,
  UsageTracker,
  splitLongText,
  listAvailableModels,
  AgyTranslationService
};
