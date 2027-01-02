export type WorkspaceStatus = 'idle' | 'working' | 'loading' | 'ready' | 'error'

export type PredictionErrorKind = 'connection' | 'model' | 'other' | null

export type PredictionThinkingEffort = 'off' | 'default' | 'low' | 'medium' | 'high'

export const DEFAULT_THINKING_EFFORT: PredictionThinkingEffort = 'off'

export const THINKING_EFFORT_OPTIONS: readonly {
  value: PredictionThinkingEffort
  label: string
}[] = [
  { value: 'off', label: '关闭 (极速)' },
  { value: 'default', label: '服务端默认 (不传参数)' },
  { value: 'low', label: '低 (轻度推理)' },
  { value: 'medium', label: '中 (深度推理)' },
  { value: 'high', label: '高 (最深推理)' }
]

const THINKING_EFFORT_SHORT_LABELS: Record<PredictionThinkingEffort, string> = {
  off: '',
  default: '默认',
  low: '低',
  medium: '中',
  high: '高'
}

export type PredictionProfile = {
  effort: PredictionThinkingEffort
  deep: boolean
  maxTokens: number
  timeoutMs: number
  temperature: number
  readEntryLimit: number
  maxContextMessages: number
  earlierHead: number
  earlierTail: number
  latestHead: number
  latestTail: number
  terminalLines: number
  terminalChars: number
}

const THINKING_EFFORT_SET = new Set<string>(THINKING_EFFORT_OPTIONS.map((item) => item.value))

export function normalizeThinkingEffort(raw: unknown): PredictionThinkingEffort {
  if (typeof raw !== 'string') return DEFAULT_THINKING_EFFORT
  const norm = raw.trim().toLowerCase()
  return THINKING_EFFORT_SET.has(norm) ? (norm as PredictionThinkingEffort) : DEFAULT_THINKING_EFFORT
}

export function formatThinkingEffortShort(effort: PredictionThinkingEffort): string {
  return THINKING_EFFORT_SHORT_LABELS[effort] ?? ''
}

const DEEP_MEDIUM_CONTEXT = {
  deep: true,
  temperature: 0.55,
  readEntryLimit: 80,
  maxContextMessages: 6,
  earlierHead: 380,
  earlierTail: 420,
  latestHead: 1400,
  latestTail: 2200,
  terminalLines: 120,
  terminalChars: 3200
}

const PREDICTION_PROFILES: Record<PredictionThinkingEffort, PredictionProfile> = {
  off: {
    effort: 'off',
    deep: false,
    maxTokens: 300,
    timeoutMs: 8000,
    temperature: 0.25,
    readEntryLimit: 40,
    maxContextMessages: 4,
    earlierHead: 160,
    earlierTail: 190,
    latestHead: 650,
    latestTail: 950,
    terminalLines: 80,
    terminalChars: 1600
  },
  default: { effort: 'default', maxTokens: 2560, timeoutMs: 40000, ...DEEP_MEDIUM_CONTEXT },
  low: { effort: 'low', maxTokens: 1536, timeoutMs: 25000, ...DEEP_MEDIUM_CONTEXT },
  medium: { effort: 'medium', maxTokens: 3072, timeoutMs: 45000, ...DEEP_MEDIUM_CONTEXT },
  high: {
    effort: 'high',
    deep: true,
    maxTokens: 6144,
    timeoutMs: 65000,
    temperature: 0.55,
    readEntryLimit: 80,
    maxContextMessages: 8,
    earlierHead: 450,
    earlierTail: 550,
    latestHead: 2000,
    latestTail: 3000,
    terminalLines: 160,
    terminalChars: 4400
  }
}

export function getPredictionProfile(effort: PredictionThinkingEffort): PredictionProfile {
  return PREDICTION_PROFILES[effort] ?? PREDICTION_PROFILES.off
}

export type ModelSettingsInfo = {
  baseUrl: string
  model: string
  apiKey: string
  hasFallbackApiKey: boolean
  thinkingEffort: PredictionThinkingEffort
}

