export type WorkspaceStatus = 'idle' | 'working' | 'loading' | 'ready' | 'error'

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
  source: 'antigravity' | 'dsh' | 'orca-session' | 'none'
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
  categories: ContextCategoryItem[]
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

export type PanelSnapshot = {
  status: WorkspaceStatus
  targetKind: 'chat' | 'terminal' | null
  model: string
  suggestions: string[]
  selectedIndex: number
  notice: string
  stats: PredictionStats | null
  quickPrompts: string[]
  workspace: WorkspaceGitStatus | null
  pinned: string[]
  contextUsage: ConversationContextUsage | null
  workspaceKey: string | null
  contextAction: ContextAction | null
  quasiCompacting: boolean
  handoffDraft: { id: number; text: string } | null
  sessions: WorkspaceSessionItem[]
  activeSessionId: string | null
}

export const DEFAULT_MODEL = 'qw38'
export const DEFAULT_QUICK_PROMPTS = ['继续', '先给方案别改代码', '跑测试验证', '总结本次改动']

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
  quickPrompts: readonly string[] = DEFAULT_QUICK_PROMPTS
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
    workspace: null,
    pinned: [],
    contextUsage: null,
    workspaceKey: null,
    contextAction: null,
    quasiCompacting: false,
    handoffDraft: null,
    sessions: [],
    activeSessionId: null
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
