import { execFile } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import { parseCodexRollout, readCodexHandle, resolveCodexRollout } from './codex-context'
import { listDshSessionCandidates, parseDshSessionFile, resolveOrcaBotDir } from './dsh-context'
import { resolveOrcaAppDataDir } from './orca-active-tab'
import {
  type ContextModelItem,
  type ConversationContextUsage,
  type WorkspaceGitStatus,
  createEmptyContextUsage,
  estimateInput,
  requestUsage,
  toFiniteNumber,
  toNonNegInt,
  toPosInt
} from './shared'

const execFileAsync = promisify(execFile)

const POWERTOOLS_PARSER_PATH = join(
  homedir(),
  '.gemini',
  'config',
  'plugins',
  'agy-powertools',
  'lib',
  'session-parser.mjs'
)
const ORCA_AGY_SESSIONS_DIR = join(resolveOrcaAppDataDir(), 'agy-sessions')
const PANE_APP_ID_RE = /:([0-9a-fA-F-]{32,36})$/
const MAX_PARSED_CACHE_ENTRIES = 64
const WORKSPACE_LIST_TTL_MS = 2000

export type ResolvedWorkspaceLocation = {
  dirPath: string | null
  workspaceName: string
  remote: boolean
}

type AgyParserModule = {
  parseSessionData?: (
    convId: string,
    options: { includeSessions: boolean; includeToolDetails: boolean; appDataDir: string }
  ) => Record<string, unknown> | null
}

let cachedAgyParserPromise: Promise<AgyParserModule | null> | null = null

function fetchWorkspaceListRaw(orca: OrcaWorkerApi) {
  return orca.host.call('workspace.list')
}
type WorkspaceListResult = Awaited<ReturnType<typeof fetchWorkspaceListRaw>>
let cachedWorkspaceList: { fetchedAt: number; workspaces: WorkspaceListResult['workspaces'] } | null = null
let workspaceListInFlight: Promise<WorkspaceListResult['workspaces'] | null> | null = null

async function listHostWorkspaces(
  orca: OrcaWorkerApi
): Promise<WorkspaceListResult['workspaces']> {
  if (cachedWorkspaceList && Date.now() - cachedWorkspaceList.fetchedAt <= WORKSPACE_LIST_TTL_MS) {
    return cachedWorkspaceList.workspaces
  }
  if (workspaceListInFlight) {
    return (await workspaceListInFlight) ?? []
  }
  const req = orca.host
    .call('workspace.list')
    .then((res) => {
      const list = res?.workspaces ?? []
      cachedWorkspaceList = { fetchedAt: Date.now(), workspaces: list }
      return list
    })
    .catch(() => null)
  workspaceListInFlight = req
  try {
    return (await req) ?? []
  } finally {
    if (workspaceListInFlight === req) workspaceListInFlight = null
  }
}

export type AgentListItem = {
  orcaSessionId?: string | null
  kind?: string
  agent?: string
  state?: string
  paneKey?: string
  title?: string
  updatedAt?: number
  worktreeId?: string
  repo?: string
  workspace?: string
  hostId?: string
}

export type DshModelRef = {
  provider: string
  model: string
}

type ParsedCacheEntry = {
  stamp: string
  usage: ConversationContextUsage
  dshModel?: DshModelRef
}

const parsedSessionCache = new Map<string, ParsedCacheEntry>()

function getCachedSession(key: string, stamp: string): ParsedCacheEntry | undefined {
  const hit = parsedSessionCache.get(key)
  if (!hit || hit.stamp !== stamp) return undefined
  parsedSessionCache.delete(key)
  parsedSessionCache.set(key, hit)
  return hit
}

function setCachedSession(key: string, entry: ParsedCacheEntry): void {
  if (parsedSessionCache.has(key)) {
    parsedSessionCache.delete(key)
  } else if (parsedSessionCache.size >= MAX_PARSED_CACHE_ENTRIES) {
    const oldest = parsedSessionCache.keys().next().value
    if (oldest !== undefined) parsedSessionCache.delete(oldest)
  }
  parsedSessionCache.set(key, entry)
}