export type TestConnectionResult = {
  ok: boolean
  models: string[]
  durationMs: number
  message: string
}

export type PredictionStats = {
  promptTokens: number | null
  completionTokens: number | null
  totalTokens: number | null
  contextMessages: number | null
  contextChars: number
  durationMs: number
}

export type WorkspaceGitStatus = {
  workspaceName: string
  branch: string
  isGit: boolean
  dirtyTotal: number
  staged: number
  modified: number
  untracked: number
  ahead: number
  behind: number
  terminalCount: number
  unavailable: boolean
}

export type ContextCategoryItem = {
  label: string
  tokens: number
  percent: number | null
}

export type ContextModelItem = {
  shortName: string
  usedTokens: number
  maxTokens: number
  usedPercent: number | null
}

export type ConversationContextUsage = {
  available: boolean
  source: 'antigravity' | 'dsh' | 'codex' | 'orca-session' | 'none'
  modelLabel: string
  usedTokens: number
  maxTokens: number
  usedPercent: number | null
  freeTokens: number | null
  cacheHitPercent: number | null
  lastTtftMs: number | null
  turnCount: number
  toolCount: number
  compactions: number
  models: ContextModelItem[]
  /** Latest request, as a share of input plus output. */
  categories: ContextCategoryItem[]
  /** Relative shares of input alone, excluding free window space. */
  estimatedInput?: ContextCategoryItem[]
  threadId?: string
  unavailableReason: string
}

export type ContextAction = {
  command: '/compact' | 'dsh-quasi-compact'
  label: string
  confirmLabel: string
  agent: string
}

export type WorkspaceSessionItem = {
  orcaSessionId: string
  agent: string
  label: string
  active: boolean
}

export type HelperModelOption = { value: string; label: string }

export type HelperTargetSessionItem = {
  orcaSessionId: string
  label: string
  modelLabel: string
  state: string
}

export type HelperTargetInfo = {
  model: string
  mode: 'auto' | 'pinned'
  pinnedSessionId: string | null
  resolvedSessionId: string | null
  resolvedLabel: string
  resolvedState: string | null
  sessions: HelperTargetSessionItem[]
  unavailableReason: string
}

export type PanelSnapshot = {
  status: WorkspaceStatus
  targetKind: 'chat' | 'terminal' | null
  model: string
  suggestions: string[]
  selectedIndex: number
  notice: string
  stats: PredictionStats | null
  quickPrompts: string[]
  helperQuickPrompts: string[]
  helperModel: string
  helperTarget: HelperTargetInfo | null
  workspace: WorkspaceGitStatus | null
  pinned: string[]
  contextUsage: ConversationContextUsage | null
  workspaceKey: string | null
  contextAction: ContextAction | null
  quasiCompacting: boolean
  handoffDraft: { id: number; text: string } | null
  sessions: WorkspaceSessionItem[]
  activeSessionId: string | null
  modKey?: 'Cmd' | 'Ctrl'
  baseUrl?: string
  thinkingEffort?: PredictionThinkingEffort
  errorKind?: PredictionErrorKind
}

export const DEFAULT_BASE_URL = 'http://127.0.0.1:8000/v1'
export const DEFAULT_MODEL = 'qw38'
export const DEFAULT_QUICK_PROMPTS = ['继续', '先给方案别改代码', '跑测试验证', '总结本次改动']
export const DEFAULT_HELPER_QUICK_PROMPTS = ['检查改动并 commit', '推送当前分支 (push)']
export const DEFAULT_HELPER_MODEL = '@default'
export const HELPER_MODEL_MAX_LENGTH = 256

export function isRemoteWritePrompt(prompt: string): boolean {
  return /\b(?:push|force|reset|rebase|tag|deploy|publish)\b|推送|强推|发版|发布/i.test(prompt)
}

export function isBtwPrompt(raw: string): boolean {
  return /^\/btw(?:\s|$)/i.test(raw.trim())
}

