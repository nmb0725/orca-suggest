import { createReadStream, existsSync, readdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { createInterface } from 'node:readline'
import { queryReadonlyRows, resolveOrcaAppDataDir } from './orca-active-tab'
import { type ContextCategoryItem, createEmptyContextUsage, roundPercent, toNonNegInt, toPosInt } from './shared'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function readCodexHandle(sessionId: string) {
  if (!UUID.test(sessionId)) return null
  const db = join(resolveOrcaAppDataDir(), 'agent-session-domain.db')
  if (!existsSync(db)) return null
  // /clear can replace the native thread while keeping the Orca tab.
  const [row] = await queryReadonlyRows(db, `
    SELECT json_extract(record_json, '$.providerHandleChain[#-1].handle.threadId') AS thread,
           json_extract(record_json, '$.providerHandleChain[#-1].codexRolloutSuffix') AS suffix
    FROM agent_session_records WHERE session_id = '${sessionId}'`).catch(() => [])
  if (typeof row?.thread !== 'string' || !UUID.test(row.thread)) return null
  return { threadId: row.thread.toLowerCase(), suffix: row.suffix }
}

function listDirectory(path: string): string[] {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

export async function resolveCodexRollout(id: string, suffix?: unknown): Promise<string | null> {
  if (!UUID.test(id)) return null
  const threadId = id.toLowerCase()
  const ending = `-${threadId}.jsonl`
  const home = process.env.CODEX_HOME?.trim() || join(homedir(), '.codex')
  const sessions = join(home, 'sessions')
  // Only a date and one rollout filename are valid beneath sessions.
  if (typeof suffix === 'string' && !suffix.includes('..') && /^\d{4}\/\d{2}\/\d{2}\/rollout-[\w.-]+$/i.test(suffix) &&
      suffix.toLowerCase().endsWith(ending)) {
    const path = join(sessions, suffix)
    try {
      const local = relative(realpathSync(sessions), realpathSync(path))
      if (!isAbsolute(local) && !local.startsWith('..') && local.toLowerCase().endsWith(ending)) {
        return path
      }
    } catch {
      // The active rollout may already have moved to the archive.
    }
  }
  const indexes = listDirectory(home)
    .filter(name => /^state_\d+\.sqlite$/.test(name))
    .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  for (const name of indexes) {
    const [row] = await queryReadonlyRows(join(home, name),
      `SELECT rollout_path FROM threads WHERE id = '${threadId}'`
    ).catch(() => [])
    const path = row?.rollout_path
    if (typeof path === 'string' && path.toLowerCase().endsWith(ending) && existsSync(path)) {
      return path
    }
  }

  // Before the index is updated, UUIDv7 gives the creation date. Check adjacent
  // days too, as rollout directories use the writer's local time zone.
  if (threadId[14] !== '7') return null
  const timestamp = parseInt(threadId.replaceAll('-', '').slice(0, 12), 16)
  for (const offset of [0, -1, 1]) {
    const date = new Date(timestamp + offset * 86400000).toISOString().slice(0, 10)
    const dir = join(sessions, ...date.split('-'))
    const file = listDirectory(dir).find(name => name.toLowerCase().endsWith(ending))
    if (file) return join(dir, file)
  }
  return null
}

const TOOL_TYPES = new Set(['function_call', 'custom_tool_call', 'web_search_call', 'local_shell_call'])

function textBytes(content: unknown): number {
  if (typeof content === 'string') return Buffer.byteLength(content)
  if (!Array.isArray(content)) return 0
  let bytes = 0
  for (const part of content) {
    const text = typeof part === 'string' ? part : part?.text
    if (typeof text === 'string') bytes += Buffer.byteLength(text)
  }
  return bytes
}

function inputWeights() {
  return { 系统提示词: 0, 用户消息: 0, 工具结果: 0, 其他输入: 0 }
}

// UTF-8 lengths are relative weights. Leave room for unlogged inputs when
// visible text accounts for only a small part of the reported token count.
function estimateInput(weights: ReturnType<typeof inputWeights>, prompt: number) {
  const bytes = Object.values(weights).reduce((sum, n) => sum + n, 0)
  if (!bytes || !prompt) return
  const denominator = Math.max(bytes, prompt * 4)
  const adjusted = { ...weights, 其他输入: weights.其他输入 + denominator - bytes }
  const items: ContextCategoryItem[] = []
  let cumulative = 0
  let assigned = 0
  for (const [label, weight] of Object.entries(adjusted)) {
    cumulative += weight
    const end = Math.round(prompt * cumulative / denominator)
    const tokens = end - assigned
    if (tokens) items.push({ label, tokens, percent: tokens / prompt * 100 })
    assigned = end
  }
  return items
}

export async function parseCodexRollout(path: string) {
  const usage = createEmptyContextUsage('等待 Codex 返回上下文用量')
  usage.source = 'codex'
  usage.modelLabel = 'Codex'
  let starts = 0
  let userMessages = 0
  let pendingCompact: 'record' | 'event' | null = null
  let windowSize = 0
  let baseInstructions = ''
  let weights = inputWeights()
  let latestInput = inputWeights()
  let promptTokens = 0
  let requestInput: ReturnType<typeof inputWeights> | null = null
  let newRequest = true
  let output = 0
  let cached: number | null = null

  function countInput(item: {
    type?: string
    role?: string
    content?: unknown
    output?: unknown
    arguments?: unknown
    input?: unknown
  }, history = false, lineBytes?: number) {
    if (item.type === 'message') {
      const content = item.content
      const bytes = textBytes(content)
      const first = Array.isArray(content) ? content[0]?.text : content
      if (item.role === 'system' || item.role === 'developer') {
        // Some rollouts repeat session_meta.base_instructions as a developer message.
        weights.系统提示词 += first === baseInstructions ? bytes - textBytes(first) : bytes
      } else if (item.role === 'user') {
        // Codex wraps workspace metadata in a user-role message.
        if (typeof first === 'string' && first.startsWith('<environment_context>')) {
          weights.其他输入 += bytes
        } else {
          weights.用户消息 += bytes
          if (!history) userMessages++
        }
      } else {
        weights.其他输入 += bytes
      }
    } else if (item.type === 'additional_tools') {
      weights.其他输入 += lineBytes ?? Buffer.byteLength(JSON.stringify(item))
    } else if (item.type && TOOL_TYPES.has(item.type)) {
      weights.其他输入 += textBytes(item.arguments ?? item.input)
    } else if (typeof item.type === 'string' && item.type.endsWith('_call_output')) {
      weights.工具结果 += textBytes(item.output)
    }
  }

  const input = createReadStream(path, { encoding: 'utf8' })
  const lines = createInterface({ input, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      let record
      try {
        record = JSON.parse(line)
      } catch {
        continue // The writer may still be appending the last line.
      }
      const p = record?.payload
      if (!p) continue
      if (record.type === 'session_meta') {
        const instructions = p.base_instructions?.text ?? p.base_instructions
        if (typeof instructions === 'string') {
          weights.系统提示词 += textBytes(instructions) - textBytes(baseInstructions)
          baseInstructions = instructions
        }
        continue
      }
      if (record.type === 'compacted' ||
          (record.type === 'event_msg' && p.type === 'context_compacted')) {
        // Either marker may appear alone or the two may appear in either order.
        const marker = record.type === 'compacted' ? 'record' : 'event'
        const pair: boolean = pendingCompact !== null && pendingCompact !== marker
        if (!pair) usage.compactions++
        pendingCompact = pair ? null : marker
        if (!pair || marker === 'record') {
          weights = inputWeights()
          weights.系统提示词 = textBytes(baseInstructions)
          if (Array.isArray(p.replacement_history)) {
            for (const item of p.replacement_history) {
              if (item) countInput(item, true)
            }
          } else {
            weights.其他输入 = textBytes(p.message)
          }
        }
        requestInput = null
        newRequest = true
        usage.available = false
        continue
      }
      if (record.type === 'response_item') {
        pendingCompact = null
        const toolCall = TOOL_TYPES.has(p.type)
        if (toolCall) usage.toolCount++
        if (p.role === 'assistant' || toolCall) requestInput ??= { ...weights }
        if (p.role === 'user') newRequest = true
        countInput(p, false, p.type === 'additional_tools' ? Buffer.byteLength(line) : undefined)
        continue
      }
      if (record.type === 'turn_context' || record.type === 'token_usage_record') {
        if (typeof p.model === 'string' && p.model) usage.modelLabel = p.model
      }
      if (record.type === 'event_msg' && p.type === 'task_started') {
        starts++
        newRequest = true
        windowSize = toPosInt(p.model_context_window) ?? windowSize
      }

      // Thread totals repeatedly include earlier prompts. Only the latest
      // inference describes the current context; cached tokens are part of input.
      const info = record.type === 'event_msg' && p.type === 'token_count' ? p.info : null
      const last = info?.last_token_usage ?? (record.type === 'token_usage_record' ? p.usage : null)
      if (!last) continue
      windowSize = toPosInt(info?.model_context_window) ?? windowSize
      const prompt = toNonNegInt(last.input_tokens) ?? 0
      const completion = toNonNegInt(last.output_tokens) ?? 0
      const total = toPosInt(last.total_tokens) ?? prompt + completion
      if (!total) continue
      // A tool result can arrive between token_usage_record and its matching
      // token_count. It belongs to the next request, as does this reply.
      pendingCompact = null
      const duplicate = info && !newRequest && !requestInput && prompt === promptTokens &&
        completion === output && total === usage.usedTokens
      newRequest = false
      if (!duplicate) {
        latestInput = requestInput ?? { ...weights }
        requestInput = null
      }
      promptTokens = prompt
      output = completion
      const rawCache = toNonNegInt(last.cached_input_tokens)
      if (rawCache !== null && rawCache <= prompt) cached = rawCache
      else if (!duplicate) cached = null
      usage.available = true
      usage.usedTokens = total
      usage.maxTokens = windowSize
      usage.cacheHitPercent = prompt && cached !== null ? cached / prompt * 100 : null
    }
  } finally {
    input.destroy()
  }
  if (!usage.available) return createEmptyContextUsage('等待 Codex 返回上下文用量')
  const { usedTokens, maxTokens } = usage
  usage.usedPercent = maxTokens ? roundPercent(usedTokens / maxTokens * 100) : null
  usage.freeTokens = maxTokens ? Math.max(0, maxTokens - usedTokens) : null
  if (promptTokens + output === usedTokens) {
    const items: [string, number][] = cached === null
      ? [['本次输入', promptTokens]]
      : [['缓存输入', cached], ['未缓存输入', promptTokens - cached]]
    items.push(['本次输出', output])
    for (const [label, tokens] of items) {
      if (tokens) usage.categories.push({ label, tokens, percent: tokens / usedTokens * 100 })
    }
  }
  usage.unavailableReason = ''
  usage.estimatedInput = estimateInput(latestInput, promptTokens)
  usage.turnCount = starts || userMessages
  return usage
}
