import {
  atom,
  Badge,
  Box,
  Button,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  KeyValue,
  type OrcaNode,
  plugin,
  Progress,
  read,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Text,
  Textarea,
  update,
  type PanelContext
} from 'orca'
import {
  type ContextAction,
  type ConversationContextUsage,
  DEFAULT_BASE_URL,
  DEFAULT_QUICK_PROMPTS,
  type ModelSettingsInfo,
  type PanelSnapshot,
  type PredictionStats,
  type TestConnectionResult,
  type WorkspaceGitStatus,
  type WorkspaceSessionItem,
  createEmptySnapshot
} from './shared'

type ToastState = { text: string; tone: 'accent' | 'warning' }
type QuickEditorState = {
  mode: 'send' | 'draft'
  open: boolean
  draft: string
  saving: boolean
  notice: string
}
type ModelSettingsNotice = { text: string; tone: 'success' | 'warning' | 'neutral' }
type ModelSettingsState = {
  open: boolean
  baseUrl: string
  model: string
  apiKey: string
  hasFallbackKey: boolean
  testing: boolean
  saving: boolean
  notice: ModelSettingsNotice | null
  models: string[]
}

const state = atom<PanelSnapshot>(createEmptySnapshot())
const draft = atom('')
const busy = atom(false)
const confirmKey = atom('')
const copiedText = atom('')
const toast = atom<ToastState>({ text: '', tone: 'accent' })
const quickEditor = atom<QuickEditorState>({
  mode: 'send',
  open: false,
  draft: '',
  saving: false,
  notice: ''
})
const modelSettings = atom<ModelSettingsState>({
  open: false,
  baseUrl: DEFAULT_BASE_URL,
  model: '',
  apiKey: '',
  hasFallbackKey: false,
  testing: false,
  saving: false,
  notice: null,
  models: []
})

function patchQuickEditor(patch: Partial<QuickEditorState>): void {
  update(quickEditor, (prev) => ({ ...prev, ...patch }))
}

function patchModelSettings(patch: Partial<ModelSettingsState>): void {
  update(modelSettings, (prev) => ({ ...prev, ...patch }))
}

let feedbackTimer: ReturnType<typeof setTimeout> | null = null
let copiedTimer: ReturnType<typeof setTimeout> | null = null
let confirmTimer: ReturnType<typeof setTimeout> | null = null
let lastAppliedHandoffDraftId = 0

function applyIncomingSnapshot(snap: PanelSnapshot): void {
  if (snap.handoffDraft && snap.handoffDraft.id > lastAppliedHandoffDraftId) {
    lastAppliedHandoffDraftId = snap.handoffDraft.id
    set(draft, snap.handoffDraft.text)
  }
  set(state, snap)
}

function makeActionKey(
  workspaceKey: string | null | undefined,
  activeSessionId: string | null | undefined,
  action: ContextAction | null | undefined
): string {
  return action ? `${workspaceKey ?? ''}:${activeSessionId ?? ''}:${action.command}` : ''
}

function clearConfirm(): void {
  if (confirmTimer) {
    clearTimeout(confirmTimer)
    confirmTimer = null
  }
  if (read(confirmKey)) {
    set(confirmKey, '')
  }
}

function armConfirm(key: string): void {
  clearConfirm()
  set(confirmKey, key)
  confirmTimer = setTimeout(() => {
    confirmTimer = null
    set(confirmKey, '')
  }, 4000)
}

function clearFeedbackTimer(): void {
  if (feedbackTimer) {
    clearTimeout(feedbackTimer)
    feedbackTimer = null
  }
}

function clearCopiedTimer(): void {
  if (copiedTimer) {
    clearTimeout(copiedTimer)
    copiedTimer = null
  }
}

function flashFeedback(msg: string, tone: 'accent' | 'warning' = 'accent'): void {
  set(toast, { text: msg, tone })
  clearFeedbackTimer()
  if (msg) {
    feedbackTimer = setTimeout(() => {
      feedbackTimer = null
      set(toast, { text: '', tone: 'accent' })
    }, 2500)
  }
}

function isPanelSnapshot(val: unknown): val is PanelSnapshot {
  return (
    typeof val === 'object' &&
    val !== null &&
    'status' in val &&
    'suggestions' in val &&
    Array.isArray((val as PanelSnapshot).suggestions)
  )
}

function readMessageField(res: unknown): string {
  if (res && typeof res === 'object' && 'message' in res && typeof res.message === 'string') {
    return res.message
  }
  return ''
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('suggest.state', (payload) => {
      if (!isPanelSnapshot(payload)) return
      const currentConfirm = read(confirmKey)
      if (currentConfirm) {
        const nextKey = makeActionKey(
          payload.workspaceKey,
          payload.activeSessionId,
          payload.contextAction
        )
        if (payload.status === 'working' || payload.quasiCompacting || nextKey !== currentConfirm) {
          clearConfirm()
        }
      }
      applyIncomingSnapshot(payload)
    }),
    {
      dispose: () => {
        clearConfirm()
        clearFeedbackTimer()
        clearCopiedTimer()
      }
    }
  )

  void plugin
    .request('suggest.get')
    .then((snap) => {
      if (isPanelSnapshot(snap)) applyIncomingSnapshot(snap)
    })
    .catch(() => {})
}

async function withBusy(fallbackMsg: string, fn: () => Promise<void>): Promise<void> {
  if (read(busy)) return
  set(busy, true)
  try {
    await fn()
  } catch (err) {
    flashFeedback(err instanceof Error ? err.message : fallbackMsg, 'warning')
  } finally {
    set(busy, false)
  }
}

