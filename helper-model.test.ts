import childProcess from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mount, mountWorker, test, type TestPanel } from 'orca/testing'
import { dshModelOptions, matchesDshHelperModel } from './dsh-context'
import * as panel from './panel'
import { createEmptySnapshot } from './shared'

const picker = { label: '轻量模型 (DSH)' }
const openSettings = { label: '管理常用指令' }
const snapshot = { ...createEmptySnapshot(), workspaceKey: 'one' }

function modelValues(ui: TestPanel) {
  const options = ui.find(picker)?.props.options as { value: string }[]
  return options.map((option) => option.value)
}

test('badge and dispatch tooltip use the saved model before the target resolves', async () => {
  const host = mockHost({ requests: {
    'suggest.get': { ...snapshot, helperModel: 'jx/flash', helperQuickPrompts: ['检查改动'] }
  } })
  const ui = await mount(panel, { host })
  try {
    assert.ok(ui.find({ text: '新建 flash' }))
    assert.equal(ui.find({ text: '检查改动' })?.props.tooltip, '后台新建 DSH（flash）并发送：检查改动')
  } finally {
    await ui.unmount()
  }
})

test('reselecting the saved model discards custom input without saving', async () => {
  let saves = 0
  const host = mockHost({ requests: {
    'suggest.get': snapshot,
    'suggest.listHelperModels': { models: [], message: '' },
    'suggest.saveQuickPrompts': () => {
      saves++
      return { ok: true }
    }
  } })
  const ui = await mount(panel, { host })
  try {
    await ui.press(openSettings)
    await ui.select(picker, 'custom')
    await ui.type({ label: '自定义模型 ID' }, 'other/model', { replace: true })
    await ui.select(picker, 'model:omlx/qw38')
    assert.equal(ui.find({ label: '自定义模型 ID' }), null)
    assert.equal(saves, 0)
  } finally {
    await ui.unmount()
  }
})

test('keep the last catalog on failure only within its workspace, even across close and reopen', async () => {
  let attempt = 0
  const host = mockHost({ requests: {
    'suggest.get': snapshot,
    'suggest.listHelperModels': () => {
      attempt++
      if (attempt === 1) return { ok: true, models: [{ value: 'a/flash', label: 'Flash' }], message: '' }
      if (attempt === 2) throw new Error('timeout')
      return { ok: false, models: [], message: '刷新失败' }
    }
  } })
  const ui = await mount(panel, { host })
  try {
    await ui.press(openSettings)
    await ui.press({ label: '刷新 DSH 模型列表' })
    assert.ok(modelValues(ui).includes('model:a/flash'))
    await ui.press({ label: '收起常用指令设置' })
    await ui.press(openSettings)
    assert.ok(ui.find({ text: '刷新失败' }))
    assert.ok(modelValues(ui).includes('model:a/flash'))
    await ui.press({ text: '完成' })
    await ui.post('suggest.state', { ...snapshot, workspaceKey: 'two' })
    await ui.press(openSettings)
    assert.ok(!modelValues(ui).includes('model:a/flash'))
    assert.equal(attempt, 4)
    assert.deepEqual(ui.errors, [])
  } finally {
    await ui.unmount()
  }
})

test('DSH model IDs retain the provider and nested model path', () => {
  const models = dshModelOptions([
    { id: '["a","org/flash"]', label: 'Flash' },
    { id: 'a/org/flash' },
    { id: ['b', 'org/flash'], label: 'Flash' },
    { id: 'bare' },
    { id: '[bad' },
    null
  ])
  assert.deepEqual(models, [
    { value: 'a/org/flash', label: 'a · Flash' },
    { value: 'b/org/flash', label: 'b · Flash' },
    { value: 'bare', label: 'bare' }
  ])
  const session = { provider: 'a', model: 'org/flash' }
  assert.ok(matchesDshHelperModel(session, models[0].value))
  assert.ok(!matchesDshHelperModel(session, models[1].value))
})