function extractLocalWorktreePath(item?: AgentListItem): { path: string | null; remote: boolean } {
  if (!item?.worktreeId) return { path: null, remote: false }
  const isLocal = item.hostId === 'local' || !item.hostId
  if (!isLocal) return { path: null, remote: true }
  const sepIdx = item.worktreeId.indexOf('::')
  if (sepIdx >= 0) {
    const candidate = item.worktreeId.slice(sepIdx + 2)
    if (candidate && /^(?:\/|\\\\|[A-Za-z]:[\\/])/.test(candidate) && existsSync(candidate)) {
      return { path: candidate, remote: false }
    }
  }
  return { path: null, remote: false }
}

/**
 * Resolve local directory path, workspace display name, and remoteness for an Orca workspace.
 */
export async function resolveWorkspaceLocation(
  orca: OrcaWorkerApi,
  targetKey: string,
  options?: {
    picked?: AgentListItem
    agents?: AgentListItem[]
    cachedDir?: string | null
    fallbackName?: string
    fallbackBranch?: string
    skipWorkspaceListOnCachedDir?: boolean
  }
): Promise<ResolvedWorkspaceLocation> {
  const picked = options?.picked ?? options?.agents?.[0]
  const branch = options?.fallbackBranch?.trim() || ''
  let workspaceName = options?.fallbackName?.trim() || ''
  const cachedDir = options?.cachedDir
  const hasCachedDir = Boolean(cachedDir && existsSync(cachedDir))

  if (hasCachedDir && options?.skipWorkspaceListOnCachedDir) {
    return { dirPath: cachedDir!, workspaceName: workspaceName || '工作区', remote: false }
  }

  let dirPath: string | null = hasCachedDir ? cachedDir! : null
  let remote = false

  const workspaces = await listHostWorkspaces(orca)
  const exact = workspaces.find((w) => w.id === targetKey)

  if (exact) {
    if (exact.project?.trim()) workspaceName = exact.project.trim()
    else if (!workspaceName && exact.name?.trim()) workspaceName = exact.name.trim()
    if (exact.hostId === 'local' || exact.hostId === null) {
      if (exact.path) dirPath = existsSync(exact.path) ? exact.path : null
    } else {
      dirPath = null
      remote = true
    }
  } else {
    const refAgent = picked ?? options?.agents?.[0]
    if (refAgent) {
      if (refAgent.repo?.trim() && (!workspaceName || workspaceName === branch)) {
        workspaceName = refAgent.repo.trim()
      }
      const fromWorktree = extractLocalWorktreePath(refAgent)
      if (fromWorktree.remote) {
        remote = true
        dirPath = null
      } else if (!dirPath && fromWorktree.path) {
        dirPath = fromWorktree.path
      }
    }

    if (!dirPath && !remote) {
      const matched =
        (picked?.workspace ? workspaces.find((w) => w.name === picked.workspace) : undefined) ??
        workspaces.find((w) => w.name === workspaceName && (!branch || w.branch === branch))
      if (matched) {
        if (matched.project?.trim()) workspaceName = matched.project.trim()
        if (matched.hostId === 'local' || matched.hostId === null) {
          if (matched.path && existsSync(matched.path)) dirPath = matched.path
        } else {
          remote = true
        }
      }
    }
  }

  if (!dirPath && !remote) {
    const botCandidate =
      picked?.worktreeId?.startsWith('folder:') && picked.workspace
        ? picked.workspace
        : refAgentNameFallback(options?.agents)
    if (botCandidate) {
      const botDir = resolveOrcaBotDir(botCandidate)
      if (botDir && existsSync(botDir)) dirPath = botDir
    }
  }

  return {
    dirPath,
    workspaceName: workspaceName || '工作区',
    remote
  }
}

function refAgentNameFallback(agents?: AgentListItem[]): string | null {
  if (!agents) return null
  const folderAgent = agents.find((a) => a.worktreeId?.startsWith('folder:') && a.workspace)
  return folderAgent?.workspace ?? null
}

/**
 * Read Git status and branch telemetry for the workspace using already-fetched context/agents.
 */
