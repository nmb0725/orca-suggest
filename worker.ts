import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { readCodexHandle } from './codex-context'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import {
  type AgentListItem,
  type DshModelRef,
  readConversationContextUsage,
  readWorkspaceGitStatus,
  resolveWorkspaceLocation
} from './context-readers'
import {
  DSH_SUMMARY_REQUEST_PROMPT,
  buildHandoffPrompt,
  dshModelOptions,
  extractHandoffSummary,
  formatDshModelLabel,
  isOrcaBotDir,
  matchesDshHelperModel,
  readDshSessionModels
} from './dsh-context'
import { readActiveTabSnapshot, watchActiveTabChanges } from './orca-active-tab'
import {
  type ContextAction,
  type ConversationContextUsage,
  DEFAULT_BASE_URL,
  DEFAULT_HELPER_MODEL,
  DEFAULT_HELPER_QUICK_PROMPTS,
  HELPER_MODEL_MAX_LENGTH,
  DEFAULT_MODEL,
  DEFAULT_QUICK_PROMPTS,
  DEFAULT_THINKING_EFFORT,
  type HelperTargetInfo,
  type HelperTargetSessionItem,
  type ModelSettingsInfo,
  type PanelSnapshot,
  type PredictionErrorKind,
  type PredictionProfile,
  type PredictionStats,
  type PredictionThinkingEffort,
  type TestConnectionResult,
  type WorkspaceGitStatus,
  type WorkspaceSessionItem,
  type WorkspaceStatus,
  classifyPredictionError,
  computeStatusBarView,
  createEmptySnapshot,
  filterMainConversationMessages,
  formatBtwPrompt,
  formatNetworkError,
  formatShortHelperModel,
  getPredictionProfile,
  helperRoute,
  isBtwPrompt,
  isHelperAgentName,
  isSupportedHelperModel,
  normalizeHttpBaseUrl,
  normalizeThinkingEffort,
  parseSuggestionsFromContent,
  sanitizeLine,
  toNonNegInt
} from './shared'

const execFileAsync = promisify(execFile)

const DEBOUNCE_MS = 350
const RETRY_EMPTY_CTX_MS = 1200
const MAX_PINNED_ITEMS = 8
const GIT_STATUS_TTL_MS = 3000
const AUTO_HELPER_SESSION_GRACE_MS = 10000
const BTW_START_WINDOW_MS = 5_000
const BTW_RUN_TTL_MS = 60_000
const INVALID_HELPER_MODEL_REASON = '轻量模型格式无效，请在常用指令设置中重新选择'
const CHAT_SESSION_RE = /^structured-agent-session-([^:]+)/
const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g
const COMPACT_AGENTS = new Set(['antigravity', 'claude', 'codex', 'gemini'])

const MOD_KEY: 'Cmd' | 'Ctrl' = process.platform === 'darwin' ? 'Cmd' : 'Ctrl'

function resolveOrcaBin(): string {
  const envBin = process.env.ORCA_CLI_COMMAND?.trim()
  if (envBin) return envBin

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  const execDir = dirname(process.execPath)

  if (process.platform === 'win32') {
    const candidates = [
      resourcesPath ? join(resourcesPath, 'bin', 'orca.exe') : '',
      join(execDir, 'resources', 'bin', 'orca.exe'),
      join(process.cwd(), 'resources', 'bin', 'orca.exe'),
      process.env.LOCALAPPDATA
        ? join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
        : '',
      join(homedir(), 'AppData', 'Local', 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
      process.env.ProgramFiles
        ? join(process.env.ProgramFiles, 'Orca', 'resources', 'bin', 'orca.exe')
        : ''
    ]
    return candidates.find((p) => p && existsSync(p)) ?? 'orca'
  }

  if (process.platform === 'darwin') {
    const candidates = [
      resourcesPath ? join(resourcesPath, 'bin', 'orca') : '',
      join(execDir, '..', 'Resources', 'bin', 'orca'),
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      join(homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca')
    ]
    return candidates.find((p) => p && existsSync(p)) ?? 'orca'
  }

  const candidates = [
    resourcesPath ? join(resourcesPath, 'bin', 'orca') : '',
    join(execDir, 'resources', 'bin', 'orca'),
    '/usr/local/bin/orca-ide',
    '/usr/bin/orca-ide'
  ]
  return candidates.find((p) => p && existsSync(p)) ?? 'orca-ide'
}

const ORCA_BIN = resolveOrcaBin()
const STATUS_BAR_ITEM_ID = 'suggest'

let lastStatusBarKey = ''
let cachedSelfPluginKey: string | null = null

type Target =
  | { kind: 'chat'; orcaSessionId: string }
  | { kind: 'terminal'; terminalId: string; orcaSessionId?: string }

type CachedEntry = {
  threadId?: string
  target: Target
  suggestions: string[]
  index: number
  dedupeKey: string
  stats: PredictionStats
}

type AgentReadEntry = {
  kind?: string
  role?: string
  text?: string
}

type PluginConfig = {
  baseUrl: string
  model: string
  apiKey: string
  configuredApiKey: string
  thinkingEffort: PredictionThinkingEffort
  quickPrompts: string[]
  helperQuickPrompts: string[]
  helperModel: string
}

type RefreshOptions = {
  targetKey?: string
  forceContext?: boolean
  changed?: boolean
  changedTab?: string
  preloadedAgents?: AgentListItem[]
}

type WorkspaceState = {
  status: WorkspaceStatus
  errorKind: PredictionErrorKind
  notice: string
  cache: CachedEntry | null
  gitStatus: WorkspaceGitStatus | null
  gitReadAt: number
  localDir: string | null
  contextUsage: ConversationContextUsage | null
  activeAgent: string | null
  sessions: WorkspaceSessionItem[]
  activeSessionId: string | null
  activeTargetKind: 'chat' | 'terminal' | null
  dbActiveTab: string | null
  activePaneKey: string | null
  refreshSeq: number
  refresh?: { seq: number; promise: ReturnType<typeof readWorkspaceStatus> }
  manualOverride: { orcaSessionId: string; dbActiveAtSet: string | null } | null
  knownWorktreeId: string | null
  lastDshModel: DshModelRef | null
  quasiCompacting: boolean
  handoffDraft: { id: number; text: string } | null
  pinnedHelperSessionId: string | null
  autoHelperSessionId: string | null
  autoHelperSessionAt: number | null
  helperTarget: HelperTargetInfo | null
  helperDispatching: boolean
  pinned: string[]
  pendingTimer: ReturnType<typeof setTimeout> | null
  postActionTimer: ReturnType<typeof setTimeout> | null
  reading?: { ctrl: AbortController; seq: number }
  inFlight: { ctrl: AbortController; dedupeKey: string } | null
}

let focusedWorkspaceId: string | null = null
let handoffDraftSeq = 0
let activeTabWatcher: { dispose(): void } | null = null
let tabWatchInFlight = false
let tabWatchPending = false

const config: PluginConfig = {
  baseUrl: DEFAULT_BASE_URL,
  model: DEFAULT_MODEL,
  apiKey: resolveApiKey(''),
  configuredApiKey: '',
  thinkingEffort: DEFAULT_THINKING_EFFORT,
  quickPrompts: [...DEFAULT_QUICK_PROMPTS],
  helperQuickPrompts: [...DEFAULT_HELPER_QUICK_PROMPTS],
  helperModel: DEFAULT_HELPER_MODEL
}

const workspaces = new Map<string, WorkspaceState>()
const cacheBySession = new Map<string, CachedEntry>()
const emptyDedupeByTarget = new Map<string, { dedupeKey: string; notice: string }>()
const terminalIdByPane = new Map<string, string>()
const dshModelBySession = new Map<string, DshModelRef>()
const dshOptionsCache = new Map<string, DshModelRef | null>()

type PendingBtwEntry = { startedAt: number; seenWorking: boolean; count: number }
const pendingBtwBySession = new Map<string, PendingBtwEntry>()

function getActivePendingBtw(sessionId: string, now = Date.now()): PendingBtwEntry | null {
  const entry = pendingBtwBySession.get(sessionId)
  if (!entry) return null
  const ttl = entry.seenWorking ? BTW_RUN_TTL_MS : BTW_START_WINDOW_MS
  if (now - entry.startedAt > ttl) {
    pendingBtwBySession.delete(sessionId)
    return null
  }
  return entry
}

function beginPendingBtw(sessionId: string): { entry: PendingBtwEntry; hadExisting: boolean } {
  const existing = getActivePendingBtw(sessionId)
  if (existing) {
    existing.count++
    existing.startedAt = Date.now()
    return { entry: existing, hadExisting: true }
  }
  const entry: PendingBtwEntry = { startedAt: Date.now(), seenWorking: false, count: 1 }
  pendingBtwBySession.set(sessionId, entry)
  return { entry, hadExisting: false }
}

function rollbackPendingBtw(sessionId: string, entry: PendingBtwEntry): void {
  if (pendingBtwBySession.get(sessionId) !== entry) return
  entry.count--
  if (entry.count <= 0) pendingBtwBySession.delete(sessionId)
}

function remember<T>(map: Map<string, T>, key: string, value: T, limit = 128): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > limit) map.delete(map.keys().next().value!)
}

function targetCacheKey(target: Target): string {
  return target.kind === 'chat' ? target.orcaSessionId : target.orcaSessionId ?? target.terminalId
}

function getWs(key: string): WorkspaceState {
  let ws = workspaces.get(key)
  if (!ws) {
    ws = {
      status: 'idle',
      errorKind: null,
      notice: '',
      cache: null,
      gitStatus: null,
      gitReadAt: 0,
      localDir: null,
      contextUsage: null,
      activeAgent: null,
      sessions: [],
      activeSessionId: null,
      activeTargetKind: null,
      dbActiveTab: null,
      activePaneKey: null,
      refreshSeq: 0,
      manualOverride: null,
      knownWorktreeId: null,
      lastDshModel: null,
      quasiCompacting: false,
      handoffDraft: null,
      pinnedHelperSessionId: null,
      autoHelperSessionId: null,
      autoHelperSessionAt: null,
      helperTarget: null,
      helperDispatching: false,
      pinned: [],
      pendingTimer: null,
      postActionTimer: null,
      inFlight: null
    }
    workspaces.set(key, ws)
  }
  return ws
}

function trimMiddle(text: string, headLen: number, tailLen: number): string {
  return text.length <= headLen + tailLen + 10
    ? text
    : `${text.slice(0, headLen)}\n...\n${text.slice(-tailLen)}`
}

function readStringField(input: unknown, field: string): string {
  if (!input || typeof input !== 'object') return ''
  const val = (input as Record<string, unknown>)[field]
  return typeof val === 'string' ? val.trim() : ''
}

function readBoolField(input: unknown, field: string): boolean {
  return Boolean(
    input && typeof input === 'object' && (input as Record<string, unknown>)[field] === true
  )
}

function readStringListField(input: unknown, field: string): string[] {
  if (!input || typeof input !== 'object') return []
  const val = (input as Record<string, unknown>)[field]
  if (!Array.isArray(val)) return []
  const result: string[] = []
  for (const item of val) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed) result.push(trimmed)
  }
  return result
}

async function ensureFocusedWorkspace(orca: OrcaWorkerApi): Promise<string | null> {
  if (focusedWorkspaceId) return focusedWorkspaceId
  const ctx = await orca.host.call('workspace.readContext').catch(() => null)
  focusedWorkspaceId ??= ctx?.workspaceId ?? null
  return focusedWorkspaceId
}

function resolveContextAction(agent?: string | null): ContextAction | null {
  const normalized = typeof agent === 'string' ? agent.trim().toLowerCase() : ''
  if (!normalized) return null
  if (COMPACT_AGENTS.has(normalized)) {
    return {
      command: '/compact',
      label: '压缩',
      confirmLabel: '确认压缩?',
      agent: normalized
    }
  }
  if (normalized === 'dsh') {
    return {
      command: 'dsh-quasi-compact',
      label: '准压缩',
      confirmLabel: '确认压缩?',
      agent: normalized
    }
  }
  return null
}

function readOmlxCredentialFromDsh(): string {
  try {
    const credPath = join(homedir(), '.dsh', '.credentials.yaml')
    if (!existsSync(credPath)) return ''
    const match = readFileSync(credPath, 'utf8').match(/^\s*OMLX_API_KEY\s*:\s*(.+?)\s*$/m)
    return match ? match[1].trim().replace(/^["']|["']$/g, '') : ''
  } catch {
    return ''
  }
}

function resolveApiKey(configuredKey: string): string {
  const trimmed = configuredKey.trim()
  if (trimmed) return trimmed
  return process.env.OMLX_API_KEY?.trim() || readOmlxCredentialFromDsh()
}

function parseQuickPrompts(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [...DEFAULT_QUICK_PROMPTS]
  const seen = new Set<string>()
  const items: string[] = []
  for (const part of raw.trim().split(/[|\n｜]+/)) {
    const line = sanitizeLine(part, 80)
    if (line && !seen.has(line)) {
      seen.add(line)
      items.push(line)
      if (items.length >= 12) break
    }
  }
  return items.length > 0 ? items : [...DEFAULT_QUICK_PROMPTS]
}

function parseHelperQuickPrompts(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [...DEFAULT_HELPER_QUICK_PROMPTS]
  if (typeof raw !== 'string' || !raw.trim()) return []
  const seen = new Set<string>()
  const items: string[] = []
  for (const part of raw.trim().split(/[|\n｜]+/)) {
    const line = sanitizeLine(part, 80)
    if (line && !seen.has(line)) {
      seen.add(line)
      items.push(line)
      if (items.length >= 12) break
    }
  }
  return items
}

function parseHelperModel(raw: unknown): string {
  if (raw === undefined || raw === null || typeof raw !== 'string') return DEFAULT_HELPER_MODEL
  const trimmed = raw.trim()
  if (!trimmed) return ''
  // Keep over-long values intact so validation reports them instead of saving a truncated ID.
  return Array.from(trimmed).length > HELPER_MODEL_MAX_LENGTH
    ? trimmed
    : sanitizeLine(trimmed, HELPER_MODEL_MAX_LENGTH)
}

function normalizeHelperAgent(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const agent = raw.trim().toLowerCase()
  return isHelperAgentName(agent) ? agent : ''
}

type InstalledAgent = { id: string; default: boolean }

function parseInstalledAgents(response: unknown): InstalledAgent[] | null {
  if (!response || typeof response !== 'object') return null
  const rec = response as { ok?: unknown; result?: { agents?: unknown } }
  if (rec.ok === false || !Array.isArray(rec.result?.agents)) return null
  const out: InstalledAgent[] = []
  const seen = new Set<string>()
  for (const item of rec.result.agents) {
    if (!item || typeof item !== 'object') continue
    const recItem = item as { id?: unknown; default?: unknown }
    const id = normalizeHelperAgent(recItem.id)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, default: recItem.default === true })
  }
  return out
}

