import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/**
 * Resolve Orca's user-data directory across macOS, Windows, and Linux.
 */
export function resolveOrcaAppDataDir(): string {
  const override = process.env.ORCA_USER_DATA_DIR?.trim()
  if (override) return override

  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'orca')
  }

  if (process.platform === 'win32') {
    const roaming = join(
      process.env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming'),
      'orca'
    )
    if (existsSync(roaming)) return roaming
    const local = join(
      process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local'),
      'orca'
    )
    if (existsSync(local)) return local
    return roaming
  }

  return join(process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config'), 'orca')
}

const ORCA_APP_DATA_DIR = resolveOrcaAppDataDir()
const PROFILE_INDEX_PATH = join(ORCA_APP_DATA_DIR, 'orca-profile-index.json')
const SQLITE3_BIN =
  process.platform === 'win32'
    ? 'sqlite3'
    : existsSync('/usr/bin/sqlite3')
      ? '/usr/bin/sqlite3'
      : 'sqlite3'
const SESSION_TAB_ID_RE = /^structured-agent-session-([^:]+)$/

const WORKSPACE_SESSION_SQL = [
  'SELECT part_key, payload',
  'FROM profile_state_document_parts',
  "WHERE domain = 'workspaceSession'",
  '  AND (',
  '    part_key = \'["activeWorktreeId"]\'',
  '    OR part_key LIKE \'["tabGroups",%\'',
  '    OR part_key LIKE \'["activeGroupIdByWorktree",%\'',
  '    OR part_key LIKE \'["unifiedTabs",%\'',
  '  );'
].join('\n')

export type ActiveTabSnapshot = {
  activeWorktreeId: string | null
  activeSessionByWorktree: Map<string, string>
  focusedTabByWorktree: Map<string, string>
}

type TabGroupRecord = {
  id?: string
  activeTabId?: string | null
  recentTabIds?: string[]
}

type UnifiedTabRecord = {
  id?: string
  entityId?: string
  contentType?: string
  lastFocusedAt?: number
}

let cachedStamp = ''
let cachedSnapshot: ActiveTabSnapshot | null = null

function safeParseJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function statSignature(filePath: string): string {
  try {
    const st = statSync(filePath)
    return `${Math.round(st.mtimeMs)}:${st.size}`
  } catch {
    return ''
  }
}

function computeProfileDbStamp(dbPath: string): string {
  const dbSig = statSignature(dbPath)
  return dbSig ? `${dbPath}:${dbSig}:${statSignature(`${dbPath}-wal`)}` : ''
}

/**
 * Resolve Orca's currently active profile directory under Application Support.
 */
export function resolveActiveProfileDir(): string | null {
  let profileId = 'local-default'
  if (existsSync(PROFILE_INDEX_PATH)) {
    const idx = safeParseJson<{ activeProfileId?: unknown }>(
      (() => {
        try {
          return readFileSync(PROFILE_INDEX_PATH, 'utf8')
        } catch {
          return ''
        }
      })()
    )
    if (typeof idx?.activeProfileId === 'string' && idx.activeProfileId.trim()) {
      profileId = idx.activeProfileId.trim()
    }
  }
  const dir = join(ORCA_APP_DATA_DIR, 'profiles', profileId)
  return existsSync(dir) ? dir : null
}

type SqliteRow = Record<string, unknown>
type SqliteDatabaseLike = {
  exec(sql: string): void
  prepare(sql: string): { all(): SqliteRow[] }
  close(): void
}
type SqliteModuleLike = {
  DatabaseSync?: new (path: string, options?: { readOnly?: boolean }) => SqliteDatabaseLike
}

let cachedSqliteModule: SqliteModuleLike | null | undefined

async function loadNodeSqlite(): Promise<SqliteModuleLike | null> {
  if (cachedSqliteModule !== undefined) return cachedSqliteModule
  try {
    const specifier = 'node:sqlite'
    const mod = (await import(specifier)) as SqliteModuleLike
    cachedSqliteModule = typeof mod?.DatabaseSync === 'function' ? mod : null
  } catch {
    cachedSqliteModule = null
  }
  return cachedSqliteModule
}