export async function readWorkspaceGitStatus(
  loc: ResolvedWorkspaceLocation,
  ctx: { branch?: string; terminals?: { id: string }[] } | null
): Promise<WorkspaceGitStatus> {
  let branch = ctx?.branch?.trim() || ''
  const terminalCount = ctx?.terminals?.length ?? 0
  let isGit = false
  let dirtyTotal = 0
  let staged = 0
  let modified = 0
  let untracked = 0
  let ahead = 0
  let behind = 0
  let unavailable = loc.remote || !loc.dirPath || !existsSync(loc.dirPath)

  if (!unavailable && loc.dirPath) {
    try {
      const { stdout } = await execFileAsync(
        'git',
        ['-C', loc.dirPath, 'status', '--porcelain=v1', '--branch'],
        { timeout: 2500, maxBuffer: 512 * 1024, windowsHide: true }
      )
      isGit = true
      for (const line of stdout.split(/\r?\n/)) {
        if (!line) continue
        if (line.startsWith('## ')) {
          const aheadMatch = line.match(/ahead (\d+)/)
          const behindMatch = line.match(/behind (\d+)/)
          if (aheadMatch) ahead = Number(aheadMatch[1]) || 0
          if (behindMatch) behind = Number(behindMatch[1]) || 0
          const headSpec = line
            .slice(3)
            .replace(/^(?:No commits yet on |Initial commit on )/, '')
            .split('...')[0]
            .split(' [')[0]
            .trim()
          if (headSpec && !headSpec.startsWith('HEAD (')) branch = headSpec
          continue
        }
        dirtyTotal++
        if (line.startsWith('??')) {
          untracked++
        } else {
          if (line[0] !== ' ') staged++
          if (line[1] !== ' ') modified++
        }
      }
    } catch (err) {
      const errStderr =
        err && typeof err === 'object' && 'stderr' in err && typeof err.stderr === 'string'
          ? err.stderr
          : ''
      const errMsg = `${err instanceof Error ? err.message : String(err)} ${errStderr}`.toLowerCase()
      isGit = false
      unavailable = !errMsg.includes('not a git repository')
    }
  }

  return {
    workspaceName: loc.workspaceName,
    branch,
    isGit,
    dirtyTotal,
    staged,
    modified,
    untracked,
    ahead,
    behind,
    terminalCount,
    unavailable
  }
}

async function loadAgyParser(): Promise<AgyParserModule | null> {
  if (!existsSync(POWERTOOLS_PARSER_PATH)) return null
  if (!cachedAgyParserPromise) {
    const parserUrl = pathToFileURL(POWERTOOLS_PARSER_PATH).href
    cachedAgyParserPromise = (import(parserUrl) as Promise<AgyParserModule>).catch(() => {
      cachedAgyParserPromise = null
      return null
    })
  }
  return cachedAgyParserPromise
}

async function parseAgySessionInProcess(
  convId: string,
  appDataDir: string
): Promise<Record<string, unknown> | null> {
  const mod = await loadAgyParser()
  if (typeof mod?.parseSessionData !== 'function') return null
  return mod.parseSessionData(convId || '', {
    includeSessions: false,
    includeToolDetails: false,
    appDataDir
  })
}

function resolveAgyAppDataDir(paneKey: string): string | null {
  const paneMatch = paneKey.match(PANE_APP_ID_RE)
  const hex = paneMatch?.[1]?.replace(/-/g, '').toLowerCase()
  if (!hex) return null
  const exact = join(ORCA_AGY_SESSIONS_DIR, hex)
  if (existsSync(exact)) return exact
  if (hex.length !== 32 || !existsSync(ORCA_AGY_SESSIONS_DIR)) return null
  try {
    for (const entry of readdirSync(ORCA_AGY_SESSIONS_DIR)) {
      const lower = entry.toLowerCase()
      if (
        lower.length === 32 &&
        lower.slice(0, 12) === hex.slice(0, 12) &&
        lower.slice(13, 16) === hex.slice(13, 16) &&
        lower.slice(17) === hex.slice(17)
      ) {
        return join(ORCA_AGY_SESSIONS_DIR, entry)
      }
    }
  } catch {
    return null
  }
  return null
}