function applySettings(raw: Record<string, JsonValue> | null | undefined): void {
  const baseUrl =
    typeof raw?.baseUrl === 'string' && raw.baseUrl.trim()
      ? raw.baseUrl.trim().replace(/\/+$/, '')
      : DEFAULT_BASE_URL
  const model =
    typeof raw?.model === 'string' && raw.model.trim() ? raw.model.trim() : DEFAULT_MODEL
  const configuredKey = typeof raw?.apiKey === 'string' ? raw.apiKey.trim() : ''
  const apiKey = resolveApiKey(configuredKey)
  const thinkingEffort = normalizeThinkingEffort(raw?.thinkingEffort)
  if (
    config.baseUrl !== baseUrl ||
    config.model !== model ||
    config.apiKey !== apiKey ||
    config.thinkingEffort !== thinkingEffort
  ) {
    cacheBySession.clear()
    emptyDedupeByTarget.clear()
    for (const ws of workspaces.values()) {
      cancelPrediction(ws)
      ws.cache = null
      if (ws.status === 'loading' || ws.status === 'ready') ws.status = 'idle'
    }
  }
  const helperModel = parseHelperModel(raw?.helperModel)
  if (config.helperModel !== helperModel) {
    for (const ws of workspaces.values()) {
      ws.helperTarget = null
      ws.autoHelperSessionId = null
      ws.autoHelperSessionAt = null
    }
  }
  config.baseUrl = baseUrl
  config.model = model
  config.configuredApiKey = configuredKey
  config.apiKey = apiKey
  config.thinkingEffort = thinkingEffort
  config.quickPrompts = parseQuickPrompts(raw?.quickPrompts)
  config.helperQuickPrompts = parseHelperQuickPrompts(raw?.helperQuickPrompts)
  config.helperModel = helperModel
}

async function execOrcaJson<T>(args: string[], timeoutMs = 8000): Promise<T> {
  const { stdout } = await execFileAsync(ORCA_BIN, [...args, '--json'], {
    timeout: timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    cwd: homedir(),
    windowsHide: true
  })
  return JSON.parse(stdout) as T
}

const AGENT_LIST_CACHE_TTL_MS = 1500
const MAX_AGENT_LIST_CACHE_ENTRIES = 32
const agentListCache = new Map<string, { fetchedAt: number; agents: AgentListItem[] }>()
type AgentListResult = { agents: AgentListItem[]; ok: boolean }
const agentListInFlight = new Map<string, Promise<AgentListResult>>()

function invalidateAgentListCache(workspaceKey?: string | null): void {
  if (!workspaceKey) {
    agentListCache.clear()
    agentListInFlight.clear()
    return
  }
  const selector = workspaceKey.trim()
  if (!selector) return
  agentListCache.delete(selector)
  agentListInFlight.delete(selector)
}

async function listWorkspaceAgentsResult(
  workspaceKey?: string | null,
  timeoutMs = 5000,
  options?: { force?: boolean }
): Promise<AgentListResult> {
  const selector = workspaceKey?.trim()
  if (!selector) return { agents: [], ok: false }

  if (options?.force) {
    invalidateAgentListCache(selector)
  } else {
    const hit = agentListCache.get(selector)
    if (hit && Date.now() - hit.fetchedAt <= AGENT_LIST_CACHE_TTL_MS) {
      return { agents: hit.agents, ok: true }
    }
    const pending = agentListInFlight.get(selector)
    if (pending) return pending
  }

  const req = execOrcaJson<{ ok?: boolean; result?: { agents?: unknown } }>(
    ['agent', 'list', '--worktree', selector],
    timeoutMs
  )
    .then((resp): AgentListResult => {
      if (resp?.ok === false || !Array.isArray(resp?.result?.agents)) {
        return { agents: [], ok: false }
      }
      const agents = resp.result!.agents as AgentListItem[]
      if (agentListInFlight.get(selector) === req) {
        remember(agentListCache, selector, { fetchedAt: Date.now(), agents }, MAX_AGENT_LIST_CACHE_ENTRIES)
      }
      return { agents, ok: true }
    })
    .catch((): AgentListResult => ({ agents: [], ok: false }))
    .finally(() => {
      if (agentListInFlight.get(selector) === req) {
        agentListInFlight.delete(selector)
      }
    })

  agentListInFlight.set(selector, req)
  return req
}

async function listWorkspaceAgents(
  workspaceKey?: string | null,
  timeoutMs = 5000,
  options?: { force?: boolean }
): Promise<AgentListItem[]> {
  return (await listWorkspaceAgentsResult(workspaceKey, timeoutMs, options)).agents
}

function spawnPipeText(
  cmd: string,
  args: string[],
  text: string,
  env?: NodeJS.ProcessEnv
): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
      ...(env ? { env } : {})
    })
    proc.on('error', reject)
    proc.on('close', (code) => {
      if (code === 0) resolve()
      else reject(new Error(`${cmd} exited with ${code}`))
    })
    proc.stdin.on('error', () => {
      // ignore EPIPE if child exits early
    })
    proc.stdin.end(Buffer.from(text, 'utf8'))
  })
}

async function copyToClipboard(text: string): Promise<void> {
  if (process.platform === 'darwin') {
    const pbcopyBin = existsSync('/usr/bin/pbcopy') ? '/usr/bin/pbcopy' : 'pbcopy'
    await spawnPipeText(pbcopyBin, [], text, {
      ...process.env,
      LANG: 'en_US.UTF-8',
      LC_CTYPE: 'UTF-8'
    })
    return
  }

  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || 'C:\\Windows'
    const psDefault = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const psBin = existsSync(psDefault) ? psDefault : 'powershell.exe'
    try {
      await spawnPipeText(
        psBin,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Sta',
          '-Command',
          '$r = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8); Set-Clipboard -Value $r.ReadToEnd()'
        ],
        text
      )
      return
    } catch {
      await spawnPipeText('clip', [], text)
      return
    }
  }

  const candidates: Array<[string, string[]]> = []
  if (process.env.WAYLAND_DISPLAY) candidates.push(['wl-copy', []])
  candidates.push(['xclip', ['-selection', 'clipboard']])
  candidates.push(['xsel', ['--clipboard', '--input']])

  let lastErr: unknown = new Error('No clipboard utility available')
  for (const [cmd, args] of candidates) {
    try {
      await spawnPipeText(cmd, args, text)
      return
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr
}

function formatSessionChipLabel(agent?: string | null, title?: string | null): string {
  const norm = typeof agent === 'string' ? agent.trim().toLowerCase() : ''
  const prefix =
    norm === 'antigravity'
      ? 'AGY'
      : norm === 'dsh'
        ? 'DSH'
        : norm === 'claude'
          ? 'Claude'
          : norm === 'codex'
            ? 'Codex'
            : norm === 'gemini'
              ? 'Gemini'
              : norm === 'copilot'
                ? 'Copilot'
                : (agent?.trim() || 'Chat').toUpperCase().slice(0, 8)
  const cleanTitle = sanitizeLine(title || '', 5)
  return cleanTitle ? `${prefix} · ${cleanTitle}` : prefix
}

function syncWorkspaceCacheToSession(
  workspaceKey: string,
  sessionId: string | null,
  liveState?: string
): void {
  const ws = getWs(workspaceKey)
  const cached = sessionId ? cacheBySession.get(sessionId) ?? null : null
  const btwRunning = Boolean(sessionId && getActivePendingBtw(sessionId))
  ws.cache = cached
  ws.status = liveState === 'working' && !btwRunning ? 'working' : cached ? 'ready' : 'idle'
  ws.errorKind = null
}

function clearPostActionTimer(ws: WorkspaceState): void {
  if (ws.postActionTimer) {
    clearTimeout(ws.postActionTimer)
    ws.postActionTimer = null
  }
}

function clearWorkspaceTimers(ws: WorkspaceState): void {
  clearPostActionTimer(ws)
  if (ws.pendingTimer) {
    clearTimeout(ws.pendingTimer)
    ws.pendingTimer = null
  }
}

function cancelPrediction(ws: WorkspaceState): void {
  ws.reading?.ctrl.abort()
  ws.reading = undefined
  ws.inFlight?.ctrl.abort()
  ws.inFlight = null
}

function cancelWorkspaceWork(key: string): void {
  const ws = workspaces.get(key)
  if (!ws) return
  clearWorkspaceTimers(ws)
  cancelPrediction(ws)
}

async function readFocus(worktreeId: string | null, key: string, force: boolean) {
  const snapshot = await readActiveTabSnapshot(force)
  const id = worktreeId && snapshot.focusedTabByWorktree.has(worktreeId) ? worktreeId : key
  return {
    tab: snapshot.focusedTabByWorktree.get(id) ?? null,
    recent: snapshot.activeSessionByWorktree.get(id)
  }
}

// Selection is read-only. Only the latest workspace refresh may publish it.
async function pickActiveAgent(key: string, agents: AgentListItem[], force: boolean) {
  const ws = getWs(key)
  const worktreeId = agents.find(a => a.worktreeId)?.worktreeId ?? ws.knownWorktreeId
  const { tab, recent } = await readFocus(worktreeId, key, force)
  const manual = ws.manualOverride?.dbActiveAtSet === tab ? ws.manualOverride : null
  const selected = manual && agents.find(a => a.orcaSessionId === manual.orcaSessionId)
  const direct = agents.find(a => a.orcaSessionId && a.orcaSessionId === tab)
  const panes = tab ? agents.filter(a => a.kind === 'terminal' && a.paneKey?.startsWith(tab + ':')) : []
  const exact = selected || direct || (panes.length === 1 ? panes[0] : undefined)
  const ordered = [...agents].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const picked = exact ?? panes[0] ?? ordered.find(a => a.orcaSessionId === recent) ?? ordered[0]
  return { picked, exact, ordered, tab, worktreeId, manual: selected ? manual : null }
}

function applySelection(key: string, selection: Awaited<ReturnType<typeof pickActiveAgent>>) {
  const ws = getWs(key)
  const { picked, ordered, tab, worktreeId, manual } = selection
  const nextId = picked?.orcaSessionId ?? null
  if (ws.activeSessionId !== nextId || ws.activePaneKey !== (picked?.paneKey ?? null)) {
    cancelWorkspaceWork(key)
    syncWorkspaceCacheToSession(key, nextId, picked?.state)
    ws.contextUsage = null
    ws.lastDshModel = null
    ws.notice = ''
  }
  ws.knownWorktreeId = worktreeId
  ws.dbActiveTab = tab
  ws.manualOverride = manual
  ws.activePaneKey = picked?.paneKey ?? null
  const seenSessionIds = new Set<string>()
  const sessionItems: WorkspaceSessionItem[] = []
  for (const a of ordered) {
    if (!a.orcaSessionId || seenSessionIds.has(a.orcaSessionId)) continue
    seenSessionIds.add(a.orcaSessionId)
    sessionItems.push({
      orcaSessionId: a.orcaSessionId,
      agent: a.agent || 'chat',
      label: formatSessionChipLabel(a.agent, a.title),
      active: a.orcaSessionId === picked?.orcaSessionId
    })
    if (sessionItems.length >= 6) break
  }

  ws.sessions = sessionItems
  ws.activeSessionId = nextId
  ws.activeTargetKind = picked?.kind === 'chat' || picked?.kind === 'terminal' ? picked.kind : null
}

async function getDshSessionModelsCached(
  dshChats: AgentListItem[]
): Promise<Map<string, DshModelRef | null>> {
  const result = new Map<string, DshModelRef | null>()
  if (dshChats.length === 0) return result

  const missing: AgentListItem[] = []
  for (const item of dshChats) {
    const id = item.orcaSessionId
    if (!id) continue
    const cacheKey = `${id}:${item.updatedAt ?? 0}`
    if (dshOptionsCache.has(cacheKey)) {
      result.set(id, dshOptionsCache.get(cacheKey) ?? dshModelBySession.get(id) ?? null)
    } else {
      missing.push(item)
    }
  }

  if (missing.length > 0) {
    const fetched = await readDshSessionModels(missing.map((item) => item.orcaSessionId!))
    for (const item of missing) {
      const id = item.orcaSessionId!
      const cacheKey = `${id}:${item.updatedAt ?? 0}`
      const dbSpec = fetched.get(id) ?? null
      remember(dshOptionsCache, cacheKey, dbSpec)
      result.set(id, dbSpec ?? dshModelBySession.get(id) ?? null)
    }
  }

  return result
}

function matchesAgentHelperModel(
  actual: DshModelRef | null | undefined,
  configured: string
): boolean {
  const want = configured.trim().toLowerCase()
  if (!want || !actual?.model) return false
  const full = (actual.provider ? `${actual.provider}/${actual.model}` : actual.model)
    .trim()
    .toLowerCase()
  return full === want
}

async function resolveHelperTargetInfo(
  ws: WorkspaceState,
  agents: AgentListItem[],
  options: { remote: boolean; localDir: string | null; agentsOk?: boolean }
): Promise<HelperTargetInfo> {
  const model = config.helperModel
  const mode: 'auto' | 'pinned' = ws.pinnedHelperSessionId ? 'pinned' : 'auto'
  const route = helperRoute(model)
  const invalidModelReason = route.kind === 'invalid' ? INVALID_HELPER_MODEL_REASON : ''
  const unavailableReason = options.remote
    ? '远程工作区暂不支持轻量会话快捷发送'
    : isOrcaBotDir(options.localDir)
      ? 'Bot 工作区不支持后台轻量会话'
      : invalidModelReason

  const chats = agents
    .filter(
      (a) =>
        a.kind === 'chat' &&
        (!a.hostId || a.hostId === 'local') &&
        Boolean(a.orcaSessionId)
    )
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))

  const modelsMap = await getDshSessionModelsCached(chats)
  const sessions: HelperTargetSessionItem[] = chats.map((a) => {
    const id = a.orcaSessionId!
    const modelRef = modelsMap.get(id) ?? null
    return {
      orcaSessionId: id,
      label: formatSessionChipLabel(a.agent, a.title),
      modelLabel: modelRef ? formatDshModelLabel(modelRef.provider, modelRef.model) : '',
      state: a.state ?? 'done'
    }
  })

  if (unavailableReason) {
    return {
      model,
      mode,
      pinnedSessionId: ws.pinnedHelperSessionId,
      resolvedSessionId: null,
      resolvedLabel: '',
      resolvedState: null,
      sessions,
      unavailableReason
    }
  }

  if (ws.pinnedHelperSessionId) {
    const found = chats.find((a) => a.orcaSessionId === ws.pinnedHelperSessionId)
    if (!found) {
      return {
        model,
        mode: 'pinned',
        pinnedSessionId: ws.pinnedHelperSessionId,
        resolvedSessionId: null,
        resolvedLabel: '指定会话已关闭',
        resolvedState: null,
        sessions,
        unavailableReason: ''
      }
    }
    return {
      model,
      mode: 'pinned',
      pinnedSessionId: ws.pinnedHelperSessionId,
      resolvedSessionId: found.orcaSessionId!,
      resolvedLabel: formatSessionChipLabel(found.agent, found.title),
      resolvedState: found.state ?? null,
      sessions,
      unavailableReason: ''
    }
  }

  // Match DSH by model spec; for other agents, reuse our own launch (unless its
  // recorded model diverged) or an inactive chat whose recorded model matches.
  const matching = chats.filter((a) => {
    const agent = (a.agent ?? '').trim().toLowerCase()
    if (route.kind === 'default') return a.orcaSessionId === ws.autoHelperSessionId
    if (route.kind === 'invalid' || agent !== route.agent) return false
    if (route.kind === 'dsh') {
      return matchesDshHelperModel(modelsMap.get(a.orcaSessionId!), route.model)
    }
    const actualModel = modelsMap.get(a.orcaSessionId!)
    if (a.orcaSessionId === ws.autoHelperSessionId) {
      return !route.model || !actualModel || matchesAgentHelperModel(actualModel, route.model)
    }
    if (route.model && a.orcaSessionId !== ws.activeSessionId) {
      return matchesAgentHelperModel(actualModel, route.model)
    }
    return false
  })
  if (matching.length === 0) {
    const recentlyLaunched =
      ws.autoHelperSessionId && ws.autoHelperSessionAt &&
      Date.now() - ws.autoHelperSessionAt <= AUTO_HELPER_SESSION_GRACE_MS
    if (recentlyLaunched && options.agentsOk !== false) {
      const fallbackLabel =
        ws.helperTarget?.resolvedSessionId === ws.autoHelperSessionId && ws.helperTarget.resolvedLabel
          ? ws.helperTarget.resolvedLabel
          : formatSessionChipLabel(
              route.kind === 'invalid' || route.kind === 'default' ? '' : route.agent,
              ''
            )
      return {
        model,
        mode: 'auto',
        pinnedSessionId: null,
        resolvedSessionId: ws.autoHelperSessionId,
        resolvedLabel: fallbackLabel,
        resolvedState: ws.helperTarget?.resolvedState ?? null,
        sessions,
        unavailableReason: ''
      }
    }
    // A failed agent listing must not drop our only handle for non-DSH chats.
    if (options.agentsOk !== false) {
      ws.autoHelperSessionId = null
      ws.autoHelperSessionAt = null
    }
    return {
      model,
      mode: 'auto',
      pinnedSessionId: null,
      resolvedSessionId: null,
      resolvedLabel: `后台新建 · ${formatShortHelperModel(model)}`,
      resolvedState: null,
      sessions,
      unavailableReason: ''
    }
  }

  const existingAuto = ws.autoHelperSessionId
    ? matching.find((a) => a.orcaSessionId === ws.autoHelperSessionId)
    : undefined
  const nonActiveMatching = matching.filter((a) => a.orcaSessionId !== ws.activeSessionId)
  const picked =
    existingAuto ??
    nonActiveMatching.find((a) => a.state !== 'working') ??
    nonActiveMatching[0] ??
    matching[0]
  ws.autoHelperSessionId = picked.orcaSessionId!

  return {
    model,
    mode: 'auto',
    pinnedSessionId: null,
    resolvedSessionId: picked.orcaSessionId!,
    resolvedLabel: formatSessionChipLabel(picked.agent, picked.title),
    resolvedState: picked.state ?? null,
    sessions,
    unavailableReason: ''
  }
}