test('opening and refreshing load the catalog, selecting saves without changing the pin', async () => {
  const requests: unknown[] = []
  const saved: string[] = []
  const pinned = {
    ...snapshot,
    helperTarget: {
      mode: 'pinned', pinnedSessionId: 'chat', resolvedSessionId: 'chat',
      model: snapshot.helperModel, dshSessions: [{ orcaSessionId: 'chat', label: 'Chat' }]
    }
  }
  const host = mockHost({ requests: {
    'suggest.get': pinned,
    'suggest.listHelperModels': (input: unknown) => {
      requests.push(input)
      return { models: [{ value: 'jx/flash', label: 'jx · Flash' }], message: '' }
    },
    'suggest.saveQuickPrompts': ({ helperModel }: { helperModel: string }) => {
      saved.push(helperModel)
      return { ok: true, snapshot: { ...pinned, helperModel } }
    }
  } })
  const ui = await mount(panel, { host })
  try {
    assert.equal(requests.length, 0)
    await ui.press(openSettings)
    assert.equal(ui.valueOf(picker), 'model:omlx/qw38')
    await ui.press({ label: '刷新 DSH 模型列表' })
    assert.deepEqual(requests, [{ expectedWorkspaceKey: 'one' }, { expectedWorkspaceKey: 'one' }])
    await ui.select(picker, 'model:jx/flash')
    assert.equal(ui.valueOf(picker), 'model:jx/flash')
    assert.equal(ui.valueOf({ label: '当前工作区轻量会话' }), 'chat')
    assert.ok(ui.find({ text: /切回「自动匹配」/ }))
    await ui.select(picker, 'model:')
    assert.deepEqual(saved, ['jx/flash', ''])
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    await ui.unmount()
  }
})

test('custom input works without a catalog and retains edits after a failed save', async () => {
  let attempts = 0
  const host = mockHost({ requests: {
    'suggest.get': snapshot,
    'suggest.listHelperModels': () => { throw new Error('unsupported') },
    'suggest.saveQuickPrompts': ({ helperModel }: { helperModel: string }) =>
      ++attempts === 1 ? { ok: false, message: '保存失败' } : { ok: true, snapshot: { ...snapshot, helperModel } }
  } })
  const ui = await mount(panel, { host })
  try {
    await ui.press(openSettings)
    assert.ok(ui.find({ text: /无法获取 DSH 模型/ }))
    await ui.select(picker, 'custom')
    const input = { label: '自定义模型 ID' }
    await ui.type(input, 'local/new', { replace: true, submit: true })
    assert.equal(ui.valueOf(input), 'local/new')
    assert.ok(ui.find({ text: '保存失败' }))
    await ui.press({ text: '保存' })
    assert.equal(ui.valueOf(picker), 'model:local/new')
    assert.deepEqual(ui.errors, [])
  } finally {
    await ui.unmount()
  }
})

test('late replies cannot replace the new workspace catalog', async () => {
  let started!: () => void
  const pending = new Promise<void>((resolve) => { started = resolve })
  let finish!: () => void
  const delayed = new Promise<void>((resolve) => { finish = resolve })
  const host = mockHost({ requests: {
    'suggest.get': snapshot,
    'suggest.listHelperModels': async ({ expectedWorkspaceKey }: { expectedWorkspaceKey: string }) => {
      if (expectedWorkspaceKey === 'one') {
        started()
        await delayed
        return { models: [{ value: 'a/old', label: 'Old' }], message: '' }
      }
      finish()
      return { models: [{ value: 'b/new', label: 'New' }], message: '' }
    },
    'suggest.saveQuickPrompts': { ok: false, message: '保存失败' }
  } })
  const ui = await mount(panel, { host })
  const timeout = setTimeout(() => {
    started()
    finish()
  }, 1000)
  try {
    const loading = ui.press(openSettings)
    await pending
    await Promise.all([loading, ui.post('suggest.state', { ...snapshot, workspaceKey: 'two' })])
    await ui.select(picker, 'model:b/new')
    assert.equal(ui.valueOf(picker), 'model:omlx/qw38')
    assert.ok(ui.find({ text: '保存失败' }))
    assert.deepEqual(ui.errors, [])
  } finally {
    clearTimeout(timeout)
    await ui.unmount()
  }
})