async function runQuickAction(fallbackMsg: string, fn: () => Promise<void>): Promise<void> {
  if (read(busy)) return
  try {
    await fn()
  } catch (err) {
    flashFeedback(err instanceof Error ? err.message : fallbackMsg, 'warning')
  }
}

function handleRefresh(): Promise<void> {
  clearConfirm()
  return withBusy('刷新失败', async () => {
    flashFeedback('')
    const snap = await plugin.request('suggest.refresh')
    if (isPanelSnapshot(snap)) applyIncomingSnapshot(snap)
  })
}

function isModelSettingsInfo(val: unknown): val is ModelSettingsInfo {
  return (
    typeof val === 'object' &&
    val !== null &&
    'baseUrl' in val &&
    typeof (val as ModelSettingsInfo).baseUrl === 'string' &&
    'model' in val &&
    typeof (val as ModelSettingsInfo).model === 'string'
  )
}

function isTestConnectionResult(val: unknown): val is TestConnectionResult {
  return (
    typeof val === 'object' &&
    val !== null &&
    'ok' in val &&
    typeof (val as TestConnectionResult).ok === 'boolean' &&
    'models' in val &&
    Array.isArray((val as TestConnectionResult).models)
  )
}

async function loadSettingsIntoForm(fallbackSnap?: PanelSnapshot): Promise<void> {
  try {
    const res = await plugin.request('suggest.getSettings')
    if (isModelSettingsInfo(res)) {
      patchModelSettings({
        baseUrl: res.baseUrl || DEFAULT_BASE_URL,
        model: res.model || '',
        apiKey: typeof res.apiKey === 'string' ? res.apiKey : '',
        hasFallbackKey: Boolean(res.hasFallbackApiKey)
      })
      return
    }
  } catch {
    // fall back to current snapshot values
  }
  const fallback: Partial<ModelSettingsState> = {}
  if (fallbackSnap?.baseUrl) fallback.baseUrl = fallbackSnap.baseUrl
  if (fallbackSnap?.model) fallback.model = fallbackSnap.model
  if (Object.keys(fallback).length > 0) patchModelSettings(fallback)
}

async function handleToggleSettings(forceOpen?: boolean): Promise<void> {
  const nextOpen = forceOpen ?? !read(modelSettings).open
  if (nextOpen) {
    patchModelSettings({ open: true, notice: null, models: [] })
    await loadSettingsIntoForm(read(state))
  } else {
    patchModelSettings({ open: false })
  }
}

async function handleTestConnection(): Promise<void> {
  const current = read(modelSettings)
  if (current.testing || current.saving) return
  patchModelSettings({ testing: true, notice: { text: '正在测试连接…', tone: 'neutral' } })
  try {
    const res = await plugin.request('suggest.testConnection', {
      baseUrl: current.baseUrl,
      apiKey: current.apiKey
    })
    if (isTestConnectionResult(res)) {
      const suffix = res.durationMs > 0 ? ` (${res.durationMs}ms)` : ''
      patchModelSettings({
        models: res.models,
        notice: { text: `${res.message}${suffix}`, tone: res.ok ? 'success' : 'warning' }
      })
    } else {
      patchModelSettings({ notice: { text: '连接测试返回格式异常', tone: 'warning' } })
    }
  } catch (err) {
    patchModelSettings({
      notice: {
        text: `连接失败: ${err instanceof Error ? err.message : '未知错误'}`,
        tone: 'warning'
      }
    })
  } finally {
    patchModelSettings({ testing: false })
  }
}

async function handleSaveSettings(retry = true): Promise<void> {
  const current = read(modelSettings)
  if (current.saving || current.testing) return
  patchModelSettings({ saving: true, notice: null })
  try {
    const res = (await plugin.request('suggest.saveSettings', {
      baseUrl: current.baseUrl,
      model: current.model,
      apiKey: current.apiKey,
      retry
    })) as { ok?: boolean; message?: string; snapshot?: unknown }
    if (res?.ok) {
      if (isPanelSnapshot(res.snapshot)) {
        applyIncomingSnapshot(res.snapshot)
      }
      patchModelSettings({ open: false })
      flashFeedback('模型设置已保存')
    } else {
      patchModelSettings({ notice: { text: res?.message || '保存失败', tone: 'warning' } })
    }
  } catch (err) {
    patchModelSettings({
      notice: {
        text: `保存失败: ${err instanceof Error ? err.message : '未知错误'}`,
        tone: 'warning'
      }
    })
  } finally {
    patchModelSettings({ saving: false })
  }
}

function handleRefreshWorkspace(): Promise<void> {
  clearConfirm()
  return withBusy('工作区状态刷新失败', async () => {
    const snap = await plugin.request('suggest.refreshWorkspace')
    if (isPanelSnapshot(snap)) applyIncomingSnapshot(snap)
  })
}

async function handleContextAction(
  workspaceKey: string | null,
  activeSessionId: string | null,
  action: ContextAction
): Promise<void> {
  if (read(busy)) return
  const expectedKey = makeActionKey(workspaceKey, activeSessionId, action)
  if (read(confirmKey) !== expectedKey) {
    armConfirm(expectedKey)
    return
  }

  clearConfirm()
  await withBusy('操作失败', async () => {
    flashFeedback('')
    const res = await plugin.request('suggest.contextAction', {
      command: action.command,
      expectedWorkspaceKey: workspaceKey,
      expectedSessionId: activeSessionId
    })
    const msg = readMessageField(res)
    if (msg) flashFeedback(msg)
  })
}

