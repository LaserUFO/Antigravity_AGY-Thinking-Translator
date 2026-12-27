import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  buildCleanupExpression,
  buildInjectionBundle,
  checkPluginActiveOnDisk,
  CdpRuntimeManager,
  isValidRendererPage,
} from '../lib/cdp-injector.mjs';
import { createLiveBridgeServer } from '../lib/live-bridge.mjs';
import { createPanelServer } from '../lib/panel-server.mjs';
import { SidecarOwner } from '../lib/sidecar-owner.mjs';

const require = createRequire(import.meta.url);
const PROJECT_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

const ALLOWED_PLUGIN_FIELDS = new Set([
  '$schema',
  'name',
  'displayName',
  'description',
  'version',
  'logo',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'skills',
  'extensions',
  'suggestedPrompts',
  'disabled',
]);

test('plugin.json, package.json, tt-core PLUGIN_VERSION, and sidecar.json stay in sync', () => {
  const { PLUGIN_VERSION } = require('../lib/tt-core.js');
  const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(PROJECT_ROOT, 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'agy-thinking-translator');
  assert.equal(pkg.name, 'agy-thinking-translator');
  assert.equal(manifest.version, '1.0.3');
  assert.equal(pkg.version, manifest.version);
  assert.equal(PLUGIN_VERSION, manifest.version);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  for (const key of Object.keys(manifest)) {
    assert.ok(ALLOWED_PLUGIN_FIELDS.has(key), `Unexpected plugin.json key: ${key}`);
  }
  assert.ok(existsSync(join(PROJECT_ROOT, manifest.logo)), 'logo path must exist');

  const sidecar = JSON.parse(readFileSync(join(PROJECT_ROOT, 'sidecars', 'translator', 'sidecar.json'), 'utf8'));
  assert.equal(sidecar.command, 'node');
  assert.deepEqual(sidecar.args, ['main.mjs']);
  assert.equal(sidecar.has_web_ui, true);
  assert.equal(sidecar.ui_config?.views?.[0]?.entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
});

test('runtime directories contain zero host-archive patch references', () => {
  const forbidden = `${'app'}.${'asar'}`;
  const dirs = ['lib', 'sidecars'];
  for (const dir of dirs) {
    const stack = [join(PROJECT_ROOT, dir)];
    while (stack.length) {
      const cur = stack.pop();
      for (const entry of readdirSync(cur, { withFileTypes: true })) {
        const full = join(cur, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile() && /\.(js|mjs|cjs|html|json)$/i.test(entry.name)) {
          const text = readFileSync(full, 'utf8');
          assert.equal(text.includes(forbidden), false, `Forbidden reference in ${full}`);
        }
      }
    }
  }
});

test('tt-env.js respects AG_TT_STATE_DIR and ANTIGRAVITY_EXECUTABLE_DATA_DIR precedence', () => {
  const ttEnv = require('../lib/tt-env.js');
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-tt-env-'));
  const dirA = join(tempRoot, 'state-a');
  const dirB = join(tempRoot, 'state-b');
  const prevA = process.env.AG_TT_STATE_DIR;
  const prevB = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;

  try {
    process.env.AG_TT_STATE_DIR = dirA;
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = dirB;
    assert.equal(ttEnv.getStateDir(), resolve(dirA));
    assert.ok(existsSync(dirA));

    delete process.env.AG_TT_STATE_DIR;
    assert.equal(ttEnv.getStateDir(), resolve(dirB));
    assert.ok(existsSync(dirB));
  } finally {
    if (prevA === undefined) delete process.env.AG_TT_STATE_DIR;
    else process.env.AG_TT_STATE_DIR = prevA;
    if (prevB === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevB;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('tt-backend.js resolveAgyExecutable finds agy in LOCALAPPDATA/agy/bin on win32', () => {
  if (process.platform !== 'win32') return;
  const { resolveAgyExecutable } = require('../lib/tt-backend.js');
  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-tt-agy-'));
  const fakeBin = join(tempRoot, 'agy', 'bin');
  mkdirSync(fakeBin, { recursive: true });
  const fakeExe = join(fakeBin, 'agy.exe');
  writeFileSync(fakeExe, 'stub', 'utf8');

  const prevLocal = process.env.LOCALAPPDATA;
  const prevOverride = process.env.AG_TT_AGY_PATH;
  try {
    delete process.env.AG_TT_AGY_PATH;
    process.env.LOCALAPPDATA = tempRoot;
    const found = resolveAgyExecutable();
    assert.equal(found.ok, true);
    assert.equal(found.agyPath, fakeExe);
  } finally {
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
    if (prevOverride !== undefined) process.env.AG_TT_AGY_PATH = prevOverride;
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('live-bridge.mjs validates Origin, CORS preflight, token auth, and settings/cache routes', async () => {
  const tempState = mkdtempSync(join(tmpdir(), 'ag-tt-bridge-'));
  const bridge = await createLiveBridgeServer({
    stateDir: tempState,
    token: 'secret-token-123',
    initialOrigins: ['https://127.0.0.1:50006'],
  });

  try {
    const base = `http://127.0.0.1:${bridge.port}`;

    // Disallowed origin -> 403
    const badOrigin = await fetch(`${base}/status`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'X-AG-TT-Token': 'secret-token-123' },
      body: '{}',
    });
    assert.equal(badOrigin.status, 403);

    // Bad token -> 403
    const badToken = await fetch(`${base}/status`, {
      method: 'POST',
      headers: { Origin: 'https://127.0.0.1:50006', 'X-AG-TT-Token': 'wrong' },
      body: '{}',
    });
    assert.equal(badToken.status, 403);

    // Preflight OPTIONS -> 204
    const preflight = await fetch(`${base}/status`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://127.0.0.1:50006' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), 'https://127.0.0.1:50006');

    // Status -> 200
    const statusRes = await fetch(`${base}/status`, {
      method: 'POST',
      headers: {
        Origin: 'https://127.0.0.1:50006',
        'X-AG-TT-Token': 'secret-token-123',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.ok, true);

    // Save & get settings
    const saveRes = await fetch(`${base}/save-settings`, {
      method: 'POST',
      headers: {
        Origin: 'https://127.0.0.1:50006',
        'X-AG-TT-Token': 'secret-token-123',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ displayMode: 'translation_only', colorTheme: 'mist_blue' }),
    });
    assert.equal(saveRes.status, 200);
    const saveJson = await saveRes.json();
    assert.equal(saveJson.settings.displayMode, 'translation_only');
    assert.equal(saveJson.settings.colorTheme, 'mist_blue');

    const clearRes = await fetch(`${base}/clear-cache`, {
      method: 'POST',
      headers: {
        Origin: 'https://127.0.0.1:50006',
        'X-AG-TT-Token': 'secret-token-123',
      },
      body: '{}',
    });
    assert.equal(clearRes.status, 200);
  } finally {
    await bridge.close();
    rmSync(tempState, { recursive: true, force: true });
  }
});

test('panel-server.mjs serves healthz, preload, boot-injected HTML, and protects /api/*', async () => {
  const tempState = mkdtempSync(join(tmpdir(), 'ag-tt-panel-'));
  const bridge = await createLiveBridgeServer({ stateDir: tempState });
  const cdpManager = new CdpRuntimeManager({
    bridge,
    pluginRoot: PROJECT_ROOT,
    discover: async () => ({ port: null, pages: [] }),
  });
  const panel = await createPanelServer({
    stateDir: tempState,
    bridge,
    cdpManager,
    sideToken: 'panel-secret',
  });

  try {
    const healthRes = await fetch(`${panel.origin}/healthz`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);

    const preloadRes = await fetch(`${panel.origin}/preload.js`);
    assert.equal(preloadRes.status, 200);
    const preloadText = await preloadRes.text();
    assert.ok(preloadText.includes('window.sidecar'));

    const htmlRes = await fetch(`${panel.origin}/`);
    assert.equal(htmlRes.status, 200);
    const htmlText = await htmlRes.text();
    assert.ok(htmlText.includes('window.__SIDECAR_BOOT__'));

    const noAuth = await fetch(`${panel.origin}/api/state`);
    assert.equal(noAuth.status, 403);

    const okAuth = await fetch(`${panel.origin}/api/state`, {
      headers: { 'X-Sidecar-Token': 'panel-secret' },
    });
    assert.equal(okAuth.status, 200);
    const stateJson = await okAuth.json();
    assert.equal(stateJson.ok, true);
    assert.equal(stateJson.bridgePort, bridge.port);
    const findLang = (id) => (stateJson.freeLanguages || []).find((x) => x.id === id);
    assert.ok(findLang('yue')?.aliases?.includes('广东话'));
    assert.ok(findLang('en')?.aliases?.includes('英文'));
    assert.ok(findLang('ja')?.aliases?.includes('jp'));
    assert.ok(findLang('ko')?.aliases?.includes('kr'));
  } finally {
    await panel.close();
    await bridge.close();
    rmSync(tempState, { recursive: true, force: true });
  }
});

test('cdp-injector.mjs builds valid JS bundle, accepts http/https loopback targets, and respects config.json disabled/missing plugin.json', () => {
  assert.equal(isValidRendererPage({ type: 'page', url: 'http://127.0.0.1:58202/c/abc', webSocketDebuggerUrl: 'ws://127.0.0.1:61310/devtools/page/1' }), true);
  assert.equal(isValidRendererPage({ type: 'page', url: 'https://127.0.0.1:50006/c/abc', webSocketDebuggerUrl: 'ws://127.0.0.1:61310/devtools/page/1' }), true);
  assert.equal(isValidRendererPage({ type: 'page', url: 'http://localhost:58202/c/abc', webSocketDebuggerUrl: 'ws://127.0.0.1:61310/devtools/page/1' }), true);
  assert.equal(isValidRendererPage({ type: 'page', url: 'https://evil.example/c/abc', webSocketDebuggerUrl: 'ws://127.0.0.1:61310/devtools/page/1' }), false);
  assert.equal(isValidRendererPage({ type: 'iframe', url: 'plugin://agy-thinking-translator--translator-63926/', webSocketDebuggerUrl: 'ws://127.0.0.1:61310/devtools/page/2' }), false);

  const rendererSrc = readFileSync(join(PROJECT_ROOT, 'lib', 'tt-renderer.js'), 'utf8');
  const checkRendererOriginGuard = (protocol, hostname) => {
    let passedGuard = false;
    const ctx = {
      location: { protocol, hostname },
      globalThis: {
        __AGThinkingTranslator: {
          dispose() {
            passedGuard = true;
          },
        },
        __AGThinkingTranslatorCore: null,
      },
    };
    vm.runInNewContext(rendererSrc, ctx, { filename: 'tt-renderer-guard.js' });
    return passedGuard;
  };
  assert.equal(checkRendererOriginGuard('http:', '127.0.0.1'), true);
  assert.equal(checkRendererOriginGuard('https:', '127.0.0.1'), true);
  assert.equal(checkRendererOriginGuard('http:', 'localhost'), true);
  assert.equal(checkRendererOriginGuard('https:', 'localhost'), true);
  assert.equal(checkRendererOriginGuard('https:', 'evil.example'), false);
  assert.equal(checkRendererOriginGuard('data:', ''), false);

  const bundle = buildInjectionBundle({ port: 12345, token: 'abc', includeWatchdog: true });
  assert.doesNotThrow(() => new vm.Script(bundle, { filename: 'tt-bundle.js' }));
  const cleanup = buildCleanupExpression('abc');
  assert.doesNotThrow(() => new vm.Script(cleanup, { filename: 'tt-cleanup.js' }));

  const tempRoot = mkdtempSync(join(tmpdir(), 'ag-tt-active-'));
  const cfgDir = join(tempRoot, 'config');
  const pluginDir = join(cfgDir, 'plugins', 'agy-thinking-translator');
  mkdirSync(pluginDir, { recursive: true });

  try {
    assert.equal(checkPluginActiveOnDisk({ pluginRoot: pluginDir, configDir: cfgDir }), false);

    writeFileSync(join(pluginDir, 'plugin.json'), '{"name":"agy-thinking-translator"}', 'utf8');
    assert.equal(checkPluginActiveOnDisk({ pluginRoot: pluginDir, configDir: cfgDir }), true);

    // UTF-8 BOM + disabled in config.json
    writeFileSync(
      join(cfgDir, 'config.json'),
      '\uFEFF' + JSON.stringify({ plugins: { 'agy-thinking-translator': { enabled: false } } }),
      'utf8',
    );
    assert.equal(checkPluginActiveOnDisk({ pluginRoot: pluginDir, configDir: cfgDir }), false);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('SidecarOwner claims and detects superseded ownership cleanly', async () => {
  const tempData = mkdtempSync(join(tmpdir(), 'ag-tt-owner-'));
  try {
    const owner1 = new SidecarOwner(tempData, { startedAt: 1000, token: 't1' });
    const owner2 = new SidecarOwner(tempData, { startedAt: 2000, token: 't2' });
    assert.equal(await owner1.claim(), true);
    assert.equal(await owner2.claim(), true);
    owner1.invalidate();
    assert.equal(await owner1.isOwner(), false);
    assert.equal(await owner2.isOwner(), true);
    owner1.stop();
    owner2.stop();
  } finally {
    rmSync(tempData, { recursive: true, force: true });
  }
});

test('tt-core parseAgyModelsOutput handles single-tab and multi-space lines; backend defaults to single-concurrency per-op workers', () => {
  const { parseAgyModelsOutput } = require('../lib/tt-core.js');
  const { AgyTranslationService } = require('../lib/tt-backend.js');

  const parsed = parseAgyModelsOutput(
    'Fetching available models...\n' +
    'gemini-4-neon-high\tGemini 4 Neon (High)\n' +
    'gemini-2.5-flash    Gemini 2.5 Flash\n'
  );
  assert.deepEqual(parsed, [
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash' },
  ]);

  const service = new AgyTranslationService();
  assert.equal(service.maxConcurrency, 1);
  assert.equal(service.activeWorkers.size, 0);
  assert.equal(typeof service.closeWorkers, 'function');
  service.dispose();
});

test('translationMode defaults to sequential_batch, validates options, persists via live-bridge, and keeps bundle valid', async () => {
  const { normalizeSettings, DEFAULT_SETTINGS } = require('../lib/tt-core.js');
  assert.equal(DEFAULT_SETTINGS.translationMode, 'sequential_batch');
  assert.equal(normalizeSettings({}).translationMode, 'sequential_batch');
  assert.equal(normalizeSettings({ translationMode: 'viewport_priority' }).translationMode, 'viewport_priority');
  assert.equal(normalizeSettings({ translationMode: 'invalid_mode' }).translationMode, 'sequential_batch');

  const bundle = buildInjectionBundle({ port: 12345, token: 'abc', includeWatchdog: true });
  assert.doesNotThrow(() => new vm.Script(bundle, { filename: 'tt-bundle-tmode.js' }));
  assert.ok(bundle.includes('tt-tmode-sequential'));
  assert.ok(bundle.includes('tt-tmode-viewport'));

  const tempState = mkdtempSync(join(tmpdir(), 'ag-tt-tmode-'));
  const bridge = await createLiveBridgeServer({
    stateDir: tempState,
    token: 'tmode-secret',
    initialOrigins: ['https://127.0.0.1:50006'],
  });
  try {
    const base = `http://127.0.0.1:${bridge.port}`;
    const saveRes = await fetch(`${base}/save-settings`, {
      method: 'POST',
      headers: {
        Origin: 'https://127.0.0.1:50006',
        'X-AG-TT-Token': 'tmode-secret',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ translationMode: 'viewport_priority' }),
    });
    assert.equal(saveRes.status, 200);
    const saveJson = await saveRes.json();
    assert.equal(saveJson.settings.translationMode, 'viewport_priority');

    const getRes = await fetch(`${base}/get-settings`, {
      method: 'POST',
      headers: {
        Origin: 'https://127.0.0.1:50006',
        'X-AG-TT-Token': 'tmode-secret',
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();
    assert.equal(getJson.settings.translationMode, 'viewport_priority');
  } finally {
    await bridge.close();
    rmSync(tempState, { recursive: true, force: true });
  }
});

test('top capsule keeps fixed 翻译 label across indicator states and backend uses minimal silent spawn options', () => {
  const bundle = buildInjectionBundle({ port: 12345, token: 'abc', includeWatchdog: true });
  assert.doesNotThrow(() => new vm.Script(bundle, { filename: 'tt-bundle-capsule.js' }));

  assert.equal(bundle.includes('翻译 · 已暂停'), false);
  assert.equal(bundle.includes('翻译 · ${effLang}'), false);
  assert.equal(bundle.includes('翻译中 · ${effLang}'), false);
  assert.equal(bundle.includes('>翻译 · 简体中文<'), false);
  assert.equal(bundle.includes('capsuleStateMeta'), false);
  assert.equal(bundle.includes('data-state=\\"off\\"'), false);
  assert.ok(bundle.includes('data-state=\\"standby\\"'));
  assert.ok(bundle.includes("capLabel.textContent = '翻译'"));
  assert.ok(bundle.includes('const capsuleTitles = {'));
  assert.ok(bundle.includes('clearLastError(startErrorSeq)'));
  assert.ok(bundle.includes('手动翻译待命'));
  assert.equal(bundle.includes('tt-status-text'), false);
  assert.equal(bundle.includes('getModelLabel'), false);
  assert.ok(bundle.includes('tt-usage-stats'));
  assert.ok(bundle.includes('tt-reset-usage'));

  const backend = require('../lib/tt-backend.js');
  assert.equal(backend.spawnSilent, undefined);

  const defaultOpts = backend.buildSilentSpawnOptions();
  assert.equal(defaultOpts.windowsHide, true);
  assert.equal(defaultOpts.detached, undefined);
  assert.equal(defaultOpts.shell, undefined);
  assert.equal(defaultOpts.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');

  const pipeOpts = backend.buildSilentSpawnOptions({
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  assert.equal(pipeOpts.windowsHide, true);
  assert.deepEqual(pipeOpts.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(pipeOpts.detached, undefined);
  assert.equal(pipeOpts.shell, undefined);
  assert.equal(pipeOpts.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
});

test('tt-backend tracks pending CLI conversation cleanups across restarts and cleans safely', async () => {
  const {
    extractConversationId,
    cleanupCliConversationAsync,
    PendingConversationCleanQueue,
    AgyTranslationService,
  } = require('../lib/tt-backend.js');
  const sampleId = 'df3cdb22-aaab-43f1-8e64-fc17218ba82b';
  const secondId = '11111111-2222-4333-8444-555555555555';

  assert.equal(extractConversationId({ event: 'init', conversation_id: sampleId }), sampleId);
  assert.equal(extractConversationId({ event: 'step_update', step_update: { conversation_id: sampleId } }), sampleId);
  assert.equal(extractConversationId({ event: 'result', result: { conversation_id: sampleId } }), sampleId);
  assert.equal(extractConversationId({ conversation_id: '../escape' }), '');
  assert.equal(extractConversationId(null), '');

  const skipped = await cleanupCliConversationAsync('agy.exe', 'not-a-uuid');
  assert.equal(skipped.ok, false);
  assert.equal(skipped.cleaned, false);
  assert.equal(skipped.skipped, true);

  const tempState = mkdtempSync(join(tmpdir(), 'ag-tt-pending-'));
  try {
    const q1 = new PendingConversationCleanQueue(tempState);
    assert.equal(q1.add('bad-id'), false);
    assert.equal(q1.add(sampleId), true);
    assert.equal(q1.add(sampleId), false);
    assert.equal(q1.add(secondId), true);
    assert.equal(existsSync(q1.filePath), true);

    // Reload in a fresh queue instance (simulating Antigravity/sidecar restart)
    const q2 = new PendingConversationCleanQueue(tempState);
    assert.deepEqual(q2.list(), [sampleId, secondId]);
    assert.deepEqual(q2.list(new Set([secondId])), [sampleId]);

    assert.equal(q2.remove(sampleId), true);
    assert.equal(q2.remove(secondId), true);
    assert.deepEqual(q2.list(), []);
    assert.equal(existsSync(q2.filePath), false);
  } finally {
    rmSync(tempState, { recursive: true, force: true });
  }

  const svc = new AgyTranslationService();
  assert.equal(svc.autoCleanConversations, true);
  svc.dispose();
});

test('UsageTracker accumulates uncached/cached input and output tokens, persists, and resets via live-bridge', async () => {
  const { normalizeUsageDelta, UsageTracker } = require('../lib/tt-backend.js');

  assert.equal(normalizeUsageDelta(null), null);
  assert.equal(normalizeUsageDelta({ input_tokens: 0, cache_read_tokens: 0, output_tokens: 0 }), null);
  assert.deepEqual(
    normalizeUsageDelta({ input_tokens: 2292, cache_read_tokens: 6703, output_tokens: 151, thinking_tokens: 141 }),
    { uncachedInputTokens: 2292, cacheReadTokens: 6703, outputTokens: 151, thinkingTokens: 141 },
  );

  const tempState = mkdtempSync(join(tmpdir(), 'ag-tt-usage-'));
  const bridge = await createLiveBridgeServer({
    stateDir: tempState,
    token: 'usage-secret',
    initialOrigins: ['https://127.0.0.1:50006'],
  });

  try {
    // Turn 1: cold cache (8752 uncached, 0 cache read, 155 output)
    assert.equal(
      bridge.service.usageTracker.record({
        input_tokens: 8752,
        cache_read_tokens: 0,
        output_tokens: 155,
        thinking_tokens: 144,
      }),
      true,
    );
    // Turn 2: warm cache where cache_read_tokens > input_tokens (2292 uncached, 6703 cache read, 151 output)
    assert.equal(
      bridge.service.usageTracker.record({
        input_tokens: 2292,
        cache_read_tokens: 6703,
        output_tokens: 151,
        thinking_tokens: 141,
      }),
      true,
    );

    const stats = bridge.service.getUsageStats();
    assert.equal(stats.uncachedInputTokens, 11044);
    assert.equal(stats.cacheReadTokens, 6703);
    assert.equal(stats.inputTokens, 17747);
    assert.ok(Math.abs(stats.cacheHitRate - 6703 / 17747) < 1e-9);
    assert.equal(stats.outputTokens, 306);
    assert.equal(stats.thinkingTokens, 285);
    assert.equal(stats.requests, 2);

    // Reload from disk in a fresh UsageTracker
    const reloaded = new UsageTracker({ stateDir: tempState });
    assert.deepEqual(reloaded.stats(), stats);

    const base = `http://127.0.0.1:${bridge.port}`;
    const headers = {
      Origin: 'https://127.0.0.1:50006',
      'X-AG-TT-Token': 'usage-secret',
      'Content-Type': 'application/json',
    };

    const getRes = await fetch(`${base}/get-settings`, { method: 'POST', headers, body: '{}' });
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json();
    assert.equal(getJson.usageStats.inputTokens, 17747);
    assert.equal(getJson.usageStats.outputTokens, 306);

    const statusRes = await fetch(`${base}/status`, { method: 'POST', headers, body: '{}' });
    assert.equal(statusRes.status, 200);
    const statusJson = await statusRes.json();
    assert.equal(statusJson.usageStats.cacheReadTokens, 6703);

    // Unauthorized reset -> 403
    const badReset = await fetch(`${base}/reset-usage`, {
      method: 'POST',
      headers: { Origin: 'https://127.0.0.1:50006', 'X-AG-TT-Token': 'wrong' },
      body: '{}',
    });
    assert.equal(badReset.status, 403);

    // Authorized reset -> 200 and zeroes counters on disk
    const resetRes = await fetch(`${base}/reset-usage`, { method: 'POST', headers, body: '{}' });
    assert.equal(resetRes.status, 200);
    const resetJson = await resetRes.json();
    assert.equal(resetJson.ok, true);
    assert.equal(resetJson.usageStats.inputTokens, 0);
    assert.equal(resetJson.usageStats.cacheHitRate, 0);
    assert.equal(resetJson.usageStats.outputTokens, 0);
    assert.equal(resetJson.usageStats.requests, 0);

    const reloadedAfterReset = new UsageTracker({ stateDir: tempState });
    assert.equal(reloadedAfterReset.stats().inputTokens, 0);
    assert.equal(reloadedAfterReset.stats().outputTokens, 0);
  } finally {
    await bridge.close();
    rmSync(tempState, { recursive: true, force: true });
  }
});

test('prepareIsolatedWorkerDir dynamically excludes global plugins, skills, rules, and custom agents', () => {
  const { collectGlobalCustomizationExcludes, prepareIsolatedWorkerDir } = require('../lib/tt-backend.js');
  const fakeHome = mkdtempSync(join(tmpdir(), 'ag-tt-home-'));
  const cfgDir = join(fakeHome, '.gemini', 'config');

  try {
    mkdirSync(join(cfgDir, 'plugins', 'chemistry'), { recursive: true });
    mkdirSync(join(cfgDir, 'plugins', 'genomics'), { recursive: true });
    writeFileSync(join(cfgDir, 'plugins', '.hidden.lock'), 'lock', 'utf8');
    writeFileSync(
      join(cfgDir, 'config.json'),
      JSON.stringify({ plugins: { 'extra-registered-plugin': { enabled: true } } }),
      'utf8',
    );
    mkdirSync(join(cfgDir, 'skills', 'my_skill_dir'), { recursive: true });
    writeFileSync(join(cfgDir, 'skills', 'my_skill_dir', 'SKILL.md'), '---\nname: my-skill-alias\n---\n', 'utf8');
    mkdirSync(join(cfgDir, 'rules'), { recursive: true });
    writeFileSync(join(cfgDir, 'rules', 'coding-style.md'), '# rules', 'utf8');
    mkdirSync(join(cfgDir, 'agents'), { recursive: true });
    writeFileSync(join(cfgDir, 'agents', 'reviewer.md'), '# reviewer', 'utf8');
    writeFileSync(join(cfgDir, 'agents', 'tt-translator.md'), '# self', 'utf8');

    const ex1 = collectGlobalCustomizationExcludes(fakeHome);
    assert.deepEqual(ex1.plugins, ['chemistry', 'extra-registered-plugin', 'genomics']);
    assert.deepEqual(ex1.skills, ['my-skill-alias', 'my_skill_dir']);
    assert.deepEqual(ex1.rules, ['coding-style', 'coding-style.md']);
    assert.deepEqual(ex1.agents, ['reviewer', 'reviewer.md']);

    // Simulate user installing a brand-new plugin later — next spawn picks it up automatically
    mkdirSync(join(cfgDir, 'plugins', 'newly-installed-plugin'), { recursive: true });
    const iso = prepareIsolatedWorkerDir('ag-tt-iso-test-', { homeDir: fakeHome });
    try {
      const pluginsManifest = JSON.parse(readFileSync(join(iso.tmpDir, '.agents', 'plugins.json'), 'utf8'));
      const skillsManifest = JSON.parse(readFileSync(join(iso.tmpDir, '.agents', 'skills.json'), 'utf8'));
      const rulesManifest = JSON.parse(readFileSync(join(iso.tmpDir, '.agents', 'rules.json'), 'utf8'));
      const agentsManifest = JSON.parse(readFileSync(join(iso.tmpDir, '.agents', 'agents.json'), 'utf8'));
      assert.ok(pluginsManifest.exclude.includes('newly-installed-plugin'));
      assert.ok(pluginsManifest.exclude.includes('chemistry'));
      assert.ok(skillsManifest.exclude.includes('my-skill-alias'));
      assert.ok(rulesManifest.exclude.includes('coding-style.md'));
      assert.ok(agentsManifest.exclude.includes('reviewer.md'));
      assert.equal(agentsManifest.exclude.includes('tt-translator'), false);
    } finally {
      rmSync(iso.tmpDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('auth preflight fails fast when agy CLI is unauthenticated without spawning workers', async () => {
  const {
    AGY_AUTH_REQUIRED_MSG,
    isAgyAuthErrorMessage,
    checkAgyAuthAsync,
    AgyTranslationService,
  } = require('../lib/tt-backend.js');

  assert.equal(isAgyAuthErrorMessage('Error: Please sign in to view available models.'), true);
  assert.equal(isAgyAuthErrorMessage('error getting token source: You are not logged into Antigravity.'), true);
  assert.equal(isAgyAuthErrorMessage('Print mode: auth timed out'), true);
  assert.equal(isAgyAuthErrorMessage('unknown command: models'), false);

  // Non-auth failure from checkAgyAuthAsync must NOT be misclassified as authRequired
  const nonAuthCheck = await checkAgyAuthAsync(process.execPath, { timeoutMs: 5000 });
  assert.equal(nonAuthCheck.ok, false);
  assert.equal(nonAuthCheck.authRequired, false);

  const tempState = mkdtempSync(join(tmpdir(), 'ag-tt-auth-'));
  const fakeAgy = join(tempState, process.platform === 'win32' ? 'agy.exe' : 'agy');
  writeFileSync(fakeAgy, 'stub', 'utf8');

  let authState = { ok: false, authRequired: true, error: AGY_AUTH_REQUIRED_MSG };
  let checkCalls = 0;
  let workerCalled = false;

  const svc = new AgyTranslationService({
    stateDir: tempState,
    agyPath: fakeAgy,
    autoCleanConversations: false,
    checkAuth: async () => {
      checkCalls++;
      return authState;
    },
  });

  try {
    // Seed one cached translation so we verify cache hits still succeed when logged out
    const { DEFAULT_MODEL, computeCacheKey, computeCanonicalCacheKey } = require('../lib/tt-core.js');
    svc.cache.set(
      computeCacheKey('Cached line', '简体中文', DEFAULT_MODEL),
      {
        canonicalKey: computeCanonicalCacheKey('Cached line', '简体中文', DEFAULT_MODEL),
        translation: '已缓存译文',
        targetLang: '简体中文',
        model: DEFAULT_MODEL,
      },
    );

    svc._withOperationWorker = async () => {
      workerCalled = true;
      return { ok: true, translation: 'should not reach' };
    };

    const singleFail = await svc.translate({ text: 'Need login' });
    assert.equal(singleFail.ok, false);
    assert.equal(singleFail.error, AGY_AUTH_REQUIRED_MSG);
    assert.equal(workerCalled, false);
    assert.equal(checkCalls, 1);

    const batchRes = await svc.translateBatch({
      items: [
        { id: 'c1', text: 'Cached line' },
        { id: 'u1', text: 'Uncached line 1' },
        { id: 'u2', text: 'Uncached line 2' },
      ],
    });
    assert.equal(batchRes.ok, false);
    assert.equal(batchRes.error, AGY_AUTH_REQUIRED_MSG);
    assert.equal(batchRes.results.c1.ok, true);
    assert.equal(batchRes.results.c1.translation, '已缓存译文');
    assert.equal(batchRes.results.u1.ok, false);
    assert.equal(batchRes.results.u1.error, AGY_AUTH_REQUIRED_MSG);
    assert.equal(batchRes.results.u2.error, AGY_AUTH_REQUIRED_MSG);
    assert.equal(workerCalled, false);
    assert.equal(checkCalls, 2);

    // Simulate user logging in via terminal without restarting the sidecar
    authState = { ok: true, authRequired: false, models: [] };
    svc._withOperationWorker = async (_agyPath, _model, fn) => fn({
      closing: false,
      aborted: false,
      turns: 0,
      lastTargetLang: null,
      runTurn: async () => '已恢复翻译',
      close: () => {},
    });

    const recovered = await svc.translate({ text: 'Recovered line' });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.translation, '已恢复翻译');
    assert.equal(checkCalls, 3);

    // Next uncached call skips checkAuth once authVerified === true
    const cachedAuth = await svc.translate({ text: 'Second recovered line' });
    assert.equal(cachedAuth.ok, true);
    assert.equal(checkCalls, 3);
  } finally {
    svc.dispose();
    rmSync(tempState, { recursive: true, force: true });
  }
});

test('resolveDarkTheme handles Antigravity light/dark classes, color-scheme, and transparent backgrounds', () => {
  const { resolveDarkTheme } = require('../lib/tt-core.js');

  assert.equal(resolveDarkTheme({ bodyClass: 'theme-standalone theme-light', backgroundColors: ['rgba(0, 0, 0, 0)'], prefersDark: true }), false);
  assert.equal(resolveDarkTheme({ bodyClass: 'theme-standalone theme-dark', backgroundColors: ['rgba(0, 0, 0, 0)'], prefersDark: false }), true);
  assert.equal(resolveDarkTheme({ htmlDataTheme: 'light', bodyClass: 'theme-dark' }), false);
  assert.equal(resolveDarkTheme({ htmlColorScheme: 'light', prefersDark: true }), false);
  assert.equal(resolveDarkTheme({ backgroundColors: ['rgba(0, 0, 0, 0)', '#FFFFFF'], prefersDark: true }), false);
  assert.equal(resolveDarkTheme({ backgroundColors: ['rgba(0, 0, 0, 0)', '#18181B'], prefersDark: false }), true);
  assert.equal(resolveDarkTheme({ backgroundColors: ['rgba(0, 0, 0, 0)'], prefersDark: false }), false);
  assert.equal(resolveDarkTheme({ htmlClass: 'overlay-scrollbars' }), null);
});

test('free engine isolates cache keys, skips agy auth/usage, avoids caching skipped text, and honors abort signal', async () => {
  const { ENGINE_AGY, ENGINE_FREE, FREE_ENGINE_MODEL_KEY, normalizeSettings, getEffectiveModelKey, DEFAULT_MODEL } = require('../lib/tt-core.js');
  const { AgyTranslationService } = require('../lib/tt-backend.js');

  assert.equal(normalizeSettings({}).engine, ENGINE_AGY);
  assert.equal(normalizeSettings({ engine: ENGINE_FREE }).engine, ENGINE_FREE);
  assert.equal(getEffectiveModelKey({ engine: ENGINE_FREE, model: DEFAULT_MODEL }), FREE_ENGINE_MODEL_KEY);
  assert.equal(getEffectiveModelKey({ engine: ENGINE_AGY, model: DEFAULT_MODEL }), DEFAULT_MODEL);

  const tempState = mkdtempSync(join(tmpdir(), 'ag-tt-free-'));
  let checkCalls = 0;
  const svc = new AgyTranslationService({
    stateDir: tempState,
    checkAuth: async () => { checkCalls += 1; return { ok: false, authRequired: true, error: 'should not run' }; },
  });
  try {
    let seenSignal = null;
    svc.freeTranslator = {
      translate: async ({ text, signal }) => {
        seenSignal = signal;
        if (signal?.aborted) throw new Error('aborted');
        if (text === '纯中文无需翻译') return { text, skipped: true, tokensIntact: true, transport: 'skip' };
        return { text: `译:${text}`, skipped: false, tokensIntact: true, transport: 'google-html' };
      },
      translateBatch: async ({ texts, signal, onItemComplete }) => {
        seenSignal = signal;
        if (signal?.aborted) throw new Error('aborted');
        const results = texts.map((t, idx) => {
          const res = t === '纯中文无需翻译'
            ? { text: t, skipped: true, tokensIntact: true, transport: 'skipped' }
            : { text: `批译:${t}`, skipped: false, tokensIntact: true, transport: 'google-html' };
          onItemComplete?.(idx, res);
          return res;
        });
        return { ok: true, results, transport: 'google-html' };
      },
    };

    const r1 = await svc.translate({ text: 'Hello world', targetLang: '简体中文', engine: ENGINE_FREE });
    assert.equal(r1.ok, true);
    assert.equal(r1.translation, '译:Hello world');
    assert.equal(r1.model, FREE_ENGINE_MODEL_KEY);
    assert.equal(checkCalls, 0);
    assert.equal(svc.getUsageStats().requests, 0);
    assert.equal(svc.checkCache({ items: [{ id: 'a', text: 'Hello world' }], targetLang: '简体中文', engine: ENGINE_FREE }).hits.a, '译:Hello world');
    assert.equal(svc.checkCache({ items: [{ id: 'a', text: 'Hello world' }], targetLang: '简体中文', engine: ENGINE_AGY, model: DEFAULT_MODEL }).hits.a, undefined);

    // skipped text must not be persisted into cache (both single and batch)
    const rSkip = await svc.translate({ text: '纯中文无需翻译', targetLang: '简体中文', engine: ENGINE_FREE });
    assert.equal(rSkip.ok, true);
    assert.equal(svc.checkCache({ items: [{ id: 's', text: '纯中文无需翻译' }], targetLang: '简体中文', engine: ENGINE_FREE }).hits.s, undefined);

    const bProgress = [];
    const bRes = await svc.translateBatch({
      items: [
        { id: 'b1', text: 'Hello world' },
        { id: 'b2', text: 'Second paragraph' },
        { id: 'b3', text: '纯中文无需翻译' },
      ],
      targetLang: '简体中文',
      engine: ENGINE_FREE,
      onItemProgress: ev => bProgress.push(ev),
    });
    assert.equal(bRes.ok, true);
    assert.equal(bRes.engine, ENGINE_FREE);
    assert.equal(bRes.results.b1.cached, true);
    assert.equal(bRes.results.b2.translation, '批译:Second paragraph');
    assert.equal(bRes.results.b3.translation, '纯中文无需翻译');
    assert.equal(svc.checkCache({ items: [{ id: 'x', text: 'Second paragraph' }], targetLang: '简体中文', engine: ENGINE_FREE }).hits.x, '批译:Second paragraph');
    assert.equal(svc.checkCache({ items: [{ id: 'y', text: '纯中文无需翻译' }], targetLang: '简体中文', engine: ENGINE_FREE }).hits.y, undefined);
    assert.ok(bProgress.length >= 3);
    assert.equal(checkCalls, 0);
    assert.equal(svc.getUsageStats().requests, 0);

    // AbortSignal propagation
    const ac = new AbortController();
    ac.abort();
    const rAbort = await svc.translate({ text: 'Abort me', targetLang: '简体中文', engine: ENGINE_FREE, signal: ac.signal });
    assert.equal(rAbort.ok, false);
    assert.equal(seenSignal, ac.signal);
  } finally {
    svc.dispose();
    rmSync(tempState, { recursive: true, force: true });
  }
});

test('free-translator masks/unmasks technical markdown, falls back across transports, and proxies HTTP requests', async () => {
  const http = require('node:http');
  const {
    maskTechnicalMarkdown,
    unmaskTechnicalMarkdown,
    shouldSkipTranslation,
    mapTargetLang,
    createFreeTranslator,
    createEnvProxyFetcher,
  } = require('../lib/free-translator.js');

  const src = 'Inspect `lib/tt-core.js` at C:\\Users\\dev\\a.js and https://example.com/a?b=1 with --strict and $NODE_ENV.\n```js\nconst a = 1;\n```';
  const { masked, tokens } = maskTechnicalMarkdown(src);
  // Simulate fullwidth placeholder corruption from machine translation
  const mangled = masked.replace(/\{\{(\d+)\}\}/g, (_, n) => `｛｛${String(n).replace(/\d/g, d => String.fromCharCode(0xff10 + Number(d)))}｝｝`);
  const restored = unmaskTechnicalMarkdown(mangled, tokens);
  assert.equal(restored.ok, true);
  assert.equal(restored.text, src);

  const {
    FREE_LANGUAGE_CATALOG,
    resolveFreeTargetLang,
    searchFreeTargetLanguages,
  } = require('../lib/tt-core.js');

  assert.ok(FREE_LANGUAGE_CATALOG.length >= 140, 'should include full dual-supported catalog');
  assert.equal(shouldSkipTranslation('这是一段纯中文思考过程，无需翻译。', 'zh-CN'), true);
  assert.equal(shouldSkipTranslation('Checking the renderer state now.', 'zh-CN'), false);
  assert.equal(mapTargetLang('中文').lang, 'zh-CN');
  assert.equal(mapTargetLang('pt_BR.UTF-8').lang, 'pt-BR');
  assert.equal(mapTargetLang('粤语').google, 'yue');
  assert.equal(mapTargetLang('印地语').google, 'hi');
  assert.equal(mapTargetLang('希伯来语').google, 'iw');
  assert.equal(mapTargetLang('希伯来语').edge, 'he');
  assert.equal(mapTargetLang('菲律宾语').edge, 'fil');
  assert.equal(mapTargetLang('库尔德语（索拉尼语）').edge, 'ku');
  assert.equal(mapTargetLang('ku').edge, 'kmr');
  assert.equal(mapTargetLang('世界语').edge, '');
  assert.equal(mapTargetLang('火星语').supported, false);
  assert.equal(resolveFreeTargetLang('粤语 (yue)').lang, 'yue');

  assert.ok(searchFreeTargetLanguages('').some(x => x.id === 'en'));
  assert.equal(searchFreeTargetLanguages('粤')[0].id, 'yue');
  assert.equal(searchFreeTargetLanguages('hi')[0].id, 'hi');

  // 3-tier transport fallback: google-html fails -> google-gtx throws -> edge succeeds & becomes sticky
  const calls = [];
  const translator = createFreeTranslator({
    fetcher: async (url) => {
      calls.push(url);
      if (url.includes('translate-pa.googleapis.com')) return { ok: false, status: 503 };
      if (url.includes('translate.googleapis.com')) throw new Error('network error');
      return { ok: true, status: 200, json: async () => ['你好世界'] };
    },
  });
  const res = await translator.translate({ text: 'Hello world', targetLang: '简体中文' });
  assert.equal(res.ok, true);
  assert.equal(res.transport, 'edge');
  assert.equal(res.text, '你好世界');
  assert.equal(calls.length, 3);

  // Google-only language (eo) skips Edge transport cleanly
  const eoCalls = [];
  const eoTranslator = createFreeTranslator({
    fetcher: async (url) => {
      eoCalls.push(url);
      if (url.includes('translate-pa.googleapis.com')) return { ok: false, status: 503 };
      if (url.includes('translate.googleapis.com')) throw new Error('gtx down');
      return { ok: true, status: 200, json: async () => ['Should not call edge'] };
    },
  });
  await assert.rejects(eoTranslator.translate({ text: 'Hello', targetLang: '世界语' }), /gtx down/);
  assert.equal(eoCalls.some(u => u.includes('edge.microsoft.com')), false);

  // Proxy fetcher HTTP test + NO_PROXY bypass
  const target = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ proxied: Boolean(req.headers['proxy-authorization']) }));
  });
  await new Promise(r => target.listen(0, '127.0.0.1', r));
  const targetPort = target.address().port;

  const proxy = http.createServer((req, res) => {
    const u = new URL(req.url);
    const fwd = http.request({ host: u.hostname, port: u.port, method: req.method, path: `${u.pathname}${u.search}`, headers: req.headers }, pRes => {
      res.writeHead(pRes.statusCode, pRes.headers);
      pRes.pipe(res);
    });
    req.pipe(fwd);
  });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  const proxyPort = proxy.address().port;

  try {
    const fetcher = createEnvProxyFetcher({
      env: { HTTP_PROXY: `http://u:p@127.0.0.1:${proxyPort}`, NO_PROXY: 'localhost' },
    });
    const proxiedRes = await (await fetcher(`http://127.0.0.1:${targetPort}/hi`)).json();
    assert.equal(proxiedRes.proxied, true);
  } finally {
    proxy.close();
    target.close();
  }
});

test('tt-renderer imports all core symbols it references and live-bridge aborts on client disconnect', async () => {
  const core = require('../lib/tt-core.js');
  const rendererSrc = readFileSync(join(PROJECT_ROOT, 'lib', 'tt-renderer.js'), 'utf8');
  const match = rendererSrc.match(/const\s*\{([\s\S]*?)\}\s*=\s*core/);
  assert.ok(match, 'tt-renderer.js must destructure core');
  const imported = new Set(match[1].split(/[\s,]+/).filter(Boolean));
  for (const key of Object.keys(core)) {
    if (new RegExp(`(?<![.\\w$])${key}(?![\\w$])`).test(rendererSrc)) {
      assert.ok(imported.has(key), `tt-renderer.js uses core.${key} without destructuring it`);
    }
  }

  const tempState = mkdtempSync(join(tmpdir(), 'ag-tt-abort-'));
  const bridge = await createLiveBridgeServer({
    stateDir: tempState,
    token: 'abort-tok',
    initialOrigins: ['http://127.0.0.1:50006'],
  });
  let observedSignal = null;
  bridge.service.freeTranslator = {
    translate: ({ signal }) => {
      observedSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('client aborted')), { once: true });
      });
    },
    translateBatch: async ({ texts }) => ({
      ok: true,
      results: texts.map(t => ({ text: `F:${t}`, skipped: false, tokensIntact: true })),
    }),
  };

  try {
    const batchRes = await fetch(`http://127.0.0.1:${bridge.port}/translate-batch`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:50006',
        'X-AG-TT-Token': 'abort-tok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ items: [{ id: '1', text: 'Hi' }], engine: 'free' }),
    });
    assert.equal(batchRes.status, 200);
    const ndjson = await batchRes.text();
    assert.match(ndjson, /"engine":"free"/);
    assert.match(ndjson, /"translation":"F:Hi"/);

    const ac = new AbortController();
    const fetchPromise = fetch(`http://127.0.0.1:${bridge.port}/translate`, {
      method: 'POST',
      headers: {
        Origin: 'http://127.0.0.1:50006',
        'X-AG-TT-Token': 'abort-tok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text: 'hello world', engine: 'free' }),
      signal: ac.signal,
    }).catch(() => {});
    await new Promise(r => setTimeout(r, 80));
    ac.abort();
    await fetchPromise;
    await new Promise(r => setTimeout(r, 80));
    assert.ok(observedSignal?.aborted, 'live-bridge /translate must abort signal when client disconnects');
    assert.equal(rendererSrc.includes('shadow.activeElement !== customInput'), true);
    assert.equal(rendererSrc.includes('document.activeElement !== customInput'), false);
    const sidecarHtml = readFileSync(join(PROJECT_ROOT, 'sidecars', 'translator', 'index.html'), 'utf8');
    assert.equal(sidecarHtml.includes('resolveSidecarFreeLang'), true);
    assert.equal(sidecarHtml.includes('opt-custom-lang-hint'), true);
  } finally {
    await bridge.close();
    rmSync(tempState, { recursive: true, force: true });
  }
});

test('api engine normalizes settings, handles SSE/JSON/retry/models/test, redacts secrets, and honors proxy rules', async () => {
  const http = require('node:http');
  const {
    ENGINE_AGY,
    ENGINE_API,
    ENGINE_FREE,
    API_ENGINE_MODEL_PREFIX,
    DEFAULT_MODEL,
    normalizeSettings,
    getEffectiveModelKey,
    getApiEngineModelKey,
  } = require('../lib/tt-core.js');
  const {
    resolveApiEndpoints,
    normalizeApiUsage,
    formatApiHttpError,
    createApiTranslator,
  } = require('../lib/api-translator.js');

  assert.equal(normalizeSettings({ engine: ENGINE_API }).engine, ENGINE_API);
  assert.equal(normalizeSettings({ apiReasoningEffort: 'none' }).apiReasoningEffort, 'none');
  assert.equal(normalizeSettings({ apiReasoningEffort: 'LOW' }).apiReasoningEffort, 'low');
  assert.equal(normalizeSettings({ apiReasoningEffort: 'invalid' }).apiReasoningEffort, '');
  assert.equal(
    normalizeSettings({ apiBaseUrl: '  https://api.example.com/v1\n', apiKey: ' sk-test\r\n ', apiModel: ' gpt-4o-mini\n' }).apiBaseUrl,
    'https://api.example.com/v1',
  );
  assert.equal(
    normalizeSettings({ apiBaseUrl: 'https://api.example.com/v1', apiKey: ' sk-test\r\n ', apiModel: ' gpt-4o-mini\n' }).apiKey,
    'sk-test',
  );
  assert.equal(
    normalizeSettings({ apiModel: ' deepseek-chat\n' }).apiModel,
    'deepseek-chat',
  );
  assert.equal(getApiEngineModelKey(''), `${API_ENGINE_MODEL_PREFIX}unconfigured`);
  assert.equal(getEffectiveModelKey({ engine: ENGINE_API, apiModel: 'gpt-4o-mini', model: DEFAULT_MODEL }), 'api:gpt-4o-mini');
  assert.equal(getEffectiveModelKey({ engine: ENGINE_AGY, apiModel: 'gpt-4o-mini', model: DEFAULT_MODEL }), DEFAULT_MODEL);
  assert.equal(getEffectiveModelKey({ engine: ENGINE_FREE, apiModel: 'gpt-4o-mini', model: DEFAULT_MODEL }), 'free:google');

  assert.deepEqual(resolveApiEndpoints('https://api.openai.com'), {
    chatUrl: 'https://api.openai.com/v1/chat/completions',
    modelsUrl: 'https://api.openai.com/v1/models',
  });
  assert.deepEqual(resolveApiEndpoints('http://127.0.0.1:11434/'), {
    chatUrl: 'http://127.0.0.1:11434/v1/chat/completions',
    modelsUrl: 'http://127.0.0.1:11434/v1/models',
  });
  assert.deepEqual(resolveApiEndpoints('https://openrouter.ai/api/v1/'), {
    chatUrl: 'https://openrouter.ai/api/v1/chat/completions',
    modelsUrl: 'https://openrouter.ai/api/v1/models',
  });
  assert.deepEqual(resolveApiEndpoints('https://example.com/custom/v1/chat/completions?api-version=1'), {
    chatUrl: 'https://example.com/custom/v1/chat/completions?api-version=1',
    modelsUrl: 'https://example.com/custom/v1/models?api-version=1',
  });
  assert.throws(() => resolveApiEndpoints(''), /Base URL/);
  assert.throws(() => resolveApiEndpoints('ftp://example.com/v1'), /无效/);

  assert.equal(normalizeApiUsage(null), null);
  assert.deepEqual(
    normalizeApiUsage({
      prompt_tokens: 100,
      prompt_tokens_details: { cached_tokens: 40 },
      completion_tokens: 25,
      completion_tokens_details: { reasoning_tokens: 10 },
    }),
    { input_tokens: 60, cache_read_tokens: 40, output_tokens: 25, thinking_tokens: 10 },
  );
  assert.deepEqual(
    normalizeApiUsage({ prompt_tokens: 80, prompt_cache_hit_tokens: 30, completion_tokens: 12 }),
    { input_tokens: 50, cache_read_tokens: 30, output_tokens: 12, thinking_tokens: 0 },
  );

  const redacted = formatApiHttpError(401, JSON.stringify({ error: { message: 'Invalid Bearer sk-secretkey1234567890' } }), 'sk-secretkey1234567890');
  assert.ok(redacted.includes('鉴权失败'));
  assert.equal(redacted.includes('sk-secretkey1234567890'), false);

  // SSE streaming (ignores reasoning_content, splits UTF-8, captures trailing usage)
  const sseChunks = [
    'data: {"choices":[{"delta":{"reasoning_content":"secret thought"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"你好，"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"世界！"}}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":8}}\n\n',
    'data: [DONE]\n\n',
  ];
  const sseBytes = Buffer.from(sseChunks.join(''), 'utf8');
  const sseTranslator = createApiTranslator({
    fetcher: async () => ({
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream; charset=utf-8' : null) },
      body: new ReadableStream({
        start(ctrl) {
          // Split inside multi-byte UTF-8 character intentionally
          ctrl.enqueue(sseBytes.subarray(0, 95));
          ctrl.enqueue(sseBytes.subarray(95));
          ctrl.close();
        },
      }),
    }),
  });
  const deltas = [];
  const sseRes = await sseTranslator.complete({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-key',
    model: 'gpt-4o-mini',
    prompt: 'Hello world!',
    onDelta: (acc, d) => deltas.push({ acc, d }),
  });
  assert.equal(sseRes.text, '你好，世界！');
  assert.equal(deltas.length, 2);
  assert.deepEqual(sseRes.usage, { input_tokens: 50, cache_read_tokens: 0, output_tokens: 8, thinking_tokens: 0 });

  // Auto-retry on HTTP 400 when stream_options, temperature, max_tokens, and system role are rejected
  const seenBodies = [];
  const retryTranslator = createApiTranslator({
    fetcher: async (_url, opts) => {
      const parsed = JSON.parse(opts.body);
      seenBodies.push(parsed);
      if (parsed.stream_options) {
        return { ok: false, status: 400, text: async () => '{"error":{"message":"Unsupported parameter: stream_options"}}' };
      }
      if (Object.prototype.hasOwnProperty.call(parsed, 'temperature')) {
        return { ok: false, status: 400, text: async () => '{"error":{"message":"Unsupported parameter: temperature"}}' };
      }
      if (Object.prototype.hasOwnProperty.call(parsed, 'max_tokens')) {
        return {
          ok: false,
          status: 400,
          text: async () => '{"error":{"message":"Unsupported parameter: \'max_tokens\' is not supported with this model. Use \'max_completion_tokens\' instead."}}',
        };
      }
      if (parsed.messages?.[0]?.role === 'system') {
        return {
          ok: false,
          status: 400,
          text: async () => '{"error":{"message":"Unsupported value: \'messages[0].role\' does not support \'system\'"}}',
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({
          choices: [{ message: { content: '重试成功' } }],
          usage: { prompt_tokens: 12, completion_tokens: 4 },
        }),
      };
    },
  });
  const retryRes = await retryTranslator.complete({
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-6.3-astra',
    prompt: 'hi',
    maxTokens: 16,
  });
  assert.equal(retryRes.text, '重试成功');
  assert.equal(seenBodies.length, 5);
  assert.equal(seenBodies[4].stream_options, undefined);
  assert.equal(seenBodies[4].temperature, undefined);
  assert.equal(seenBodies[4].max_tokens, undefined);
  assert.equal(seenBodies[4].max_completion_tokens, 256);
  assert.equal(seenBodies[4].messages.length, 1);
  assert.equal(seenBodies[4].messages[0].role, 'user');

  // Second call reuses cached model quirks and succeeds on the very first attempt (no extra 400 round-trips)
  const retryRes2 = await retryTranslator.complete({
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-6.3-astra',
    prompt: 'hi again',
    maxTokens: 16,
  });
  assert.equal(retryRes2.text, '重试成功');
  assert.equal(seenBodies.length, 6);
  assert.equal(seenBodies[5].stream_options, undefined);
  assert.equal(seenBodies[5].temperature, undefined);
  assert.equal(seenBodies[5].max_tokens, undefined);
  assert.equal(seenBodies[5].max_completion_tokens, 256);
  assert.equal(seenBodies[5].messages.length, 1);
  assert.equal(seenBodies[5].messages[0].role, 'user');

  // testConnection uses stream: true, omits system prompt and max_tokens/max_completion_tokens
  let testConnBody = null;
  const testConnTranslator = createApiTranslator({
    fetcher: async (_url, opts) => {
      testConnBody = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream; charset=utf-8' : null) },
        text: async () => 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n',
      };
    },
  });
  const tcRes = await testConnTranslator.testConnection({
    baseUrl: 'https://api.example.com/v1',
    model: 'gpt-6.3-astra',
  });
  assert.equal(tcRes.ok, true);
  assert.equal(tcRes.sample, 'OK');
  assert.equal(testConnBody.stream, true);
  assert.equal(testConnBody.messages.length, 1);
  assert.equal(testConnBody.messages[0].role, 'user');
  assert.equal(Object.prototype.hasOwnProperty.call(testConnBody, 'max_tokens'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(testConnBody, 'max_completion_tokens'), false);

  // reasoning_effort: value-level rejection caches per value while allowing other efforts; parameter-level rejection caches globally
  const effSeen = [];
  const effTranslator = createApiTranslator({
    fetcher: async (_url, opts) => {
      const parsed = JSON.parse(opts.body);
      effSeen.push(parsed.reasoning_effort);
      if (parsed.model === 'model-val-reject' && parsed.reasoning_effort === 'none') {
        return {
          ok: false,
          status: 400,
          text: async () => '{"error":{"message":"Unsupported value: \'reasoning_effort\' does not support \'none\'"}}',
        };
      }
      if (parsed.model === 'model-param-reject' && Object.prototype.hasOwnProperty.call(parsed, 'reasoning_effort')) {
        return {
          ok: false,
          status: 400,
          text: async () => '{"error":{"message":"Unsupported parameter: reasoning_effort"}}',
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'text/event-stream; charset=utf-8' : null) },
        text: async () => 'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n',
      };
    },
  });
  const e1 = await effTranslator.testConnection({ baseUrl: 'https://api.example.com/v1', model: 'model-val-reject', reasoningEffort: 'none' });
  assert.equal(e1.ok, true);
  assert.equal(e1.ignoredReasoningEffort, true);
  const e2 = await effTranslator.testConnection({ baseUrl: 'https://api.example.com/v1', model: 'model-val-reject', reasoningEffort: 'none' });
  assert.equal(e2.ok, true);
  assert.equal(e2.ignoredReasoningEffort, true);
  const e3 = await effTranslator.testConnection({ baseUrl: 'https://api.example.com/v1', model: 'model-val-reject', reasoningEffort: 'low' });
  assert.equal(e3.ok, true);
  assert.equal(e3.ignoredReasoningEffort, false);
  const e4 = await effTranslator.testConnection({ baseUrl: 'https://api.example.com/v1', model: 'model-param-reject', reasoningEffort: 'low' });
  assert.equal(e4.ok, true);
  assert.equal(e4.ignoredReasoningEffort, true);
  const e5 = await effTranslator.testConnection({ baseUrl: 'https://api.example.com/v1', model: 'model-param-reject', reasoningEffort: 'high' });
  assert.equal(e5.ok, true);
  assert.equal(e5.ignoredReasoningEffort, true);
  assert.deepEqual(effSeen, ['none', undefined, undefined, 'low', 'low', undefined, undefined]);

  // Remote URL uses proxy while loopback bypasses proxy
  let proxyHits = 0;
  const targetSrv = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'local-model' }] }));
  });
  const proxySrv = http.createServer((req, res) => {
    proxyHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'proxied-model' }] }));
  });
  await new Promise(r => targetSrv.listen(0, '127.0.0.1', r));
  await new Promise(r => proxySrv.listen(0, '127.0.0.1', r));
  try {
    const proxiedTranslator = createApiTranslator({
      env: { HTTP_PROXY: `http://127.0.0.1:${proxySrv.address().port}` },
    });
    const localList = await proxiedTranslator.listModels({ baseUrl: `http://127.0.0.1:${targetSrv.address().port}/v1` });
    assert.equal(localList.ok, true);
    assert.deepEqual(localList.models, [{ id: 'local-model', label: 'local-model' }]);
    assert.equal(proxyHits, 0);

    const remoteList = await proxiedTranslator.listModels({ baseUrl: 'http://remote.example/v1' });
    assert.equal(remoteList.ok, true);
    assert.deepEqual(remoteList.models, [{ id: 'proxied-model', label: 'proxied-model' }]);
    assert.equal(proxyHits, 1);
  } finally {
    proxySrv.close();
    targetSrv.close();
  }
});

test('custom API integrates with AgyTranslationService, live-bridge, panel-server, renderer, and sidecar UI', async () => {
  const http = require('node:http');
  const { ENGINE_API, ENGINE_AGY, ENGINE_FREE, DEFAULT_MODEL } = require('../lib/tt-core.js');
  const { AgyTranslationService, saveSettings } = require('../lib/tt-backend.js');

  let authHeaderSeen = '';
  let chatCalls = 0;
  const mockApi = http.createServer((req, res) => {
    authHeaderSeen = req.headers.authorization || '';
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'mock-z' }, { id: 'mock-a' }] }));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      chatCalls += 1;
      let raw = '';
      req.on('data', c => { raw += c.toString(); });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        const userText = body.messages?.[body.messages.length - 1]?.content || '';
        const isBatch = userText.includes('<<<AG_TT_ITEM_0>>>');
        if (!body.stream) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: '好的' } }],
            usage: { prompt_tokens: 10, completion_tokens: 2 },
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        const out = userText === 'Reply with OK.'
          ? 'OK'
          : (isBatch
              ? '<<<AG_TT_ITEM_0>>>\n第一段API译文\n<<<AG_TT_ITEM_1>>>\n第二段API译文'
              : '单段API译文');
        const mid = Math.ceil(out.length / 2);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: out.slice(0, mid) } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: out.slice(mid) } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 40, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens: 15 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(r => mockApi.listen(0, '127.0.0.1', r));
  const apiBaseUrl = `http://127.0.0.1:${mockApi.address().port}/v1`;

  const tempState = mkdtempSync(join(tmpdir(), 'ag-tt-api-'));
  let agyAuthCalls = 0;
  const svc = new AgyTranslationService({
    stateDir: tempState,
    checkAuth: async () => { agyAuthCalls += 1; return { ok: false, authRequired: true, error: 'should not run' }; },
  });

  const bridge = await createLiveBridgeServer({
    stateDir: tempState,
    token: 'api-bridge-tok',
    initialOrigins: ['http://127.0.0.1:50006'],
  });
  const cdpManager = new CdpRuntimeManager({
    bridge,
    pluginRoot: PROJECT_ROOT,
    discover: async () => ({ port: null, pages: [] }),
  });
  const panel = await createPanelServer({
    stateDir: tempState,
    bridge,
    cdpManager,
    sideToken: 'api-panel-tok',
  });

  try {
    // Missing config fails fast without calling agy
    saveSettings({ engine: ENGINE_API, apiBaseUrl: '', apiKey: '', apiModel: '' }, { stateDir: tempState });
    const missingUrl = await svc.translate({ text: 'Need config' });
    assert.equal(missingUrl.ok, false);
    assert.match(missingUrl.error, /Base URL/);
    assert.equal(agyAuthCalls, 0);

    saveSettings({ engine: ENGINE_API, apiBaseUrl, apiKey: 'sk-local-test', apiModel: 'mock-a' }, { stateDir: tempState });

    const singleProgress = [];
    const r1 = await svc.translate({
      text: 'Hello custom API',
      targetLang: '简体中文',
      onProgress: p => singleProgress.push(p.text),
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.engine, ENGINE_API);
    assert.equal(r1.model, 'api:mock-a');
    assert.equal(r1.translation, '单段API译文');
    assert.equal(authHeaderSeen, 'Bearer sk-local-test');
    assert.ok(singleProgress.length >= 2);
    assert.equal(agyAuthCalls, 0);

    // Cache isolated across engines
    assert.equal(svc.checkCache({ items: [{ id: '1', text: 'Hello custom API' }], engine: ENGINE_API, apiModel: 'mock-a' }).hits['1'], '单段API译文');
    assert.equal(svc.checkCache({ items: [{ id: '1', text: 'Hello custom API' }], engine: ENGINE_AGY, model: DEFAULT_MODEL }).hits['1'], undefined);
    assert.equal(svc.checkCache({ items: [{ id: '1', text: 'Hello custom API' }], engine: ENGINE_FREE }).hits['1'], undefined);

    const bRes = await svc.translateBatch({
      items: [
        { id: 'i1', text: 'First API item' },
        { id: 'i2', text: 'Second API item' },
      ],
      targetLang: '简体中文',
      engine: ENGINE_API,
    });
    assert.equal(bRes.ok, true);
    assert.equal(bRes.results.i1.translation, '第一段API译文');
    assert.equal(bRes.results.i2.translation, '第二段API译文');
    assert.equal(agyAuthCalls, 0);

    const usage = svc.getUsageStats();
    assert.equal(usage.inputTokens, 80);
    assert.equal(usage.cacheReadTokens, 20);
    assert.equal(usage.outputTokens, 30);
    assert.equal(usage.requests, 2);

    // Bridge routes
    const bridgeHeaders = {
      Origin: 'http://127.0.0.1:50006',
      'X-AG-TT-Token': 'api-bridge-tok',
      'Content-Type': 'application/json',
    };
    const mRes = await (await fetch(`http://127.0.0.1:${bridge.port}/api-models`, {
      method: 'POST',
      headers: bridgeHeaders,
      body: JSON.stringify({ baseUrl: apiBaseUrl, apiKey: 'sk-local-test' }),
    })).json();
    assert.equal(mRes.ok, true);
    assert.deepEqual(mRes.models, [{ id: 'mock-a', label: 'mock-a' }, { id: 'mock-z', label: 'mock-z' }]);

    const tRes = await (await fetch(`http://127.0.0.1:${bridge.port}/api-test`, {
      method: 'POST',
      headers: bridgeHeaders,
      body: JSON.stringify({ baseUrl: apiBaseUrl, apiKey: 'sk-local-test', model: 'mock-a' }),
    })).json();
    assert.equal(tRes.ok, true);
    assert.equal(tRes.sample, 'OK');
    assert.ok(tRes.latencyMs >= 1);

    // Panel routes require auth token
    const noAuth = await fetch(`${panel.origin}/api/custom-api/models`, { method: 'POST', body: '{}' });
    assert.equal(noAuth.status, 403);
    const panelModels = await (await fetch(`${panel.origin}/api/custom-api/models`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': 'api-panel-tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: apiBaseUrl, apiKey: 'sk-local-test' }),
    })).json();
    assert.equal(panelModels.ok, true);
    assert.equal(panelModels.models.length, 2);
    const panelTest = await (await fetch(`${panel.origin}/api/custom-api/test`, {
      method: 'POST',
      headers: { 'X-Sidecar-Token': 'api-panel-tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseUrl: apiBaseUrl, apiKey: 'sk-local-test', model: 'mock-a' }),
    })).json();
    assert.equal(panelTest.ok, true);

    assert.ok(chatCalls >= 4);

    // Renderer & Sidecar UI checks
    const bundle = buildInjectionBundle({ port: bridge.port, token: 'tok', includeWatchdog: true });
    assert.doesNotThrow(() => new vm.Script(bundle, { filename: 'tt-bundle-api.js' }));
    const rendererSrc = readFileSync(join(PROJECT_ROOT, 'lib', 'tt-renderer.js'), 'utf8');
    assert.ok(rendererSrc.includes('tt-api-config-row'));
    assert.ok(rendererSrc.includes('tt-api-reasoning-effort'));
    assert.ok(rendererSrc.includes("if (k === 'apiKey')"));
    assert.ok(rendererSrc.includes('shadow.activeElement !== apiKeyInput'));
    const sidecarHtml = readFileSync(join(PROJECT_ROOT, 'sidecars', 'translator', 'index.html'), 'utf8');
    assert.ok(sidecarHtml.includes('row-api-config'));
    assert.ok(sidecarHtml.includes('opt-api-reasoning-effort'));
    assert.ok(sidecarHtml.includes('btn-fetch-api-models'));
    assert.ok(sidecarHtml.includes('btn-test-api'));
    assert.ok(sidecarHtml.includes('document.activeElement !== apiKeyEl'));
  } finally {
    await panel.close();
    await bridge.close();
    svc.dispose();
    mockApi.close();
    rmSync(tempState, { recursive: true, force: true });
  }
});

