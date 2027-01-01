import childProcess from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mount, mountWorker, test, type TestPanel } from 'orca/testing'
import { dshModelOptions, matchesDshHelperModel } from './dsh-context'
import * as panel from './panel'
import {
  createEmptySnapshot,
  formatShortHelperModel,
  helperRoute,
  isSupportedHelperModel
} from './shared'

const picker = { label: '轻量模型' }
const openSettings = { label: '管理常用指令' }
const snapshot = { ...createEmptySnapshot(), helperModel: 'omlx/qw38', workspaceKey: 'one' }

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
    assert.equal(ui.find({ text: '检查改动' })?.props.tooltip, '后台新建轻量会话（flash）并发送：检查改动')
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
    await ui.press({ label: '刷新模型列表' })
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

test('helper routes normalize agents and reject malformed @ settings', () => {
  assert.deepEqual(helperRoute('@default'), { kind: 'default', agent: '', model: '' })
  assert.deepEqual(helperRoute('  @DEFAULT  '), { kind: 'default', agent: '', model: '' })
  assert.deepEqual(helperRoute('@DSH/omlx/qw38'), { kind: 'dsh', agent: 'dsh', model: 'omlx/qw38' })
  assert.deepEqual(helperRoute('@dsh'), { kind: 'dsh', agent: 'dsh', model: '' })
  assert.deepEqual(helperRoute('@Codex/vendor/mini'), { kind: 'agent', agent: 'codex', model: 'vendor/mini' })
  assert.deepEqual(helperRoute('@Trae'), { kind: 'agent', agent: 'trae', model: '' })
  assert.deepEqual(helperRoute('omlx/qw38'), { kind: 'dsh', agent: 'dsh', model: 'omlx/qw38' })
  assert.deepEqual(helperRoute(''), { kind: 'dsh', agent: 'dsh', model: '' })
  for (const invalid of [
    '@',
    '@bad/',
    '@default/foo',
    '@bad agent/x',
    '@codex//model',
    `@codex/${'x'.repeat(250)}`,
    'a'.repeat(257)
  ]) {
    assert.equal(helperRoute(invalid).kind, 'invalid', invalid)
    assert.equal(isSupportedHelperModel(invalid), false, invalid)
  }
  assert.equal(isSupportedHelperModel('@default'), true)
  assert.equal(formatShortHelperModel(' @default '), 'Orca 默认')
  assert.equal(formatShortHelperModel('@dsh/omlx/qw38'), 'qw38')
  assert.equal(formatShortHelperModel('@Codex/vendor/mini'), 'mini')
  assert.equal(formatShortHelperModel('@codex'), 'codex 默认')
  assert.equal(formatShortHelperModel(''), 'DSH')
  assert.equal(formatShortHelperModel('@codex/foo/'), '无效模型')
})

test('picker hides the DSH default option when the catalog has no DSH models', async () => {
  const host = mockHost({ requests: {
    'suggest.get': { ...snapshot, helperModel: '@default' },
    'suggest.listHelperModels': {
      models: [
        { value: '@codex', label: 'codex · 默认模型' },
        { value: '@codex/vendor/mini', label: 'codex · Mini' }
      ],
      message: ''
    }
  } })
  const ui = await mount(panel, { host })
  try {
    await ui.press(openSettings)
    const values = modelValues(ui)
    assert.ok(values.includes('model:@default'))
    assert.ok(!values.includes('model:'))
    assert.ok(values.includes('model:@codex'))
    assert.ok(values.includes('model:@codex/vendor/mini'))
    assert.deepEqual(ui.errors, [])
  } finally {
    await ui.unmount()
  }
})

