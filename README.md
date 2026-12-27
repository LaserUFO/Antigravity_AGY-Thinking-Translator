# AGY Thinking Translator (`agy-thinking-translator`)

把 Google Antigravity 中模型的**思考过程、步骤标题和会话标题**翻译成你的语言；支持 **AI 翻译**（通过 `agy` CLI 复用 Antigravity 内置模型，无需第三方 API Key）、**自定义 API**（OpenAI 兼容协议，支持流式输出与本地模型）与 **机器翻译**（Google / Edge 免费通道，免登录、零配额消耗）三引擎自由切换。

本项目基于 [`buaazp/antigravity-thinking-translator`](https://github.com/buaazp/antigravity-thinking-translator)（v0.5.4，MIT）重构为 Antigravity **原生 Plugin + Sidecar** 形态并持续维护：不修改客户端安装文件，客户端升级后不会失效，可在「Customizations」中直接启用、停用或卸载。

> **开发说明**：本分支的重构、Bug 修复、性能优化与测试编写均在 **Google Antigravity** 中使用 **Gemini 4 系列模型**开发完成。

## 相对上游 v0.5.4 的主要改进

- **原生 Plugin + Sidecar 架构**：不再修改宿主核心安装包，启用即通过 `DevToolsActivePort` 热注入界面，停用或卸载时自动清理页面 DOM。
- **单次操作独立 Worker + 动态隔离全局插件**：每次翻译操作独占一个轻量 `agy` 会话（不带跨操作旧历史，用完即关），并在启动时自动屏蔽 `~/.gemini/config/` 中安装的其他插件、技能、规则与自定义 Agent（新装插件也会自动隔离），大幅降低每次请求的固定输入 Token 开销。
- **自动清理 CLI 临时会话**：翻译产生的 `~/.gemini/antigravity-cli` 会话目录与 `brain` 残留会在关闭时自动清理，并持久化待清理队列以防止异常中断遗留垃圾会话。
- **Windows 体验与稳定性修复**：修复官方 `agy models` 单制表符 `\t` 输出解析失败导致高频拉起子进程的问题、补充 `%LOCALAPPDATA%\agy\bin` 查找路径，以及关闭 Windows 下周期性拉起控制台窗口闪烁的问题。
- **多段翻译策略与用量统计**：默认「顺序整批」（整段思考按自然顺序合批翻译，上下文更连贯），支持切换原版「视口优先」；设置面板底部实时展示累计输入、缓存命中率与累计输出 Token（支持一键重置）。
- **新版客户端与鉴权防护（v1.0.1）**：兼容 Antigravity `2.40.0+` 将本地页面地址从 `https://127.0.0.1` 调整为 `http://127.0.0.1` 的注入场景，并在发起翻译前预检 `agy` CLI 登录状态，避免后台子进程未登录时拉起浏览器与等待超时。
- **双引擎翻译支持（v1.0.3）**：新增「机器翻译」（Google / Edge 三级免费通道自动回退，免登录、零配额、自动保护代码块/路径/URL、支持环境变量代理），可在设置中与「AI 翻译」随时切换。
- **自定义 API 翻译引擎**：新增「自定义 API」（OpenAI Chat Completions 兼容协议，支持 SSE 流式输出、`/models` 拉取模型、连接测试、Token 用量统计，兼容 DeepSeek / Gemini / OpenRouter 以及 Ollama / LM Studio 等本地免 Key 模型；本地回环地址自动绕过代理）。

## 功能

- **自动 / 手动翻译**：开启自动翻译后，展开的思考内容会自动翻译；关闭时界面保持原样，鼠标悬停在思考标题右侧即可手动翻译单段。
- **会话标题翻译**：可单独开关，关闭时悬停标题下方手动翻译。
- **两种显示方式**：「显示原文和译文」或「只显示译文」。
- **两种多段翻译策略**：
  - **顺序整批**（默认）：整段思考的所有段落按从上到下的顺序合并为单次操作翻译，上下文更连贯且最省额度。
  - **视口优先**：优先翻译当前可见段落，响应更快，但请求次数更多。
- **目标语言**：预设简体中文、繁體中文、日本語、한국어、Español、Français、Deutsch、Русский、Português，并可通过自定义输入框输入任意目标语言（`AI 翻译`）或按名称/代码实时查找 140+ 种支持语言（`机器翻译`，含英语、粤语、印地语、阿拉伯语等）。
- **三引擎选择**：
  - **AI 翻译**：使用 Antigravity 内置模型，上下文连贯、术语准确（消耗账号配额）。
  - **自定义 API**：直连 OpenAI 兼容接口（可配置 `Base URL`、`API Key`、`Model` 与可选的 `推理强度 reasoning_effort`，支持「拉取模型」和「测试连接」），不消耗 Antigravity 账号配额；推理模型将推理强度调低（如 `None` / `Minimal` / `Low`）可显著提速，不支持时会自动降级忽略；本地模型（如 Ollama / LM Studio）可将 `API Key` 留空，回环地址自动绕过代理。
  - **机器翻译**：使用 Google / Edge 免费通道，响应快、免登录、不消耗账号配额（自动保留代码块、路径、URL 等技术片段，支持 `HTTPS_PROXY`/`HTTP_PROXY` 环境变量代理）。
- **模型选择**：使用 `AI 翻译` 时，模型列表来自 `agy models`，可分别选择模型和思考等级；使用 `自定义 API` 时，可手动填写模型名或从 `/models` 拉取；切换为 `机器翻译` 时自动置灰。
- **本地译文缓存**：相同内容不会重复消耗额度，可一键清空。
- **额度消耗统计**：设置面板底部显示累计输入、缓存命中率和累计输出 Token，悬停可看明细，可随时重置。
- **6 种主题配色**，自动适配明暗主题。

## 运行前提

1. **使用「AI 翻译」需已安装并登录 `agy` CLI**（若仅使用「自定义 API」或「机器翻译」则免 `agy` CLI、免登录）：默认查找 `%LOCALAPPDATA%\agy\bin\agy.exe`、`%USERPROFILE%\.gemini\antigravity\bin` 与 `PATH`，也可用环境变量 `AG_TT_AGY_PATH` 指定路径。
2. **Node.js ≥ 22.4.0**（Sidecar 运行时）。
3. **Antigravity 开启本地 CDP 调试端口**（存在 `DevToolsActivePort`），插件通过它热注入聊天界面，详见下方指引。

## 开启 CDP 注入指引

由于本插件不改写 Antigravity 安装目录文件，而是通过 Chrome DevTools Protocol（CDP）仅在本机 `127.0.0.1` 回环注入界面，使用前需确保 Antigravity 带以下启动参数启动：

```text
--remote-debugging-port=0 --remote-debugging-address=127.0.0.1
```

> 说明：`--remote-debugging-port=0` 会由系统自动分配空闲随机端口，配合 `--remote-debugging-address=127.0.0.1` 仅监听本机回环地址，不对外网暴露。如果你之前安装并启用过其他同类 CDP 界面增强插件（例如 `antigravity-pulse`），快捷方式可能已经附带这两个参数。

### Windows

1. 找到桌面或开始菜单中的 Antigravity 快捷方式（通常为 `%USERPROFILE%\Desktop\Antigravity.lnk` 或 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Antigravity.lnk`）。
2. 右键「属性」→「快捷方式」标签页，在「**目标(T)**」末尾原有引号的**外面**加上一个空格和调试参数：
   ```text
   "...\Antigravity.exe" --remote-debugging-port=0 --remote-debugging-address=127.0.0.1
   ```
3. 点击确定保存后，**完全退出 Antigravity（包括右下角系统托盘图标）**，再通过修改后的快捷方式重新启动。
4. 也可先在 PowerShell 中直接带参数启动验证：
   ```powershell
   & "$env:LOCALAPPDATA\Programs\antigravity\Antigravity.exe" --remote-debugging-port=0 --remote-debugging-address=127.0.0.1
   ```

### macOS

完全退出 Antigravity 后，在终端使用以下命令启动（或写入个人启动脚本 / 快捷方式）：

```bash
open -a "Antigravity" --args --remote-debugging-port=0 --remote-debugging-address=127.0.0.1
```

### Linux

完全退出 Antigravity 后带参数启动，或把参数加到桌面 `.desktop` 文件的 `Exec=` 行末尾：

```bash
antigravity --remote-debugging-port=0 --remote-debugging-address=127.0.0.1
```

### 验证 CDP 端口是否开启成功

启动 Antigravity 后，确认对应用户数据目录下已生成 `DevToolsActivePort` 文件：

- **Windows**：`%APPDATA%\Antigravity\DevToolsActivePort`
- **macOS**：`~/Library/Application Support/Antigravity/DevToolsActivePort`
- **Linux**：`~/.config/Antigravity/DevToolsActivePort`

或者直接在 Antigravity 中打开 [AGY Thinking Translator](sidecar://agy-thinking-translator/translator/) 辅助面板，查看「CDP 调试挂载」状态显示为 `已挂载`。

## 安装

### 方式一：通过 AGY Market 安装（推荐）

在 Antigravity 中打开 AGY Market 的「链接添加」，填入本仓库地址即可预检安装并接收后续版本更新：

```text
https://github.com/LaserUFO/Antigravity_AGY-Thinking-Translator
```

### 方式二：通过源码或 CLI 安装

```bash
git clone https://github.com/LaserUFO/Antigravity_AGY-Thinking-Translator.git
cd Antigravity_AGY-Thinking-Translator

# 使用 Antigravity CLI 安装
agy plugin install .
# 或使用内置脚本安装到 ~/.gemini/config/plugins/agy-thinking-translator
node scripts/install-local.mjs
```

> 若从旧包名 `antigravity-thinking-translator` 迁移，请先在 Antigravity 的 **Customizations** 页面停用或卸载旧版插件再安装 `agy-thinking-translator`，避免两个副本同时向窗口注入界面；如需保留旧数据，可将 `~/.gemini/antigravity/sidecar_data/antigravity-thinking-translator/translator/data/` 下的 `settings.json`、`translation-cache.json`、`usage-stats.json` 复制到新插件对应目录。

### 方式三：手动下载 Release 压缩包

前往 GitHub **Releases** 下载 `agy-thinking-translator.zip`（或 `.tar.gz`），解压使目录结构为：

```text
~/.gemini/config/plugins/agy-thinking-translator/plugin.json
```

重启或在 **Customizations** 页面中启用即可。

## 使用

1. 启用插件后，窗口标题栏右侧会出现「**翻译**」按钮，左侧圆点表示状态：
   - 绿色：自动翻译已开启
   - 空心圆：手动模式（自动翻译关闭）
   - 闪烁：正在翻译
   - 红色：最近一次翻译出错（悬停查看原因）
2. 点击「翻译」打开设置面板，调整开关、语言、显示方式、策略、模型和配色。
3. 在 Antigravity 中打开 [AGY Thinking Translator](sidecar://agy-thinking-translator/translator/) 辅助面板，可查看挂载状态、`agy` CLI 路径，并手动重新挂载或清理缓存。

## 额度消耗说明

使用 **「AI 翻译」** 会消耗你 Antigravity 账号的模型配额（切换为 **「机器翻译」** 则完全不消耗配额）：

- **每次翻译操作启动一个独立的 `agy` 会话**，操作完成后立即关闭，不会把之前的翻译历史带进下一次请求；产生的临时 CLI 会话会自动删除。
- **每次操作约有 2.7K 输入 Token 的固定开销**（`agy` 运行时自身的系统提示词，目前无法关闭）。插件会在每次启动时动态扫描并排除 `~/.gemini/config/` 中已安装的全局插件、技能、规则与自定义 Agent。
- 因为每次操作都是新会话，**缓存命中率通常为 0%，这是正常的**；只有单段超长内容在同一会话内分块续翻时才会命中缓存。

省额度建议：

- 使用默认的「顺序整批」策略，让多个段落共享一次固定开销。
- 不需要时关闭「预译未展开的折叠思考」。
- 翻译对推理能力要求不高，可将思考等级调为 **Low**；思考 Token 计入输出，在配额折算中通常比输入更占额度。

## 隐私与本地数据

- 待翻译文本会按当前所选引擎发送到对应后端：「AI 翻译」通过 `agy` CLI 以你的账号发送给内置模型；「自定义 API」直接发送到你配置的 `Base URL`（`API Key` 仅保存在本地 `settings.json` 中，不会写入浏览器 `localStorage`）；「机器翻译」发送到 Google / Edge 免费通道。
- 设置、译文缓存和消耗统计保存在本地 Sidecar 数据目录中（默认 `~/.gemini/antigravity/sidecar_data/agy-thinking-translator/translator/data/`）：
  - `settings.json`：设置
  - `translation-cache.json`：译文缓存（最多 2000 条）
  - `usage-stats.json`：消耗统计
- 停用或卸载插件时，Sidecar 会停止，并自动移除已注入窗口的界面元素。

## 常见问题

- **标题栏没有出现「翻译」按钮**：确认已按上方「开启 CDP 注入指引」配置启动参数并重启 Antigravity；打开辅助面板查看是否检测到 `DevToolsActivePort`，必要时点击「重新挂载窗口」。
- **点翻译时跳到浏览器要求登录 / 显示授权 Key**：通常是 Antigravity 桌面端大版本更新后，本机 `agy` CLI 版本落后导致无法读取新版共享凭据。打开终端运行 `agy update` 将 CLI 同步到最新版即可恢复（多数情况下无需重新登录）；如仍提示未登录，再在终端执行 `agy`（或 `agy login`）完成授权。插件自 `v1.0.1` 起也会在译前自动检测该状态并直接提示，不再在后台弹浏览器和等待 60 秒超时。
- **提示找不到 `agy`**：确认已安装 `agy` CLI，或设置环境变量 `AG_TT_AGY_PATH` 指向 `agy.exe`。
- **模型列表不全**：在设置面板中点击「↻ 刷新」重新读取 `agy models`。

## 开发与校验

```bash
npm test                        # 运行单元测试
agy plugin validate --strict .  # 使用 Antigravity CLI 严格校验插件清单与组件
node scripts/install-local.mjs  # 安装到 ~/.gemini/config/plugins/agy-thinking-translator
node scripts/pack-release.mjs   # 生成 dist/agy-thinking-translator.{tar.gz,zip} 及 .sha256
```

> 在 Windows 上如果系统未单独安装 Node.js，可用 `%APPDATA%\Antigravity\bin\agy-node.cmd` 替代 `node` 执行脚本与测试。

主要目录：

| 路径 | 说明 |
| --- | --- |
| `plugin.json` | Antigravity 原生插件清单 |
| `sidecars/translator/` | Sidecar 入口（`main.mjs`）与辅助面板页面 |
| `skills/thinking-translator/` | 随插件提供的辅助技能 |
| `lib/tt-renderer.js` | 注入聊天窗口的界面与翻译调度 |
| `lib/tt-backend.js` | `agy` 调用、译文缓存、消耗统计、临时会话清理 |
| `lib/tt-core.js` | 设置、提示词、语言与配色等共享逻辑 |
| `lib/api-translator.js` | OpenAI 兼容自定义 API 引擎（SSE 流式、`/models` 拉取、连接测试、回环绕过代理） |
| `lib/free-translator.js` | 免登录 Google / Edge 翻译、技术 Markdown 掩码与代理回退 |
| `lib/live-bridge.mjs` | 页面与 Sidecar 之间的本地 HTTP 桥接 |
| `lib/cdp-injector.mjs` | 通过 CDP 将界面注入窗口 |

## 致谢与许可

- 核心思考翻译逻辑、提示词设计与界面代码源自 [`buaazp/antigravity-thinking-translator`](https://github.com/buaazp/antigravity-thinking-translator)（v0.5.4），基于 **MIT License** 开源，详见 [`LICENSE`](./LICENSE)。
- 本分支的原生 Plugin + Sidecar 改造、Bug 修复与性能优化在 **Google Antigravity** 中使用 **Gemini 4 系列模型**开发完成。
