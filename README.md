# Local Suggest

> 用本地 OpenAI 兼容模型,在右侧面板预测你的下一句回复 —— 并附带按会话的上下文健康仪表盘。
>
> Predict your next prompt in a right-sidebar panel using a local OpenAI-compatible model — with a per-session context-health dashboard.

![Local Suggest](docs/social-preview.png)

Orca 插件:读取当前会话上下文,在右侧面板用**本地 OpenAI 兼容模型**预测你的下一句回复,并附带多会话上下文健康面板(token 用量、压缩建议)。轻量会话指令由所选 Agent 的模型处理，可使用本地或云端服务。

An Orca plugin that reads your current session context and **predicts your next reply with a local OpenAI-compatible model** in a right-sidebar panel, alongside a multi-session context-health dashboard (token usage, compaction advice). Helper prompts use the selected agent’s model, which may run locally or in the cloud.

## 新功能 What's New(0.2.x)

### 轻量模型 / Helper models

在常用指令设置中选择 Orca 列出的 Agent 和模型。默认跟随 Orca 的默认 Agent，使用该 Agent 的默认模型。仅在打开设置或手动刷新时查询模型。DSH 保留原有匹配方式，其他 Agent 自动复用本次插件运行期间为该配置启动的会话，也可以手动指定会话。

Choose an agent and model in Quick Prompts settings. By default, new chats use Orca’s default agent and its default model. The catalog loads on opening settings or manual refresh. DSH retains model matching. For other agents, automatic reuse is limited to chats started for that selection during the current plugin run. You can also pin an existing chat.

### 0.2.12 · 轻量会话模型下拉选择 / DSH model picker

点「常用指令」右上角 ⚙，在「轻量模型 (DSH)」中选择当前工作区可用的模型。选择后自动保存为所有工作区的轻量模型，已指定的会话保持不变。列表在展开设置时加载，也可手动刷新。找不到模型时选「自定义输入」，填写 `provider/model` 后保存。

Open ⚙ in Quick Prompts to choose a DSH model available in the current workspace. The selection saves immediately across workspaces. Pinned sessions stay pinned. The list loads when you open settings and can be refreshed manually. To use an unlisted model, choose custom input and save its `provider/model` ID.

![轻量会话模型下拉选择](docs/screenshots/quick-prompts.png)

### 面板内嵌模型设置与连接自检 / Inline model settings & connection test

不必离开面板去改设置:点「下一步预测」右上角 ⚙ 展开内嵌表单,直接修改接口地址 / 模型名 / 思考深度 / API Key,一键**测试连接**并点选服务端可用模型;当预测失败时,面板会显示「设置模型」引导按钮,保存后立即自动重试。

Never leave the panel to reconfigure: press ⚙ beside "Next prediction" to open an inline form for Base URL / model / thinking effort / API key, run a one-click **connection test**, and pick any model the server offers. When a prediction fails, a "Set up model" button appears right in the panel — save and it retries immediately.

![面板内嵌模型设置](docs/screenshots/model-settings.png)

### 常用指令内嵌管理 / Inline quick-prompt management

「常用指令」卡片右上角 ⚙ 可直接在面板内增删指令(每组上限 12 条,自动同步到 Orca 插件设置,可一键恢复默认);卡片顶部可在「点按直发 / 点按填草稿」两种模式间切换。

Press ⚙ on the Quick Prompts card to add or remove prompts inside the panel (up to 12 per group, synced to the plugin settings, one click to restore defaults). Toggle the card between "tap to send" and "tap to fill draft" modes.

![常用指令内嵌管理（含轻量会话模型选择）](docs/screenshots/quick-prompts.png)

### 轻量会话指令:后台会话代跑 / Helper quick prompts run in a background session

「常用指令」卡片新增「轻量会话」分组:指令一键发往**当前工作区匹配的后台会话**,不占用主会话上下文。后台会话按模型规格(如 `omlx/qw38`)自动定位,不存在时后台新建,也可在下拉框里钉住指定会话;涉及远程写入的指令(推送 / 发布 / 强推等)需**两步确认**(4 秒窗口)才会发送。新增设置 `helperQuickPrompts`(指令列表)与 `helperModel`(后台会话模型)。

A new "Helper" group on the Quick Prompts card: one tap dispatches the prompt to a **background session** matching the current workspace — the main session's context stays untouched. The session is resolved by model spec (e.g. `omlx/qw38`), created on demand if missing, or pinned to a specific session via a picker. Prompts that touch remote writes (push / publish / force-push …) require a **two-step confirm** (4-second window) before dispatching. New settings: `helperQuickPrompts` and `helperModel`.

### 预测卡片增强:草稿编辑、备选夹、快捷采纳 / Richer prediction cards