export function formatBtwPrompt(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (isBtwPrompt(trimmed)) {
    const body = trimmed.replace(/^\/btw\b\s*/i, '').trim()
    return body ? `/btw ${body}` : ''
  }
  return `/btw ${trimmed}`
}

export function mergePinnedPrompts(items: readonly string[]): string {
  const ordered: string[] = []
  const seen = new Set<string>()
  for (let i = items.length - 1; i >= 0; i--) {
    const clean = items[i].trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    ordered.push(clean)
  }
  if (ordered.length === 0) return ''
  if (ordered.length === 1) return ordered[0]
  return ordered.map((item, idx) => `${idx + 1}. ${item}`).join('\n')
}

export function appendDraftPrompt(currentDraft: string, addition: string): string {
  const next = addition.trim()
  if (!next) return currentDraft
  const base = currentDraft.trimEnd()
  if (!base.trim()) return next
  return `${base}\n${next}`
}

export function filterMainConversationMessages<T extends { role: string; text: string }>(
  messages: readonly T[]
): T[] {
  const main: T[] = []
  let skippingBtw = false
  for (const msg of messages) {
    if (msg.role === 'user') {
      if (isBtwPrompt(msg.text)) {
        skippingBtw = true
        continue
      }
      skippingBtw = false
      main.push(msg)
      continue
    }
    if (skippingBtw) continue
    main.push(msg)
  }
  return main
}

export type HelperRoute =
  | { kind: 'default'; agent: ''; model: '' }
  | { kind: 'agent'; agent: string; model: string }
  | { kind: 'dsh'; agent: 'dsh'; model: string }
  | { kind: 'invalid'; agent: ''; model: '' }

const HELPER_AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/

export function isHelperAgentName(value: string): boolean {
  const agent = value.trim().toLowerCase()
  return HELPER_AGENT_RE.test(agent) && agent !== 'default'
}

/**
 * Resolve a saved light-session model setting:
 * - `@default` follows Orca's default agent and its default model
 * - `@agent` selects an agent's default model
 * - `@agent/model` selects a specific model on that agent
 * - unprefixed `provider/model` or empty string keeps the legacy DSH syntax
 */
export function helperRoute(value: string): HelperRoute {
  const trimmed = value.trim()
  if (!trimmed) return { kind: 'dsh', agent: 'dsh', model: '' }
  if (Array.from(trimmed).length > HELPER_MODEL_MAX_LENGTH) {
    return { kind: 'invalid', agent: '', model: '' }
  }
  if (trimmed.toLowerCase() === DEFAULT_HELPER_MODEL) {
    return { kind: 'default', agent: '', model: '' }
  }
  if (trimmed.startsWith('@')) {
    const match = /^@([^/]+)(?:\/(.+))?$/.exec(trimmed)
    if (!match) return { kind: 'invalid', agent: '', model: '' }
    const agent = match[1].trim().toLowerCase()
    if (!isHelperAgentName(agent)) {
      return { kind: 'invalid', agent: '', model: '' }
    }
    const rawModel = match[2]
    if (rawModel === undefined) {
      return agent === 'dsh'
        ? { kind: 'dsh', agent: 'dsh', model: '' }
        : { kind: 'agent', agent, model: '' }
    }
    const model = rawModel.trim()
    if (!model || /\s/.test(model) || model.startsWith('/') || model.endsWith('/')) {
      return { kind: 'invalid', agent: '', model: '' }
    }
    return agent === 'dsh'
      ? { kind: 'dsh', agent: 'dsh', model }
      : { kind: 'agent', agent, model }
  }
  return { kind: 'dsh', agent: 'dsh', model: trimmed }
}

export function isSupportedHelperModel(value: string): boolean {
  return helperRoute(value).kind !== 'invalid'
}

function shortenHelperLabel(text: string): string {
  return text.length <= 16 ? text : `${text.slice(0, 15).trimEnd()}…`
}

function formatModelShortName(model: string, fallback: string): string {
  const trimmed = model.trim()
  if (!trimmed) return fallback
  const slashIdx = trimmed.indexOf('/')
  const name = (slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed).trim() || fallback
  return shortenHelperLabel(name)
}