// Callers supply static queries or strictly validated UUIDs for both SQLite backends.
export async function queryReadonlyRows(dbPath: string, sql: string): Promise<SqliteRow[]> {
  const sqlite = await loadNodeSqlite()
  if (sqlite?.DatabaseSync) {
    let db: SqliteDatabaseLike | null = null
    try {
      db = new sqlite.DatabaseSync(dbPath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 500;')
      const rows = db.prepare(sql).all()
      if (Array.isArray(rows)) return rows
    } catch {
      // fall back to sqlite3 CLI
    } finally {
      if (db) {
        try {
          db.close()
        } catch {
          // ignore close errors
        }
      }
    }
  }

  const { stdout } = await execFileAsync(
    SQLITE3_BIN,
    ['-readonly', '-json', '-cmd', '.timeout 500', dbPath, sql],
    { timeout: 2500, maxBuffer: 4 * 1024 * 1024, windowsHide: true }
  )
  const parsed = stdout.trim() ? safeParseJson<unknown>(stdout) : []
  return Array.isArray(parsed) ? (parsed as SqliteRow[]) : []
}

/**
 * Read active tab state per worktree from Orca's profile-state SQLite database (read-only).
 */
export async function readActiveTabSnapshot(force = false): Promise<ActiveTabSnapshot> {
  const empty: ActiveTabSnapshot = {
    activeWorktreeId: null,
    activeSessionByWorktree: new Map<string, string>(),
    focusedTabByWorktree: new Map<string, string>()
  }
  const profileDir = resolveActiveProfileDir()
  const dbPath = profileDir ? join(profileDir, 'profile-state.db') : ''
  if (!dbPath || !existsSync(dbPath)) return empty

  const stamp = computeProfileDbStamp(dbPath)
  if (!force && cachedSnapshot && stamp && cachedStamp === stamp) {
    return cachedSnapshot
  }

  let rows: SqliteRow[] = []
  try {
    rows = await queryReadonlyRows(dbPath, WORKSPACE_SESSION_SQL)
  } catch {
    return force ? empty : cachedSnapshot ?? empty
  }

  let activeWorktreeId: string | null = null
  const activeGroupByWorktree = new Map<string, string>()
  const tabGroupsByWorktree = new Map<string, TabGroupRecord[]>()
  const unifiedTabsByWorktree = new Map<string, UnifiedTabRecord[]>()

  for (const row of rows) {
    if (typeof row?.part_key !== 'string' || typeof row?.payload !== 'string') continue
    const keyParts = safeParseJson<unknown>(row.part_key)
    if (!Array.isArray(keyParts) || !keyParts.every((p) => typeof p === 'string')) continue

    const domainKey = keyParts[0]
    const payload = safeParseJson<unknown>(row.payload)
    if (domainKey === 'activeWorktreeId') {
      if (typeof payload === 'string' && payload.trim()) activeWorktreeId = payload.trim()
      continue
    }

    const wtId = keyParts[1]
    if (!wtId) continue

    if (domainKey === 'activeGroupIdByWorktree') {
      if (typeof payload === 'string' && payload.trim()) {
        activeGroupByWorktree.set(wtId, payload.trim())
      }
    } else if (domainKey === 'tabGroups' && Array.isArray(payload)) {
      tabGroupsByWorktree.set(wtId, payload as TabGroupRecord[])
    } else if (domainKey === 'unifiedTabs' && Array.isArray(payload)) {
      unifiedTabsByWorktree.set(wtId, payload as UnifiedTabRecord[])
    }
  }

  const allWorktreeIds = new Set<string>([
    ...tabGroupsByWorktree.keys(),
    ...unifiedTabsByWorktree.keys()
  ])
  const activeSessionByWorktree = new Map<string, string>()
  const focusedTabByWorktree = new Map<string, string>()

  for (const wtId of allWorktreeIds) {
    const unifiedTabs = unifiedTabsByWorktree.get(wtId) ?? []
    const tabById = new Map<string, UnifiedTabRecord>()
    for (const tab of unifiedTabs) {
      if (typeof tab?.id === 'string' && tab.id) tabById.set(tab.id, tab)
    }

    const extractSessionId = (tabId?: string | null): string | null => {
      if (!tabId) return null
      const tab = tabById.get(tabId)
      if (tab) {
        return tab.contentType === 'agent-session' &&
          typeof tab.entityId === 'string' &&
          tab.entityId.trim()
          ? tab.entityId.trim()
          : null
      }
      return tabId.match(SESSION_TAB_ID_RE)?.[1] ?? null
    }

    const activeGroupId = activeGroupByWorktree.get(wtId)
    const groups = tabGroupsByWorktree.get(wtId) ?? []
    const activeGroup =
      (activeGroupId ? groups.find((g) => g.id === activeGroupId) : undefined) ?? groups[0]

    const activeId = activeGroup?.activeTabId
    let sessionId = extractSessionId(activeId)
    // A recent chat is useful for display, but cannot authorize a write.
    if (activeId) {
      const tab = tabById.get(activeId)
      focusedTabByWorktree.set(wtId, sessionId ?? tab?.entityId ?? activeId)
    }

    if (!sessionId && Array.isArray(activeGroup?.recentTabIds)) {
      for (let i = activeGroup.recentTabIds.length - 1; i >= 0; i--) {
        sessionId = extractSessionId(activeGroup.recentTabIds[i])
        if (sessionId) break
      }
    }

    if (!sessionId) {
      const sortedTabs = unifiedTabs
        .filter(
          (t) =>
            t?.contentType === 'agent-session' &&
            typeof t.entityId === 'string' &&
            Boolean(t.entityId.trim())
        )
        .sort((a, b) => (b.lastFocusedAt ?? 0) - (a.lastFocusedAt ?? 0))
      sessionId = sortedTabs[0]?.entityId?.trim() ?? null
    }

    if (sessionId) activeSessionByWorktree.set(wtId, sessionId)
  }

  const snapshot: ActiveTabSnapshot = { activeWorktreeId, activeSessionByWorktree, focusedTabByWorktree }
  if (stamp) {
    cachedStamp = stamp
    cachedSnapshot = snapshot
  }
  return snapshot
}

/**
 * Resolve the currently active Orca chat session ID for any matching worktree identifier.
 */
export async function resolveActiveSessionIdForWorktree(
  worktreeIds: Array<string | null | undefined>,
  force = false
): Promise<string | null> {
  const snap = await readActiveTabSnapshot(force)
  let hasInput = false
  for (const id of worktreeIds) {
    const trimmed = typeof id === 'string' ? id.trim() : ''
    if (!trimmed) continue
    hasInput = true
    const matched = snap.activeSessionByWorktree.get(trimmed)
    if (matched) return matched
  }
  if (!hasInput && snap.activeWorktreeId) {
    return snap.activeSessionByWorktree.get(snap.activeWorktreeId) ?? null
  }
  return null
}

/**
 * Watch Orca's profile-state SQLite/WAL files for active-tab switches with debounce.
 */
export function watchActiveTabChanges(
  onChange: () => void,
  debounceMs = 180
): { dispose(): void } {
  const profileDir = resolveActiveProfileDir()
  if (!profileDir) return { dispose() {} }

  let watcher: FSWatcher | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let disposed = false

  try {
    watcher = watch(profileDir, (_eventType, filename) => {
      if (disposed) return
      if (typeof filename === 'string' && filename.length > 0 && !filename.startsWith('profile-state.db')) {
        return
      }
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        if (!disposed) onChange()
      }, debounceMs)
    })
  } catch {
    watcher = null
  }

  return {
    dispose(): void {
      disposed = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (watcher) {
        try {
          watcher.close()
        } catch {
          // ignore close errors
        }
        watcher = null
      }
    }
  }
}