function normalizeChatSessionId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  let clean = raw.trim().replace(/^orca_session_id:/i, '').trim()
  if (/^structured-agent-session-/i.test(clean)) {
    clean = clean.slice('structured-agent-session-'.length).split(':')[0].trim()
  }
  return clean || null
}

function extractLaunchedSessionId(resp: unknown): string | null {
  if (!resp || typeof resp !== 'object') return null
  const result = (resp as { result?: Record<string, unknown> }).result
  if (!result || typeof result !== 'object') return null
  const outcome = result.outcome as Record<string, unknown> | undefined
  const launch = result.launch as Record<string, unknown> | undefined
  const launchOutcome = launch?.outcome as Record<string, unknown> | undefined
  const candidates: unknown[] = [
    outcome?.kind === 'terminal' ? null : outcome?.handle,
    launchOutcome?.kind === 'terminal' ? null : launchOutcome?.handle,
    result.orcaSessionId,
    result.sessionId,
    launch?.orcaSessionId
  ]
  for (const cand of candidates) {
    const clean = normalizeChatSessionId(cand)
    if (clean) return clean
  }
  return null
}

function snapshotFor(key: string | null): PanelSnapshot {
  const ws = key ? workspaces.get(key) : null
  if (!ws) {
    return {
      ...createEmptySnapshot(config.model, config.quickPrompts, config.helperQuickPrompts),
      helperModel: config.helperModel,
      workspaceKey: key,
      modKey: MOD_KEY,
      baseUrl: config.baseUrl,
      thinkingEffort: config.thinkingEffort,
      errorKind: null
    }
  }
  const status = ws.status ?? (ws.cache?.suggestions.length ? 'ready' : 'idle')
  return {
    status,
    targetKind: ws.cache?.target.kind ?? ws.activeTargetKind,
    model: config.model,
    suggestions: ws.cache?.suggestions ?? [],
    selectedIndex: ws.cache ? ws.cache.index % Math.max(1, ws.cache.suggestions.length) : 0,
    notice: ws.notice,
    stats: ws.cache?.stats ?? null,
    quickPrompts: [...config.quickPrompts],
    helperQuickPrompts: [...config.helperQuickPrompts],
    helperModel: config.helperModel,
    helperTarget: ws.helperTarget,
    workspace: ws.gitStatus,
    pinned: [...ws.pinned],
    contextUsage: ws.contextUsage,
    workspaceKey: key,
    contextAction: resolveContextAction(ws.activeAgent),
    quasiCompacting: ws.quasiCompacting,
    handoffDraft: ws.handoffDraft,
    sessions: ws.sessions,
    activeSessionId: ws.activeSessionId,
    modKey: MOD_KEY,
    baseUrl: config.baseUrl,
    thinkingEffort: config.thinkingEffort,
    errorKind: ws.errorKind
  }
}

function syncStatusBar(orca: OrcaWorkerApi, snap: PanelSnapshot): void {
  if (!orca.host.has('statusBar.update')) return
  const view = computeStatusBarView(snap)
  const nextKey = `${view.icon}|${view.tone}|${view.text}|${view.tooltip}`
  if (nextKey === lastStatusBarKey) return
  lastStatusBarKey = nextKey
  void orca.host.call('statusBar.update', { id: STATUS_BAR_ITEM_ID, ...view }).catch(() => {
    if (lastStatusBarKey === nextKey) lastStatusBarKey = ''
  })
}

