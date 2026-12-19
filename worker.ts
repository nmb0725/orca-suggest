import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { JsonValue, OrcaWorkerApi, PluginEvents } from 'orca/worker'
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
  extractHandoffSummary,
  isOrcaBotDir
} from './dsh-context'
import { resolveActiveSessionIdForWorktree, watchActiveTabChanges } from './orca-active-tab'
import {
  type ContextAction,
  type ConversationContextUsage,
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  DEFAULT_QUICK_PROMPTS,
  type ModelSettingsInfo,
  type PanelSnapshot,
  type PredictionErrorKind,
  type PredictionStats,
  type TestConnectionResult,
  type WorkspaceGitStatus,
  type WorkspaceSessionItem,
  type WorkspaceStatus,
  classifyPredictionError,
  computeStatusBarView,
  createEmptySnapshot,
  formatNetworkError,
  normalizeHttpBaseUrl,
  parseSuggestionsFromContent,
  sanitizeLine,
  toNonNegInt
} from './shared'

const execFileAsync = promisify(execFile)

const DEBOUNCE_MS = 350
const RETRY_EMPTY_CTX_MS = 1200
const REQUEST_TIMEOUT_MS = 8000
const READ_ENTRY_LIMIT = 40
const MAX_CONTEXT_MESSAGES = 4
const MAX_PINNED_ITEMS = 8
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

type ActiveTargetResolution =
  | { state: 'ready'; target: Target }
  | { state: 'working' }
  | { state: 'none' }

type CachedEntry = {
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
  quickPrompts: string[]
}

type WorkspaceState = {
  status: WorkspaceStatus
  errorKind: PredictionErrorKind
  notice: string
  cache: CachedEntry | null
  gitStatus: WorkspaceGitStatus | null
  localDir: string | null
  contextUsage: ConversationContextUsage | null
  activeAgent: string | null
  sessions: WorkspaceSessionItem[]
  activeSessionId: string | null
  dbActiveSessionId: string | null
  manualOverride: { orcaSessionId: string; dbActiveAtSet: string | null } | null
  knownWorktreeId: string | null
  lastDshModel: DshModelRef | null
  quasiCompacting: boolean
  handoffDraft: { id: number; text: string } | null
  pinned: string[]
  pendingTimer: ReturnType<typeof setTimeout> | null
  postActionTimer: ReturnType<typeof setTimeout> | null
  inFlight: AbortController | null
}

let focusedWorkspaceId: string | null = null
let handoffDraftSeq = 0
let activeTabWatcher: { dispose(): void } | null = null
let tabWatchInFlight = false

const config: PluginConfig = {
  baseUrl: DEFAULT_BASE_URL,
  model: DEFAULT_MODEL,
  apiKey: resolveApiKey(''),
  configuredApiKey: '',
  quickPrompts: [...DEFAULT_QUICK_PROMPTS]
}

const workspaces = new Map<string, WorkspaceState>()
const cacheBySession = new Map<string, CachedEntry>()
const emptyDedupeByTarget = new Map<string, string>()
const dshModelBySession = new Map<string, DshModelRef>()

