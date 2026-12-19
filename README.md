# Local Suggest

> Predict your next prompt in a right-sidebar panel using a local OpenAI-compatible model — with a per-session context-health dashboard.

![Local Suggest](docs/social-preview.png)

Orca 插件:读取当前会话上下文,在右侧面板用**本地 OpenAI 兼容模型**预测你的下一句回复,并附带多会话上下文健康面板(token 用量、压缩建议)。全部推理在本机完成,对话内容不出机器。

## 核心亮点

- **输入框意图预测**:按当前对话上下文预测下 3 条回复,支持一键发送 / 填入草稿 / 复制(macOS `⌘⇧.` / `⌘⇧]`,Windows & Linux `Ctrl+Shift+.` / `Ctrl+Shift+]`),支持 JSON 与纯文本按行容错解析,附带备选夹钉住留存。
- **多会话上下文健康卡片**:按标签页自动追踪各会话 token 用量与健康档位(健康 / 偏高 / 建议压缩 / 即将压缩),支持 AGY `/compact` 与 DSH 准压缩接力。
- **常用指令内嵌管理**:面板顶部支持切换「点按直发 / 点按填草稿」,点右上角 ⚙ 可直接在面板内增删指令或恢复默认(上限 12 条,同步至 Orca 插件设置)。
- **面板内嵌模型配置与完全本地推理**:兼容任意 OpenAI 兼容服务(Ollama、LM Studio、OMLX 等);右上角 ⚙ 或连接异常时的「设置模型」按钮可直接在面板内修改地址/模型/Key、一键测试连接并点选服务端可用模型,保存后立即重试。
- **跨平台支持**:支持 macOS / Windows / Linux(自动定位 Orca CLI、内置 `node:sqlite` 读取活动标签页、UTF-8 剪贴板)。

## 快速开始

1. 启动一个本地 OpenAI 兼容服务(如 Ollama 的 `http://127.0.0.1:11434/v1`,或 `http://127.0.0.1:8000/v1` 上的本地推理服务)。
2. 安装或加载插件(要求 Orca `>=1.4.300`):

   ```bash
   # 从 GitHub 安装并跟踪 main 分支
   orca plugin install nmb0725/orca-suggest --ref main

   # 本地开发模式
   orca plugin dev /path/to/orca-suggest    # 开发模式热重载
   orca plugin check /path/to/orca-suggest  # 校验 manifest 与面板渲染
   ```

3. 打开右侧栏「预测」面板,在 Orca 插件设置里或直接点击面板右上角 **⚙** 配置 `baseUrl` / `model` / `apiKey`(支持一键测试连接并拉取模型列表)即可使用。

## 设置

| 键 | 说明 | 默认值 |
| --- | --- | --- |
| `baseUrl` | OpenAI 兼容接口地址 | `http://127.0.0.1:8000/v1` |
| `model` | 预测用模型 ID | `qw38` |
| `apiKey` | 可选;留空时自动读取本机 `OMLX_API_KEY`,免鉴权服务(如 Ollama)留空即可 | 空 |
| `quickPrompts` | 快捷指令,用 `\|` 或换行分隔(也可直接在面板内管理) | `继续\|先给方案别改代码\|跑测试验证\|总结本次改动` |

## 结构

- `worker.ts` — 插件主进程:预测请求、设置读写、连接测试、跨平台 CLI 与剪贴板
- `panel.tsx` — 侧边栏面板 UI(预测列表、内嵌模型设置、常用指令编辑、会话 tab、上下文健康卡片)
- `context-readers.ts` / `dsh-context.ts` — 各 Agent(AGY / DSH 等)上下文与 token 用量采集
- `orca-active-tab.ts` — 活动标签页跟踪(优先 `node:sqlite`,回退 `sqlite3` CLI)
- `shared.ts` — 共享类型、容错解析与错误分类/校验工具