function handleSelectSession(orcaSessionId: string): Promise<void> {
  clearConfirm()
  return withBusy('切换会话失败', async () => {
    const res = await plugin.request('suggest.selectSession', { orcaSessionId })
    if (isPanelSnapshot(res)) {
      applyIncomingSnapshot(res)
    } else {
      const msg = readMessageField(res)
      if (msg) flashFeedback(msg)
    }
  })
}

function handleSend(s: PanelSnapshot, text: string, clearDraft = false, unpin = false): Promise<void> {
  clearConfirm()
  const trimmed = text.trim()
  if (!trimmed) return Promise.resolve()
  return withBusy('发送失败', async () => {
    const res = (await plugin.request('suggest.send', {
      expectedWorkspaceKey: s.workspaceKey,
      expectedSessionId: s.activeSessionId,
      text: trimmed,
      ...(unpin ? { unpin: true } : {})
    })) as { ok?: boolean; message?: string }
    if (res?.ok && clearDraft) set(draft, '')
    if (res?.message) flashFeedback(res.message)
  })
}

function handleTogglePin(text: string): Promise<void> {
  const trimmed = text.trim()
  if (!trimmed) return Promise.resolve()
  return runQuickAction('操作失败', async () => {
    const res = await plugin.request('suggest.pin', { text: trimmed })
    const msg = readMessageField(res)
    if (msg) flashFeedback(msg)
  })
}

function handleUnpin(text?: string, clearAll = false): Promise<void> {
  return runQuickAction('移除失败', async () => {
    const res = await plugin.request(
      'suggest.unpin',
      clearAll ? { clearAll: true } : { text: (text ?? '').trim() }
    )
    const msg = readMessageField(res)
    if (msg) flashFeedback(msg)
  })
}

function handleCopy(text: string): Promise<void> {
  const trimmed = text.trim()
  if (!trimmed) return Promise.resolve()
  return runQuickAction('复制失败', async () => {
    const res = (await plugin.request('suggest.copy', { text: trimmed })) as {
      ok?: boolean
      message?: string
    }
    if (res?.ok !== false) {
      clearCopiedTimer()
      set(copiedText, trimmed)
      copiedTimer = setTimeout(() => {
        copiedTimer = null
        set(copiedText, '')
      }, 1800)
      flashFeedback(res?.message || '已复制')
    } else {
      flashFeedback(res.message || '复制失败', 'warning')
    }
  })
}

async function persistQuickPrompts(
  nextPrompts: string[],
  okFallbackMsg: string
): Promise<boolean> {
  if (read(quickEditor).saving) return false
  patchQuickEditor({ saving: true, notice: '' })
  try {
    const res = (await plugin.request('suggest.saveQuickPrompts', {
      prompts: nextPrompts
    })) as { ok?: boolean; message?: string; snapshot?: unknown }
    if (res?.ok) {
      if (isPanelSnapshot(res.snapshot)) applyIncomingSnapshot(res.snapshot)
      flashFeedback(res.message || okFallbackMsg)
      return true
    }
    patchQuickEditor({ notice: res?.message || '保存失败' })
    return false
  } catch (err) {
    patchQuickEditor({ notice: `保存失败: ${err instanceof Error ? err.message : '未知错误'}` })
    return false
  } finally {
    patchQuickEditor({ saving: false })
  }
}

async function handleAddQuickPrompt(raw: string): Promise<void> {
  const clean = raw.replace(/[|\r\n｜]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!clean) {
    patchQuickEditor({ notice: '请输入指令内容' })
    return
  }
  const current = read(state).quickPrompts
  if (current.includes(clean)) {
    patchQuickEditor({ notice: '该指令已存在' })
    return
  }
  if (current.length >= 12) {
    patchQuickEditor({ notice: '最多保留 12 条常用指令' })
    return
  }
  const ok = await persistQuickPrompts([...current, clean], '常用指令已更新')
  if (ok) patchQuickEditor({ draft: '' })
}

async function handleRemoveQuickPrompt(targetPrompt: string): Promise<void> {
  const current = read(state).quickPrompts
  if (current.length <= 1) {
    patchQuickEditor({ notice: '至少保留 1 条，或点「恢复默认」' })
    return
  }
  const next = current.filter((item) => item !== targetPrompt)
  await persistQuickPrompts(next, '已移除常用指令')
}

async function handleResetQuickPrompts(): Promise<void> {
  if (read(quickEditor).saving) return
  patchQuickEditor({ saving: true, notice: '' })
  try {
    const res = (await plugin.request('suggest.saveQuickPrompts', { reset: true })) as {
      ok?: boolean
      message?: string
      snapshot?: unknown
    }
    if (res?.ok) {
      if (isPanelSnapshot(res.snapshot)) applyIncomingSnapshot(res.snapshot)
      flashFeedback(res.message || '已恢复默认常用指令')
    } else {
      patchQuickEditor({ notice: res?.message || '恢复默认失败' })
    }
  } catch (err) {
    patchQuickEditor({
      notice: `恢复默认失败: ${err instanceof Error ? err.message : '未知错误'}`
    })
  } finally {
    patchQuickEditor({ saving: false })
  }
}