function findLatestAgyConversation(appDataDir: string): { convId: string; stamp: string } | null {
  const convDir = join(appDataDir, 'conversations')
  if (!existsSync(convDir)) return null
  const VALID_SUFFIXES = ['.db-wal', '.db', '.pb', '.sqlite']
  const byId = new Map<string, { maxMtimeMs: number; sumSize: number }>()

  try {
    for (const entry of readdirSync(convDir)) {
      const suffix = VALID_SUFFIXES.find((s) => entry.endsWith(s))
      if (!suffix) continue
      const convId = entry.slice(0, entry.length - suffix.length)
      if (!convId) continue
      try {
        const st = statSync(join(convDir, entry))
        // Opening a DB can create an empty WAL without changing the conversation.
        if (suffix === '.db-wal' && st.size === 0) continue
        const prev = byId.get(convId)
        if (!prev) {
          byId.set(convId, { maxMtimeMs: st.mtimeMs, sumSize: st.size })
        } else {
          prev.maxMtimeMs = Math.max(prev.maxMtimeMs, st.mtimeMs)
          prev.sumSize += st.size
        }
      } catch {
        // ignore stat errors
      }
    }
  } catch {
    return null
  }

  let bestId = ''
  let bestMtime = -1
  let bestSize = 0
  for (const [convId, info] of byId) {
    if (info.maxMtimeMs > bestMtime) {
      bestId = convId
      bestMtime = info.maxMtimeMs
      bestSize = info.sumSize
    }
  }
  if (!bestId) return null
  let stamp = `${bestId}:${Math.round(bestMtime)}:${bestSize}`
  // Turn and tool counts can change before SQLite receives the next write.
  try {
    const path = join(appDataDir, 'brain', bestId, '.system_generated', 'logs', 'transcript.jsonl')
    const transcript = statSync(path, { throwIfNoEntry: false })
    if (transcript) stamp += `:${transcript.mtimeMs}:${transcript.size}`
  } catch {
    // Keep the database stamp if the transcript is inaccessible.
  }
  return { convId: bestId, stamp }
}

function formatCompactModelLabel(rawModel: string): string {
  const trimmed = rawModel.replace(/\s+/g, ' ').trim()
  if (!trimmed) return ''
  const clean = trimmed.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim() || trimmed
  const geminiMatch = clean.match(/^gemini[\s-]+(\d+(?:\.\d+)?)[\s-]+([a-z0-9]+)/i)
  if (geminiMatch) {
    const compact = `G${geminiMatch[1]} ${geminiMatch[2]}`
    return compact.length <= 16 ? compact : `${compact.slice(0, 15)}…`
  }
  return clean.length <= 16 ? clean : `${clean.slice(0, 15)}…`
}

/**
 * Deduplicate AGY per-role context snapshots that collapse to the same compact model label.
 * Prefers the active (`isCurrent`) entry, otherwise the higher window usage, without summing.
 */
export function mergeContextModels(
  rawModels: unknown[],
  currentMaxTokensFallback = 0
): ContextModelItem[] {
  const merged = new Map<string, ContextModelItem & { isCurrent: boolean }>()

  for (const raw of rawModels) {
    if (!raw || typeof raw !== 'object') continue
    const m = raw as Record<string, unknown>
    const mUsed = toNonNegInt(m.usedTokens) ?? 0
    if (mUsed <= 0) continue

    const mMax =
      toPosInt(m.maxTokens) ??
      (m.isCurrent === true && currentMaxTokensFallback > 0 ? currentMaxTokensFallback : 0)
    const mPctRaw = toFiniteNumber(m.usedPercent)
    const mPct =
      mPctRaw !== null
        ? Math.round(mPctRaw * 10) / 10
        : mMax > 0
          ? Math.round((mUsed / mMax) * 1000) / 10
          : null
    const nameRaw =
      typeof m.shortName === 'string' && m.shortName.trim()
        ? m.shortName
        : typeof m.fullName === 'string' && m.fullName.trim()
          ? m.fullName
          : 'Model'
    const shortName = formatCompactModelLabel(nameRaw) || 'Model'
    const next = {
      shortName,
      usedTokens: mUsed,
      maxTokens: mMax,
      usedPercent: mPct,
      isCurrent: m.isCurrent === true
    }

    const key = shortName.toLowerCase()
    const prev = merged.get(key)
    if (!prev) {
      merged.set(key, next)
      continue
    }

    const chooseNext =
      next.isCurrent && !prev.isCurrent
        ? true
        : !next.isCurrent && prev.isCurrent
          ? false
          : next.usedTokens > prev.usedTokens
    const winner = chooseNext ? next : prev
    const other = chooseNext ? prev : next
    const maxTokens = winner.maxTokens > 0 ? winner.maxTokens : other.maxTokens
    const usedPercent =
      winner.usedPercent !== null && winner.maxTokens === maxTokens
        ? winner.usedPercent
        : maxTokens > 0
          ? Math.round((winner.usedTokens / maxTokens) * 1000) / 10
          : other.usedPercent
    merged.set(key, {
      shortName: winner.shortName,
      usedTokens: winner.usedTokens,
      maxTokens,
      usedPercent,
      isCurrent: prev.isCurrent || next.isCurrent
    })
  }

  return [...merged.values()].map(({ isCurrent: _isCurrent, ...item }) => item)
}