export function formatShortHelperModel(raw: string): string {
  const route = helperRoute(raw)
  if (route.kind === 'default') return 'Orca 默认'
  if (route.kind === 'invalid') return '无效模型'
  if (route.kind === 'dsh') return formatModelShortName(route.model, 'DSH')
  if (!route.model) return shortenHelperLabel(`${route.agent} 默认`)
  return formatModelShortName(route.model, route.agent)
}

export function createEmptyContextUsage(unavailableReason = ''): ConversationContextUsage {
  return {
    available: false,
    source: 'none',
    modelLabel: '',
    usedTokens: 0,
    maxTokens: 0,
    usedPercent: null,
    freeTokens: null,
    cacheHitPercent: null,
    lastTtftMs: null,
    turnCount: 0,
    toolCount: 0,
    compactions: 0,
    models: [],
    categories: [],
    unavailableReason
  }
}

export function createEmptySnapshot(
  model = DEFAULT_MODEL,
  quickPrompts: readonly string[] = DEFAULT_QUICK_PROMPTS,
  helperQuickPrompts: readonly string[] = DEFAULT_HELPER_QUICK_PROMPTS
): PanelSnapshot {
  return {
    status: 'idle',
    targetKind: null,
    model,
    suggestions: [],
    selectedIndex: 0,
    notice: '',
    stats: null,
    quickPrompts: [...quickPrompts],
    helperQuickPrompts: [...helperQuickPrompts],
    helperModel: DEFAULT_HELPER_MODEL,
    helperTarget: null,
    workspace: null,
    pinned: [],
    contextUsage: null,
    workspaceKey: null,
    contextAction: null,
    quasiCompacting: false,
    handoffDraft: null,
    sessions: [],
    activeSessionId: null,
    thinkingEffort: DEFAULT_THINKING_EFFORT
  }
}

export function toNonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : null
}

export function toFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

export function toNonNegNum(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

export function toPosInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : null
}

/**
 * Strip control/bidi characters, normalize whitespace, and clamp by Unicode code points.
 */
export function sanitizeLine(raw: string, maxLen: number): string {
  const clean = raw
    .replace(/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(clean)
  return chars.length <= maxLen ? clean : `${chars.slice(0, Math.max(1, maxLen - 1)).join('')}…`
}

function collectSuggestions(items: unknown[]): string[] {
  const cleaned: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (typeof item !== 'string') continue
    const line = sanitizeLine(item, 120)
    if (line && !seen.has(line)) {
      seen.add(line)
      cleaned.push(line)
      if (cleaned.length >= 3) break
    }
  }
  return cleaned
}