每条预测支持**发送 / 支线（`/btw`） / 轻量 / 编辑草稿 / 钉住 / 复制**（操作栏瘦身为左侧主动作、右侧 `✎ / ☆ / 复制` 图标）；钉住后进入「备选夹」长期留存,不会被下一轮预测刷掉（备选夹支持单条「追加草稿」及 2 条以上按钉住顺序「合并发送」）。底部草稿框可把预测改两字再发或点「支线」发 `/btw`（不污染主会话上下文，`Cmd/Ctrl+Enter` 发送）。快捷键:`⌘⇧.` / `⌘⇧]`(macOS)、`Ctrl+Shift+.` / `Ctrl+Shift+]`(Windows & Linux)。

Every prediction supports **send / `/btw` side question / helper / edit-as-draft / pin / copy** (compact action bar with `✎ / ☆ / copy` icons on the right). Pinned items live in a "Shortlist" bin that survives the next prediction round, supporting per-item "append to draft" and merging 2+ pinned items to send together in pin order. The draft box lets you tweak a prediction or send a `/btw` side question without polluting the main session context (`Cmd/Ctrl+Enter` to send). Keybindings: `⌘⇧.` / `⌘⇧]` (macOS), `Ctrl+Shift+.` / `Ctrl+Shift+]` (Windows & Linux).

![预测面板全景](docs/screenshots/panel-dark.png)

### 更多可靠性与性能改进 / Reliability & performance

- **Windows / Linux 全兼容**:自动定位 Orca CLI,内置 `node:sqlite` 读取活动标签页(回退 `sqlite3` CLI),UTF-8 剪贴板写入。Full cross-platform support with automatic Orca CLI discovery, built-in `node:sqlite` active-tab reading, and UTF-8 clipboard.
- **纯文本容错回退**:模型不按 JSON 输出时,按行容错解析,不再整轮失败。Plain-text fallback: non-JSON model output is parsed line-by-line instead of failing the round.
- **零位移反馈**:toast / 状态提示不再引起布局跳动。Zero-shift feedback: status toasts no longer cause layout jitter.
- **性能**:缓存 Agent/工作区查询、AGY 上下文进程内解析。Cached agent/workspace lookups and in-process AGY context parsing.
- **底部状态栏入口**:任务栏底部常驻「💡 预测」一键直达面板，平时保持精简，在断连或上下文 ≥80% 时自动高亮提示。Persistent "💡 预测" status-bar shortcut opens the panel directly; stays minimal when idle and highlights on disconnect or ≥80% context usage.
- **压缩后显示更准**:DSH 会话压缩后显示「等待下一轮」而非过期 token 用量;压缩 / 系统提示重置后权重与百分比清零。Compacted DSH sessions now show "waiting for next turn" instead of stale token usage; weights and percentages reset after compaction or a system-prompt reset.

## 核心亮点 Highlights

- **输入框意图预测**:按当前对话上下文预测下 3 条回复,一键发送 / 填入草稿 / 复制,支持 JSON 与纯文本按行容错解析,附带备选夹钉住留存。
  Predicts your next 3 replies from the current conversation — send, fill-as-draft, or copy in one click, with tolerant JSON / plain-text parsing and a persistent shortlist.
- **多会话上下文健康卡片**:按标签页自动追踪各会话 token 用量与健康档位(健康 / 偏高 / 建议压缩 / 即将压缩),支持展开「查看上下文组成」分类占用,支持 AGY `/compact` 与 DSH 准压缩接力(生成交接摘要 → 提取 → 开启新会话)。
  Per-tab context-health cards: token usage and health tiers (healthy / elevated / compact soon / compacting) for every session, an expandable context-composition breakdown, plus AGY `/compact` and the 3-step DSH quasi-compact handoff (summarize → extract → resume in a fresh session).
- **常用指令内嵌管理**:面板顶部「点按直发 / 点按填草稿」切换,⚙ 内增删指令或恢复默认(上限 12 条,同步至 Orca 插件设置)。
  Manage quick prompts inside the panel: send/draft toggle, add or remove entries, restore defaults — synced to plugin settings.
- **轻量会话指令**:常用指令可发往工作区匹配模型的后台会话,与主会话并行不互扰;远程写入指令两步确认。
  Helper quick prompts dispatch to a background session matching the workspace model — runs alongside the main session without touching its context; remote-write prompts require a two-step confirm.
- **本地预测**：兼容 OpenAI 兼容服务（Ollama、LM Studio、OMLX 等），可在面板内修改预测服务地址、模型和 Key。
  Configure a local OpenAI-compatible prediction server (Ollama, LM Studio, OMLX, …), model and API key directly in the panel.
- **跨平台支持**:macOS / Windows / Linux。Cross-platform: macOS / Windows / Linux.

