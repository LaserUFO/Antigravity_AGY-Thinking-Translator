# AGY Thinking Translator 移植「Google 翻译（免登录）」功能方案

## 1. 背景与目标

将 `agy-powertools` v2.20.8 的免登录翻译能力（`lib/translator.mjs` 的 `free` 引擎）以最小侵入方式合入 `agy-thinking-translator` v1.0.2，使小插件支持**双引擎切换**：

* **AGY 内置模型（`agy`）**：保留原有 `agy` CLI 独立 Worker 翻译与 Token 统计能力，适合追求长段上下文连贯性的场景。

* **Google 翻译（免登录 · 零配额）（`free`）**：零模型配额消耗、无需安装/登录 `agy` CLI、毫秒级响应，内置 `google-html` → `google-gtx` → `edge` 三级自动回退与 10 分钟粘性优选。

## 2. 核心移植能力（`lib/free-translator.js`）

* **三级免费通道与粘性优选**：

  1. `google-html`（`translate-pa.googleapis.com/v1/translateHtml`）：支持单条及最多 16 条 / 3,200 字符数组批处理。

  2. `google-gtx`（`translate.googleapis.com/translate_a/single?client=gtx`）：单条回退通道。

  3. `edge`（`edge.microsoft.com/translate/translatetext`）：支持单条与数组批处理，Google 不可用或超时（4.5s）时自动兜底。

* **5-Pass 技术 Markdown 掩码与全角还原审计**：依次保护围栏代码块/分隔线 → 行内代码 → URL → Windows/POSIX 路径 → 文件名/CLI 参数/环境变量/驼峰及下划线标识符；还原时兼容全角 `｛｛０｝｝` 并审计完整性，缺失占位符时自动换通道重试。

* **目标语言跳过检测（`shouldSkipTranslation`）**：掩码后检测脚本比例，跳过纯代码或已是目标语言的段落。

* **语言映射与自定义语言保护**：兼容 `agy-thinking-translator` 的显示名（`简体中文`、`繁體中文`、`日本語`、`한국어`、`Español`、`Français`、`Deutsch`、`Русский`、`Português` 等）与 BCP-47 代码；无法映射的自定义语言返回明确提示。

* **零重型依赖 + 轻量环境变量代理**：剥离 `powertools` 的 `atomic-fs.mjs`、`ai-provider.mjs`、`locales/index.mjs`、`proxy.mjs`；支持读取 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY`（Node 22 `undici.ProxyAgent` 可用时自动走代理，否则直连 `fetch`）。

## 3. 文件变更清单

| 文件 | 变更类型 | 说明 |
| ----- | ----- | ----- |
| `lib/free-translator.js` | 新增（CJS） | 独立免登录 Google/Edge 三级回退翻译模块 |
| `lib/tt-core.js` | 修改 | 新增 `ENGINE_AGY`/`ENGINE_FREE`/`FREE_ENGINE_MODEL_KEY`/`TRANSLATION_ENGINES`、`settings.engine` 及 `getEffectiveModelKey(settings)` |
| `lib/tt-backend.js` | 修改 | `AgyTranslationService` 接入 `freeTranslator`；`engine === 'free'` 时跳过 `agy` CLI 与登录检测、复用 `TranslationCache`（以 `free:google` 隔离缓存键）与 `inflight` 去重、不累加 `usageTracker` |
| `lib/live-bridge.mjs` | 修改 | `/translate` 与 `/translate-batch` 透传 `engine: payload.engine` |
| `lib/tt-renderer.js` | 修改 | 设置面板新增「翻译引擎」下拉选择与说明；选 `free` 时置灰模型选择行；所有翻译/缓存键统一使用 `getEffectiveModelKey(settings)` 并透传 `engine` |