function recoverTruncatedJsonArray(stripped: string): string[] {
  const match = stripped.match(/^\s*(?:```(?:json)?\s*)?(?:\{\s*"suggestions"\s*:\s*\[|\[)/i)
  if (!match) return []
  const afterOpen = stripped.slice(match[0].length)
  const items: unknown[] = []
  const strRe = /"((?:[^"\\]|\\.)*)"/g
  let m: RegExpExecArray | null
  while ((m = strRe.exec(afterOpen)) !== null) {
    try {
      items.push(JSON.parse(`"${m[1]}"`))
    } catch {
      items.push(m[1])
    }
  }
  return collectSuggestions(items)
}

function stripBalancedWrapper(line: string): string {
  let out = line.trim()
  for (let i = 0; i < 2; i++) {
    if (
      (out.startsWith('"') && out.endsWith('"')) ||
      (out.startsWith("'") && out.endsWith("'")) ||
      (out.startsWith('「') && out.endsWith('」')) ||
      (out.startsWith('“') && out.endsWith('”'))
    ) {
      out = out.slice(1, -1).trim()
    } else {
      break
    }
  }
  return out
}

/**
 * Parse up to 3 prompt suggestions from JSON output, truncated JSON, or plain-text lines.
 */
export function parseSuggestionsFromContent(raw: string): string[] {
  const stripped = raw
    .replace(/<(think|thinking|thought)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/^[\s\S]*<\/(?:think|thinking|thought)>/i, '')
    .replace(/<(?:think|thinking|thought)\b[^>]*>[\s\S]*$/gi, '')
    .trim()
  if (!stripped) return []

  const candidates: string[] = []
  const fenceMatch = stripped.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenceMatch) candidates.push(fenceMatch[1].trim())
  candidates.push(stripped)

  const firstBrace = stripped.indexOf('{')
  const lastBrace = stripped.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(stripped.slice(firstBrace, lastBrace + 1))
  }

  const firstBracket = stripped.indexOf('[')
  const lastBracket = stripped.lastIndexOf(']')
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    candidates.push(stripped.slice(firstBracket, lastBracket + 1))
  }

  for (const candidate of new Set(candidates)) {
    if (!candidate) continue
    try {
      const parsed = JSON.parse(candidate) as unknown
      const rawList = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === 'object' &&
            Array.isArray((parsed as { suggestions?: unknown }).suggestions)
          ? (parsed as { suggestions: unknown[] }).suggestions
          : null
      if (!rawList) continue
      const cleaned = collectSuggestions(rawList)
      if (cleaned.length > 0) return cleaned
    } catch {
      // try next candidate
    }
  }

  const recovered = recoverTruncatedJsonArray(stripped)
  if (recovered.length > 0) return recovered

  const withoutFences = stripped.replace(/^\s*```.*$/gm, '')
  const plainItems: string[] = []
  const seen = new Set<string>()
  for (const rawLine of withoutFences.split(/\r?\n/)) {
    let line = rawLine.trim()
    if (!line) continue
    if (/^[{\[\]},:]+$/.test(line)) continue
    if (/^"?suggestions"?\s*:?\s*\[?$/i.test(line)) continue
    if (line.length <= 40 && /[:：]$/.test(line)) continue

    line = line.replace(/^(?:[-*•·]|(?:\d{1,2}|[一二三])[.、)）:：]|[①②③④⑤])\s*/, '').trim()
    line = line.replace(/,\s*$/, '').trim()
    line = stripBalancedWrapper(line)

    const clean = sanitizeLine(line, 120)
    if (Array.from(clean).length < 2) continue
    if (/^[\p{P}\p{S}\s]+$/u.test(clean)) continue
    if (!seen.has(clean)) {
      seen.add(clean)
      plainItems.push(clean)
      if (plainItems.length >= 3) break
    }
  }

  return plainItems
}

/**
 * Validate and normalize an HTTP(S) OpenAI-compatible API base URL without trailing slashes.
 */
export function normalizeHttpBaseUrl(
  raw: string
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) {
    return { ok: false, error: '请输入模型接口地址 (Base URL)' }
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return { ok: false, error: '接口地址格式不正确，请使用 http:// 或 https:// 开头' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: '接口地址仅支持 http:// 或 https:// 协议' }
  }
  return { ok: true, url: trimmed.replace(/\/+$/, '') }
}

function extractErrorCauseDetail(err: unknown, depth = 0): string {
  if (!err || typeof err !== 'object' || depth > 3) return ''
  const rec = err as { code?: unknown; errors?: unknown; cause?: unknown; message?: unknown }
  if (typeof rec.code === 'string' && rec.code.trim()) {
    return rec.code.trim()
  }
  if (Array.isArray(rec.errors)) {
    const details: string[] = []
    for (const sub of rec.errors) {
      const subDetail = extractErrorCauseDetail(sub, depth + 1)
      if (subDetail && !details.includes(subDetail)) {
        details.push(subDetail)
        if (details.length >= 2) break
      }
    }
    if (details.length > 0) return details.join('/')
  }
  if (rec.cause && typeof rec.cause === 'object') {
    const nested = extractErrorCauseDetail(rec.cause, depth + 1)
    if (nested) return nested
  }
  if (depth > 0 && typeof rec.message === 'string' && rec.message.trim()) {
    return rec.message.trim()
  }
  return ''
}