test('worker waits for workspace eligibility, refreshes the saved target and reports CLI failure', async () => {
  // The worker captures promisify(execFile) on import. Keep the test off the live Orca CLI.
  const queries: string[] = []
  let onQuery: (() => Promise<void>) | undefined
  const original = childProcess.execFile
  childProcess.execFile = ((
    _bin: string, args: string[], _options: unknown, done: (err: unknown, output?: unknown) => void
  ) => {
    const listing = args[1] === 'models'
    if (listing) queries.push(args[args.indexOf('--worktree') + 1])
    if (listing && onQuery) {
      void onQuery().then(
        () => done(null, { stdout: '{"ok":true,"result":{"models":[{"id":"stale"}]}}' }),
        done
      )
      return
    }
    const reply = listing
      ? { ok: false, error: { message: 'catalog unavailable' }, result: { models: [] } }
      : { ok: true, result: { agents: [] } }
    done(null, { stdout: JSON.stringify(reply) })
  }) as unknown as typeof childProcess.execFile
  syncBuiltinESMExports()
  const worker = await import('./worker').finally(() => {
    childProcess.execFile = original
    syncBuiltinESMExports()
  })
  const context = { workspaceId: 'remote', displayName: 'remote', branch: '', terminals: [] }
  const botDir = mkdtempSync(join(tmpdir(), 'orca-suggest-bot-'))
  writeFileSync(join(botDir, 'bot.json'), '{}')
  const host = mockHost({
    settings: { apiKey: 'test', helperModel: 'a/old' },
    results: {
      'workspace.readContext': context,
      'workspace.list': {
        workspaces: [
          { id: 'remote', hostId: 'ssh:test', path: '/remote', name: 'remote', branch: null, kind: 'folder' },
          { id: 'bot', hostId: 'local', path: botDir, name: 'bot', branch: null, kind: 'folder' }
        ],
        truncated: false
      },
      'agents.list': { agents: [] }
    }
  })
  const run = await mountWorker(worker, { host })
  try {
    const list = (expectedWorkspaceKey: string) =>
      run.request('suggest.listHelperModels', { expectedWorkspaceKey }) as Promise<{ message: string }>
    const switchTo = async (workspaceId: string) => {
      const next = { ...context, workspaceId, displayName: workspaceId }
      host.respond('workspace.readContext', next)
      await run.emit('workspace.changed', { context: next })
    }
    assert.match((await list('remote')).message, /远程工作区/)
    assert.match((await list('other')).message, /工作区已切换/)
    await switchTo('bot')
    assert.match((await list('bot')).message, /Bot 工作区/)
    assert.deepEqual(queries, [])

    const reads = host.callsOf('workspace.readContext').length
    const previous = run.request('suggest.refreshWorkspace')
    const saved = await run.request('suggest.saveQuickPrompts', { helperModel: 'b/new' }) as {
      ok: boolean; snapshot: { helperModel: string; helperTarget: { model: string } }
    }
    await previous
    assert.ok(host.callsOf('workspace.readContext').length >= reads + 2)
    assert.ok(saved.ok)
    assert.equal(host.data().settings.helperModel, 'b/new')
    assert.equal(saved.snapshot.helperModel, 'b/new')
    assert.equal(saved.snapshot.helperTarget.model, 'b/new')
    await switchTo('local')
    assert.match((await list('local')).message, /无法获取/)
    assert.deepEqual(queries, ['local'])
    assert.ok(run.logs.some((line) => line.includes('catalog unavailable')))
    onQuery = () => run.emit('workspace.changed', { context: null })
    assert.match((await list('local')).message, /工作区已切换/)
  } finally {
    await run.deactivate()
    rmSync(botDir, { recursive: true, force: true })
  }
})