function formatDuration(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`
}

function formatStats(stats: PredictionStats): string {
  const scope = stats.contextMessages !== null ? `${stats.contextMessages}条上下文` : '终端上下文'
  let tokenPart: string
  if (stats.promptTokens !== null && stats.completionTokens !== null) {
    const total = stats.totalTokens ?? stats.promptTokens + stats.completionTokens
    tokenPart = `输入${stats.promptTokens} + 输出${stats.completionTokens} = ${total} tok`
  } else if (stats.totalTokens !== null) {
    tokenPart = `共 ${stats.totalTokens} tok`
  } else {
    tokenPart = `${stats.contextChars}字 · 无usage`
  }
  return `${scope} · ${tokenPart} · ${formatDuration(stats.durationMs)}`
}

function formatGitBreakdown(ws: WorkspaceGitStatus): string {
  const parts: string[] = []
  if (ws.staged > 0) parts.push(`暂存 ${ws.staged}`)
  if (ws.modified > 0) parts.push(`修改 ${ws.modified}`)
  if (ws.untracked > 0) parts.push(`新增 ${ws.untracked}`)
  if (ws.ahead > 0) parts.push(`↑${ws.ahead}`)
  if (ws.behind > 0) parts.push(`↓${ws.behind}`)
  return parts.join(' · ')
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) {
    const k = n / 1_000
    return k >= 100 && Number.isInteger(k) ? `${k}k` : `${k.toFixed(1)}k`
  }
  return String(Math.round(n))
}

function getContextHealth(
  ctx: ConversationContextUsage | null
): { label: string; tone: 'success' | 'warning' | 'danger'; strong: boolean } | null {
  if (!ctx || !ctx.available || ctx.usedTokens <= 0) return null
  if (ctx.source === 'dsh') {
    if ((ctx.usedPercent !== null && ctx.usedPercent >= 80) || ctx.usedTokens >= 240_000) {
      return { label: '临近压缩', tone: 'danger', strong: true }
    }
    if ((ctx.usedPercent !== null && ctx.usedPercent >= 50) || ctx.usedTokens >= 180_000) {
      return { label: '较高', tone: 'warning', strong: true }
    }
    if (ctx.usedTokens >= 120_000) {
      return { label: '偏高', tone: 'warning', strong: false }
    }
    return { label: '健康', tone: 'success', strong: false }
  }
  if ((ctx.usedPercent !== null && ctx.usedPercent >= 80) || ctx.usedTokens >= 400_000) {
    return { label: '即将压缩', tone: 'danger', strong: true }
  }
  if ((ctx.usedPercent !== null && ctx.usedPercent >= 50) || ctx.usedTokens >= 250_000) {
    return { label: '建议压缩', tone: 'warning', strong: true }
  }
  if (ctx.usedTokens >= 150_000) {
    return { label: '偏高', tone: 'warning', strong: false }
  }
  return { label: '健康', tone: 'success', strong: false }
}

function formatTelemetryLine(ctx: ConversationContextUsage): string {
  const parts: string[] = []
  if (ctx.cacheHitPercent !== null) parts.push(`缓存 ${Math.round(ctx.cacheHitPercent)}%`)
  if (ctx.lastTtftMs !== null) parts.push(`首字 ${formatDuration(ctx.lastTtftMs)}`)
  if (ctx.turnCount > 0) parts.push(`${ctx.turnCount}轮`)
  if (ctx.toolCount > 0) parts.push(`${ctx.toolCount}工具`)
  if (ctx.compactions > 0) parts.push(`压缩${ctx.compactions}次`)
  return parts.join(' · ')
}

function formatWorkspaceSummary(ws: WorkspaceGitStatus | null): {
  text: string
  tone: 'neutral' | 'success' | 'warning'
} {
  if (!ws) return { text: '读取中…', tone: 'neutral' }
  if (ws.unavailable) return { text: '状态不可用', tone: 'neutral' }
  if (!ws.isGit) return { text: '非 Git', tone: 'neutral' }
  if (ws.dirtyTotal === 0) {
    const syncParts: string[] = []
    if (ws.ahead > 0) syncParts.push(`↑${ws.ahead}`)
    if (ws.behind > 0) syncParts.push(`↓${ws.behind}`)
    const sync = syncParts.length > 0 ? ` ${syncParts.join(' ')}` : ''
    return { text: `工作区干净${sync}`, tone: 'success' }
  }
  const breakdown = formatGitBreakdown(ws)
  return {
    text: breakdown ? `${ws.dirtyTotal} 未提交（${breakdown}）` : `${ws.dirtyTotal} 未提交`,
    tone: 'warning'
  }
}

function ContextCard(props: {
  s: PanelSnapshot
  ws: WorkspaceGitStatus | null
  ctx: ConversationContextUsage | null
  sessions: WorkspaceSessionItem[]
  isBusy: boolean
  activeConfirmKey: string
}): OrcaNode {
  const { s, ws, ctx, sessions, isBusy, activeConfirmKey } = props
  const health = getContextHealth(ctx)
  const strongTone: 'warning' | 'danger' | null =
    health?.strong && (health.tone === 'danger' || health.tone === 'warning') ? health.tone : null
  const cardBorder: boolean | 'warning' | 'danger' = strongTone ?? true
  const telemetryLine = ctx && ctx.available ? formatTelemetryLine(ctx) : ''
  const wsSummary = formatWorkspaceSummary(ws)
  const contextAction = s.contextAction ?? null
  const expectedConfirmKey = makeActionKey(
    s.workspaceKey ?? null,
    s.activeSessionId ?? null,
    contextAction
  )
  const isConfirming = Boolean(expectedConfirmKey) && activeConfirmKey === expectedConfirmKey
  const actionVariant: 'solid' | 'outline' =
    isConfirming || (contextAction && strongTone) ? 'solid' : 'outline'
  const actionTone: 'neutral' | 'warning' | 'danger' = isConfirming
    ? strongTone === 'danger'
      ? 'danger'
      : 'warning'
    : contextAction && strongTone
      ? strongTone
      : 'neutral'

  return (
    <Box border={cardBorder} radius="md" padding="sm" background="card" gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center">
          <Text size="sm" weight="semibold">
            当前上下文
          </Text>
          {health ? <Badge tone={health.tone}>{health.label}</Badge> : null}
        </Row>
        <Row gap="xs" align="center">
          {contextAction ? (
            <Button
              size="xs"
              variant={actionVariant}
              tone={actionTone}
              disabled={isBusy || s.status === 'working' || s.quasiCompacting}
              tooltip={
                s.quasiCompacting
                  ? '正在执行准压缩接力…'
                  : s.status === 'working'
                    ? 'AI 正在回复，结束后可操作'
                    : contextAction.command === 'dsh-quasi-compact'
                      ? isConfirming
                        ? '再次点击将生成交接摘要并自动新开 DSH 会话接力（Bot 会话自动复制）'
                        : '两步确认后执行准压缩：生成摘要并开启干净 DSH 会话接力'
                      : isConfirming
                        ? `再次点击将向 ${contextAction.agent} 发送 ${contextAction.command}`
                        : `两步确认后发送 ${contextAction.command}（压缩当前上下文）`
              }
              onPress={() =>
                void handleContextAction(
                  s.workspaceKey ?? null,
                  s.activeSessionId ?? null,
                  contextAction
                )
              }
            >
              {s.quasiCompacting
                ? '压缩中…'
                : isConfirming
                  ? contextAction.confirmLabel
                  : contextAction.label}
            </Button>
          ) : null}
          <IconButton
            icon="refresh"
            label="刷新上下文与工作区"
            size="xs"
            variant="ghost"
            disabled={isBusy}
            onPress={() => void handleRefreshWorkspace()}
          />
        </Row>
      </Row>

      {sessions.length > 1 ? (
        <Row gap="xs" wrap>
          {sessions.slice(0, 4).map((sess) => (
            <Button
              key={sess.orcaSessionId}
              size="xs"
              variant={sess.active ? 'solid' : 'outline'}
              tone={sess.active ? 'accent' : 'neutral'}
              disabled={isBusy || s.quasiCompacting}
              tooltip={`切换到此会话：${sess.label}`}
              onPress={() => {
                if (!sess.active) void handleSelectSession(sess.orcaSessionId)
              }}
            >
              {sess.label}
            </Button>
          ))}
        </Row>
      ) : null}

      {ctx && ctx.available ? (
        <Stack gap="xs">
          <Row justify="between" align="center" gap="xs">
            <Text size="sm" weight="semibold" tone={strongTone ?? undefined}>
              {ctx.maxTokens > 0
                ? `${formatTokens(ctx.usedTokens)} / ${formatTokens(ctx.maxTokens)}`
                : formatTokens(ctx.usedTokens)}
            </Text>
            <Text muted size="xs">
              {ctx.usedPercent !== null && ctx.freeTokens !== null
                ? `${ctx.usedPercent.toFixed(1)}% · 剩 ${formatTokens(ctx.freeTokens)}`
                : '容量上限未知'}
            </Text>
          </Row>

          {ctx.usedPercent !== null ? (
            <Progress
              label="上下文占用率"
              labelHidden
              value={Math.max(0, Math.min(100, Math.round(ctx.usedPercent)))}
            />
          ) : null}

          {ctx.models.length > 1 ? (
            <Row justify="between" align="center" gap="xs" wrap>
              {ctx.models.map((m, idx) => (
                <Text key={`${m.shortName}-${idx}`} muted size="xs">
                  {m.usedPercent !== null
                    ? `${m.shortName} ${formatTokens(m.usedTokens)} (${Math.round(m.usedPercent)}%)`
                    : `${m.shortName} ${formatTokens(m.usedTokens)}`}
                </Text>
              ))}
            </Row>
          ) : ctx.modelLabel ? (
            <Text muted size="xs">
              模型 {ctx.modelLabel}
            </Text>
          ) : null}

          {telemetryLine ? (
            <Text muted size="xs">
              {telemetryLine}
            </Text>
          ) : null}

          {ctx.categories.length > 0 ? (
            <Collapsible title="查看上下文组成" defaultOpen={false}>
              <KeyValue
                label="上下文分类占用"
                items={ctx.categories.map((cat) => ({
                  label: cat.label,
                  value:
                    cat.percent !== null
                      ? `${formatTokens(cat.tokens)} (${cat.percent.toFixed(1)}%)`
                      : formatTokens(cat.tokens)
                }))}
              />
            </Collapsible>
          ) : null}
        </Stack>
      ) : (
        <Text muted size="xs">
          {ctx?.unavailableReason || '读取当前会话上下文…'}
        </Text>
      )}

      <Separator />

      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center" wrap>
          <Text size="xs" weight="medium">
            {ws?.workspaceName || '工作区'}
          </Text>
          {ws?.branch ? (
            <Text muted size="xs">
              · {ws.branch}
            </Text>
          ) : null}
          <Text
            size="xs"
            tone={wsSummary.tone === 'neutral' ? undefined : wsSummary.tone}
            muted={wsSummary.tone === 'neutral'}
          >
            · {wsSummary.text}
          </Text>
        </Row>
        {ws && ws.terminalCount > 0 ? (
          <Text muted size="xs">
            {ws.terminalCount} 终端
          </Text>
        ) : null}
      </Row>
    </Box>
  )
}

function QuickPromptsCard(props: { s: PanelSnapshot; quickPrompts: string[]; isBusy: boolean }): OrcaNode {
  const { quickPrompts, isBusy } = props
  const qe = read(quickEditor)
  return (
    <Box border radius="md" padding="sm" background="card" gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Text size="xs" weight="semibold">
          常用指令
        </Text>
        <Row gap="xs" align="center">
          <Button
            size="xs"
            variant="ghost"
            tooltip={qe.mode === 'send' ? '点击切换为「先填入草稿」' : '点击切换为「一键直接发送」'}
            onPress={() => patchQuickEditor({ mode: qe.mode === 'send' ? 'draft' : 'send' })}
          >
            {qe.mode === 'send' ? '点按直发' : '点按填草稿'}
          </Button>
          <IconButton
            icon="settings"
            label={qe.open ? '收起常用指令设置' : '管理常用指令'}
            size="xs"
            variant={qe.open ? 'solid' : 'ghost'}
            tone={qe.open ? 'accent' : 'neutral'}
            disabled={isBusy}
            onPress={() => {
              const next = !qe.open
              patchQuickEditor({ open: next, notice: '', ...(next ? { draft: '' } : {}) })
            }}
          />
        </Row>
      </Row>
      {qe.open ? (
        <Stack gap="xs">
          <Row gap="xs" align="center">
            <Box grow>
              <Input
                label="新增常用指令"
                labelHidden
                value={qe.draft}
                placeholder="输入新指令，回车或点添加…"
                maxLength={80}
                disabled={qe.saving}
                onChange={(v) => patchQuickEditor({ draft: v })}
                onSubmit={(v) => void handleAddQuickPrompt(v)}
              />
            </Box>
            <Button
              size="xs"
              variant="solid"
              tone="accent"
              icon="add"
              disabled={qe.saving || !qe.draft.trim()}
              onPress={() => void handleAddQuickPrompt(qe.draft)}
            >
              添加
            </Button>
          </Row>
          <Box direction="column" gap="xs" maxHeight={180} scroll="y">
            {quickPrompts.map((prompt) => (
              <Row key={prompt} justify="between" align="center" gap="xs">
                <Text size="xs" truncate>
                  {prompt}
                </Text>
                <IconButton
                  icon="close"
                  label={`删除 ${prompt}`}
                  size="xs"
                  variant="ghost"
                  disabled={qe.saving}
                  onPress={() => void handleRemoveQuickPrompt(prompt)}
                />
              </Row>
            ))}
          </Box>
          {qe.notice ? (
            <Text size="xs" tone="warning">
              {qe.notice}
            </Text>
          ) : null}
          <Row justify="between" align="center" gap="xs">
            <Text muted size="xs">
              {`共 ${quickPrompts.length}/12 条`}
            </Text>
            <Row gap="xs" align="center">
              <Button
                size="xs"
                variant="ghost"
                disabled={qe.saving}
                onPress={() => void handleResetQuickPrompts()}
              >
                恢复默认
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={qe.saving}
                onPress={() => patchQuickEditor({ open: false, notice: '' })}
              >
                完成
              </Button>
            </Row>
          </Row>
        </Stack>
      ) : (
        <Row gap="xs" wrap>
          {quickPrompts.map((prompt) => (
            <Button
              key={prompt}
              size="xs"
              variant="outline"
              disabled={isBusy}
              tooltip={qe.mode === 'send' ? `直接发送：${prompt}` : `填入草稿：${prompt}`}
              onPress={() => {
                if (qe.mode === 'send') {
                  void handleSend(props.s, prompt)
                } else {
                  set(draft, prompt)
                  flashFeedback('已填入底部草稿')
                }
              }}
            >
              {prompt}
            </Button>
          ))}
        </Row>
      )}
    </Box>
  )
}

function PinnedCard(props: {
  s: PanelSnapshot
  pinned: string[]
  targetKind: 'chat' | 'terminal' | null
  isBusy: boolean
}): OrcaNode {
  const { pinned, targetKind, isBusy } = props
  return (
    <Box border radius="md" padding="sm" background="card" gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center">
          <Text size="xs" weight="semibold">
            备选夹
          </Text>
          {pinned.length > 0 ? <Badge tone="neutral">{pinned.length}</Badge> : null}
        </Row>
        {pinned.length > 0 ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={isBusy}
            onPress={() => void handleUnpin(undefined, true)}
          >
            清空
          </Button>
        ) : null}
      </Row>
      {pinned.length === 0 ? (
        <Text muted size="xs">
          点下方预测卡片 ☆ 钉住留存，避免下轮被刷掉
        </Text>
      ) : (
        <Box direction="column" gap="xs" maxHeight={200} scroll="y">
          {pinned.map((item) => (
            <Box key={item} border radius="sm" padding="xs" background="muted" gap="xs">
              <Text size="xs">{item}</Text>
              <Row justify="between" align="center" gap="xs">
                <Row gap="xs" align="center">
                  <Button
                    size="xs"
                    variant="outline"
                    icon={targetKind === 'terminal' ? 'terminal' : 'play'}
                    disabled={isBusy}
                    onPress={() => void handleSend(props.s, item, false, true)}
                  >
                    {targetKind === 'terminal' ? '填入' : '发送'}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    icon="edit"
                    disabled={isBusy}
                    onPress={() => set(draft, item)}
                  >
                    编辑
                  </Button>
                </Row>
                <IconButton
                  icon="close"
                  label="移除备选"
                  size="xs"
                  variant="ghost"
                  disabled={isBusy}
                  onPress={() => void handleUnpin(item, false)}
                />
              </Row>
            </Box>
          ))}
        </Box>
      )}
    </Box>
  )
}

function ModelSettingsCard(): OrcaNode {
  const cfg = read(modelSettings)
  const cfgBusy = cfg.testing || cfg.saving
  return (
    <Box border="accent" radius="md" padding="sm" background="card" gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Text size="xs" weight="semibold">
          模型接口设置
        </Text>
        <IconButton
          icon="close"
          label="关闭设置"
          size="xs"
          variant="ghost"
          disabled={cfgBusy}
          onPress={() => patchModelSettings({ open: false })}
        />
      </Row>
      <Input
        label="接口地址 (Base URL)"
        value={cfg.baseUrl}
        placeholder="http://127.0.0.1:8000/v1"
        disabled={cfgBusy}
        onChange={(v) => patchModelSettings({ baseUrl: v })}
        onSubmit={() => void handleSaveSettings(true)}
      />
      <Input
        label="模型名 (Model)"
        value={cfg.model}
        placeholder="qw38"
        disabled={cfgBusy}
        onChange={(v) => patchModelSettings({ model: v })}
        onSubmit={() => void handleSaveSettings(true)}
      />
      {cfg.models.length > 0 ? (
        <Stack gap="xs">
          <Text muted size="xs">
            点击选择服务端模型：
          </Text>
          <Row gap="xs" wrap>
            {cfg.models.slice(0, 10).map((m) => (
              <Button
                key={m}
                size="xs"
                variant={m === cfg.model ? 'solid' : 'outline'}
                tone={m === cfg.model ? 'accent' : 'neutral'}
                disabled={cfgBusy}
                onPress={() => patchModelSettings({ model: m })}
              >
                {m}
              </Button>
            ))}
          </Row>
        </Stack>
      ) : null}
      <Input
        label="API Key (可选)"
        type="password"
        value={cfg.apiKey}
        placeholder={cfg.hasFallbackKey ? '留空将沿用本机 OMLX_API_KEY' : '免鉴权服务（如 Ollama）可留空'}
        disabled={cfgBusy}
        onChange={(v) => patchModelSettings({ apiKey: v })}
        onSubmit={() => void handleSaveSettings(true)}
      />
      {cfg.notice ? (
        <Text
          size="xs"
          tone={cfg.notice.tone === 'neutral' ? undefined : cfg.notice.tone}
          muted={cfg.notice.tone === 'neutral'}
        >
          {cfg.notice.text}
        </Text>
      ) : null}
      <Row justify="between" align="center" gap="xs">
        <Button
          size="xs"
          variant="outline"
          icon="plug"
          disabled={cfgBusy || !cfg.baseUrl.trim()}
          onPress={() => void handleTestConnection()}
        >
          {cfg.testing ? '测试中…' : '测试连接'}
        </Button>
        <Button
          size="xs"
          variant="solid"
          tone="accent"
          icon="check"
          disabled={cfgBusy || !cfg.baseUrl.trim()}
          onPress={() => void handleSaveSettings(true)}
        >
          {cfg.saving ? '保存中…' : '保存并重试'}
        </Button>
      </Row>
    </Box>
  )
}

function PredictionSection(props: {
  s: PanelSnapshot
  pinnedSet: Set<string>
  isBusy: boolean
}): OrcaNode {
  const { s, pinnedSet, isBusy } = props
  const draftValue = read(draft)
  const toastState = read(toast)
  const copiedValue = read(copiedText)
  const isSettingsOpen = read(modelSettings).open
  const workerNotice = s.notice
  const modKey = s.modKey ?? 'Ctrl/Cmd'
  const isConfigError =
    s.status === 'error' && (s.errorKind === 'connection' || s.errorKind === 'model')
  const statusTone =
    s.status === 'ready' ? 'accent' : s.status === 'error' ? 'warning' : 'neutral'
  const badgeLabel =
    s.status === 'loading'
      ? '生成中'
      : s.status === 'working'
        ? '等待回复'
        : s.status === 'error'
          ? '异常'
          : s.status === 'ready'
            ? s.model
            : '空闲'
  const orderedSuggestions = s.suggestions.map((text, idx) => ({ text, idx })).reverse()

  return (
    <Stack gap="md">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center">
          <Heading level={3}>下一步预测</Heading>
          <Badge tone={statusTone}>{badgeLabel}</Badge>
        </Row>
        <Row gap="xs" align="center">
          <IconButton
            icon="settings"
            label={isSettingsOpen ? '收起模型设置' : '模型接口设置'}
            size="xs"
            variant={isSettingsOpen ? 'solid' : 'ghost'}
            tone={isSettingsOpen ? 'accent' : isConfigError ? 'warning' : 'neutral'}
            disabled={isBusy}
            onPress={() => void handleToggleSettings()}
          />
          <IconButton
            icon="refresh"
            label="重新预测"
            size="xs"
            variant="ghost"
            disabled={isBusy || s.status === 'loading'}
            onPress={() => void handleRefresh()}
          />
        </Row>
      </Row>

      {isSettingsOpen ? ModelSettingsCard() : null}

      {s.status === 'loading' || s.status === 'working' ? (
        <Box border radius="md" padding="sm" background="card">
          <Row gap="xs" align="center">
            {s.status === 'loading' ? <Spinner label="生成预测中" labelHidden /> : null}
            <Text muted size="xs">
              {s.status === 'working' ? 'AI 正在回复，结束后自动预测…' : '正在用本地模型预测下一句…'}
            </Text>
          </Row>
        </Box>
      ) : orderedSuggestions.length > 0 ? (
        <Stack gap="xs">
          {orderedSuggestions.map(({ text, idx }) => (
            <Box
              key={idx}
              border={idx === s.selectedIndex ? 'accent' : true}
              radius="md"
              padding="sm"
              background="card"
              gap="xs"
            >
              <Text size="sm">{text}</Text>
              <Row gap="xs" align="center" justify="between">
                <Row gap="xs" align="center">
                  <Button
                    size="xs"
                    variant="solid"
                    tone="accent"
                    icon={s.targetKind === 'terminal' ? 'terminal' : 'play'}
                    disabled={isBusy}
                    onPress={() => void handleSend(s, text)}
                  >
                    {s.targetKind === 'terminal' ? '填入草稿' : '发送'}
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    icon="edit"
                    disabled={isBusy}
                    onPress={() => set(draft, text)}
                  >
                    编辑
                  </Button>
                </Row>
                <Row gap="xs" align="center">
                  <IconButton
                    icon="star"
                    label={pinnedSet.has(text) ? '取消钉住' : '钉住到备选夹'}
                    size="xs"
                    variant="ghost"
                    tone={pinnedSet.has(text) ? 'accent' : 'neutral'}
                    disabled={isBusy}
                    onPress={() => void handleTogglePin(text)}
                  />
                  <IconButton
                    icon={copiedValue === text ? 'check' : 'copy'}
                    label={copiedValue === text ? '已复制' : '复制'}
                    size="xs"
                    variant="ghost"
                    tone={copiedValue === text ? 'success' : 'neutral'}
                    disabled={isBusy}
                    onPress={() => void handleCopy(text)}
                  />
                </Row>
              </Row>
            </Box>
          ))}
        </Stack>
      ) : isConfigError ? null : (
        <EmptyState
          icon="lightbulb"
          title="暂无预测"
          description="本轮回复结束后自动生成，或点刷新按钮立即预测。"
        />
      )}

      {isConfigError ? (
        <Box border="warning" radius="md" padding="sm" background="card" gap="xs">
          <Row justify="between" align="center" gap="xs">
            <Text size="xs" tone="warning">
              {workerNotice || '预测模型连接失败'}
            </Text>
            <Button
              size="xs"
              variant={isSettingsOpen ? 'outline' : 'solid'}
              tone="warning"
              icon="settings"
              disabled={isBusy}
              onPress={() => void handleToggleSettings()}
            >
              {isSettingsOpen ? '收起设置' : '设置模型'}
            </Button>
          </Row>
          {s.baseUrl ? (
            <Text muted size="xs">
              {`当前地址: ${s.baseUrl} · 模型: ${s.model}`}
            </Text>
          ) : null}
        </Box>
      ) : workerNotice ? (
        <Text size="xs" tone={s.status === 'error' ? 'warning' : 'accent'}>
          {workerNotice}
        </Text>
      ) : null}

      <Separator />

      <Stack gap="xs">
        <Textarea
          label="编辑草稿"
          labelHidden
          rows={2}
          value={draftValue}
          placeholder={`点卡片「编辑」可在这里改两字再发（${modKey}+Enter 发送）`}
          onChange={(v) => set(draft, v)}
          onSubmit={(v) => void handleSend(s, v, true)}
        />
        <Row justify="between" align="center" gap="xs">
          <Text
            size="xs"
            tone={toastState.text ? toastState.tone : undefined}
            muted={!toastState.text}
            truncate
          >
            {toastState.text || `${modKey}+Enter 发送 · 点右上角⚙换模型`}
          </Text>
          <Button
            size="xs"
            variant="outline"
            icon="play"
            disabled={isBusy || !draftValue.trim()}
            onPress={() => void handleSend(s, draftValue, true)}
          >
            发送草稿
          </Button>
        </Row>
        {s.status === 'ready' && s.stats ? (
          <Text muted size="xs">
            {formatStats(s.stats)}
          </Text>
        ) : null}
      </Stack>
    </Stack>
  )
}

export default function Panel() {
  const s = read(state)
  const isBusy = read(busy)
  const activeConfirmKey = read(confirmKey)

  const quickPrompts =
    Array.isArray(s.quickPrompts) && s.quickPrompts.length > 0
      ? s.quickPrompts
      : DEFAULT_QUICK_PROMPTS
  const pinned = Array.isArray(s.pinned) ? s.pinned : []

  return (
    <Box direction="column" grow shrink={false} justify="between" gap="md">
      <Stack gap="sm">
        {ContextCard({
          s,
          ws: s.workspace ?? null,
          ctx: s.contextUsage ?? null,
          sessions: Array.isArray(s.sessions) ? s.sessions : [],
          isBusy,
          activeConfirmKey
        })}
        {QuickPromptsCard({ s, quickPrompts, isBusy })}
        {PinnedCard({ s, pinned, targetKind: s.targetKind, isBusy })}
      </Stack>

      {PredictionSection({ s, pinnedSet: new Set(pinned), isBusy })}
    </Box>
  )
}