## 界面一览 Screenshots

| 预测面板全景<br>Main panel | 内嵌模型设置<br>Inline model settings | 常用指令与轻量模型<br>Quick prompts & helper model |
| --- | --- | --- |
| ![主面板](docs/screenshots/panel-dark.png) | ![模型设置](docs/screenshots/model-settings.png) | ![常用指令与轻量模型](docs/screenshots/quick-prompts.png) |

## 快速开始 Quick Start

1. 启动一个本地 OpenAI 兼容服务(如 Ollama 的 `http://127.0.0.1:11434/v1`,或 `http://127.0.0.1:8000/v1` 上的本地推理服务)。
   Start any local OpenAI-compatible server (e.g. Ollama at `http://127.0.0.1:11434/v1`, or a local inference service on `http://127.0.0.1:8000/v1`).
2. 安装或加载插件(要求 Orca `>=1.4.300`):Install or load the plugin (requires Orca `>=1.4.300`):

   ```bash
   # 从 GitHub 安装并跟踪 main 分支 / Install from GitHub, tracking main
   orca plugin install nmb0725/orca-suggest --ref main

   # 本地开发模式 / Local development mode
   orca plugin dev /path/to/orca-suggest    # 热重载 / hot reload
   orca plugin check /path/to/orca-suggest  # 校验 manifest 与面板渲染 / validate manifest & panel render
   ```

3. 打开右侧栏「预测」面板,在 Orca 插件设置里或直接点击面板右上角 **⚙** 配置 `baseUrl` / `model` / `apiKey`(支持一键测试连接并拉取模型列表)即可使用。
   Open the "Prediction" panel in the right sidebar and configure `baseUrl` / `model` / `apiKey` in the plugin settings or via the panel's **⚙** (with one-click connection test and model list) — you're ready.

## 设置 Settings

| 键 Key | 说明 Description | 默认值 Default |
| --- | --- | --- |
| `baseUrl` | OpenAI 兼容接口地址 / OpenAI-compatible endpoint | `http://127.0.0.1:8000/v1` |
| `model` | 预测用模型 ID / Model ID used for predictions | `qw38` |
| `thinkingEffort` | 预测思考深度 / Thinking effort for predictions (`off` / `default` / `low` / `medium` / `high`)。开启后自动放宽上下文、输出上限与超时 / Non-`off` modes widen context, token budget, and timeout | `off` |
| `apiKey` | 可选;留空自动读取本机 `OMLX_API_KEY`,免鉴权服务(如 Ollama)留空即可 / Optional; falls back to local `OMLX_API_KEY`; leave empty for auth-free servers (e.g. Ollama) | 空 empty |
| `quickPrompts` | 快捷指令,用 `\|` 或换行分隔(也可直接在面板内管理) / Quick prompts, separated by `\|` or newlines (also editable in-panel) | `继续\|先给方案别改代码\|跑测试验证\|总结本次改动` |
| `helperQuickPrompts` | 轻量会话指令,用 `\|` 或换行分隔;留空隐藏轻量分组(也可在面板内管理) / Helper quick prompts, separated by `\|` or newlines; empty hides the helper group (also editable in-panel) | `检查改动并 commit\|推送当前分支 (push)` |
| `helperModel` | 轻量会话模型 / Helper model。`@default` 跟随 Orca 默认 Agent；`@agent` 用该 Agent 默认模型；`@agent/model` 指定模型；DSH 用 `provider/model`，留空用 DSH 默认 / `@default` follows Orca's default agent; `@agent` uses that agent's default model; `@agent/model` picks a model; DSH accepts `provider/model` or empty for its default | `@default` |

## 项目结构 Structure

- `worker.ts` — 插件主进程:预测请求、设置读写、连接测试、准压缩接力、轻量会话调度、跨平台 CLI 与剪贴板 / Worker: predictions, settings, connection test, quasi-compact handoff, helper-session dispatch, cross-platform CLI & clipboard
- `panel.tsx` — 侧边栏面板 UI(预测列表、内嵌模型设置、常用指令与轻量会话分组、会话 tab、上下文健康卡片) / Sidebar panel UI: prediction cards, inline model settings, quick-prompt & helper groups, session tabs, context-health cards
- `context-readers.ts` / `dsh-context.ts` — 各 Agent(AGY / DSH 等)上下文与 token 用量采集 / Per-agent (AGY / DSH …) context & token-usage collection
- `orca-active-tab.ts` — 活动标签页跟踪(优先 `node:sqlite`,回退 `sqlite3` CLI) / Active-tab tracking (`node:sqlite` first, `sqlite3` CLI fallback)
- `shared.ts` — 共享类型、容错解析与错误分类/校验工具 / Shared types, tolerant parsing, error classification & validation