function agyInputSources(rawCats: unknown[], input: number) {
  const totals = { 对话消息: 0, '工具与 MCP': 0, 系统与规则: 0, 技能与子代理: 0, 其他: 0 }
  for (const item of rawCats) {
    if (!item || typeof item !== 'object') continue
    const cat = item as { key?: unknown; label?: unknown; tokens?: unknown; tone?: unknown }
    const tokens = toNonNegInt(cat.tokens) ?? 0
    if (tokens <= 0) continue
    const key = typeof cat.key === 'string' ? cat.key.toLowerCase() : ''
    const label = typeof cat.label === 'string' ? cat.label.trim().toLowerCase() : ''

    // The parser also emits free space and a single input total when no breakdown exists.
    if (key === 'free' || cat.tone === 'free' || label === '剩余空间' ||
        key === 'input' || label === 'input' || label === '输入上下文') continue
    if (label.includes('chat message') || label === 'messages') {
      totals.对话消息 += tokens
    } else if (label.includes('tool')) {
      totals['工具与 MCP'] += tokens
    } else if (label.includes('system') || label.includes('rule') || label === 'unspecified') {
      totals.系统与规则 += tokens
    } else if (label.includes('skill') || label.includes('subagent') || label.includes('plugin')) {
      totals.技能与子代理 += tokens
    } else {
      totals.其他 += tokens
    }
  }
  return estimateInput(totals, input)
}

/**
 * Convert an AGY parser `contextWindow` payload into `ConversationContextUsage`.
 * Falls back to `reportedMaxTokens` when `maxTokens` is omitted on a transient overflow.
 */
export function buildAgyContextUsage(raw: unknown): ConversationContextUsage | null {
  if (!raw || typeof raw !== 'object') return null
  const data = raw as {
    modelName?: unknown
    latestResponseModel?: unknown
    contextWindow?: {
      inputTokens?: unknown
      cacheReadTokens?: unknown
      outputTokens?: unknown
      compactedPending?: boolean
      source?: string
      usedTokens?: unknown
      maxTokens?: unknown
      reportedMaxTokens?: unknown
      usedPercent?: unknown
      categories?: unknown
      models?: unknown
      compactions?: unknown
    }
    telemetry?: {
      lastTtftMs?: unknown
      avgTtftMs?: unknown
      turnCount?: unknown
      toolCount?: unknown
    }
  }
  const cw = data.contextWindow
  if (!cw || typeof cw !== 'object') return null

  const usedTokens = toNonNegInt(cw.usedTokens) ?? 0
  const maxTokens = toPosInt(cw.maxTokens) ?? toPosInt(cw.reportedMaxTokens) ?? 0
  const rawPercent = toFiniteNumber(cw.usedPercent)
  const usedPercent =
    rawPercent !== null
      ? Math.round(rawPercent * 10) / 10
      : maxTokens > 0
        ? Math.round((usedTokens / maxTokens) * 1000) / 10
        : null
  // telemetry is session-wide. Only a matching generation describes this input.
  const input = toNonNegInt(cw.inputTokens)
  const cached = toNonNegInt(cw.cacheReadTokens)
  const current = !cw.compactedPending && (!cw.source || cw.source === 'provider-usage') &&
    input !== null && input + (cached ?? 0) === usedTokens && usedTokens > 0
  const tel = data.telemetry

  const models: ContextModelItem[] = Array.isArray(cw.models)
    ? mergeContextModels(cw.models, maxTokens)
    : []

  const modelRaw =
    (typeof data.modelName === 'string' && data.modelName.trim()) ||
    (typeof data.latestResponseModel === 'string' && data.latestResponseModel.trim()) ||
    'Antigravity'

  return {
    available: true,
    source: 'antigravity',
    modelLabel: formatCompactModelLabel(modelRaw),
    usedTokens,
    maxTokens,
    usedPercent,
    freeTokens: maxTokens > 0 ? Math.max(0, maxTokens - usedTokens) : null,
    ...requestUsage(usedTokens, current ? cached : null, current ? toNonNegInt(cw.outputTokens) : null),
    lastTtftMs: toNonNegInt(tel?.lastTtftMs) ?? toNonNegInt(tel?.avgTtftMs),
    turnCount: toNonNegInt(tel?.turnCount) ?? 0,
    toolCount: toNonNegInt(tel?.toolCount) ?? 0,
    compactions: toNonNegInt(cw.compactions) ?? 0,
    models,
    estimatedInput: Array.isArray(cw.categories)
      ? agyInputSources(cw.categories, usedTokens)
      : [],
    unavailableReason: ''
  }
}