/**
 * Format network/fetch errors with underlying cause codes or AggregateError details when available.
 */
export function formatNetworkError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err)
  const detail = extractErrorCauseDetail(err)
  if (detail && !msg.includes(detail)) {
    return `${msg} (${detail})`
  }
  return msg
}

const CONNECTION_ERROR_RE =
  /fetch failed|econnrefused|econnreset|etimedout|enotfound|ehostunreach|enetunreach|und_err_|socket|network|timeout|timed out|invalid url|llm http (?:401|403|404|408|429|5\d\d)/i
const MODEL_ERROR_RE = /llm http (?:400|422)/i

/**
 * Classify prediction errors so the panel can surface targeted settings guidance.
 */
export function classifyPredictionError(err: unknown): Exclude<PredictionErrorKind, null> {
  if (err instanceof TypeError) return 'connection'
  const detail = formatNetworkError(err)
  if (CONNECTION_ERROR_RE.test(detail)) return 'connection'
  if (MODEL_ERROR_RE.test(detail)) return 'model'
  return 'other'
}

export function roundPercent(percent: number): number {
  return Math.round(percent * 10) / 10
}

// Input includes cache reads and writes. Never infer a zero cache hit from a missing field.
export function requestUsage(
  input: number,
  cached: number | null,
  output: number | null,
  reportedTotal: number | null = null,
  written = 0
) {
  const categories: ContextCategoryItem[] = []
  const total = input + (output ?? 0)
  const hit = cached !== null && cached + written <= input ? cached : null
  const cacheHitPercent = input > 0 && hit !== null ? hit / input * 100 : null
  if (output !== null && (reportedTotal === null || reportedTotal === total)) {
    const add = (label: string, tokens: number) => {
      if (tokens > 0) categories.push({ label, tokens, percent: tokens / total * 100 })
    }
    if (hit === null) add('本次输入', input)
    else {
      add('缓存输入', hit)
      add('缓存写入', written)
      add('未缓存输入', input - hit - written)
    }
    add('本次输出', output)
  }
  return { categories, cacheHitPercent }
}

// Round cumulative boundaries so the estimates always add up to the input count.
export function estimateInput(weights: Record<string, number>, input: number, minimumWeight = 0) {
  const entries = Object.entries(weights)
  const sum = entries.reduce((n, [, weight]) => n + weight, 0)
  const items: ContextCategoryItem[] = []
  if (!sum || !input) return items
  if (minimumWeight > sum) {
    const other = entries.find(([label]) => label === '其他输入')
    if (other) other[1] += minimumWeight - sum
    else entries.push(['其他输入', minimumWeight - sum])
  }
  const denominator = Math.max(sum, minimumWeight)
  let cumulative = 0
  let assigned = 0
  for (const [label, weight] of entries) {
    cumulative += weight
    const end = Math.round(input * cumulative / denominator)
    const tokens = end - assigned
    if (tokens) items.push({ label, tokens, percent: tokens / input * 100 })
    assigned = end
  }
  return items
}