test('opening and refreshing load the catalog, selecting saves without changing the pin', async () => {
  const requests: unknown[] = []
  const saved: string[] = []
  const pinned = {
    ...snapshot,
    helperTarget: {
      mode: 'pinned', pinnedSessionId: 'chat', resolvedSessionId: 'chat',
      model: snapshot.helperModel, sessions: [{ orcaSessionId: 'chat', label: 'Chat' }]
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
    await ui.press({ label: '刷新模型列表' })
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
    assert.ok(ui.find({ text: /无法获取模型/ }))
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

test('worker handles helper catalogs, @default, routing and non-DSH session reuse', async () => {
  // The worker captures promisify(execFile) on import. Keep the test off the live Orca CLI.
  const queries: string[] = []
  let onQuery: (() => Promise<void>) | undefined
  let onInstalled: (() => Promise<void>) | undefined
  const launches: string[][] = []
  const sends: string[][] = []
  let launchSeq = 0
  let modelReply: unknown = {
    ok: false,
    error: { message: 'catalog unavailable' },
    result: { models: [] }
  }
  let installedReply: unknown = { ok: true, result: { agents: [] } }
  let listReply: unknown = { ok: true, result: { agents: [] } }
  let launchReply: () => unknown = () => {
    launchSeq++
    if (launchSeq === 1) {
      return {
        ok: true,
        result: {
          launch: {
            outcome: {
              kind: 'structured',
              handle: `structured-agent-session-launched-${launchSeq}`
            }
          }
        }
      }
    }
    if (launchSeq === 2) {
      return {
        ok: true,
        result: {
          outcome: {
            kind: 'structured',
            handle: `structured-agent-session-launched-${launchSeq}:pane-1`
          }
        }
      }
    }
    return { ok: true, result: { orcaSessionId: `launched-${launchSeq}` } }
  }
  let sendReply: unknown = { ok: true, result: { status: 'sent' } }
  const chat = (orcaSessionId: string, agent: string, updatedAt = 1, state = 'done') => ({
    kind: 'chat',
    agent,
    orcaSessionId,
    hostId: 'local',
    paneKey: `structured-agent-session-${orcaSessionId}:pane`,
    title: orcaSessionId,
    state,
    updatedAt
  })
  const original = childProcess.execFile
  childProcess.execFile = ((
    _bin: string, args: string[], _options: unknown, done: (err: unknown, output?: unknown) => void
  ) => {
    if (args[0] === 'agent' && args[1] === 'models') {
      queries.push(args[args.indexOf('--worktree') + 1])
      if (onQuery) {
        void onQuery().then(
          () => done(null, { stdout: '{"ok":true,"result":[]}' }),
          done
        )
        return
      }
    }
    if (args[0] === 'agent' && args[1] === 'installed' && onInstalled) {
      void onInstalled().then(
        () => done(null, { stdout: JSON.stringify(installedReply) }),
        done
      )
      return
    }
    if (args[0] === 'agent' && args[1] === 'launch') launches.push(args)
    if (args[0] === 'agent' && args[1] === 'send') sends.push(args)
    let reply: unknown
    if (args[0] === 'agent' && args[1] === 'models') reply = modelReply
    else if (args[0] === 'agent' && args[1] === 'installed') reply = installedReply
    else if (args[0] === 'agent' && args[1] === 'list') reply = listReply
    else if (args[0] === 'agent' && args[1] === 'launch') reply = launchReply()
    else if (args[0] === 'agent' && args[1] === 'send') reply = sendReply
    else reply = { ok: true, result: { agents: [] } }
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
    settings: { apiKey: 'test', helperModel: '@bad/' },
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
  const prevUserDataDir = process.env.ORCA_USER_DATA_DIR
  const dataDir = mkdtempSync(join(tmpdir(), 'orca-suggest-db-'))
  try {
    const list = (expectedWorkspaceKey: string) =>
      run.request('suggest.listHelperModels', { expectedWorkspaceKey }) as Promise<{ message: string; models: { value: string }[] }>
    const saveModel = (helperModel: string) =>
      run.request('suggest.saveQuickPrompts', { helperModel }) as Promise<{ ok: boolean; message?: string }>
    const sendHelper = (expectedWorkspaceKey: string, text = 'test') =>
      run.request('suggest.sendHelper', { text, expectedWorkspaceKey }) as Promise<{ ok?: boolean; message?: string }>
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
    modelReply = { ok: true, result: [
      { agent: 'codex', models: [{ id: 'vendor/mini', label: 'Mini' }] }
    ] }
    const catalog = await list('local')
    assert.deepEqual(catalog.models, [{ value: '@codex/vendor/mini', label: 'codex · Mini' }])
    await saveModel(catalog.models[0].value)
    assert.ok((await sendHelper('local')).ok)
    assert.equal(launches.length, 1)
    const launch = launches[0]
    assert.equal(launch[launch.indexOf('--agent') + 1], 'codex')
    assert.equal(launch[launch.indexOf('--model') + 1], 'vendor/mini')

    // Reuse the launched non-DSH chat, even before `agent list` indexes it.
    listReply = { ok: true, result: { agents: [
      chat('other-codex', 'codex', 1)
    ] } }
    const reused = await sendHelper('local')
    assert.ok(reused.ok)
    assert.equal(launches.length, 1)
    assert.equal(sends.length, 1)
    assert.equal(sends[0][0], 'agent')
    assert.equal(sends[0][1], 'send')
    assert.equal(sends[0][2], 'orca_session_id:launched-1')
    listReply = { ok: true, result: { agents: [
      chat('other-codex', 'codex', 1),
      chat('launched-1', 'codex', 2)
    ] } }
    assert.ok((await sendHelper('local')).ok)
    assert.equal(launches.length, 1)
    assert.equal(sends.length, 2)
    assert.equal(sends[1][2], 'orca_session_id:launched-1')

    // Changing the saved model drops the old non-DSH handle instead of reusing it.
    assert.ok((await saveModel('@codex/other/model')).ok)
    assert.ok((await sendHelper('local')).ok)
    assert.equal(launches.length, 2)
    assert.equal(launches[1][launches[1].indexOf('--model') + 1], 'other/model')
    assert.equal(sends.length, 2)

    // A transient agent-list failure must keep the handle for the next successful click.
    listReply = { ok: false, error: { message: 'list failed' }, result: {} }
    const listFailed = await sendHelper('local')
    assert.equal(listFailed.ok, false)
    assert.match(listFailed.message ?? '', /无法获取当前工作区会话/)
    assert.equal(launches.length, 2)
    assert.equal(sends.length, 2)
    listReply = { ok: true, result: { agents: [chat('launched-2', 'codex', 3)] } }
    assert.ok((await sendHelper('local')).ok)
    assert.equal(launches.length, 2)
    assert.equal(sends.length, 3)
    assert.equal(sends[2][2], 'orca_session_id:launched-2')

    // Uppercase agent names and @dsh/... route to the normalized agent and stripped model.
    assert.ok((await saveModel('@DSH/omlx/qw38')).ok)
    listReply = { ok: true, result: { agents: [] } }
    assert.ok((await sendHelper('local')).ok)
    assert.equal(launches.length, 3)
    const dshLaunch = launches[2]
    assert.equal(dshLaunch[dshLaunch.indexOf('--agent') + 1], 'dsh')
    assert.equal(dshLaunch[dshLaunch.indexOf('--model') + 1], 'omlx/qw38')

    // Catalog parsing tolerates malformed entries, dedupes and adds installed agent defaults.
    installedReply = { ok: true, result: { agents: [
      { id: 'codex', default: false },
      { id: 'trae', default: false },
      { id: 'dsh', default: true },
      { id: 'Bad Agent', default: false },
      { id: 'codex', default: false }
    ] } }
    modelReply = { ok: true, result: [
      null,
      { agent: null, models: [] },
      { agent: 'dsh', models: [null, { id: 'omlx/qw38', label: 'Qw38' }, { id: '@bad/x' }] },
      { agent: 'Codex', models: [
        null,
        { id: 'vendor/mini', label: 'Mini' },
        { id: 'vendor/mini', label: 'Dup' },
        { id: '   ' },
        { id: 'bad model', label: 'Bad' },
        { id: 'x'.repeat(300), label: 'Too long' }
      ] },
      { agent: 'bad agent', models: [{ id: 'x' }] },
      { agent: 'copilot', models: 'oops' }
    ] }
    const malformed = await list('local')
    assert.deepEqual(malformed.models, [
      { value: '@codex', label: 'codex · 默认模型' },
      { value: '@trae', label: 'trae · 默认模型' },
      { value: 'omlx/qw38', label: 'omlx · Qw38' },
      { value: '@codex/vendor/mini', label: 'codex · Mini' }
    ])
    const invalidSaved = await saveModel('@bad/')
    assert.equal(invalidSaved.ok, false)
    assert.match(invalidSaved.message ?? '', /模型格式无效/)
    const tooLongSaved = await saveModel(`@codex/${'x'.repeat(260)}`)
    assert.equal(tooLongSaved.ok, false)
    assert.match(tooLongSaved.message ?? '', /不能超过 256/)

    // @agent (no model) launches that agent's default model.
    assert.ok((await saveModel('@trae')).ok)
    listReply = { ok: true, result: { agents: [] } }
    assert.ok((await sendHelper('local')).ok)
    assert.equal(launches.length, 4)
    const traeLaunch = launches[3]
    assert.equal(traeLaunch[traeLaunch.indexOf('--agent') + 1], 'trae')
    assert.ok(!traeLaunch.includes('--model'))

    // @default resolves Orca's default agent defensively and fails cleanly.
    assert.ok((await saveModel('@default')).ok)
    installedReply = { ok: false, error: { message: 'installed unavailable' }, result: {} }
    const installedFailed = await sendHelper('local')
    assert.equal(installedFailed.ok, false)
    assert.match(installedFailed.message ?? '', /无法获取 Orca 默认 Agent/)
    installedReply = { ok: true, result: { agents: [{ id: 'codex', default: false }] } }
    const noDefault = await sendHelper('local')
    assert.equal(noDefault.ok, false)
    assert.match(noDefault.message ?? '', /未找到 Orca 默认 Agent/)
    assert.equal(launches.length, 4)
    installedReply = { ok: true, result: { agents: [{ id: 'dsh', default: true }] } }
    assert.ok((await sendHelper('local')).ok)
    assert.equal(launches.length, 5)
    const defaultLaunch = launches[4]
    assert.equal(defaultLaunch[defaultLaunch.indexOf('--agent') + 1], 'dsh')
    assert.ok(!defaultLaunch.includes('--model'))

    // A model change while waiting for `agent installed` cancels the old launch.
    assert.ok((await saveModel('@trae')).ok)
    assert.ok((await saveModel('@default')).ok)
    let installedStarted!: () => void
    let releaseInstalled!: () => void
    const started = new Promise<void>((resolve) => { installedStarted = resolve })
    const released = new Promise<void>((resolve) => { releaseInstalled = resolve })
    onInstalled = async () => {
      installedStarted()
      await released
    }
    const pendingSend = sendHelper('local', 'race')
    await started
    assert.ok((await saveModel('@codex/vendor/mini')).ok)
    releaseInstalled()
    const raced = await pendingSend
    assert.equal(raced.ok, false)
    assert.match(raced.message ?? '', /轻量模型已变更/)
    assert.equal(launches.length, 5)
    onInstalled = undefined

    // A terminal fallback handle must be ignored by chat session ID extraction.
    const defaultLaunchReply = launchReply
    launchReply = () => {
      launchSeq++
      return { ok: true, result: { outcome: { kind: 'terminal', handle: 'term-99' } } }
    }
    assert.ok((await saveModel('@codex/term-check')).ok)
    listReply = { ok: true, result: { agents: [] } }
    assert.ok((await sendHelper('local')).ok)
    const afterTerm = await run.request('suggest.get') as {
      helperTarget?: { resolvedSessionId?: string | null }
    }
    assert.equal(afterTerm.helperTarget?.resolvedSessionId, null)
    launchReply = defaultLaunchReply

    // DB-backed non-DSH model reuse (@pi/omlx/qw38) skips active chat and matches exact model.
    const sqliteMod = await import('node:sqlite' as string) as {
      DatabaseSync: new (path: string) => {
        exec(sql: string): void
        prepare(sql: string): { run(...args: string[]): void }
        close(): void
      }
    }
    const piMatchId = '11111111-1111-4111-8111-111111111111'
    const piOtherId = '22222222-2222-4222-8222-222222222222'
    const activeAgyId = '33333333-3333-4333-8333-333333333333'
    const db = new sqliteMod.DatabaseSync(join(dataDir, 'agent-session-domain.db'))
    try {
      db.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT)')
      const insert = db.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
      insert.run(piMatchId, JSON.stringify({ provider: 'pi', options: { model: 'omlx/qw38' } }))
      insert.run(piOtherId, JSON.stringify({ provider: 'pi', options: { model: 'omlx/other' } }))
      insert.run(activeAgyId, JSON.stringify({ provider: 'antigravity', options: { model: 'gemini-pro-orchestrator-neon' } }))
    } finally {
      db.close()
    }
    process.env.ORCA_USER_DATA_DIR = dataDir
    listReply = {
      ok: true,
      result: {
        agents: [
          chat(activeAgyId, 'antigravity', 300),
          chat(piMatchId, 'pi', 200),
          chat(piOtherId, 'pi', 250)
        ]
      }
    }
    const launchesBeforePi = launches.length
    const sendsBeforePi = sends.length
    assert.ok((await saveModel('@pi/omlx/qw38')).ok)
    await run.request('suggest.refreshWorkspace')
    assert.ok((await sendHelper('local')).ok)
    assert.equal(launches.length, launchesBeforePi)
    assert.equal(sends.length, sendsBeforePi + 1)
    assert.equal(sends[sends.length - 1][2], `orca_session_id:${piMatchId}`)

    // Background helper agent.status.changed refreshes helperTarget.resolvedState to done.
    const workingSnap = await run.request('suggest.get') as {
      helperTarget?: { resolvedSessionId?: string | null; resolvedState?: string | null }
    }
    assert.equal(workingSnap.helperTarget?.resolvedSessionId, piMatchId)
    assert.equal(workingSnap.helperTarget?.resolvedState, 'working')
    await run.emit('agent.status.changed', {
      workspaceId: 'local',
      paneKey: `structured-agent-session-${piMatchId}:pane`,
      state: 'done',
      receivedAt: Date.now()
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const doneSnap = await run.request('suggest.get') as {
      helperTarget?: { resolvedSessionId?: string | null; resolvedState?: string | null }
    }
    assert.equal(doneSnap.helperTarget?.resolvedSessionId, piMatchId)
    assert.equal(doneSnap.helperTarget?.resolvedState, 'done')

    // Active-chat protection: never hijack an active matching pi chat.
    listReply = { ok: true, result: { agents: [chat(piMatchId, 'pi', 400)] } }
    await run.request('suggest.refreshWorkspace')
    assert.ok((await saveModel('@codex/reset-helper')).ok)
    assert.ok((await saveModel('@pi/omlx/qw38')).ok)
    const launchesBeforeActiveGuard = launches.length
    assert.ok((await sendHelper('local')).ok)
    assert.equal(launches.length, launchesBeforeActiveGuard + 1)

    // A late catalog reply cannot replace the current workspace.
    onQuery = () => run.emit('workspace.changed', { context: null })
    assert.match((await list('local')).message, /工作区已切换/)
  } finally {
    if (prevUserDataDir === undefined) delete process.env.ORCA_USER_DATA_DIR
    else process.env.ORCA_USER_DATA_DIR = prevUserDataDir
    await run.deactivate()
    rmSync(botDir, { recursive: true, force: true })
    rmSync(dataDir, { recursive: true, force: true })
  }
})