function inferSelfPluginKeyFromPath(): string | null {
  try {
    const metaUrl = import.meta?.url
    if (typeof metaUrl !== 'string' || !metaUrl.startsWith('file://')) return null
    const filePath = fileURLToPath(metaUrl).replace(/\\/g, '/')
    const match = filePath.match(/\/plugins\/([^/]+)\/[0-9a-f]{16,}\//i)
    return match?.[1] || null
  } catch {
    return null
  }
}

type PluginListEntry = {
  pluginKey?: unknown
  status?: unknown
  isDev?: unknown
  panels?: Array<{ id?: unknown }>
}

async function resolveSelfPluginKey(forceRefresh = false): Promise<string> {
  if (!forceRefresh && cachedSelfPluginKey) return cachedSelfPluginKey
  const inferred = inferSelfPluginKeyFromPath()
  if (!forceRefresh && inferred) {
    cachedSelfPluginKey = inferred
    return inferred
  }
  try {
    const resp = await execOrcaJson<{ result?: { plugins?: PluginListEntry[] } }>(
      ['plugin', 'list'],
      5000
    )
    const plugins = resp?.result?.plugins ?? []
    const matches = plugins.filter((p) => {
      const key = typeof p.pluginKey === 'string' ? p.pluginKey : ''
      if (!key) return false
      return key.endsWith('.local-suggest') || p.panels?.some((panel) => panel?.id === 'suggest')
    })
    const preferDev = inferred === null
    const running = matches.filter((p) => p.status === 'running')
    const picked =
      running.find((p) => Boolean(p.isDev) === preferDev) ??
      running[0] ??
      matches.find((p) => Boolean(p.isDev) === preferDev) ??
      matches[0]
    const resolved =
      typeof picked?.pluginKey === 'string' && picked.pluginKey
        ? picked.pluginKey
        : inferred || 'local.local-suggest'
    cachedSelfPluginKey = resolved
    return resolved
  } catch {
    const fallback = inferred || 'local.local-suggest'
    cachedSelfPluginKey = fallback
    return fallback
  }
}

type PluginOpenResult = {
  ok: boolean
  errorCode?: string
  message?: string
}

function parsePluginOpenOutput(stdout: string, fallbackOk: boolean, fallbackMsg = ''): PluginOpenResult {
  const trimmed = stdout.trim()
  if (!trimmed) {
    return { ok: fallbackOk, message: fallbackMsg }
  }
  try {
    const parsed = JSON.parse(trimmed) as {
      ok?: unknown
      code?: unknown
      message?: unknown
      error?: { code?: unknown; message?: unknown } | string
    }
    const ok = typeof parsed.ok === 'boolean' ? parsed.ok : fallbackOk
    const errObj = parsed.error && typeof parsed.error === 'object' ? parsed.error : null
    const errorCode =
      typeof errObj?.code === 'string'
        ? errObj.code
        : typeof parsed.code === 'string'
          ? parsed.code
          : undefined
    const message =
      typeof errObj?.message === 'string'
        ? errObj.message
        : typeof parsed.error === 'string'
          ? parsed.error
          : typeof parsed.message === 'string'
            ? parsed.message
            : fallbackMsg
    return { ok, errorCode, message }
  } catch {
    return { ok: fallbackOk, message: fallbackMsg }
  }
}

async function execOrcaPluginOpen(pluginKey: string): Promise<PluginOpenResult> {
  try {
    const { stdout } = await execFileAsync(
      ORCA_BIN,
      ['plugin', 'open', pluginKey, '--panel', 'suggest', '--json'],
      {
        timeout: 6000,
        maxBuffer: 512 * 1024,
        cwd: homedir(),
        windowsHide: true
      }
    )
    return parsePluginOpenOutput(stdout, true)
  } catch (err) {
    const stdout =
      err && typeof err === 'object' && 'stdout' in err && typeof err.stdout === 'string'
        ? err.stdout
        : ''
    const fallbackMsg = err instanceof Error ? err.message : String(err)
    return parsePluginOpenOutput(stdout, false, fallbackMsg)
  }
}

function broadcastState(orca: OrcaWorkerApi, noticeOverride?: string): void {
  if (focusedWorkspaceId && noticeOverride !== undefined) {
    getWs(focusedWorkspaceId).notice = noticeOverride
  }
  const snap = snapshotFor(focusedWorkspaceId)
  orca.panels.post('suggest.state', snap)
  syncStatusBar(orca, snap)
}

async function refreshWorkspaceStatus(
  orca: OrcaWorkerApi,
  options: RefreshOptions = {}
) {
  const targetKey = options.targetKey ?? focusedWorkspaceId ?? await ensureFocusedWorkspace(orca)
  if (!targetKey) return
  const ws = getWs(targetKey)
  const previous = ws.refresh
  if (previous?.seq === ws.refreshSeq && !options.forceContext && !options.changed && !options.changedTab) {
    return previous.promise
  }

  // Serialize reads. A burst of changes invalidates all but the last queued pass.
  const seq = ++ws.refreshSeq
  const promise = (async () => {
    await previous?.promise.catch(() => undefined)
    if (seq === ws.refreshSeq) return readWorkspaceStatus(orca, targetKey, ws, seq, options)
  })()
  ws.refresh = { seq, promise }
  try {
    return await promise
  } finally {
    if (ws.refresh?.seq === seq) ws.refresh = undefined
  }
}

async function readWorkspaceStatus(
  orca: OrcaWorkerApi,
  targetKey: string,
  ws: WorkspaceState,
  seq: number,
  options: RefreshOptions
) {
  const forceContext = Boolean(options.forceContext)
  const tab = options.changedTab
  // A newly opened tab may not be in the short-lived list yet.
  const forceList = forceContext || Boolean(tab && !agentListCache.get(targetKey)?.agents.some(
    a => a.orcaSessionId === tab || (a.kind === 'terminal' && a.paneKey?.startsWith(tab + ':'))
  ))
  const agentListPromise: Promise<AgentListResult> = options.preloadedAgents
    ? Promise.resolve({ agents: options.preloadedAgents, ok: true })
    : listWorkspaceAgentsResult(targetKey, 4000, { force: forceList })
  const [ctx, agentList] = await Promise.all([
    orca.host.call('workspace.readContext').catch(() => null),
    agentListPromise
  ])
  const agents = agentList.agents
  if (seq !== ws.refreshSeq) return
  const selection = await pickActiveAgent(targetKey, agents, forceContext)
  if (seq !== ws.refreshSeq) return
  const { picked } = selection
  applySelection(targetKey, selection)

  let detectedAgent = picked?.agent ?? null
  const hostAgents = detectedAgent ? undefined : await orca.host
    .call('agents.list', { workspaceId: targetKey })
    .catch(() => ({ agents: [] }))
  detectedAgent ??= hostAgents?.agents.find(a => a.agent?.trim())?.agent ?? null
  if (seq !== ws.refreshSeq) return
  ws.activeAgent = detectedAgent

  const focusedCtx = targetKey === ctx?.workspaceId ? ctx : null
  const resolvedLocation = await resolveWorkspaceLocation(orca, targetKey, {
    picked,
    agents,
    cachedDir: ws.localDir,
    fallbackName: focusedCtx?.displayName?.trim() || '',
    fallbackBranch: focusedCtx?.branch?.trim() || ''
  })

  if (seq !== ws.refreshSeq) return
  const { dirPath, remote, workspaceName } = resolvedLocation
  const cachedGit = !forceContext && !remote && dirPath && dirPath === ws.localDir &&
    Date.now() - ws.gitReadAt < GIT_STATUS_TTL_MS && !ws.gitStatus?.unavailable &&
    (!focusedCtx?.branch || focusedCtx.branch === ws.gitStatus?.branch) ? ws.gitStatus : null
  const [gitStatus, ctxRes] = await Promise.all([
    cachedGit
      ? { ...cachedGit, workspaceName, terminalCount: focusedCtx?.terminals?.length ?? 0 }
      : readWorkspaceGitStatus(resolvedLocation, focusedCtx),
    readConversationContextUsage(orca, targetKey, {
      picked,
      detectedAgent,
      terminalId: picked?.paneKey ? terminalIdByPane.get(picked.paneKey) : undefined,
      hostAgents: hostAgents?.agents,
      multipleCodexTerminals: agents.filter(a => a.kind === 'terminal' && a.agent === 'codex').length > 1,
      localDir: resolvedLocation.remote ? null : resolvedLocation.dirPath,
      resolvedLocation,
      force: forceContext,
      logError: (msg) => orca.log(msg)
    })
  ])

  if (seq !== ws.refreshSeq) return
  ws.localDir = remote ? null : dirPath
  if (!cachedGit) ws.gitReadAt = Date.now()

  // A chat can keep its Orca ID through /clear. Never reuse the old thread's prediction.
  const previousThread = ws.contextUsage?.threadId ?? ws.cache?.threadId
  if (detectedAgent === 'codex' && (previousThread || ws.cache || ws.inFlight || ws.reading) &&
      previousThread !== ctxRes.usage.threadId) {
    cancelWorkspaceWork(targetKey)
    if (ws.activeSessionId) {
      cacheBySession.delete(ws.activeSessionId)
      emptyDedupeByTarget.delete(ws.activeSessionId)
    }
    ws.cache = null
    ws.status = picked?.state === 'working' ? 'working' : 'idle'
    ws.errorKind = null
    ws.notice = ''
  }
  ws.gitStatus = gitStatus
  ws.contextUsage = ctxRes.usage
  if (ctxRes.dshModel) {
    ws.lastDshModel = ctxRes.dshModel
    if (picked?.orcaSessionId) remember(dshModelBySession, picked.orcaSessionId, ctxRes.dshModel)
  }

  const helperTarget = await resolveHelperTargetInfo(ws, agents, {
    remote,
    localDir: remote ? null : dirPath,
    agentsOk: agentList.ok
  })
  if (seq !== ws.refreshSeq) return
  ws.helperTarget = helperTarget

  if (targetKey === focusedWorkspaceId) broadcastState(orca)
  return { key: targetKey, seq, picked }
}

async function resolveAgentListTarget(
  orca: OrcaWorkerApi,
  key: string,
  item: AgentListItem,
  expectedThread?: string
): Promise<Target | null> {
  const orcaSessionId = item.orcaSessionId
  if (!orcaSessionId) return null
  if (item.kind === 'chat') return { kind: 'chat', orcaSessionId }
  if (item.kind !== 'terminal') return null
  const terminalId = item.paneKey && terminalIdByPane.get(item.paneKey)
  const { agents } = await orca.host.call('agents.list', { workspaceId: key }).catch(() => ({ agents: [] }))
  const match = agents.find(a => a.terminalId && (
    terminalId ? a.terminalId === terminalId : a.sessionId === orcaSessionId
  ))
  if (!match?.terminalId || (match.agent && item.agent && match.agent !== item.agent)) return null
  if (expectedThread && match.sessionId && match.sessionId !== expectedThread) return null
  return { kind: 'terminal', terminalId: match.terminalId, orcaSessionId }
}

const TARGET_CHANGED = '当前会话已切换或无法确认目标，请重新选择会话'
const HANDOFF_BUSY = '正在执行准压缩，请稍候'

async function resolveWriteTarget(
  orca: OrcaWorkerApi,
  key: string,
  sessionId: string,
  expectedThread = ''
) {
  if (!key || !sessionId || focusedWorkspaceId !== key) return null
  const ws = getWs(key)
  if (ws.quasiCompacting || ws.activeSessionId !== sessionId) return null
  const agents = await listWorkspaceAgents(key, 4000, { force: true })
  const item = agents.find(a => a.orcaSessionId === sessionId)
  if (!item || (item.paneKey ?? null) !== ws.activePaneKey) return null
  const target = await resolveAgentListTarget(orca, key, item, expectedThread)
  if (!target) return null
  if (item.agent === 'codex' && target.kind === 'chat' && (!item.hostId || item.hostId === 'local')) {
    const handle = await readCodexHandle(sessionId)
    if ((handle?.threadId ?? '') !== expectedThread) return null
  }
  const [ctx, selection] = await Promise.all([
    orca.host.call('workspace.readContext').catch(() => null),
    pickActiveAgent(key, agents, true)
  ])
  if (ctx?.workspaceId !== key || focusedWorkspaceId !== key || ws.quasiCompacting ||
      ws.activeSessionId !== sessionId || selection.exact !== item ||
      (ws.contextUsage?.threadId ?? '') !== expectedThread) return null
  if (target.kind === 'terminal' && !ctx.terminals.some(t => t.id === target.terminalId)) return null
  return { target, item }
}

async function readConversationContext(
  orca: OrcaWorkerApi,
  target: Target,
  profile: PredictionProfile
): Promise<{
  promptText: string
  contextMessages: number | null
} | null> {
  if (target.orcaSessionId) {
    const resp = await execOrcaJson<{ result?: { entries?: AgentReadEntry[] } }>([
      'agent',
      'read',
      `orca_session_id:${target.orcaSessionId}`,
      '--limit',
      String(profile.readEntryLimit)
    ])
    const rawMessages = (resp.result?.entries ?? []).filter(
      (e): e is { kind: string; role: string; text: string } =>
        e.kind === 'message' && typeof e.text === 'string' && e.text.trim().length > 0
    )
    const messages = filterMainConversationMessages(rawMessages)
    if (messages.length === 0) return null
    const latest = messages[messages.length - 1]
    if (latest.role !== 'assistant') return null

    const recent = messages.slice(-profile.maxContextMessages)
    const promptText = recent
      .map((m, idx) => {
        const label = m.role === 'user' ? '[用户]' : '[助手]'
        const trimmed = m.text.trim()
        const body =
          idx === recent.length - 1
            ? trimMiddle(trimmed, profile.latestHead, profile.latestTail)
            : trimMiddle(trimmed, profile.earlierHead, profile.earlierTail)
        return `${label} ${body}`
      })
      .join('\n\n')

    return {
      promptText,
      contextMessages: recent.length
    }
  }

  if (target.kind === 'terminal') {
    const { lines } = await orca.host.call('terminal.read', {
      terminalId: target.terminalId,
      maxLines: profile.terminalLines
    })
    const plain = lines.join('\n').replace(ANSI_RE, '').trim()
    if (!plain) return null
    const tail = plain.slice(-profile.terminalChars)
    return {
      promptText: `[终端输出]\n${tail}`,
      contextMessages: null
    }
  }

  return null
}

const COMPACT_PREDICT_SYSTEM_PROMPT =
  '你是用户本人，请根据近期对话预测用户最可能发的下3条简短中文回复。要求：每条6-35字，贴合口语指令；3条分别覆盖「顺势推进/确认」「追问或检查边界」「验证/换方向」，若助手给出选项则直接生成对应选择指令。严格只输出JSON：{"suggestions":["...","...","..."]}，不要任何解释文字。'

const DEEP_PREDICT_SYSTEM_PROMPT =
  '你是正在与资深 AI 工程师（如 Codex）协作的开发者本人。请先在内部充分推演近期对话中的技术细节、隐含假设与权衡，再预测用户最可能发出的下 3 条高质量中文指令。\n要求：\n1. 必须紧扣对话里具体的模块、机制、边界条件或方案分歧，严禁输出「继续」「检查一下边界」「跑个测试看看」这类泛泛套话。\n2. 每条 14-75 字，干练直接、像真实工程指令，不寒暄不解释。\n3. 3 条必须视角鲜明且互补：\n   - 第 1 条「带关键约束的推进/收敛」：若助手给出选项则直接给出明确选择并补上关键约束；否则给出附带具体边界或回退要求的下一步指令。\n   - 第 2 条「直击漏洞或隐含前提的深追问」：指出当前方案/实现中最容易踩坑的具体边界、竞态、兼容性、状态一致或性能隐患并追问。\n   - 第 3 条「更优替代路径或针对性验证」：提出更简洁/低耦合的替代思路，或要求针对具体高风险路径做定向验证。\n严格只输出 JSON：{"suggestions":["...","...","..."]}，不要任何额外说明文字。'

const MODEL_NOT_FOUND_RE = /model.*not found|does not exist|no such model|unknown model/i

async function fetchSuggestions(
  conversationText: string,
  profile: PredictionProfile,
  signal: AbortSignal
): Promise<{
  suggestions: string[]
  truncatedByThinking: boolean
  promptTokens: number | null
  completionTokens: number | null
  totalTokens: number | null
  durationMs: number
}> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`

  const messages = [
    {
      role: 'system',
      content: profile.deep ? DEEP_PREDICT_SYSTEM_PROMPT : COMPACT_PREDICT_SYSTEM_PROMPT
    },
    {
      role: 'user',
      content: `${conversationText}\n\n${profile.deep ? '请基于以上对话深度推演后，直接输出' : '请基于以上对话，直接输出'} JSON：{"suggestions":["...","...","..."]}`
    }
  ]

  const baseBody = {
    model: config.model,
    temperature: profile.temperature,
    max_tokens: profile.maxTokens,
    messages
  }

  const payloads: Record<string, unknown>[] =
    profile.effort === 'off'
      ? [{ ...baseBody, chat_template_kwargs: { enable_thinking: false } }]
      : profile.effort === 'default'
        ? [baseBody]
        : [
            {
              ...baseBody,
              reasoning_effort: profile.effort,
              chat_template_kwargs: { enable_thinking: true }
            },
            { ...baseBody, reasoning_effort: profile.effort },
            { ...baseBody, chat_template_kwargs: { enable_thinking: true } }
          ]

  const startedAt = Date.now()
  const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(profile.timeoutMs)])
  let resp: Response | null = null

  for (let i = 0; i < payloads.length; i++) {
    resp = await fetch(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      signal: reqSignal,
      body: JSON.stringify(payloads[i])
    })

    if (resp.ok) break

    const canFallback =
      (resp.status === 400 || resp.status === 422) &&
      i + 1 < payloads.length &&
      !reqSignal.aborted
    if (!canFallback) {
      throw new Error(`LLM HTTP ${resp.status}`)
    }

    const errText = typeof resp.text === 'function' ? await resp.text().catch(() => '') : ''
    if (MODEL_NOT_FOUND_RE.test(errText)) {
      throw new Error(`LLM HTTP ${resp.status}`)
    }
  }

  if (!resp || !resp.ok) {
    throw new Error(`LLM HTTP ${resp?.status ?? 500}`)
  }

  const data = (await resp.json()) as {
    choices?: Array<{
      finish_reason?: unknown
      message?: {
        content?: unknown
        reasoning_content?: unknown
        reasoning?: unknown
      }
    }>
    usage?: {
      prompt_tokens?: unknown
      completion_tokens?: unknown
      total_tokens?: unknown
      input_tokens?: unknown
      output_tokens?: unknown
    }
  }
  const choice = data.choices?.[0]
  const content = typeof choice?.message?.content === 'string' ? choice.message.content : ''
  const reasoning =
    (typeof choice?.message?.reasoning_content === 'string' && choice.message.reasoning_content) ||
    (typeof choice?.message?.reasoning === 'string' && choice.message.reasoning) ||
    ''
  const finishReason =
    typeof choice?.finish_reason === 'string' ? choice.finish_reason.trim().toLowerCase() : ''

  const suggestions = parseSuggestionsFromContent(content)
  const hasThinkingOutput =
    Boolean(reasoning.trim()) || /<\/?(?:think|thinking|thought)\b/i.test(content)
  const truncatedByThinking =
    suggestions.length === 0 && finishReason === 'length' && (profile.deep || hasThinkingOutput)

  const promptTokens =
    toNonNegInt(data.usage?.prompt_tokens) ?? toNonNegInt(data.usage?.input_tokens)
  const completionTokens =
    toNonNegInt(data.usage?.completion_tokens) ?? toNonNegInt(data.usage?.output_tokens)
  const totalTokens =
    toNonNegInt(data.usage?.total_tokens) ??
    (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null)

  return {
    suggestions,
    truncatedByThinking,
    promptTokens,
    completionTokens,
    totalTokens,
    durationMs: Math.max(0, Date.now() - startedAt)
  }
}

async function runPrediction(
  orca: OrcaWorkerApi,
  key: string,
  target: Target,
  bypassDedupe: boolean,
  allowRetry = false
): Promise<boolean> {
  const ws = getWs(key)
  if (key !== focusedWorkspaceId || ws.quasiCompacting || !target.orcaSessionId ||
      target.orcaSessionId !== ws.activeSessionId) return false
  // Multiple consumers of the same workspace snapshot need only one agent read.
  if (!bypassDedupe && ws.reading?.seq === ws.refreshSeq) return false
  if (bypassDedupe) cancelPrediction(ws)
  else ws.reading?.ctrl.abort()
  const ctrl = new AbortController()
  const threadId = ws.contextUsage?.threadId
  const profile = getPredictionProfile(config.thinkingEffort)
  ws.reading = { ctrl, seq: ws.refreshSeq }

  try {
    let ctx: Awaited<ReturnType<typeof readConversationContext>> = null
    try {
      ctx = await readConversationContext(orca, target, profile)
      if (!ctx && allowRetry && !ctrl.signal.aborted) {
        await delay(RETRY_EMPTY_CTX_MS, undefined, { signal: ctrl.signal }).catch(() => {})
        if (!ctrl.signal.aborted) {
          ctx = await readConversationContext(orca, target, profile)
        }
      }
    } catch (readErr) {
      if (!ctrl.signal.aborted) {
        const msg = readErr instanceof Error ? readErr.message : String(readErr)
        orca.log(`read context error (silent): ${sanitizeLine(msg, 120)}`)
      }
      ctx = null
    }
    if (!ctx || ctrl.signal.aborted) {
      if (!ctrl.signal.aborted) {
        if (!ws.inFlight && !ws.cache?.suggestions.length) {
          ws.status = 'idle'
          ws.errorKind = null
          if (key === focusedWorkspaceId) broadcastState(orca, '')
        }
      }
      return false
    }

    if (ws.activeSessionId !== target.orcaSessionId || ws.contextUsage?.threadId !== threadId) return false
    const tKey = targetCacheKey(target)
    const dedupeKey = createHash('sha256').update(JSON.stringify([
      target, threadId, config.baseUrl, config.model, profile.effort, ctx.promptText
    ])).digest('hex')
    if (!bypassDedupe && ws.inFlight?.dedupeKey === dedupeKey) return false
    ws.inFlight?.ctrl.abort()
    ws.inFlight = null
    if (!bypassDedupe && ws.cache?.dedupeKey === dedupeKey) {
      ws.status = 'ready'
      ws.errorKind = null
      if (key === focusedWorkspaceId) broadcastState(orca, '')
      return false
    }
    const emptyEntry = emptyDedupeByTarget.get(tKey)
    if (!bypassDedupe && emptyEntry?.dedupeKey === dedupeKey) {
      ws.status = ws.cache?.suggestions.length ? 'ready' : 'idle'
      ws.errorKind = null
      if (key === focusedWorkspaceId) broadcastState(orca, emptyEntry.notice)
      return false
    }

    ws.reading = undefined
    ws.inFlight = { ctrl, dedupeKey }
    ws.status = 'loading'
    ws.errorKind = null
    ws.notice = ''
    if (key === focusedWorkspaceId) broadcastState(orca)

    const { suggestions, truncatedByThinking, promptTokens, completionTokens, totalTokens, durationMs } =
      await fetchSuggestions(ctx.promptText, profile, ctrl.signal)
    if (ctrl.signal.aborted || ws.activeSessionId !== target.orcaSessionId ||
        ws.contextUsage?.threadId !== threadId) return false

    if (suggestions.length === 0) {
      const emptyNotice = truncatedByThinking
        ? '思考耗尽输出上限，可调低思考深度或点刷新重试'
        : ''
      orca.log(truncatedByThinking ? 'predict truncated by thinking' : 'predict empty (silent)')
      remember(emptyDedupeByTarget, tKey, { dedupeKey, notice: emptyNotice })
      if (ws.cache && (ws.cache.dedupeKey !== dedupeKey || truncatedByThinking)) {
        if (target.orcaSessionId && cacheBySession.get(target.orcaSessionId) === ws.cache) {
          cacheBySession.delete(target.orcaSessionId)
        }
        ws.cache = null
      }
      ws.status = ws.cache?.suggestions.length ? 'ready' : 'idle'
      ws.errorKind = null
      ws.notice = emptyNotice
      if (key === focusedWorkspaceId) broadcastState(orca)
      return false
    }
    emptyDedupeByTarget.delete(tKey)

    const cacheEntry: CachedEntry = {
      threadId,
      target,
      suggestions,
      index: 0,
      dedupeKey,
      stats: {
        promptTokens,
        completionTokens,
        totalTokens,
        contextMessages: ctx.contextMessages,
        contextChars: ctx.promptText.length,
        durationMs
      }
    }
    remember(cacheBySession, target.orcaSessionId, cacheEntry)

    ws.cache = cacheEntry
    ws.status = 'ready'
    ws.errorKind = null
    ws.notice = ''
    if (key === focusedWorkspaceId) broadcastState(orca)
    return true
  } catch (err) {
    if (!ctrl.signal.aborted) {
      const displayMsg = formatNetworkError(err)
      const stderr =
        err && typeof err === 'object' && 'stderr' in err && typeof err.stderr === 'string'
          ? err.stderr.trim()
          : ''
      const detail = stderr ? `${displayMsg} (${stderr})` : displayMsg
      orca.log(`predict error: ${sanitizeLine(detail, 160)}`)
      ws.status = 'error'
      ws.errorKind = classifyPredictionError(err)
      ws.notice = `预测失败: ${sanitizeLine(displayMsg, 60)}`
      if (key === focusedWorkspaceId) broadcastState(orca)
    }
    return false
  } finally {
    if (ws.reading?.ctrl === ctrl) ws.reading = undefined
    if (ws.inFlight?.ctrl === ctrl) ws.inFlight = null
  }
}

async function refreshActiveWorkspace(
  orca: OrcaWorkerApi,
  bypassDedupe: boolean,
  preloaded?: Awaited<ReturnType<typeof readWorkspaceStatus>>,
  allowRetry = false
): Promise<boolean> {
  const current = preloaded ?? await refreshWorkspaceStatus(orca, { forceContext: bypassDedupe })
  if (!current || current.key !== focusedWorkspaceId) return false
  const { key, seq, picked } = current
  const ws = getWs(key)
  if (seq !== ws.refreshSeq || ws.quasiCompacting || ws.activeSessionId !== (picked?.orcaSessionId ?? null)) return false
  if (picked?.state === 'working') {
    if (picked.orcaSessionId && getActivePendingBtw(picked.orcaSessionId)) return false
    ws.status = 'working'
    ws.errorKind = null
    broadcastState(orca, '')
    return false
  }
  const target = picked && await resolveAgentListTarget(orca, key, picked, ws.contextUsage?.threadId)
  if (ws.refreshSeq !== seq) return false
  if (!target) {
    if (ws.status === 'working') ws.status = 'idle'
    if (focusedWorkspaceId === key) broadcastState(orca, bypassDedupe ? TARGET_CHANGED : '')
    return false
  }
  return runPrediction(orca, key, target, bypassDedupe, allowRetry)
}

async function dispatchText(
  orca: OrcaWorkerApi,
  key: string,
  target: Target,
  text: string
): Promise<string> {
  const ws = getWs(key)
  invalidateAgentListCache(key)
  emptyDedupeByTarget.delete(targetCacheKey(target))
  if (target.orcaSessionId) pendingBtwBySession.delete(target.orcaSessionId)
  if (target.kind === 'chat') {
    await execOrcaJson(['agent', 'send', `orca_session_id:${target.orcaSessionId}`, text])
    if (ws.activeSessionId !== target.orcaSessionId) return '已发送'
    ws.cache = null
    cacheBySession.delete(target.orcaSessionId)
    ws.status = 'working'
    ws.errorKind = null
    ws.notice = ''
    if (key === focusedWorkspaceId) broadcastState(orca)
    return '已发送'
  }

  const result = await orca.host.call('terminal.sendText', {
    terminalId: target.terminalId,
    text,
    enter: false
  })
  if (!result.accepted) throw new Error('终端未接收草稿')
  if (ws.activeSessionId !== target.orcaSessionId) return '已填入终端草稿'
  ws.cache = null
  if (target.orcaSessionId) cacheBySession.delete(target.orcaSessionId)
  ws.status = 'idle'
  ws.errorKind = null
  ws.notice = ''
  if (key === focusedWorkspaceId) broadcastState(orca)
  return '已填入终端草稿'
}

async function dispatchBtwText(
  orca: OrcaWorkerApi,
  key: string,
  live: { target: Target; item: AgentListItem },
  rawText: string
): Promise<{ ok: boolean; message: string }> {
  if (live.target.kind !== 'chat') {
    return { ok: false, message: '支线（/btw）仅支持聊天会话' }
  }
  const btwText = formatBtwPrompt(rawText)
  if (!btwText) {
    return { ok: false, message: '请输入要追问的内容' }
  }
  const sessionId = live.target.orcaSessionId
  const existingBtw = Boolean(getActivePendingBtw(sessionId))
  const shouldGuard = live.item.state !== 'working' || existingBtw
  const guard = shouldGuard ? beginPendingBtw(sessionId) : null
  const ws = getWs(key)
  try {
    invalidateAgentListCache(key)
    const sendResp = await execOrcaJson<{
      ok?: boolean
      error?: string | { message?: string }
      result?: { status?: string; message?: string }
    }>(['agent', 'send', `orca_session_id:${sessionId}`, btwText], 15000)
    if (sendResp?.ok === false || sendResp?.result?.status === 'refused') {
      const errMsg =
        sendResp?.result?.message ||
        (typeof sendResp?.error === 'string' ? sendResp.error : sendResp?.error?.message) ||
        '当前会话拒绝接收支线（/btw）'
      if (guard) rollbackPendingBtw(sessionId, guard.entry)
      return { ok: false, message: errMsg }
    }
    const queued = sendResp?.result?.status === 'queued' || live.item.state === 'working'
    if (guard && sendResp?.result?.status === 'queued' && !guard.hadExisting) {
      rollbackPendingBtw(sessionId, guard.entry)
      if (guard.entry.seenWorking && ws.activeSessionId === sessionId) {
        ws.cache = null
        cacheBySession.delete(sessionId)
        ws.status = 'working'
        ws.errorKind = null
        ws.notice = ''
        if (key === focusedWorkspaceId) broadcastState(orca)
      }
    }
    return { ok: true, message: queued ? '已加入支线队列（/btw）' : '已发送支线（/btw）' }
  } catch (err) {
    if (guard) rollbackPendingBtw(sessionId, guard.entry)
    const detail = sanitizeLine(err instanceof Error ? err.message : String(err), 80)
    return { ok: false, message: `支线发送失败: ${detail}` }
  }
}

type OrcaWaitResponse = {
  ok?: boolean
  result?: {
    status?: string
    outcome?: string
    message?: string
  }
}

async function execOrcaWait(requestId: string, timeoutSec = 180): Promise<OrcaWaitResponse> {
  try {
    const { stdout } = await execFileAsync(
      ORCA_BIN,
      ['agent', 'wait', requestId, '--timeout', String(timeoutSec), '--json'],
      {
        timeout: (timeoutSec + 15) * 1000,
        maxBuffer: 2 * 1024 * 1024,
        cwd: homedir(),
        windowsHide: true
      }
    )
    return JSON.parse(stdout) as OrcaWaitResponse
  } catch (err) {
    const stdout =
      err && typeof err === 'object' && 'stdout' in err && typeof err.stdout === 'string'
        ? err.stdout
        : ''
    if (stdout.trim()) {
      try {
        return JSON.parse(stdout) as OrcaWaitResponse
      } catch {
        // fall through to original error
      }
    }
    throw err
  }
}

async function runDshQuasiCompaction(
  orca: OrcaWorkerApi,
  workspaceKey: string,
  livePicked: AgentListItem | undefined,
  target: { kind: 'chat'; orcaSessionId: string }
): Promise<void> {
  const ws = getWs(workspaceKey)
  ws.quasiCompacting = true

  const setProgress = (msg: string): void => {
    ws.notice = msg
    if (workspaceKey === focusedWorkspaceId) broadcastState(orca)
  }

  const applyClipboardDraftFallback = async (handoffPrompt: string, msg: string): Promise<void> => {
    await copyToClipboard(handoffPrompt).catch(() => {})
    handoffDraftSeq++
    ws.handoffDraft = { id: handoffDraftSeq, text: handoffPrompt }
    ws.status = 'idle'
    ws.errorKind = null
    ws.notice = msg
    if (workspaceKey === focusedWorkspaceId) broadcastState(orca)
  }

  try {
    cancelWorkspaceWork(workspaceKey)
    ws.cache = null
    cacheBySession.delete(target.orcaSessionId)
    emptyDedupeByTarget.delete(targetCacheKey(target))
    ws.status = 'working'
    ws.errorKind = null
    setProgress('准压缩 1/3：正在生成交接摘要…')

    const sendResp = await execOrcaJson<{
      result?: {
        status?: string
        message?: string
        receipt?: { requestId?: string }
      }
    }>(
      ['agent', 'send', `orca_session_id:${target.orcaSessionId}`, DSH_SUMMARY_REQUEST_PROMPT],
      15000
    )
    if (sendResp?.result?.status === 'refused') {
      throw new Error(sendResp.result.message || '会话拒绝接收摘要指令')
    }
    const requestId = sendResp?.result?.receipt?.requestId
    if (!requestId) throw new Error('未获取到发送回执 requestId')

    const waitResp = await execOrcaWait(requestId, 180)
    const waitStatus = waitResp?.result?.status
    const waitOutcome = waitResp?.result?.outcome
    if (waitStatus !== 'done' || waitOutcome !== 'success') {
      if (waitStatus === 'timed_out') throw new Error('摘要生成超时')
      throw new Error(`摘要轮次未完成 (${waitOutcome || waitStatus || 'unknown'})`)
    }

    setProgress('准压缩 2/3：正在提取交接摘要…')
    const readResp = await execOrcaJson<{ result?: { entries?: AgentReadEntry[] } }>(
      ['agent', 'read', `orca_session_id:${target.orcaSessionId}`, '--limit', '10'],
      10000
    )
    const latestAssistant = [...(readResp?.result?.entries ?? [])]
      .reverse()
      .find(
        (e) => e.kind === 'message' && e.role === 'assistant' && typeof e.text === 'string' && e.text.trim()
      )
    const summary = latestAssistant?.text ? extractHandoffSummary(latestAssistant.text) : ''
    if (!summary) throw new Error('未能提取有效交接摘要')

    const handoffPrompt = buildHandoffPrompt(summary, livePicked?.title)
    const loc = await resolveWorkspaceLocation(orca, workspaceKey, {
      picked: livePicked,
      cachedDir: ws.localDir,
      skipWorkspaceListOnCachedDir: true
    })
    const localDir = loc.remote ? null : loc.dirPath
    if (localDir) ws.localDir = localDir

    if (isOrcaBotDir(localDir)) {
      await applyClipboardDraftFallback(
        handoffPrompt,
        '已生成交接摘要并复制到剪贴板与草稿框（Bot 会话请手动 /clear 后粘贴发送）'
      )
      return
    }

    setProgress('准压缩 3/3：正在开启新 DSH 会话接力…')
    let modelInfo = dshModelBySession.get(target.orcaSessionId) ?? ws.lastDshModel
    if (!modelInfo) {
      await refreshWorkspaceStatus(orca, { targetKey: workspaceKey, forceContext: false })
      modelInfo = dshModelBySession.get(target.orcaSessionId) ?? ws.lastDshModel
    }
    let modelArg =
      modelInfo?.provider && modelInfo?.model ? `${modelInfo.provider}/${modelInfo.model}` : null

    const runLaunch = (mArg: string | null) =>
      execOrcaJson(
        [
          'agent',
          'launch',
          '--agent',
          'dsh',
          '--worktree',
          workspaceKey,
          '--surface',
          'chat',
          '--focus',
          ...(mArg ? ['--model', mArg] : []),
          '--prompt',
          handoffPrompt
        ],
        25000
      )

    let launched = false
    let lastLaunchErr: unknown = null
    try {
      await runLaunch(modelArg)
      launched = true
    } catch (err) {
      lastLaunchErr = err
      if (modelArg) {
        modelArg = null
        try {
          await runLaunch(null)
          launched = true
        } catch (retryErr) {
          lastLaunchErr = retryErr
        }
      }
    }

    if (!launched) {
      orca.log(
        `dsh quasi-compact launch failed: ${
          lastLaunchErr instanceof Error ? lastLaunchErr.message : String(lastLaunchErr)
        }`
      )
      await applyClipboardDraftFallback(
        handoffPrompt,
        '自动新开会话失败，已将交接摘要复制到剪贴板与草稿框，可手动新开或 /clear 后粘贴'
      )
      return
    }

    ws.status = 'working'
    ws.errorKind = null
    ws.notice = modelArg ? `已开启新 DSH 会话接力（${modelArg}）` : '已开启新 DSH 会话接力'
    if (workspaceKey === focusedWorkspaceId) broadcastState(orca)

    clearPostActionTimer(ws)
    ws.postActionTimer = setTimeout(() => {
      ws.postActionTimer = null
      if (workspaceKey === focusedWorkspaceId) {
        void refreshWorkspaceStatus(orca, { targetKey: workspaceKey, forceContext: true })
      }
    }, 3000)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    orca.log(`dsh quasi-compact error: ${sanitizeLine(msg, 80)}`)
    ws.status = 'error'
    ws.errorKind = 'other'
    ws.notice = `准压缩失败: ${sanitizeLine(msg, 60)}`
  } finally {
    ws.quasiCompacting = false
    if (workspaceKey === focusedWorkspaceId) broadcastState(orca)
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const handleActiveTabMaybeChanged = async (): Promise<void> => {
    const key = focusedWorkspaceId
    if (!key || getWs(key).quasiCompacting) return
    if (tabWatchInFlight) {
      tabWatchPending = true
      return
    }
    tabWatchInFlight = true
    try {
      const ws = getWs(key)
      const { tab } = await readFocus(ws.knownWorktreeId, key, true)
      if (key !== focusedWorkspaceId || !tab || tab === ws.dbActiveTab) return
      const current = await refreshWorkspaceStatus(orca, { targetKey: key, changedTab: tab })
      if (current && !ws.cache?.suggestions.length && current.picked?.state !== 'working') {
        void refreshActiveWorkspace(orca, false, current)
      }
    } catch {
      // ignore transient SQLite read failures during tab switch
    } finally {
      tabWatchInFlight = false
      if (tabWatchPending) {
        tabWatchPending = false
        void handleActiveTabMaybeChanged()
      }
    }
  }

  try {
    applySettings(await orca.settings.get())
  } catch {
    applySettings(null)
  }

  await ensureFocusedWorkspace(orca)
  syncStatusBar(orca, snapshotFor(focusedWorkspaceId))
  if (focusedWorkspaceId) {
    void refreshWorkspaceStatus(orca, { targetKey: focusedWorkspaceId })
  }

  activeTabWatcher?.dispose()
  activeTabWatcher = watchActiveTabChanges(() => {
    void handleActiveTabMaybeChanged()
  }, 180)

  orca.settings.onDidChange(async () => {
    try {
      const settings = await orca.settings.get()
      // A panel save may have already applied the model while settings were loading.
      const prevHelperModel = config.helperModel
      applySettings(settings)
      if (prevHelperModel !== config.helperModel && focusedWorkspaceId) {
        await refreshWorkspaceStatus(orca, { targetKey: focusedWorkspaceId, changed: true })
      } else {
        broadcastState(orca)
      }
    } catch {
      // ignore
    }
  })

  orca.events.on('workspace.changed', (payload) => {
    const nextKey = payload.context?.workspaceId ?? null
    if (focusedWorkspaceId && focusedWorkspaceId !== nextKey) {
      const previous = getWs(focusedWorkspaceId)
      previous.refreshSeq++
      cancelWorkspaceWork(focusedWorkspaceId)
      if (previous.status === 'loading') previous.status = 'idle'
    }
    focusedWorkspaceId = nextKey
    broadcastState(orca)
    if (!nextKey) return
    const ws = getWs(nextKey)
    void refreshWorkspaceStatus(orca, { targetKey: nextKey, changed: true }).then(current => {
      if (current && !ws.cache && !ws.pendingTimer && !ws.reading && !ws.inFlight) {
        void refreshActiveWorkspace(orca, false, current)
      }
    })
  })

  orca.events.on('workspace.removed', ({ workspaceId, workspaceListId }) => {
    for (const key of new Set([workspaceId, workspaceListId])) {
      if (!key) continue
      invalidateAgentListCache(key)
      const ws = workspaces.get(key)
      if (!ws) continue
      ws.refreshSeq++
      cancelWorkspaceWork(key)
      if (ws.activeSessionId) pendingBtwBySession.delete(ws.activeSessionId)
      for (const session of ws.sessions) pendingBtwBySession.delete(session.orcaSessionId)
      workspaces.delete(key)
      if (focusedWorkspaceId === key) {
        focusedWorkspaceId = null
        broadcastState(orca)
      }
    }
  })

  orca.events.on('agent.status.changed', async (payload) => {
    if (payload.terminalId && !CHAT_SESSION_RE.test(payload.paneKey)) {
      remember(terminalIdByPane, payload.paneKey, payload.terminalId)
    }
    const focused = await ensureFocusedWorkspace(orca)
    const matchesFocus = focused && (
      (!payload.workspaceId && !payload.workspaceListId) ||
      payload.workspaceId === focused || payload.workspaceListId === focused
    )
    const key = matchesFocus ? focused : payload.workspaceId ?? payload.workspaceListId
    if (!key) return
    const chatId = payload.paneKey.match(CHAT_SESSION_RE)?.[1]
    const btwGuard = chatId ? getActivePendingBtw(chatId) : null
    const ws = matchesFocus ? getWs(key) : workspaces.get(key)
    if (!ws || ws.quasiCompacting) return
    const active = chatId ? chatId === ws.activeSessionId : payload.paneKey === ws.activePaneKey
    const known = agentListCache.get(key)?.agents.find(a => a.paneKey === payload.paneKey)
    if (active || !chatId || known?.state !== payload.state) invalidateAgentListCache(key)
    if (!active) {
      if (payload.state === 'working' && chatId) {
        if (btwGuard) {
          btwGuard.seenWorking = true
          btwGuard.startedAt = Date.now()
        } else {
          cacheBySession.delete(chatId)
        }
      } else if (payload.state !== 'working' && chatId && btwGuard) {
        rollbackPendingBtw(chatId, btwGuard)
      }
      const isHelperChat = Boolean(
        chatId && (
          chatId === ws.helperTarget?.resolvedSessionId ||
          chatId === ws.autoHelperSessionId ||
          chatId === ws.pinnedHelperSessionId
        )
      )
      if (matchesFocus && !ws.activeSessionId) {
        void refreshWorkspaceStatus(orca, { targetKey: key, changed: true }).then(current => {
          if (current?.picked?.paneKey === payload.paneKey && payload.state !== 'working') {
            void refreshActiveWorkspace(orca, false, current, true)
          }
        })
      } else if (matchesFocus && isHelperChat) {
        if (payload.state !== 'working') ws.gitReadAt = 0
        void refreshWorkspaceStatus(orca, { targetKey: key, changed: true })
      }
      return
    }

    if (chatId && btwGuard) {
      if (payload.state === 'working') {
        btwGuard.seenWorking = true
        btwGuard.startedAt = Date.now()
        return
      }
      rollbackPendingBtw(chatId, btwGuard)
    }

    ws.refreshSeq++
    clearWorkspaceTimers(ws)
    if (payload.state === 'working') {
      cancelPrediction(ws)
      ws.cache = null
      if (ws.activeSessionId) cacheBySession.delete(ws.activeSessionId)
      ws.status = 'working'
      ws.errorKind = null
      ws.notice = ''
      if (matchesFocus) broadcastState(orca)
      return
    }
    if (!matchesFocus) {
      ws.status = ws.cache?.suggestions.length ? 'ready' : 'idle'
      return
    }
    ws.pendingTimer = setTimeout(() => {
      ws.pendingTimer = null
      // Publish usage before requesting a prediction, including offline and deduped turns.
      void refreshWorkspaceStatus(orca, { targetKey: key }).then(current => {
        if (current && (chatId ? current.picked?.orcaSessionId === chatId :
            current.picked?.paneKey === payload.paneKey)) {
          void refreshActiveWorkspace(orca, false, current, true)
        }
      })
    }, DEBOUNCE_MS)
  })

  orca.panels.handle('suggest.get', async () => {
    const key = await ensureFocusedWorkspace(orca)
    const snap = snapshotFor(key)
    if (key) {
      const ws = getWs(key)
      if (snap.suggestions.length === 0 && snap.status !== 'loading' && !ws.reading && !ws.inFlight) {
        void refreshActiveWorkspace(orca, false)
      } else if (!ws.gitStatus || !ws.contextUsage) {
        void refreshWorkspaceStatus(orca, { targetKey: key })
      }
    }
    return snap
  })

  orca.panels.handle('suggest.refresh', async () => {
    await refreshActiveWorkspace(orca, true)
    return snapshotFor(focusedWorkspaceId)
  })

  orca.panels.handle('suggest.refreshWorkspace', async () => {
    await refreshWorkspaceStatus(orca, { forceContext: true })
    return snapshotFor(focusedWorkspaceId)
  })

  orca.panels.handle('suggest.selectSession', async (input) => {
    const orcaSessionId = readStringField(input, 'orcaSessionId')
    if (!orcaSessionId) return { ok: false, message: '会话 ID 为空' }

    const wsKey = await ensureFocusedWorkspace(orca)
    if (!wsKey) return { ok: false, message: '当前无聚焦工作区' }
    const ws = getWs(wsKey)
    if (ws.quasiCompacting) return { ok: false, message: '正在执行准压缩，请稍候' }

    const seq = ++ws.refreshSeq
    const agentList = await listWorkspaceAgentsResult(wsKey, 3000)
    if (!agentList.ok) return { ok: false, message: '无法获取当前工作区会话，请稍后重试' }
    const agents = agentList.agents
    const targetAgent = agents.find((a) => a.orcaSessionId === orcaSessionId)
    if (!targetAgent) return { ok: false, message: '未找到该会话' }

    const { tab } = await readFocus(targetAgent.worktreeId ?? ws.knownWorktreeId, wsKey, true)
    if (wsKey !== focusedWorkspaceId || ws.quasiCompacting || seq !== ws.refreshSeq) return snapshotFor(focusedWorkspaceId)
    ws.manualOverride = { orcaSessionId, dbActiveAtSet: tab }
    const current = await refreshWorkspaceStatus(orca, {
      targetKey: wsKey,
      preloadedAgents: agents
    })
    if (current && !ws.cache?.suggestions.length && targetAgent.state !== 'working') {
      void refreshActiveWorkspace(orca, false, current)
    }

    return snapshotFor(wsKey)
  })

  orca.panels.handle('suggest.pin', async (input) => {
    const rawText = sanitizeLine(readStringField(input, 'text'), 120)
    if (!rawText) return { ok: false, pinned: false, message: '内容为空' }
    const key = await ensureFocusedWorkspace(orca)
    if (!key) return { ok: false, pinned: false, message: '当前无聚焦工作区' }

    const ws = getWs(key)
    const exists = ws.pinned.includes(rawText)
    ws.pinned = exists
      ? ws.pinned.filter((item) => item !== rawText)
      : [rawText, ...ws.pinned].slice(0, MAX_PINNED_ITEMS)

    broadcastState(orca)
    return {
      ok: true,
      pinned: !exists,
      message: exists ? '已从备选夹移除' : '已钉住到备选夹'
    }
  })

  orca.panels.handle('suggest.unpin', async (input) => {
    const key = await ensureFocusedWorkspace(orca)
    if (!key) return { ok: false, message: '当前无聚焦工作区' }
    const ws = getWs(key)

    if (readBoolField(input, 'clearAll')) {
      ws.pinned = []
      broadcastState(orca)
      return { ok: true, message: '已清空备选夹' }
    }

    const rawText = readStringField(input, 'text')
    if (!rawText) return { ok: false, message: '内容为空' }
    ws.pinned = ws.pinned.filter((item) => item !== rawText)
    broadcastState(orca)
    return { ok: true, message: '已移除' }
  })

  orca.panels.handle('suggest.send', async (input) => {
    const rawText = readStringField(input, 'text')
    if (!rawText) return { ok: false, message: '内容为空' }
    const key = readStringField(input, 'expectedWorkspaceKey')
    const session = readStringField(input, 'expectedSessionId')
    if (workspaces.get(key)?.quasiCompacting) return { ok: false, message: HANDOFF_BUSY }
    const live = await resolveWriteTarget(orca, key, session, readStringField(input, 'expectedThreadId'))
    if (!live) return { ok: false, message: TARGET_CHANGED }
    const ws = getWs(key)
    const removeSentPins = () => {
      const unpinItems = readStringListField(input, 'unpinItems')
      if (unpinItems.length > 0) {
        const removeSet = new Set(unpinItems)
        const nextPins = ws.pinned.filter((item) => !removeSet.has(item))
        if (nextPins.length !== ws.pinned.length) {
          ws.pinned = nextPins
          broadcastState(orca)
        }
        return
      }
      if (readBoolField(input, 'unpin')) {
        const nextPins = ws.pinned.filter((item) => item !== rawText)
        if (nextPins.length !== ws.pinned.length) {
          ws.pinned = nextPins
          broadcastState(orca)
        }
      }
    }
    if (live.target.kind === 'chat' && isBtwPrompt(rawText) && formatBtwPrompt(rawText)) {
      const res = await dispatchBtwText(orca, key, live, rawText)
      if (res.ok) removeSentPins()
      return res
    }
    const message = await dispatchText(orca, key, live.target, rawText)
    removeSentPins()
    return { ok: true, message }
  })

  orca.panels.handle('suggest.sendBtw', async (input) => {
    const rawText = readStringField(input, 'text')
    if (!formatBtwPrompt(rawText)) return { ok: false, message: '请输入要追问的内容' }
    const key = readStringField(input, 'expectedWorkspaceKey')
    const session = readStringField(input, 'expectedSessionId')
    const threadId = readStringField(input, 'expectedThreadId')
    if (workspaces.get(key)?.quasiCompacting) return { ok: false, message: HANDOFF_BUSY }
    const live = await resolveWriteTarget(orca, key, session, threadId)
    if (!live) return { ok: false, message: TARGET_CHANGED }
    return dispatchBtwText(orca, key, live, rawText)
  })

  orca.panels.handle('suggest.listHelperModels', async (input) => {
    const key = readStringField(input, 'expectedWorkspaceKey')
    const switched = { ok: false, models: [], message: '工作区已切换，请刷新模型列表' }
    if (!key || key !== focusedWorkspaceId) return switched
    try {
      // workspace.changed publishes the new key before its location has been resolved.
      const ws = getWs(key)
      if (!ws.helperTarget) await refreshWorkspaceStatus(orca, { targetKey: key })
      if (key !== focusedWorkspaceId) return switched
      if (!ws.helperTarget) {
        return { ok: false, models: [], message: '工作区尚未就绪，请刷新模型列表' }
      }
      if (
        ws.helperTarget.unavailableReason &&
        ws.helperTarget.unavailableReason !== INVALID_HELPER_MODEL_REASON
      ) {
        return { ok: false, models: [], message: ws.helperTarget.unavailableReason }
      }
      const [response, installedResponse] = await Promise.all([
        execOrcaJson<{
          ok?: boolean
          error?: string | { code?: string; message?: string }
          result?: unknown
        }>(['agent', 'models', '--worktree', key], 15000),
        execOrcaJson<unknown>(['agent', 'installed', '--worktree', key], 10000).catch(() => null)
      ])
      if (key !== focusedWorkspaceId) return switched
      if (response?.ok === false || !Array.isArray(response?.result)) {
        const error = response?.error
        const detail = typeof error === 'string' ? error : error?.message || error?.code
        throw new Error(detail || 'invalid agent models response')
      }
      const models: { value: string; label: string }[] = []
      const seen = new Set<string>()
      const addModel = (value: string, label: string) => {
        if (seen.has(value) || Array.from(value).length > HELPER_MODEL_MAX_LENGTH) return
        seen.add(value)
        models.push({ value, label: sanitizeLine(label, 100) })
      }
      for (const installed of parseInstalledAgents(installedResponse) ?? []) {
        if (installed.id === 'dsh') continue
        addModel(`@${installed.id}`, `${installed.id} · 默认模型`)
      }
      for (const entry of response.result) {
        if (!entry || typeof entry !== 'object') continue
        const rec = entry as { agent?: unknown; models?: unknown }
        const agent = normalizeHelperAgent(rec.agent)
        if (!agent || !Array.isArray(rec.models)) continue
        if (agent === 'dsh') {
          for (const option of dshModelOptions(rec.models)) {
            const route = helperRoute(option.value)
            if (route.kind !== 'dsh' || route.model !== option.value) continue
            addModel(option.value, option.label || option.value)
          }
          continue
        }
        for (const item of rec.models) {
          if (!item || typeof item !== 'object') continue
          const modelRec = item as { id?: unknown; label?: unknown }
          if (typeof modelRec.id !== 'string') continue
          const id = modelRec.id.trim()
          if (!id) continue
          const value = `@${agent}/${id}`
          const route = helperRoute(value)
          if (route.kind !== 'agent' || route.agent !== agent || route.model !== id) continue
          const name =
            typeof modelRec.label === 'string' && sanitizeLine(modelRec.label, 100)
              ? modelRec.label
              : id
          addModel(value, `${agent} · ${name}`)
        }
      }
      return { ok: true, models, message: models.length ? '' : 'Orca 没有返回模型，可自定义输入' }
    } catch (err) {
      if (key !== focusedWorkspaceId) return switched
      const failure = err as { killed?: boolean; code?: string | number; stderr?: string }
      const code = failure?.killed ? 'timeout' : failure?.code ?? 'error'
      const detail = failure?.stderr || (err instanceof Error ? err.message : String(err))
      orca.log(`helper models failed (${code}): ${sanitizeLine(detail, 120)}`)
      return { ok: false, models: [], message: '无法获取模型，请刷新或自定义输入' }
    }
  })

  orca.panels.handle('suggest.sendHelper', async (input) => {
    const rawText = readStringField(input, 'text')
    if (!rawText) return { ok: false, message: '内容为空' }
    const key = readStringField(input, 'expectedWorkspaceKey')
    if (!key || key !== focusedWorkspaceId) {
      return { ok: false, message: '当前工作区已切换，请重试' }
    }
    const ctx = await orca.host.call('workspace.readContext').catch(() => null)
    if (ctx?.workspaceId !== key || focusedWorkspaceId !== key) {
      return { ok: false, message: '当前工作区已切换，请重试' }
    }
    const ws = getWs(key)
    if (ws.quasiCompacting) return { ok: false, message: HANDOFF_BUSY }
    if (ws.helperDispatching) return { ok: false, message: '轻量会话指令正在派发，请稍候' }

    ws.helperDispatching = true
    try {
      const agentList = await listWorkspaceAgentsResult(key, 4000, { force: true })
      if (!agentList.ok) {
        return { ok: false, message: '无法获取当前工作区会话，请稍后重试' }
      }
      const agents = agentList.agents
      const loc = await resolveWorkspaceLocation(orca, key, {
        agents,
        cachedDir: ws.localDir,
        skipWorkspaceListOnCachedDir: true
      })
      if (focusedWorkspaceId !== key || ws.quasiCompacting) {
        return { ok: false, message: '当前工作区已切换，请重试' }
      }
      const targetInfo = await resolveHelperTargetInfo(ws, agents, {
        remote: loc.remote,
        localDir: loc.remote ? null : loc.dirPath,
        agentsOk: true
      })
      ws.helperTarget = targetInfo

      if (targetInfo.unavailableReason) {
        broadcastState(orca)
        return { ok: false, message: targetInfo.unavailableReason }
      }
      if (targetInfo.mode === 'pinned' && !targetInfo.resolvedSessionId) {
        broadcastState(orca)
        return {
          ok: false,
          message: '指定的轻量会话已关闭，请在常用指令设置中重选或切回自动'
        }
      }

      if (targetInfo.resolvedSessionId) {
        const sessionId = targetInfo.resolvedSessionId
        invalidateAgentListCache(key)
        cacheBySession.delete(sessionId)
        emptyDedupeByTarget.delete(sessionId)
        const sendResp = await execOrcaJson<{
          ok?: boolean
          result?: { status?: string; message?: string }
        }>(['agent', 'send', `orca_session_id:${sessionId}`, rawText], 15000)
        if (sendResp?.ok === false || sendResp?.result?.status === 'refused') {
          throw new Error(sendResp?.result?.message || '轻量会话拒绝接收指令')
        }
        if (ws.activeSessionId === sessionId) {
          ws.cache = null
          ws.status = 'working'
          ws.errorKind = null
          ws.notice = ''
        }
        ws.helperTarget = { ...targetInfo, resolvedState: 'working' }
        if (key === focusedWorkspaceId) broadcastState(orca)
        const queued = sendResp?.result?.status === 'queued' || targetInfo.resolvedState === 'working'
        return {
          ok: true,
          message: queued
            ? `已加入轻量会话队列（${targetInfo.resolvedLabel}）`
            : `已发往轻量会话（${targetInfo.resolvedLabel}）`
        }
      }

      const route = helperRoute(targetInfo.model)
      const modelArg = route.model
      let agent = route.agent
      if (!agent) {
        let installedResponse: unknown
        try {
          installedResponse = await execOrcaJson<unknown>(
            ['agent', 'installed', '--worktree', key], 10000
          )
        } catch (err) {
          const detail = sanitizeLine(err instanceof Error ? err.message : String(err), 80)
          return { ok: false, message: `无法获取 Orca 默认 Agent: ${detail}` }
        }
        const installed = parseInstalledAgents(installedResponse)
        if (!installed) {
          return { ok: false, message: '无法获取 Orca 默认 Agent，请在常用指令设置中选择轻量模型' }
        }
        agent = installed.find((item) => item.default)?.id ?? ''
        if (!agent) {
          return { ok: false, message: '未找到 Orca 默认 Agent，请在常用指令设置中选择轻量模型' }
        }
        if (focusedWorkspaceId !== key) {
          return { ok: false, message: '当前工作区已切换，请重试' }
        }
        if (ws.quasiCompacting) return { ok: false, message: HANDOFF_BUSY }
        if (config.helperModel !== targetInfo.model) {
          return { ok: false, message: '轻量模型已变更，请重试' }
        }
      }
      const launchArgs = [
        'agent',
        'launch',
        '--agent',
        agent,
        '--worktree',
        key,
        '--surface',
        'chat',
        ...(modelArg ? ['--model', modelArg] : []),
        '--prompt',
        rawText
      ]
      let launchResp: Record<string, unknown>
      try {
        launchResp = await execOrcaJson<Record<string, unknown>>(launchArgs, 25000)
        if (launchResp?.ok === false) {
          const errObj = launchResp.error as { message?: unknown } | string | undefined
          const errMsg =
            typeof errObj === 'string'
              ? errObj
              : typeof errObj?.message === 'string'
                ? errObj.message
                : 'launch failed'
          throw new Error(errMsg)
        }
      } catch (err) {
        const detail = sanitizeLine(err instanceof Error ? err.message : String(err), 80)
        orca.log(`helper ${agent} launch failed (${modelArg || 'default'}): ${detail}`)
        return {
          ok: false,
          message: modelArg
            ? `拉起轻量会话失败 (${modelArg}): ${detail}`
            : `拉起轻量会话失败: ${detail}`
        }
      }

      const launchedId = extractLaunchedSessionId(launchResp)
      if (launchedId && config.helperModel === targetInfo.model) {
        ws.autoHelperSessionId = launchedId
        ws.autoHelperSessionAt = Date.now()
        ws.helperTarget = {
          ...targetInfo,
          resolvedSessionId: launchedId,
          resolvedLabel: formatSessionChipLabel(agent, ''),
          resolvedState: 'working'
        }
      }
      invalidateAgentListCache(key)
      if (key === focusedWorkspaceId) broadcastState(orca)
      setTimeout(() => {
        if (workspaces.get(key) === ws && focusedWorkspaceId === key && !ws.quasiCompacting) {
          void refreshWorkspaceStatus(orca, { targetKey: key, forceContext: false })
        }
      }, 1500)
      return {
        ok: true,
        message: modelArg
          ? `已后台拉起轻量会话（${formatShortHelperModel(targetInfo.model)}）并发送`
          : `已后台拉起 ${agent} 轻量会话并发送`
      }
    } catch (err) {
      const detail = sanitizeLine(err instanceof Error ? err.message : String(err), 80)
      return { ok: false, message: `轻量会话发送失败: ${detail}` }
    } finally {
      ws.helperDispatching = false
    }
  })

  orca.panels.handle('suggest.setHelperSession', async (input) => {
    const key = readStringField(input, 'expectedWorkspaceKey') || focusedWorkspaceId
    if (!key || key !== focusedWorkspaceId) {
      return { ok: false, message: '当前工作区已切换，请重试' }
    }
    const rawSessionId = readStringField(input, 'orcaSessionId')
    const ws = getWs(key)
    const previousPinned = ws.pinnedHelperSessionId
    ws.pinnedHelperSessionId = rawSessionId && rawSessionId !== 'auto' ? rawSessionId : null
    const agentList = await listWorkspaceAgentsResult(key, 3000)
    if (!agentList.ok) {
      ws.pinnedHelperSessionId = previousPinned
      return { ok: false, message: '无法获取当前工作区会话，请稍后重试' }
    }
    const agents = agentList.agents
    const loc = await resolveWorkspaceLocation(orca, key, {
      agents,
      cachedDir: ws.localDir,
      skipWorkspaceListOnCachedDir: true
    })
    ws.helperTarget = await resolveHelperTargetInfo(ws, agents, {
      remote: loc.remote,
      localDir: loc.remote ? null : loc.dirPath,
      agentsOk: true
    })
    broadcastState(orca)
    return {
      ok: true,
      message: ws.pinnedHelperSessionId ? '已指定当前工作区轻量会话' : '已切回自动匹配轻量会话',
      snapshot: snapshotFor(key)
    }
  })

  orca.panels.handle('suggest.contextAction', async (input) => {
    const requestedCommand = readStringField(input, 'command')
    if (requestedCommand !== '/compact' && requestedCommand !== 'dsh-quasi-compact') {
      return { ok: false, message: '不支持的操作指令' }
    }

    const actionWorkspaceId = readStringField(input, 'expectedWorkspaceKey')
    const session = readStringField(input, 'expectedSessionId')
    if (workspaces.get(actionWorkspaceId)?.quasiCompacting) return { ok: false, message: HANDOFF_BUSY }
    const live = await resolveWriteTarget(orca, actionWorkspaceId, session, readStringField(input, 'expectedThreadId'))
    if (!live) return { ok: false, message: TARGET_CHANGED }
    const { target, item: livePicked } = live
    const ws = getWs(actionWorkspaceId)
    if (livePicked.state === 'working') {
      return { ok: false, message: 'AI 正在回复，请稍后再试' }
    }
    const expected = resolveContextAction(livePicked.agent)
    if (!expected || expected.command !== requestedCommand) {
      return { ok: false, message: '当前会话暂不支持该操作' }
    }

    if (expected.command === 'dsh-quasi-compact') {
      if (target.kind !== 'chat') return { ok: false, message: '准压缩仅支持 Orca 聊天会话' }
      void runDshQuasiCompaction(orca, actionWorkspaceId, livePicked, target)
      return { ok: true, message: '已开始准压缩：正在生成交接摘要…' }
    }

    await dispatchText(orca, actionWorkspaceId, target, expected.command)

    if (target.kind === 'chat') {
      const targetSessionId = target.orcaSessionId
      clearPostActionTimer(ws)
      ws.postActionTimer = setTimeout(() => {
        ws.postActionTimer = null
        if (ws.status !== 'working') return
        void (async () => {
          if (ws.activeSessionId !== targetSessionId || actionWorkspaceId !== focusedWorkspaceId) return
          const current = await refreshWorkspaceStatus(orca, {
            targetKey: actionWorkspaceId,
            forceContext: true
          })
          if (current?.picked?.orcaSessionId === targetSessionId &&
              current.picked.state !== 'working' && ws.status === 'working') {
            ws.status = 'idle'
            ws.errorKind = null
            if (actionWorkspaceId === focusedWorkspaceId) broadcastState(orca)
          }
        })()
      }, 2500)
    }

    return {
      ok: true,
      message:
        target.kind === 'chat'
          ? `已发送 ${expected.command}`
          : `已填入终端草稿: ${expected.command}`
    }
  })

  orca.panels.handle('suggest.getSettings', async (): Promise<ModelSettingsInfo> => {
    const latest = await orca.settings.get().catch(() => null)
    if (latest) applySettings(latest)
    return {
      baseUrl: config.baseUrl,
      model: config.model,
      apiKey: config.configuredApiKey,
      hasFallbackApiKey: Boolean(!config.configuredApiKey && config.apiKey),
      thinkingEffort: config.thinkingEffort
    }
  })

  orca.panels.handle('suggest.testConnection', async (input): Promise<TestConnectionResult> => {
    const rawBaseUrl = readStringField(input, 'baseUrl')
    const norm = normalizeHttpBaseUrl(rawBaseUrl || config.baseUrl)
    if (!norm.ok) {
      return { ok: false, models: [], durationMs: 0, message: norm.error }
    }

    const rawApiKey =
      input && typeof input === 'object' && typeof (input as Record<string, unknown>).apiKey === 'string'
        ? ((input as Record<string, unknown>).apiKey as string).trim()
        : ''
    const effectiveKey = resolveApiKey(rawApiKey)
    const headers: Record<string, string> = {}
    if (effectiveKey) headers.Authorization = `Bearer ${effectiveKey}`

    const startedAt = Date.now()
    try {
      const resp = await fetch(`${norm.url}/models`, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(5000)
      })
      const durationMs = Math.max(0, Date.now() - startedAt)
      if (!resp.ok) {
        return {
          ok: false,
          models: [],
          durationMs,
          message: `连接失败: HTTP ${resp.status}`
        }
      }

      const body = (await resp.json().catch(() => null)) as {
        data?: Array<{ id?: unknown; model_type?: unknown }>
      } | null
      const nonChatTypes = new Set(['embedding', 'audio_stt', 'audio_tts', 'rerank'])
      const seen = new Set<string>()
      const chatModels: string[] = []
      const otherModels: string[] = []
      for (const entry of body?.data ?? []) {
        const id = typeof entry?.id === 'string' ? entry.id.trim() : ''
        if (!id || seen.has(id)) continue
        seen.add(id)
        const mType =
          typeof entry?.model_type === 'string' ? entry.model_type.trim().toLowerCase() : ''
        if (mType && nonChatTypes.has(mType)) {
          otherModels.push(id)
        } else {
          chatModels.push(id)
        }
      }
      const models = [...chatModels, ...otherModels].slice(0, 12)
      return {
        ok: true,
        models,
        durationMs,
        message:
          models.length > 0
            ? `连接成功，发现 ${models.length} 个模型`
            : '连接成功（服务未返回模型列表）'
      }
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - startedAt)
      return {
        ok: false,
        models: [],
        durationMs,
        message: `连接失败: ${sanitizeLine(formatNetworkError(err), 80)}`
      }
    }
  })

  orca.panels.handle('suggest.saveSettings', async (input) => {
    const rawBaseUrl = readStringField(input, 'baseUrl')
    const norm = normalizeHttpBaseUrl(rawBaseUrl)
    if (!norm.ok) {
      return { ok: false, message: norm.error }
    }

    const model = readStringField(input, 'model') || DEFAULT_MODEL
    const apiKey =
      input && typeof input === 'object' && typeof (input as Record<string, unknown>).apiKey === 'string'
        ? ((input as Record<string, unknown>).apiKey as string).trim()
        : ''
    const rawThinkingEffort =
      input && typeof input === 'object' ? (input as Record<string, unknown>).thinkingEffort : undefined
    const thinkingEffort =
      rawThinkingEffort !== undefined ? normalizeThinkingEffort(rawThinkingEffort) : config.thinkingEffort
    const shouldRetry = !(
      input &&
      typeof input === 'object' &&
      (input as Record<string, unknown>).retry === false
    )

    try {
      await orca.settings.set('baseUrl', norm.url)
      await orca.settings.set('model', model)
      await orca.settings.set('apiKey', apiKey)
      await orca.settings.set('thinkingEffort', thinkingEffort)
    } catch (err) {
      return {
        ok: false,
        message: `保存失败: ${sanitizeLine(err instanceof Error ? err.message : String(err), 60)}`
      }
    }

    const latest = await orca.settings.get().catch(() => ({}))
    applySettings({ ...latest, baseUrl: norm.url, model, apiKey, thinkingEffort })

    const key = await ensureFocusedWorkspace(orca)
    if (key) {
      const ws = getWs(key)
      ws.errorKind = null
      ws.notice = ''
      broadcastState(orca)
      if (shouldRetry) {
        await refreshActiveWorkspace(orca, true)
      }
    } else {
      broadcastState(orca)
    }

    return { ok: true, message: '设置已保存', snapshot: snapshotFor(focusedWorkspaceId) }
  })

  orca.panels.handle('suggest.saveQuickPrompts', async (input) => {
    if (readBoolField(input, 'reset')) {
      try {
        await orca.settings.set('quickPrompts', DEFAULT_QUICK_PROMPTS.join('|'))
        await orca.settings.set('helperQuickPrompts', DEFAULT_HELPER_QUICK_PROMPTS.join('|'))
      } catch (err) {
        return {
          ok: false,
          message: `保存失败: ${sanitizeLine(err instanceof Error ? err.message : String(err), 60)}`
        }
      }
      config.quickPrompts = [...DEFAULT_QUICK_PROMPTS]
      config.helperQuickPrompts = [...DEFAULT_HELPER_QUICK_PROMPTS]
      broadcastState(orca)
      return { ok: true, message: '已恢复默认常用指令', snapshot: snapshotFor(focusedWorkspaceId) }
    }

    const rec = input && typeof input === 'object' ? (input as Record<string, unknown>) : null
    const hasPrompts = Boolean(rec && 'prompts' in rec && rec.prompts !== undefined)
    const hasHelperPrompts = Boolean(rec && 'helperPrompts' in rec && rec.helperPrompts !== undefined)
    const hasHelperModel = Boolean(rec && typeof rec.helperModel === 'string')

    if (!hasPrompts && !hasHelperPrompts && !hasHelperModel) {
      return { ok: false, message: '常用指令格式不正确' }
    }

    const sanitizePromptList = (raw: unknown): string[] | null => {
      if (!Array.isArray(raw)) return null
      const seen = new Set<string>()
      const out: string[] = []
      for (const item of raw) {
        if (typeof item !== 'string') continue
        const normalized = sanitizeLine(item.replace(/[|\r\n｜]+/g, ' '), 80)
        if (!normalized || seen.has(normalized)) continue
        seen.add(normalized)
        out.push(normalized)
        if (out.length >= 12) break
      }
      return out
    }

    let nextPrompts: string[] | null = null
    if (hasPrompts) {
      nextPrompts = sanitizePromptList(rec!.prompts)
      if (!nextPrompts) return { ok: false, message: '常用指令格式不正确' }
      if (nextPrompts.length === 0) return { ok: false, message: '至少保留 1 条当前会话常用指令' }
    }

    let nextHelperPrompts: string[] | null = null
    if (hasHelperPrompts) {
      nextHelperPrompts = sanitizePromptList(rec!.helperPrompts)
      if (!nextHelperPrompts) return { ok: false, message: '轻量会话指令格式不正确' }
    }

    let nextHelperModel: string | null = null
    if (hasHelperModel) {
      if (Array.from((rec!.helperModel as string).trim()).length > HELPER_MODEL_MAX_LENGTH) {
        return { ok: false, message: `模型 ID 不能超过 ${HELPER_MODEL_MAX_LENGTH} 个字符` }
      }
      nextHelperModel = parseHelperModel(rec!.helperModel)
      if (!isSupportedHelperModel(nextHelperModel)) {
        return {
          ok: false,
          message: '模型格式无效，请使用 @default、@agent（默认模型）、@agent/model 或 DSH 的 provider/model'
        }
      }
    }

    try {
      if (nextPrompts !== null) {
        await orca.settings.set('quickPrompts', nextPrompts.join('|'))
      }
      if (nextHelperPrompts !== null) {
        await orca.settings.set('helperQuickPrompts', nextHelperPrompts.join('|'))
      }
      if (nextHelperModel !== null) {
        await orca.settings.set('helperModel', nextHelperModel)
      }
    } catch (err) {
      return {
        ok: false,
        message: `保存失败: ${sanitizeLine(err instanceof Error ? err.message : String(err), 60)}`
      }
    }

    if (nextPrompts !== null) config.quickPrompts = nextPrompts
    if (nextHelperPrompts !== null) config.helperQuickPrompts = nextHelperPrompts
    if (nextHelperModel !== null) {
      const changed = config.helperModel !== nextHelperModel
      config.helperModel = nextHelperModel
      for (const ws of workspaces.values()) {
        if (changed) {
          ws.autoHelperSessionId = null
          ws.autoHelperSessionAt = null
        }
        ws.helperTarget = null
      }
      if (focusedWorkspaceId) {
        await refreshWorkspaceStatus(orca, { targetKey: focusedWorkspaceId, changed: true })
      } else {
        broadcastState(orca)
      }
    } else {
      broadcastState(orca)
    }

    return {
      ok: true,
      message: hasHelperModel && !hasPrompts && !hasHelperPrompts ? '轻量会话模型已保存' : '常用指令已更新',
      snapshot: snapshotFor(focusedWorkspaceId)
    }
  })

  orca.panels.handle('suggest.copy', async (input) => {
    const rawText = readStringField(input, 'text')
    if (!rawText) return { ok: false, message: '内容为空' }
    await copyToClipboard(rawText)
    return { ok: true, message: `已复制，可 ${MOD_KEY}+V 粘贴` }
  })

  orca.commands.register('suggest.open', async () => {
    let pluginKey = await resolveSelfPluginKey(false)
    let res = await execOrcaPluginOpen(pluginKey)
    if (!res.ok && (res.errorCode === 'plugin_not_found' || res.errorCode === 'not_found')) {
      cachedSelfPluginKey = null
      pluginKey = await resolveSelfPluginKey(true)
      res = await execOrcaPluginOpen(pluginKey)
    }
    if (res.ok) return undefined
    if (res.errorCode === 'no_workspace') {
      return '请先打开一个工作区，再打开预测面板'
    }
    orca.log(
      `suggest.open failed (${pluginKey}): ${sanitizeLine(res.errorCode || res.message || 'unknown', 120)}`
    )
    return '未能打开预测面板，可在右侧栏点击灯泡图标打开'
  })

  orca.commands.register('suggest.apply', async () => {
    if (!focusedWorkspaceId) return '当前无聚焦工作区'
    const key = focusedWorkspaceId
    const ws = getWs(key)
    if (ws.quasiCompacting) return HANDOFF_BUSY
    const entry = ws.cache
    if (!entry?.suggestions.length) return '暂无预测建议'
    const text = entry.suggestions[entry.index % entry.suggestions.length]
    const live = await resolveWriteTarget(orca, key, entry.target.orcaSessionId ?? '', entry.threadId)
    if (!live || ws.cache !== entry) return TARGET_CHANGED
    const msg = await dispatchText(orca, key, live.target, text)
    return `${msg}: ${text}`
  })

  orca.commands.register('suggest.next', async () => {
    if (!focusedWorkspaceId) return undefined
    const entry = getWs(focusedWorkspaceId).cache
    if (!entry || entry.suggestions.length <= 1) return undefined
    entry.index = (entry.index + 1) % entry.suggestions.length
    broadcastState(orca)
    return undefined
  })

  orca.commands.register('suggest.copy', async () => {
    if (!focusedWorkspaceId) return '暂无预测建议'
    const entry = getWs(focusedWorkspaceId).cache
    if (!entry || entry.suggestions.length === 0) return '暂无预测建议'
    const text = entry.suggestions[entry.index % entry.suggestions.length]
    await copyToClipboard(text)
    return `已复制，可 ${MOD_KEY}+V 粘贴修改`
  })

  orca.commands.register('suggest.refresh', async () => {
    const ok = await refreshActiveWorkspace(orca, true)
    return ok ? '已刷新预测' : '未能生成预测'
  })

  orca.log('local-suggest activated')
}

export function deactivate(): void {
  activeTabWatcher?.dispose()
  activeTabWatcher = null
  for (const [key, ws] of workspaces) {
    ws.refreshSeq++
    cancelWorkspaceWork(key)
  }
  workspaces.clear()
  cacheBySession.clear()
  pendingBtwBySession.clear()
  emptyDedupeByTarget.clear()
  terminalIdByPane.clear()
  dshModelBySession.clear()
  dshOptionsCache.clear()
  invalidateAgentListCache()
  lastStatusBarKey = ''
  cachedSelfPluginKey = null
}