export function getContextHealth(
  ctx: ConversationContextUsage | null
): { label: string; tone: 'success' | 'warning' | 'danger'; strong: boolean } | null {
  if (!ctx || !ctx.available || ctx.usedTokens <= 0) return null
  const pct = ctx.usedPercent === null ? null : roundPercent(ctx.usedPercent)
  if (ctx.source === 'codex') {
    if (pct === null) return null
    if (pct >= 80) return { label: '即将压缩', tone: 'danger', strong: true }
    if (pct >= 50) return { label: '建议压缩', tone: 'warning', strong: true }
    if (pct >= 30) return { label: '偏高', tone: 'warning', strong: false }
    return { label: '健康', tone: 'success', strong: false }
  }
  if (ctx.source === 'dsh') {
    if ((pct !== null && pct >= 80) || ctx.usedTokens >= 240_000) {
      return { label: '临近压缩', tone: 'danger', strong: true }
    }
    if ((pct !== null && pct >= 50) || ctx.usedTokens >= 180_000) {
      return { label: '较高', tone: 'warning', strong: true }
    }
    if (ctx.usedTokens >= 120_000) {
      return { label: '偏高', tone: 'warning', strong: false }
    }
    return { label: '健康', tone: 'success', strong: false }
  }
  if (pct !== null) {
    if (pct >= 80) return { label: '即将压缩', tone: 'danger', strong: true }
    if (pct >= 50) return { label: '建议压缩', tone: 'warning', strong: true }
    if (pct >= 30) return { label: '偏高', tone: 'warning', strong: false }
    return { label: '健康', tone: 'success', strong: false }
  }
  if (ctx.usedTokens >= 400_000) {
    return { label: '即将压缩', tone: 'danger', strong: true }
  }
  if (ctx.usedTokens >= 250_000) {
    return { label: '建议压缩', tone: 'warning', strong: true }
  }
  if (ctx.usedTokens >= 150_000) {
    return { label: '偏高', tone: 'warning', strong: false }
  }
  return { label: '健康', tone: 'success', strong: false }
}

export type StatusBarView = {
  text: string
  icon: 'lightbulb' | 'warning'
  tone: 'neutral' | 'accent' | 'warning' | 'danger'
  tooltip: string
}

/**
 * Compute the compact dynamic bottom status-bar state from the active panel snapshot.
 */
export function computeStatusBarView(snap: PanelSnapshot): StatusBarView {
  const pct =
    snap.contextUsage?.available && snap.contextUsage.usedPercent !== null
      ? roundPercent(snap.contextUsage.usedPercent)
      : null
  const pctSuffix = pct !== null ? ` · 上下文 ${pct}%` : ''

  if (snap.status === 'error' && (snap.errorKind === 'connection' || snap.errorKind === 'model')) {
    return {
      text: snap.errorKind === 'connection' ? '预测 · 断连' : '预测 · 异常',
      icon: 'warning',
      tone: 'warning',
      tooltip: `${snap.notice || '预测模型异常'}${pctSuffix} — 点击打开面板检查设置`
    }
  }

  if (pct !== null && pct >= 80) {
    const actionHint = snap.contextAction
      ? `，可点击打开面板执行「${snap.contextAction.label}」`
      : ''
    return {
      text: `预测 · ${pct}%`,
      icon: 'lightbulb',
      tone: pct >= 90 ? 'danger' : 'warning',
      tooltip: `当前会话上下文 ${pct}%${actionHint} — 点击打开预测面板`
    }
  }

  if (snap.quasiCompacting) {
    return {
      text: '预测 · 压缩中',
      icon: 'lightbulb',
      tone: 'accent',
      tooltip: `${snap.notice || '正在执行准压缩…'} — 点击打开预测面板`
    }
  }

  if (snap.status === 'error') {
    return {
      text: '预测 · 异常',
      icon: 'warning',
      tone: 'warning',
      tooltip: `${snap.notice || '预测出错'} — 点击打开预测面板`
    }
  }

  const effortShort = snap.thinkingEffort ? formatThinkingEffortShort(snap.thinkingEffort) : ''
  const modelLabel = effortShort ? `${snap.model} · ${effortShort}` : snap.model

  let tooltip = `Local Suggest 预测面板（${modelLabel}${pctSuffix}）— 点击打开`
  if (snap.status === 'ready' && snap.suggestions.length > 0) {
    tooltip = `已有 ${snap.suggestions.length} 条下句建议（${modelLabel}${pctSuffix}）— 点击打开预测面板`
  } else if (snap.status === 'loading') {
    tooltip = `正在用 ${modelLabel} 生成下句建议…${pct !== null ? `（上下文 ${pct}%）` : ''} — 点击打开预测面板`
  } else if (snap.status === 'working') {
    tooltip = `AI 正在回复，结束后自动预测${pctSuffix} — 点击打开预测面板`
  }

  return {
    text: '预测',
    icon: 'lightbulb',
    tone: 'neutral',
    tooltip
  }
}