function targetCacheKey(target: Target): string {
  return target.orcaSessionId ?? target.terminalId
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
      localDir: null,
      contextUsage: null,
      activeAgent: null,
      sessions: [],
      activeSessionId: null,
      dbActiveSessionId: null,
      manualOverride: null,
      knownWorktreeId: null,
      lastDshModel: null,
      quasiCompacting: false,
      handoffDraft: null,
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

async function ensureFocusedWorkspace(orca: OrcaWorkerApi): Promise<string | null> {
  if (focusedWorkspaceId) return focusedWorkspaceId
  const ctx = await orca.host.call('workspace.readContext').catch(() => null)
  focusedWorkspaceId = ctx?.workspaceId ?? null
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

function applySettings(raw: Record<string, JsonValue> | null | undefined): void {
  const baseUrl =
    typeof raw?.baseUrl === 'string' && raw.baseUrl.trim()
      ? raw.baseUrl.trim().replace(/\/+$/, '')
      : DEFAULT_BASE_URL
  const model =
    typeof raw?.model === 'string' && raw.model.trim() ? raw.model.trim() : DEFAULT_MODEL
  const configuredKey = typeof raw?.apiKey === 'string' ? raw.apiKey.trim() : ''
  if (config.baseUrl !== baseUrl || config.model !== model) {
    emptyDedupeByTarget.clear()
  }
  config.baseUrl = baseUrl
  config.model = model
  config.configuredApiKey = configuredKey
  config.apiKey = resolveApiKey(configuredKey)
  config.quickPrompts = parseQuickPrompts(raw?.quickPrompts)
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
const agentListInFlight = new Map<string, Promise<AgentListItem[]>>()
const agentListGen = new Map<string, number>()

function invalidateAgentListCache(workspaceKey?: string | null): void {
  if (!workspaceKey) {
    agentListCache.clear()
    agentListInFlight.clear()
    agentListGen.clear()
    return
  }
  const selector = workspaceKey.trim()
  if (!selector) return
  agentListGen.set(selector, (agentListGen.get(selector) ?? 0) + 1)
  agentListCache.delete(selector)
}

async function listWorkspaceAgents(
  workspaceKey?: string | null,
  timeoutMs = 5000,
  options?: { force?: boolean }
): Promise<AgentListItem[]> {
  const selector = workspaceKey?.trim()
  if (!selector) return []

  if (options?.force) {
    invalidateAgentListCache(selector)
  } else {
    const hit = agentListCache.get(selector)
    if (hit && Date.now() - hit.fetchedAt <= AGENT_LIST_CACHE_TTL_MS) {
      return hit.agents
    }
    const pending = agentListInFlight.get(selector)
    if (pending) return pending
  }

  const startedGen = agentListGen.get(selector) ?? 0
  const req = execOrcaJson<{ result?: { agents?: AgentListItem[] } }>(
    ['agent', 'list', '--worktree', selector],
    timeoutMs
  )
    .then((resp) => {
      const agents = resp.result?.agents ?? []
      if ((agentListGen.get(selector) ?? 0) === startedGen) {
        if (agentListCache.has(selector)) {
          agentListCache.delete(selector)
        } else if (agentListCache.size >= MAX_AGENT_LIST_CACHE_ENTRIES) {
          const oldest = agentListCache.keys().next().value
          if (oldest !== undefined) agentListCache.delete(oldest)
        }
        agentListCache.set(selector, { fetchedAt: Date.now(), agents })
      }
      return agents
    })
    .catch(() => [])
    .finally(() => {
      if (agentListInFlight.get(selector) === req) {
        agentListInFlight.delete(selector)
      }
    })

  agentListInFlight.set(selector, req)
  return req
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
  ws.cache = cached
  ws.status = liveState === 'working' ? 'working' : cached ? 'ready' : 'idle'
  ws.errorKind = null
}

function clearPostActionTimer(ws: WorkspaceState): void {
  if (ws.postActionTimer) {
    clearTimeout(ws.postActionTimer)
    ws.postActionTimer = null
  }
}

function cancelWorkspaceWork(key: string): void {
  const ws = workspaces.get(key)
  if (!ws) return
  clearPostActionTimer(ws)
  if (ws.pendingTimer) {
    clearTimeout(ws.pendingTimer)
    ws.pendingTimer = null
  }
  if (ws.inFlight) {
    ws.inFlight.abort()
    ws.inFlight = null
  }
}

async function pickActiveAgent(
  workspaceKey: string,
  agents: AgentListItem[],
  forceDbRead = false
): Promise<{ picked: AgentListItem | undefined; dbActiveSessionId: string | null }> {
  const ws = getWs(workspaceKey)
  const worktreeId =
    agents.find((a) => typeof a.worktreeId === 'string' && a.worktreeId.trim())?.worktreeId ??
    ws.knownWorktreeId
  if (worktreeId) ws.knownWorktreeId = worktreeId

  const dbActiveSessionId = await resolveActiveSessionIdForWorktree(
    [worktreeId, workspaceKey],
    forceDbRead
  )
  ws.dbActiveSessionId = dbActiveSessionId

  let picked: AgentListItem | undefined
  if (ws.manualOverride) {
    if (dbActiveSessionId && dbActiveSessionId !== ws.manualOverride.dbActiveAtSet) {
      ws.manualOverride = null
    } else {
      const manualMatch = agents.find((a) => a.orcaSessionId === ws.manualOverride?.orcaSessionId)
      if (manualMatch) picked = manualMatch
      else ws.manualOverride = null
    }
  }

  if (!picked && dbActiveSessionId) {
    picked = agents.find((a) => a.orcaSessionId === dbActiveSessionId)
  }

  const ordered = [...agents].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  if (!picked) picked = ordered[0]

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
  ws.activeSessionId = picked?.orcaSessionId ?? null
  return { picked, dbActiveSessionId }
}

function snapshotFor(key: string | null): PanelSnapshot {
  if (!key) {
    return {
      ...createEmptySnapshot(config.model, config.quickPrompts),
      modKey: MOD_KEY,
      baseUrl: config.baseUrl,
      errorKind: null
    }
  }
  const ws = workspaces.get(key)
  if (!ws) {
    return {
      ...createEmptySnapshot(config.model, config.quickPrompts),
      workspaceKey: key,
      modKey: MOD_KEY,
      baseUrl: config.baseUrl,
      errorKind: null
    }
  }
  const status = ws.status ?? (ws.cache?.suggestions.length ? 'ready' : 'idle')
  return {
    status,
    targetKind: ws.cache?.target.kind ?? null,
    model: config.model,
    suggestions: ws.cache?.suggestions ?? [],
    selectedIndex: ws.cache ? ws.cache.index % Math.max(1, ws.cache.suggestions.length) : 0,
    notice: ws.notice,
    stats: ws.cache?.stats ?? null,
    quickPrompts: [...config.quickPrompts],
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
  options?: {
    forceContext?: boolean
    targetKey?: string
    preloadedAgents?: AgentListItem[]
    preloadedPicked?: AgentListItem
    pickedApplied?: boolean
  }
): Promise<{ agents: AgentListItem[]; picked: AgentListItem | undefined }> {
  const ctx = await orca.host.call('workspace.readContext').catch(() => null)
  if (!options?.targetKey && ctx?.workspaceId) {
    focusedWorkspaceId = ctx.workspaceId
  }
  const targetKey = options?.targetKey ?? focusedWorkspaceId
  if (!targetKey) return { agents: [], picked: undefined }

  const ws = getWs(targetKey)
  const prevSessionId = ws.activeSessionId
  const forceContext = Boolean(options?.forceContext)
  const agents =
    options?.preloadedAgents ?? (await listWorkspaceAgents(targetKey, 4000, { force: forceContext }))

  const picked = options?.pickedApplied
    ? options.preloadedPicked
    : (await pickActiveAgent(targetKey, agents, forceContext)).picked

  const nextSessionId = picked?.orcaSessionId ?? null
  if (prevSessionId && nextSessionId && nextSessionId !== prevSessionId) {
    cancelWorkspaceWork(targetKey)
    syncWorkspaceCacheToSession(targetKey, nextSessionId, picked?.state)
  }

  let detectedAgent = picked?.agent ?? null
  if (!detectedAgent) {
    const hostAgents = await orca.host
      .call('agents.list', { workspaceId: targetKey })
      .catch(() => ({ agents: [] }))
    detectedAgent =
      hostAgents.agents.find((a) => typeof a.agent === 'string' && a.agent.trim())?.agent ?? null
  }
  ws.activeAgent = detectedAgent

  const focusedCtx = targetKey === ctx?.workspaceId ? ctx : null
  const resolvedLocation = await resolveWorkspaceLocation(orca, targetKey, {
    picked,
    agents,
    cachedDir: ws.localDir,
    fallbackName: focusedCtx?.displayName?.trim() || '',
    fallbackBranch: focusedCtx?.branch?.trim() || ''
  })

  const [gitRes, ctxRes] = await Promise.all([
    readWorkspaceGitStatus(orca, targetKey, focusedCtx, {
      agents,
      picked,
      cachedDir: ws.localDir,
      resolvedLocation
    }),
    readConversationContextUsage(orca, targetKey, {
      picked,
      detectedAgent,
      localDir: resolvedLocation.remote ? null : resolvedLocation.dirPath,
      resolvedLocation,
      force: forceContext,
      logError: (msg) => orca.log(msg)
    })
  ])

  if (!gitRes.remote && gitRes.dirPath) ws.localDir = gitRes.dirPath
  else if (gitRes.remote) ws.localDir = null

  ws.gitStatus = gitRes.status
  ws.contextUsage = ctxRes.usage
  if (ctxRes.dshModel) {
    ws.lastDshModel = ctxRes.dshModel
    if (picked?.orcaSessionId) dshModelBySession.set(picked.orcaSessionId, ctxRes.dshModel)
  }

  if (targetKey === focusedWorkspaceId) broadcastState(orca)
  return { agents, picked }
}

async function resolveAgentListTarget(
  orca: OrcaWorkerApi,
  item: AgentListItem
): Promise<Target | null> {
  if (!item.orcaSessionId) return null
  if (item.kind === 'chat') {
    return { kind: 'chat', orcaSessionId: item.orcaSessionId }
  }
  const hostAgents = await orca.host.call('agents.list').catch(() => ({ agents: [] }))
  const term = hostAgents.agents.find(
    (a) => a.terminalId && (a.sessionId === item.orcaSessionId || a.state !== 'working')
  )
  return term?.terminalId
    ? { kind: 'terminal', terminalId: term.terminalId, orcaSessionId: item.orcaSessionId }
    : null
}

async function resolveTarget(
  orca: OrcaWorkerApi,
  workspaceKey: string | null | undefined,
  options: { skipWorking: boolean; agents?: AgentListItem[]; picked?: AgentListItem }
): Promise<ActiveTargetResolution> {
  const agents = options.agents ?? (await listWorkspaceAgents(workspaceKey))
  const validAgents = agents.filter((a) => a.orcaSessionId)

  if (workspaceKey && validAgents.length > 0) {
    const picked =
      options.picked?.orcaSessionId
        ? options.picked
        : (await pickActiveAgent(workspaceKey, validAgents, false)).picked
    if (picked) {
      if (options.skipWorking && picked.state === 'working') return { state: 'working' }
      const pickedTarget = await resolveAgentListTarget(orca, picked)
      if (pickedTarget) return { state: 'ready', target: pickedTarget }
    }
  }

  const sorted = [...validAgents].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  if (options.skipWorking && sorted[0]?.state === 'working') return { state: 'working' }

  for (const item of sorted) {
    if (options.skipWorking && item.state === 'working') continue
    const target = await resolveAgentListTarget(orca, item)
    if (target) return { state: 'ready', target }
  }

  try {
    const hostAgents = await orca.host.call(
      'agents.list',
      workspaceKey ? { workspaceId: workspaceKey } : undefined
    )
    const term = hostAgents.agents.find(
      (a) => a.terminalId && (!options.skipWorking || a.state !== 'working')
    )
    if (term?.terminalId) {
      return {
        state: 'ready',
        target: {
          kind: 'terminal',
          terminalId: term.terminalId,
          ...(term.sessionId ? { orcaSessionId: term.sessionId } : {})
        }
      }
    }
    if (
      options.skipWorking &&
      hostAgents.agents.some((a) => a.terminalId && a.state === 'working')
    ) {
      return { state: 'working' }
    }
  } catch {
    // ignore
  }

  return { state: 'none' }
}

async function resolveTargetFromEvent(
  payload: PluginEvents['agent.status.changed']
): Promise<Target | null> {
  const chatMatch = payload.paneKey.match(CHAT_SESSION_RE)
  if (chatMatch?.[1]) return { kind: 'chat', orcaSessionId: chatMatch[1] }
  if (!payload.terminalId) return null

  const agents = await listWorkspaceAgents(
    payload.workspaceId ?? payload.workspaceListId ?? focusedWorkspaceId
  )
  const matched = agents.find((a) => a.paneKey === payload.paneKey && a.orcaSessionId)
  return {
    kind: 'terminal',
    terminalId: payload.terminalId,
    ...(matched?.orcaSessionId ? { orcaSessionId: matched.orcaSessionId } : {})
  }
}

async function readConversationContext(
  orca: OrcaWorkerApi,
  target: Target
): Promise<{
  promptText: string
  dedupeKey: string
  contextMessages: number | null
} | null> {
  if (target.orcaSessionId) {
    const resp = await execOrcaJson<{ result?: { entries?: AgentReadEntry[] } }>([
      'agent',
      'read',
      `orca_session_id:${target.orcaSessionId}`,
      '--limit',
      String(READ_ENTRY_LIMIT)
    ])
    const messages = (resp.result?.entries ?? []).filter(
      (e): e is { kind: string; role: string; text: string } =>
        e.kind === 'message' && typeof e.text === 'string' && e.text.trim().length > 0
    )
    if (messages.length === 0) return null
    const latest = messages[messages.length - 1]
    if (latest.role !== 'assistant') return null

    const recent = messages.slice(-MAX_CONTEXT_MESSAGES)
    const promptText = recent
      .map((m, idx) => {
        const label = m.role === 'user' ? '[用户]' : '[助手]'
        const trimmed = m.text.trim()
        const body =
          idx === recent.length - 1 ? trimMiddle(trimmed, 650, 950) : trimMiddle(trimmed, 160, 190)
        return `${label} ${body}`
      })
      .join('\n\n')

    return {
      promptText,
      dedupeKey: `${target.orcaSessionId}:${messages.length}:${latest.text.slice(-120)}`,
      contextMessages: recent.length
    }
  }

  if (target.kind === 'terminal') {
    const { lines } = await orca.host.call('terminal.read', {
      terminalId: target.terminalId,
      maxLines: 80
    })
    const plain = lines.join('\n').replace(ANSI_RE, '').trim()
    if (!plain) return null
    const tail = plain.slice(-1600)
    return {
      promptText: `[终端输出]\n${tail}`,
      dedupeKey: `${target.terminalId}:${tail.slice(-120)}`,
      contextMessages: null
    }
  }

  return null
}

async function fetchSuggestions(
  conversationText: string,
  signal: AbortSignal
): Promise<{
  suggestions: string[]
  promptTokens: number | null
  completionTokens: number | null
  totalTokens: number | null
  durationMs: number
}> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`

  const startedAt = Date.now()
  const resp = await fetch(`${config.baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    body: JSON.stringify({
      model: config.model,
      temperature: 0.25,
      max_tokens: 300,
      chat_template_kwargs: { enable_thinking: false },
      messages: [
        {
          role: 'system',
          content:
            '你是用户本人，请根据近期对话预测用户最可能发的下3条简短中文回复。要求：每条6-35字，贴合口语指令；3条分别覆盖「顺势推进/确认」「追问或检查边界」「验证/换方向」，若助手给出选项则直接生成对应选择指令。严格只输出JSON：{"suggestions":["...","...","..."]}，不要任何解释文字。'
        },
        {
          role: 'user',
          content: `${conversationText}\n\n请基于以上对话，直接输出 JSON：{"suggestions":["...","...","..."]}`
        }
      ]
    })
  })

  if (!resp.ok) throw new Error(`LLM HTTP ${resp.status}`)

  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>
    usage?: {
      prompt_tokens?: unknown
      completion_tokens?: unknown
      total_tokens?: unknown
      input_tokens?: unknown
      output_tokens?: unknown
    }
  }
  const content = data.choices?.[0]?.message?.content ?? ''
  const promptTokens =
    toNonNegInt(data.usage?.prompt_tokens) ?? toNonNegInt(data.usage?.input_tokens)
  const completionTokens =
    toNonNegInt(data.usage?.completion_tokens) ?? toNonNegInt(data.usage?.output_tokens)
  const totalTokens =
    toNonNegInt(data.usage?.total_tokens) ??
    (promptTokens !== null && completionTokens !== null ? promptTokens + completionTokens : null)

  return {
    suggestions: parseSuggestionsFromContent(content),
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
  if (ws.inFlight) ws.inFlight.abort()
  const ctrl = new AbortController()
  ws.inFlight = ctrl

  try {
    let ctx: Awaited<ReturnType<typeof readConversationContext>> = null
    try {
      ctx = await readConversationContext(orca, target)
      if (!ctx && allowRetry && !ctrl.signal.aborted) {
        await delay(RETRY_EMPTY_CTX_MS, undefined, { signal: ctrl.signal }).catch(() => {})
        if (!ctrl.signal.aborted) {
          ctx = await readConversationContext(orca, target)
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
        if (!ws.cache?.suggestions.length) {
          ws.status = 'idle'
          ws.errorKind = null
          if (key === focusedWorkspaceId) broadcastState(orca, '')
        }
        if (key === focusedWorkspaceId && (!ws.gitStatus || !ws.contextUsage)) {
          void refreshWorkspaceStatus(orca, { targetKey: key })
        }
      }
      return false
    }

    if (target.orcaSessionId && ws.activeSessionId && ws.activeSessionId !== target.orcaSessionId) {
      return false
    }
    const tKey = targetCacheKey(target)
    if (!bypassDedupe && ws.cache?.dedupeKey === ctx.dedupeKey) {
      ws.status = 'ready'
      ws.errorKind = null
      if (key === focusedWorkspaceId) broadcastState(orca, '')
      return false
    }
    if (!bypassDedupe && emptyDedupeByTarget.get(tKey) === ctx.dedupeKey) {
      ws.status = ws.cache?.suggestions.length ? 'ready' : 'idle'
      ws.errorKind = null
      if (key === focusedWorkspaceId) broadcastState(orca, '')
      return false
    }

    ws.status = 'loading'
    ws.errorKind = null
    ws.notice = ''
    if (key === focusedWorkspaceId) broadcastState(orca)

    const { suggestions, promptTokens, completionTokens, totalTokens, durationMs } =
      await fetchSuggestions(ctx.promptText, ctrl.signal)
    if (ctrl.signal.aborted) return false

    if (suggestions.length === 0) {
      orca.log('predict empty (silent)')
      emptyDedupeByTarget.set(tKey, ctx.dedupeKey)
      if (ws.cache && ws.cache.dedupeKey !== ctx.dedupeKey) {
        if (target.orcaSessionId && cacheBySession.get(target.orcaSessionId) === ws.cache) {
          cacheBySession.delete(target.orcaSessionId)
        }
        ws.cache = null
      }
      ws.status = ws.cache?.suggestions.length ? 'ready' : 'idle'
      ws.errorKind = null
      ws.notice = ''
      if (key === focusedWorkspaceId) broadcastState(orca)
      return false
    }
    emptyDedupeByTarget.delete(tKey)

    const cacheEntry: CachedEntry = {
      target,
      suggestions,
      index: 0,
      dedupeKey: ctx.dedupeKey,
      stats: {
        promptTokens,
        completionTokens,
        totalTokens,
        contextMessages: ctx.contextMessages,
        contextChars: ctx.promptText.length,
        durationMs
      }
    }
    if (target.orcaSessionId) {
      cacheBySession.set(target.orcaSessionId, cacheEntry)
    }
    if (target.orcaSessionId && ws.activeSessionId && ws.activeSessionId !== target.orcaSessionId) {
      return false
    }

    ws.cache = cacheEntry
    ws.status = 'ready'
    ws.errorKind = null
    ws.notice = ''
    if (key === focusedWorkspaceId) {
      broadcastState(orca)
      void refreshWorkspaceStatus(orca, { targetKey: key })
    }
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
    if (ws.inFlight === ctrl) ws.inFlight = null
  }
}

async function refreshActiveWorkspace(
  orca: OrcaWorkerApi,
  bypassDedupe: boolean,
  preloaded?: { key: string; agents: AgentListItem[]; picked?: AgentListItem }
): Promise<boolean> {
  const key = preloaded?.key ?? (await ensureFocusedWorkspace(orca))
  if (!key) return false

  const ws = getWs(key)
  const res = await resolveTarget(orca, key, {
    skipWorking: true,
    agents: preloaded?.agents,
    picked: preloaded?.picked
  })
  if (res.state === 'working') {
    ws.status = 'working'
    ws.errorKind = null
    ws.notice = ''
    if (key === focusedWorkspaceId) broadcastState(orca)
    return false
  }
  if (res.state === 'none') {
    ws.status = 'idle'
    ws.errorKind = null
    ws.notice = bypassDedupe ? '当前工作区暂无已完成的会话' : ''
    if (key === focusedWorkspaceId) broadcastState(orca)
    return false
  }
  return runPrediction(orca, key, res.target, bypassDedupe, false)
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
  if (target.kind === 'chat') {
    await execOrcaJson(['agent', 'send', `orca_session_id:${target.orcaSessionId}`, text])
    ws.cache = null
    cacheBySession.delete(target.orcaSessionId)
    ws.status = 'working'
    ws.errorKind = null
    ws.notice = ''
    if (key === focusedWorkspaceId) broadcastState(orca)
    return '已发送'
  }

  await orca.host.call('terminal.sendText', {
    terminalId: target.terminalId,
    text,
    enter: false
  })
  ws.cache = null
  if (target.orcaSessionId) cacheBySession.delete(target.orcaSessionId)
  ws.status = 'idle'
  ws.errorKind = null
  ws.notice = ''
  if (key === focusedWorkspaceId) broadcastState(orca)
  return '已填入终端草稿'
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
    if (!key || tabWatchInFlight || getWs(key).quasiCompacting) return
    tabWatchInFlight = true
    try {
      const ws = getWs(key)
      const dbActive = await resolveActiveSessionIdForWorktree([ws.knownWorktreeId, key], true)
      if (!dbActive || dbActive === ws.dbActiveSessionId) return

      ws.manualOverride = null
      ws.dbActiveSessionId = dbActive

      const agents = await listWorkspaceAgents(key, 3000, { force: true })
      const { picked } = await pickActiveAgent(key, agents, false)
      cancelWorkspaceWork(key)
      syncWorkspaceCacheToSession(key, picked?.orcaSessionId ?? null, picked?.state)
      ws.notice = ''

      await refreshWorkspaceStatus(orca, {
        targetKey: key,
        forceContext: false,
        preloadedAgents: agents,
        preloadedPicked: picked,
        pickedApplied: true
      })

      if (!ws.cache?.suggestions.length && picked?.state !== 'working') {
        void refreshActiveWorkspace(orca, false, { key, agents, picked })
      }
    } catch {
      // ignore transient SQLite read failures during tab switch
    } finally {
      tabWatchInFlight = false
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
      applySettings(await orca.settings.get())
      broadcastState(orca)
    } catch {
      // ignore
    }
  })

  orca.events.on('workspace.changed', (payload) => {
    const nextKey = payload.context?.workspaceId ?? null
    focusedWorkspaceId = nextKey
    broadcastState(orca)
    if (!nextKey) return

    const ws = getWs(nextKey)
    void refreshWorkspaceStatus(orca, { targetKey: nextKey })
    if (!ws.cache?.suggestions.length && ws.status !== 'loading' && !ws.pendingTimer && !ws.inFlight) {
      ws.pendingTimer = setTimeout(() => {
        ws.pendingTimer = null
        if (focusedWorkspaceId === nextKey) void refreshActiveWorkspace(orca, false)
      }, 250)
    }
  })

  orca.events.on('agent.status.changed', async (payload) => {
    await ensureFocusedWorkspace(orca)

    const matchesFocus =
      !focusedWorkspaceId ||
      (!payload.workspaceId && !payload.workspaceListId) ||
      payload.workspaceId === focusedWorkspaceId ||
      payload.workspaceListId === focusedWorkspaceId

    const eventKey = payload.workspaceId ?? payload.workspaceListId ?? focusedWorkspaceId ?? 'default'
    const eventSessionId = payload.paneKey.match(CHAT_SESSION_RE)?.[1] ?? null
    invalidateAgentListCache(eventKey)
    if (focusedWorkspaceId && focusedWorkspaceId !== eventKey) {
      invalidateAgentListCache(focusedWorkspaceId)
    }

    if (!matchesFocus) {
      const evWs = getWs(eventKey)
      if (evWs.quasiCompacting) return
      if (payload.state === 'working') {
        cancelWorkspaceWork(eventKey)
        evWs.cache = null
        if (eventSessionId) cacheBySession.delete(eventSessionId)
        evWs.status = 'working'
        evWs.errorKind = null
        evWs.notice = ''
      } else if (
        (payload.state === 'done' || payload.state === 'waiting' || payload.state === 'blocked') &&
        evWs.status === 'working'
      ) {
        evWs.status = 'idle'
        evWs.errorKind = null
      }
      return
    }

    const key = focusedWorkspaceId ?? eventKey
    const ws = getWs(key)
    if (ws.quasiCompacting) return

    if (eventSessionId && ws.activeSessionId && eventSessionId !== ws.activeSessionId) {
      const dbActive = await resolveActiveSessionIdForWorktree([ws.knownWorktreeId, key], false)
      if (dbActive && dbActive !== eventSessionId) {
        if (payload.state === 'working') cacheBySession.delete(eventSessionId)
        return
      }
      if (dbActive === eventSessionId) ws.activeSessionId = eventSessionId
    }

    if (payload.state === 'working') {
      cancelWorkspaceWork(key)
      ws.cache = null
      if (eventSessionId) cacheBySession.delete(eventSessionId)
      ws.status = 'working'
      ws.errorKind = null
      ws.notice = ''
      if (key === focusedWorkspaceId) broadcastState(orca)
      return
    }

    if (payload.state === 'done' || payload.state === 'waiting' || payload.state === 'blocked') {
      cancelWorkspaceWork(key)
      ws.pendingTimer = setTimeout(() => {
        ws.pendingTimer = null
        void (async () => {
          const target = await resolveTargetFromEvent(payload)
          if (!target) {
            await refreshActiveWorkspace(orca, false)
            return
          }
          await runPrediction(orca, key, target, false, true)
        })()
      }, DEBOUNCE_MS)
    }
  })

  orca.panels.handle('suggest.get', async () => {
    const key = await ensureFocusedWorkspace(orca)
    const snap = snapshotFor(key)
    if (key) {
      const ws = getWs(key)
      if (!ws.gitStatus || !ws.contextUsage) {
        void refreshWorkspaceStatus(orca, { targetKey: key })
      }
      if (snap.suggestions.length === 0 && snap.status !== 'loading' && !ws.inFlight) {
        void refreshActiveWorkspace(orca, false)
      }
    }
    return snap
  })

  orca.panels.handle('suggest.refresh', async () => {
    const refreshed = await refreshWorkspaceStatus(orca, { forceContext: true })
    const key = focusedWorkspaceId
    await refreshActiveWorkspace(
      orca,
      true,
      key ? { key, agents: refreshed.agents, picked: refreshed.picked } : undefined
    )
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

    const agents = await listWorkspaceAgents(wsKey, 3000)
    const targetAgent = agents.find((a) => a.orcaSessionId === orcaSessionId)
    if (!targetAgent) return { ok: false, message: '未找到该会话' }

    let dbActiveAtSet = ws.dbActiveSessionId
    if (dbActiveAtSet === null) {
      const wtId = targetAgent.worktreeId ?? ws.knownWorktreeId
      dbActiveAtSet = await resolveActiveSessionIdForWorktree([wtId, wsKey], false)
    }
    ws.manualOverride = { orcaSessionId, dbActiveAtSet }
    cancelWorkspaceWork(wsKey)
    syncWorkspaceCacheToSession(wsKey, orcaSessionId, targetAgent.state)
    ws.notice = ''

    await refreshWorkspaceStatus(orca, {
      targetKey: wsKey,
      forceContext: true,
      preloadedAgents: agents
    })

    if (!ws.cache?.suggestions.length && targetAgent.state !== 'working') {
      void refreshActiveWorkspace(orca, false, { key: wsKey, agents, picked: targetAgent })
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
    const key = await ensureFocusedWorkspace(orca)
    if (!key) return { ok: false, message: '当前无聚焦工作区' }

    const ws = getWs(key)
    const cachedTarget =
      ws.cache &&
      (!ws.activeSessionId ||
        !ws.cache.target.orcaSessionId ||
        ws.cache.target.orcaSessionId === ws.activeSessionId)
        ? ws.cache.target
        : null
    let target = cachedTarget
    if (!target) {
      const res = await resolveTarget(orca, key, { skipWorking: false })
      if (res.state === 'ready') target = res.target
    }
    if (!target) return { ok: false, message: '未找到可发送的会话或终端' }

    const message = await dispatchText(orca, key, target, rawText)
    if (readBoolField(input, 'unpin')) {
      const nextPins = ws.pinned.filter((item) => item !== rawText)
      if (nextPins.length !== ws.pinned.length) {
        ws.pinned = nextPins
        broadcastState(orca)
      }
    }
    return { ok: true, message }
  })

  orca.panels.handle('suggest.contextAction', async (input) => {
    const requestedCommand = readStringField(input, 'command')
    if (requestedCommand !== '/compact' && requestedCommand !== 'dsh-quasi-compact') {
      return { ok: false, message: '不支持的操作指令' }
    }

    const actionWorkspaceId = await ensureFocusedWorkspace(orca)
    if (!actionWorkspaceId) return { ok: false, message: '当前无聚焦工作区' }
    const ws = getWs(actionWorkspaceId)
    if (ws.quasiCompacting) return { ok: false, message: '正在执行准压缩，请稍候' }

    const liveAgents = await listWorkspaceAgents(actionWorkspaceId, 4000, { force: true })
    const { picked: livePicked } = await pickActiveAgent(actionWorkspaceId, liveAgents, true)
    let liveState = livePicked?.state
    let liveAgent = livePicked?.agent ?? null

    if (!livePicked) {
      const hostAgents = await orca.host
        .call('agents.list', { workspaceId: actionWorkspaceId })
        .catch(() => ({ agents: [] }))
      const fallback =
        hostAgents.agents.find((a) => a.state === 'working' || Boolean(a.agent)) ??
        hostAgents.agents[0]
      liveState = fallback?.state
      liveAgent = fallback?.agent ?? null
    }

    ws.activeAgent = liveAgent
    if (liveState === 'working') {
      return { ok: false, message: 'AI 正在回复，请稍后再试' }
    }

    const expected = resolveContextAction(liveAgent)
    if (!expected || expected.command !== requestedCommand) {
      broadcastState(orca)
      return {
        ok: false,
        message: expected
          ? `当前会话（${expected.agent}）仅支持 ${expected.command}`
          : '当前会话暂不支持该操作'
      }
    }

    let target = livePicked ? await resolveAgentListTarget(orca, livePicked) : null
    if (!target) {
      const res = await resolveTarget(orca, actionWorkspaceId, {
        skipWorking: false,
        agents: liveAgents,
        picked: livePicked
      })
      if (res.state === 'ready') target = res.target
    }
    if (!target) return { ok: false, message: '未找到可发送的会话或终端' }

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
          const freshAgents = await listWorkspaceAgents(actionWorkspaceId, 3000, { force: true })
          const freshPicked = freshAgents.find((a) => a.orcaSessionId === targetSessionId)
          if (freshPicked && freshPicked.state !== 'working') {
            ws.status = 'idle'
            ws.errorKind = null
            if (actionWorkspaceId === focusedWorkspaceId) {
              await refreshWorkspaceStatus(orca, {
                targetKey: actionWorkspaceId,
                forceContext: true,
                preloadedAgents: freshAgents,
                preloadedPicked: freshPicked
              })
            }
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
      hasFallbackApiKey: Boolean(!config.configuredApiKey && config.apiKey)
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
    const shouldRetry = !(
      input &&
      typeof input === 'object' &&
      (input as Record<string, unknown>).retry === false
    )

    try {
      await orca.settings.set('baseUrl', norm.url)
      await orca.settings.set('model', model)
      await orca.settings.set('apiKey', apiKey)
    } catch (err) {
      return {
        ok: false,
        message: `保存失败: ${sanitizeLine(err instanceof Error ? err.message : String(err), 60)}`
      }
    }

    const latest = await orca.settings.get().catch(() => ({}))
    applySettings({ ...latest, baseUrl: norm.url, model, apiKey })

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
      } catch (err) {
        return {
          ok: false,
          message: `保存失败: ${sanitizeLine(err instanceof Error ? err.message : String(err), 60)}`
        }
      }
      config.quickPrompts = [...DEFAULT_QUICK_PROMPTS]
      broadcastState(orca)
      return { ok: true, message: '已恢复默认常用指令', snapshot: snapshotFor(focusedWorkspaceId) }
    }

    const rawPrompts =
      input && typeof input === 'object' ? (input as Record<string, unknown>).prompts : undefined
    if (!Array.isArray(rawPrompts)) {
      return { ok: false, message: '常用指令格式不正确' }
    }

    const seen = new Set<string>()
    const cleaned: string[] = []
    for (const item of rawPrompts) {
      if (typeof item !== 'string') continue
      const normalized = sanitizeLine(item.replace(/[|\r\n｜]+/g, ' '), 80)
      if (!normalized || seen.has(normalized)) continue
      seen.add(normalized)
      cleaned.push(normalized)
      if (cleaned.length >= 12) break
    }
    if (cleaned.length === 0) {
      return { ok: false, message: '至少保留 1 条常用指令' }
    }

    try {
      await orca.settings.set('quickPrompts', cleaned.join('|'))
    } catch (err) {
      return {
        ok: false,
        message: `保存失败: ${sanitizeLine(err instanceof Error ? err.message : String(err), 60)}`
      }
    }
    config.quickPrompts = cleaned
    broadcastState(orca)
    return { ok: true, message: '常用指令已更新', snapshot: snapshotFor(focusedWorkspaceId) }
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
    const entry = getWs(focusedWorkspaceId).cache
    if (!entry || entry.suggestions.length === 0) return '暂无预测建议'
    const text = entry.suggestions[entry.index % entry.suggestions.length]
    const msg = await dispatchText(orca, focusedWorkspaceId, entry.target, text)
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
  for (const key of workspaces.keys()) {
    cancelWorkspaceWork(key)
  }
  workspaces.clear()
  cacheBySession.clear()
  emptyDedupeByTarget.clear()
  dshModelBySession.clear()
  invalidateAgentListCache()
  lastStatusBarKey = ''
  cachedSelfPluginKey = null
}