/**
 * Read conversation context occupancy for AGY, DSH, Codex, or Orca session fallback.
 */
export async function readConversationContextUsage(
  orca: OrcaWorkerApi,
  targetKey: string,
  options: {
    picked?: AgentListItem
    detectedAgent: string | null
    terminalId?: string
    hostAgents?: { agent: string | null; terminalId: string | null; sessionId?: string | null }[]
    multipleCodexTerminals?: boolean
    localDir?: string | null
    resolvedLocation?: ResolvedWorkspaceLocation
    force?: boolean
    logError: (msg: string) => void
  }
): Promise<{ usage: ConversationContextUsage; dshModel?: DshModelRef }> {
  const { picked, detectedAgent, force = false, logError } = options

  if (picked?.agent === 'antigravity' && picked.paneKey) {
    const appDataDir = resolveAgyAppDataDir(picked.paneKey)
    if (appDataDir && existsSync(appDataDir)) {
      const latest = findLatestAgyConversation(appDataDir)
      if (latest) {
        const cached = !force ? getCachedSession(appDataDir, latest.stamp) : undefined
        if (cached) return { usage: cached.usage }

        try {
          const raw = await parseAgySessionInProcess(latest.convId, appDataDir)
          const usage = buildAgyContextUsage(raw)
          if (usage) {
            setCachedSession(appDataDir, { stamp: latest.stamp, usage })
            return { usage }
          }
        } catch (err) {
          logError(`agy context error: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }
  }

  const normDetected = detectedAgent?.trim().toLowerCase() ?? ''
  if (normDetected === 'codex' && !options.resolvedLocation?.remote &&
      (!picked?.hostId || picked.hostId === 'local')) {
    try {
      const sessionId = picked?.orcaSessionId
      const handle = sessionId ? await readCodexHandle(sessionId) : null
      let threadId = handle?.threadId
      if (!threadId && (!picked || picked.kind === 'terminal')) {
        const agents = options.hostAgents ??
          (await orca.host.call('agents.list', { workspaceId: targetKey })).agents
        const terminals = agents.filter(a => a.agent === 'codex' && a.terminalId)
        const match = terminals.find(a => a.terminalId === options.terminalId ||
          (sessionId && a.sessionId === sessionId))
        // Only the read-only dashboard can use an unambiguous cold-start fallback.
        const sole = !options.terminalId && !options.multipleCodexTerminals && terminals.length === 1
        threadId = (match ?? (sole ? terminals[0] : undefined))?.sessionId ?? undefined
      }
      const id = threadId ?? sessionId
      const path = id && await resolveCodexRollout(id, handle?.suffix)
      if (!path) {
        return { usage: { ...createEmptyContextUsage('尚未找到当前 Codex 会话记录'), threadId } }
      }
      const stat = statSync(path)
      const stamp = `${stat.mtimeMs}:${stat.size}`
      const cacheKey = `codex:${path}`
      const cached = !force && getCachedSession(cacheKey, stamp)
      const usage = cached ? cached.usage : await parseCodexRollout(path)
      if (!cached) setCachedSession(cacheKey, { stamp, usage })
      return { usage: { ...usage, threadId } }
    } catch (err) {
      logError(`codex context error: ${err instanceof Error ? err.message : String(err)}`)
      return { usage: createEmptyContextUsage('暂时无法读取 Codex 上下文') }
    }
  }

  let dshPendingEmpty = false
  if (normDetected === 'dsh') {
    try {
      let localDir = options.resolvedLocation
        ? options.resolvedLocation.remote
          ? null
          : options.resolvedLocation.dirPath
        : (options.localDir ?? null)
      if (!localDir && !options.resolvedLocation) {
        const loc = await resolveWorkspaceLocation(orca, targetKey, {
          picked,
          skipWorkspaceListOnCachedDir: true
        })
        localDir = loc.remote ? null : loc.dirPath
      }
      if (localDir) {
        let preferredSessionId: string | null = null
        try {
          const sessResp = await orca.host.call('agent.listSessions', {
            workspaceId: targetKey,
            limit: 10
          })
          const dshSessions = (sessResp.sessions ?? []).filter((s) => s.agent === 'dsh')
          const pickedUpdatedAt = picked?.updatedAt
          const matchedSess =
            (picked?.title ? dshSessions.find((s) => s.title === picked.title) : undefined) ??
            (typeof pickedUpdatedAt === 'number'
              ? dshSessions.find((s) => Math.abs(s.updatedAt - pickedUpdatedAt) <= 60_000)
              : undefined) ??
            dshSessions.find((s) => s.running) ??
            dshSessions[0]
          preferredSessionId = matchedSess?.sessionId ?? null
        } catch {
          // optional session hint failed; fall back to mtime/updatedAt matching
        }

        const candidates = listDshSessionCandidates(
          localDir,
          preferredSessionId,
          picked?.updatedAt ?? null
        )
        for (const cand of candidates.slice(0, 5)) {
          const cacheKey = `dsh:${cand.filePath}`
          const cached = !force ? getCachedSession(cacheKey, cand.stamp) : undefined
          if (cached) {
            return { usage: cached.usage, dshModel: cached.dshModel }
          }

          const { isSubagent, parsed } = await parseDshSessionFile(cand.filePath)
          if (isSubagent && candidates.length > 1) continue

          if (parsed) {
            const dshModel =
              parsed.provider && parsed.model
                ? { provider: parsed.provider, model: parsed.model }
                : undefined
            const usage: ConversationContextUsage = {
              available: parsed.usedTokens > 0,
              source: 'dsh',
              modelLabel: parsed.modelLabel || 'DSH',
              usedTokens: parsed.usedTokens,
              maxTokens: parsed.maxTokens,
              usedPercent: parsed.usedPercent,
              freeTokens: parsed.freeTokens,
              cacheHitPercent: parsed.cacheHitPercent,
              lastTtftMs: parsed.lastTtftMs,
              turnCount: parsed.turnCount,
              toolCount: parsed.toolCount,
              compactions: parsed.compactions,
              models: [],
              categories: parsed.categories,
              estimatedInput: parsed.estimatedInput,
              unavailableReason: parsed.usedTokens ? '' : '已压缩，等待下一轮回复后更新上下文'
            }
            setCachedSession(cacheKey, { stamp: cand.stamp, usage, dshModel })
            return { usage, dshModel }
          }

          if (!isSubagent) dshPendingEmpty = true
        }
      }
    } catch (err) {
      logError(`dsh context error: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  if (dshPendingEmpty) {
    return { usage: createEmptyContextUsage('等待首轮回复后显示上下文') }
  }

  try {
    const sessResp = await orca.host.call('agent.listSessions', {
      workspaceId: targetKey,
      limit: 5
    })
    const sessions = sessResp.sessions ?? []
    const pool = normDetected
      ? sessions.filter((s) => s.agent?.trim().toLowerCase() === normDetected)
      : sessions
    const matched =
      (picked?.orcaSessionId
        ? pool.find((s) => s.sessionId === picked.orcaSessionId)
        : undefined) ??
      (picked?.title ? pool.find((s) => s.title === picked.title) : undefined) ??
      pool.find((s) => s.running) ??
      (!picked?.orcaSessionId ? pool[0] : undefined)

    if (matched && matched.totalTokens > 0) {
      return {
        usage: {
          ...createEmptyContextUsage(''),
          available: true,
          source: 'orca-session',
          modelLabel: formatCompactModelLabel(picked?.agent || matched.agent || 'Agent'),
          usedTokens: matched.totalTokens,
          turnCount: matched.messageCount
        }
      }
    }
  } catch {
    // ignore fallback errors
  }

  return {
    usage: createEmptyContextUsage(
      picked?.agent ? `当前会话（${picked.agent}）暂不支持上下文拆解` : '当前工作区暂无活跃会话'
    )
  }
}
