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
  assert.equal(manifest.version, '1.0.2');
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

