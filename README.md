# Local Suggest

Orca 插件：在右侧面板中根据对话上下文，用本地 OpenAI 兼容模型**预测你的下一句回复**，并附带多会话上下文健康度面板。

## 功能

- **输入框意图预测**：读取当前会话上下文，调用本地模型预测你接下来要说的话，一键发送 / 填入草稿 / 复制（快捷键 `⌘⇧.` 采纳，`⌘⇧]` 切换下一条）。
- **多会话上下文卡片**：按标签页展示各会话的 token 用量与健康档位（健康 / 偏高 / 建议压缩 / 即将压缩），支持一键压缩。
- **快捷指令**：面板顶部可配置常用指令（如 `继续|先给方案别改代码|跑测试验证|总结本次改动`），一键发送。

## 设置

| 键 | 说明 | 默认值 |
| --- | --- | --- |
| `baseUrl` | OpenAI 兼容接口地址 | `http://127.0.0.1:8000/v1` |
| `model` | 预测用模型 ID | `qw38` |
| `apiKey` | 可选；留空时自动读取本机 `OMLX_API_KEY`，免鉴权服务（如 Ollama）留空即可 | 空 |
| `quickPrompts` | 快捷指令，用 `\|` 或换行分隔 | `继续\|先给方案别改代码\|跑测试验证\|总结本次改动` |

## 安装 / 开发

```bash
# 开发模式热重载
orca plugin dev /path/to/orca-suggest

# 校验
orca plugin check /path/to/orca-suggest
```

要求 Orca `>=1.4.300`。

## 结构

- `worker.ts` — 插件主进程：预测请求、上下文读取、设置解析
- `panel.tsx` — 侧边栏面板 UI（预测列表、会话 tab、上下文健康卡片）
- `context-readers.ts` / `dsh-context.ts` — 各 Agent（AGY / DSH 等）上下文与 token 用量采集
- `orca-active-tab.ts` — 活动标签页跟踪
- `shared.ts` — 共享类型
