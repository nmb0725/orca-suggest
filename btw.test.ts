import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import * as panel from './panel'
import {
  createEmptySnapshot,
  filterMainConversationMessages,
  formatBtwPrompt,
  isBtwPrompt
} from './shared'

const baseSnapshot = {
  ...createEmptySnapshot(),
  status: 'ready' as const,
  targetKind: 'chat' as const,
  workspaceKey: 'ws-1',
  activeSessionId: 'chat-1',
  suggestions: ['继续推进', '这里有什么边界风险？', '跑一下测试']
}

test('btw helpers detect, normalize and filter side questions from history', () => {
  assert.equal(isBtwPrompt('/btw 怎么回事'), true)
  assert.equal(isBtwPrompt('  /BTW\n换个说法'), true)
  assert.equal(isBtwPrompt('/btw'), true)
  assert.equal(isBtwPrompt('/btwextra'), false)
  assert.equal(isBtwPrompt('普通消息'), false)

  assert.equal(formatBtwPrompt('刚才为什么这样改？'), '/btw 刚才为什么这样改？')
  assert.equal(formatBtwPrompt('/btw 刚才为什么这样改？'), '/btw 刚才为什么这样改？')
  assert.equal(formatBtwPrompt('  /BTW   第一行\n第二行  '), '/btw 第一行\n第二行')
  assert.equal(formatBtwPrompt('/btw'), '')
  assert.equal(formatBtwPrompt('  /btw   '), '')
  assert.equal(formatBtwPrompt('   '), '')

  const mainMessages = filterMainConversationMessages([
    { role: 'user', text: '帮我改 A' },
    { role: 'assistant', text: '已改完 A' },
    { role: 'user', text: '/btw 刚才改了哪几行？' },
    { role: 'assistant', text: '改了第 10 行' },
    { role: 'user', text: '/BTW 再解释一下' },
    { role: 'assistant', text: '这里是为了避开空指针' },
    { role: 'user', text: '继续改 B' },
    { role: 'assistant', text: '已改完 B' },
    { role: 'user', text: '/btw 还在思考中' }
  ])
  assert.deepEqual(mainMessages, [
    { role: 'user', text: '帮我改 A' },
    { role: 'assistant', text: '已改完 A' },
    { role: 'user', text: '继续改 B' },
    { role: 'assistant', text: '已改完 B' }
  ])

  assert.deepEqual(
    filterMainConversationMessages([
      { role: 'user', text: '/btw 只问旁路问题' },
      { role: 'assistant', text: '旁路回答' }
    ]),
    []
  )
})

test('prediction card slims edit into an icon and adds /btw actions for chat targets', async () => {
  const calls: Array<{ name: string; input: unknown }> = []
  let failDraftBtw = false
  const host = mockHost({
    requests: {
      'suggest.get': baseSnapshot,
      'suggest.sendBtw': (input: unknown) => {
        calls.push({ name: 'suggest.sendBtw', input })
        return failDraftBtw
          ? { ok: false, message: '当前会话拒绝接收 /btw' }
          : { ok: true, message: '已发送 /btw' }
      }
    }
  })
  const ui = await mount(panel, { host })
  try {
    // Labeled edit button is replaced by icon buttons labeled "填入草稿编辑".
    assert.equal(ui.find({ text: '编辑' }), null)
    const editButtons = ui.findAll({ type: 'IconButton', label: '填入草稿编辑' })
    const draftBox = ui.find({ type: 'Textarea', label: '编辑草稿' })!
    assert.equal(editButtons.length, 3)

    // 3 suggestion cards + 1 bottom draft button.
    const btwButtons = ui.findAll({ text: '支线' })
    assert.equal(btwButtons.length, 4)
    for (const btn of btwButtons) {
      assert.equal(btn.props.icon, 'branch')
    }

    // Bottom draft 支线 starts disabled.
    assert.equal(btwButtons[3].props.disabled, true)

    // Clicking the card edit icon fills the bottom draft textarea.
    await ui.press(editButtons[0])
    assert.equal(ui.valueOf(draftBox), '跑一下测试')

    // Bare "/btw" keeps bottom 支线 disabled.
    await ui.type(draftBox, '/btw   ', { replace: true })
    assert.equal(ui.findAll({ text: '支线' })[3].props.disabled, true)

    // Card 支线 invokes suggest.sendBtw with expected target and text.
    await ui.press(ui.findAll({ text: '支线' })[0])
    assert.deepEqual(calls[0], {
      name: 'suggest.sendBtw',
      input: {
        expectedWorkspaceKey: 'ws-1',
        expectedSessionId: 'chat-1',
        expectedThreadId: '',
        text: '跑一下测试'
      }
    })

    // Failed draft 支线 keeps draft text; successful draft 支线 clears it.
    await ui.type(draftBox, '刚才那个边界是什么？', { replace: true })
    failDraftBtw = true
    await ui.press(ui.findAll({ text: '支线' })[3])
    assert.equal(ui.valueOf(draftBox), '刚才那个边界是什么？')

    failDraftBtw = false
    await ui.press(ui.findAll({ text: '支线' })[3])
    assert.equal(ui.valueOf(draftBox), '')
    assert.deepEqual(calls[2].input, {
      expectedWorkspaceKey: 'ws-1',
      expectedSessionId: 'chat-1',
      expectedThreadId: '',
      text: '刚才那个边界是什么？'
    })
    assert.deepEqual(ui.errors, [])
  } finally {
    await ui.unmount()
  }
})

test('terminal target hides /btw buttons on prediction cards and draft bar', async () => {
  const host = mockHost({
    requests: {
      'suggest.get': { ...baseSnapshot, targetKind: 'terminal' }
    }
  })
  const ui = await mount(panel, { host })
  try {
    assert.equal(ui.findAll({ text: '支线' }).length, 0)
    assert.ok(ui.find({ text: '填入草稿' }))
    assert.equal(ui.findAll({ type: 'IconButton', label: '填入草稿编辑' }).length, 3)
    assert.deepEqual(ui.errors, [])
  } finally {
    await ui.unmount()
  }
})

test('worker preserves predictions during /btw, filters /btw from context, and handles edge cases', async () => {
  const originalExecFile = childProcess.execFile
  const originalFetch = globalThis.fetch
  const sends: string[][] = []
  const fetchBodies: string[] = []
  let fetchReply = ['顺势推进', '检查边界', '跑测试']
  let entries: Array<{ kind: string; role: string; text: string }> = [
    { kind: 'message', role: 'user', text: '帮我重构 helper' },
    { kind: 'message', role: 'assistant', text: '已完成重构' }
  ]
  let currentAgents: Array<Record<string, unknown>> = [
    {
      kind: 'chat',
      agent: 'dsh',
      orcaSessionId: 'chat-1',
      hostId: 'local',
      paneKey: 'structured-agent-session-chat-1:pane-1',
      title: 'Main Chat',
      state: 'done',
      updatedAt: 10
    }
  ]
  let sendReply: unknown = { ok: true, result: { status: 'accepted' } }
  let onSend: (() => Promise<void> | void) | undefined

  childProcess.execFile = ((
    _bin: string,
    args: string[],
    _options: unknown,
    done: (err: unknown, output?: unknown) => void
  ) => {
    if (args[0] === 'agent' && args[1] === 'list') {
      done(null, { stdout: JSON.stringify({ ok: true, result: { agents: currentAgents } }) })
      return
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      done(null, { stdout: JSON.stringify({ ok: true, result: { entries } }) })
      return
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      sends.push(args)
      Promise.resolve(onSend?.()).then(
        () => done(null, { stdout: JSON.stringify(sendReply) }),
        done
      )
      return
    }
    done(null, { stdout: JSON.stringify({ ok: true, result: { agents: [] } }) })
  }) as unknown as typeof childProcess.execFile
  syncBuiltinESMExports()

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    fetchBodies.push(typeof init?.body === 'string' ? init.body : '')
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify({ suggestions: fetchReply }) } }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
      })
    } as Response
  }) as typeof globalThis.fetch

  const worker = await import('./worker').finally(() => {
    childProcess.execFile = originalExecFile
    syncBuiltinESMExports()
  })

  const context = {
    workspaceId: 'ws-btw',
    displayName: 'ws-btw',
    branch: 'main',
    terminals: [{ id: 'term-1', title: 'bash' }]
  }
  const host = mockHost({
    settings: { apiKey: 'test', baseUrl: 'http://127.0.0.1:8000/v1', model: 'qw38' },
    results: {
      'workspace.readContext': context,
      'workspace.list': { workspaces: [], truncated: false },
      'agents.list': { agents: [] }
    }
  })

  const run = await mountWorker(worker, { host })
  try {
    await run.request('suggest.selectSession', { orcaSessionId: 'chat-1' })
    const initial = await run.request('suggest.refresh') as {
      status: string
      targetKind: string | null
      suggestions: string[]
    }
    assert.equal(initial.status, 'ready')
    assert.equal(initial.targetKind, 'chat')
    assert.deepEqual(initial.suggestions, ['顺势推进', '检查边界', '跑测试'])
    const initialFetches = fetchBodies.length
    assert.ok(initialFetches >= 1)

    // Pin a /btw prompt and send via suggest.send to verify routing + unpin.
    await run.request('suggest.pin', { text: '/btw 为什么这样设计？' })
    const sendViaMain = await run.request('suggest.send', {
      expectedWorkspaceKey: 'ws-btw',
      expectedSessionId: 'chat-1',
      text: '/btw 为什么这样设计？',
      unpin: true
    }) as { ok: boolean; message: string }
    assert.equal(sendViaMain.ok, true)
    assert.equal(sendViaMain.message, '已发送支线（/btw）')
    assert.equal(sends[0][3], '/btw 为什么这样设计？')

    // Simulated working event from /btw keeps predictions visible.
    await run.emit('agent.status.changed', {
      workspaceId: 'ws-btw',
      paneKey: 'structured-agent-session-chat-1:pane-1',
      state: 'working',
      receivedAt: Date.now()
    })
    let snap = await run.request('suggest.get') as {
      status: string
      targetKind: string | null
      suggestions: string[]
      pinned: string[]
    }
    assert.equal(snap.status, 'ready')
    assert.equal(snap.targetKind, 'chat')
    assert.deepEqual(snap.suggestions, ['顺势推进', '检查边界', '跑测试'])
    assert.deepEqual(snap.pinned, [])

    // When /btw finishes, agent read contains the /btw Q&A, yet predictions stay unchanged without refetch.
    entries = [
      ...entries,
      { kind: 'message', role: 'user', text: '/btw 为什么这样设计？' },
      { kind: 'message', role: 'assistant', text: '为了避免状态竞态' }
    ]
    await run.emit('agent.status.changed', {
      workspaceId: 'ws-btw',
      paneKey: 'structured-agent-session-chat-1:pane-1',
      state: 'done',
      receivedAt: Date.now()
    })
    await delay(500)
    assert.equal(fetchBodies.length, initialFetches)
    snap = await run.request('suggest.get') as {
      status: string
      targetKind: string | null
      suggestions: string[]
      pinned: string[]
    }
    assert.equal(snap.status, 'ready')
    assert.deepEqual(snap.suggestions, ['顺势推进', '检查边界', '跑测试'])

    // Subsequent real turn refreshes predictions and excludes /btw chatter from prompt text.
    entries = [
      ...entries,
      { kind: 'message', role: 'user', text: '再补个单测' },
      { kind: 'message', role: 'assistant', text: '单测已经补好' }
    ]
    fetchReply = ['跑全量检查', '检查 diff', '提交改动']
    await run.emit('agent.status.changed', {
      workspaceId: 'ws-btw',
      paneKey: 'structured-agent-session-chat-1:pane-1',
      state: 'working',
      receivedAt: Date.now()
    })
    snap = await run.request('suggest.get') as typeof snap
    assert.equal(snap.status, 'working')
    assert.equal(snap.targetKind, 'chat')

    await run.emit('agent.status.changed', {
      workspaceId: 'ws-btw',
      paneKey: 'structured-agent-session-chat-1:pane-1',
      state: 'done',
      receivedAt: Date.now()
    })
    await delay(500)
    assert.equal(fetchBodies.length, initialFetches + 1)
    assert.ok(fetchBodies[initialFetches].includes('单测已经补好'))
    assert.ok(!fetchBodies[initialFetches].includes('为什么这样设计'))
    assert.ok(!fetchBodies[initialFetches].includes('为了避免状态竞态'))
    snap = await run.request('suggest.get') as typeof snap
    assert.equal(snap.status, 'ready')
    assert.deepEqual(snap.suggestions, ['跑全量检查', '检查 diff', '提交改动'])

    // Empty / bare "/btw" is rejected.
    const bareRes = await run.request('suggest.sendBtw', {
      expectedWorkspaceKey: 'ws-btw',
      expectedSessionId: 'chat-1',
      text: '/btw   '
    }) as { ok: boolean; message: string }
    assert.equal(bareRes.ok, false)
    assert.match(bareRes.message, /请输入要追问的内容/)

    // Refused send returns failure and rolls back the guard so a later working event clears cache.
    sendReply = { ok: false, result: { status: 'refused', message: 'busy refused' } }
    const refused = await run.request('suggest.sendBtw', {
      expectedWorkspaceKey: 'ws-btw',
      expectedSessionId: 'chat-1',
      text: '测试拒绝'
    }) as { ok: boolean; message: string }
    assert.equal(refused.ok, false)
    assert.equal(refused.message, 'busy refused')

    await run.emit('agent.status.changed', {
      workspaceId: 'ws-btw',
      paneKey: 'structured-agent-session-chat-1:pane-1',
      state: 'working',
      receivedAt: Date.now()
    })
    snap = await run.request('suggest.get') as typeof snap
    assert.equal(snap.status, 'working')

    // Sending /btw while chat is already working reports queued without suppressing the main turn.
    currentAgents = [{ ...currentAgents[0], state: 'working' }]
    sendReply = { ok: true, result: { status: 'queued' } }
    const queued = await run.request('suggest.sendBtw', {
      expectedWorkspaceKey: 'ws-btw',
      expectedSessionId: 'chat-1',
      text: '顺便问下'
    }) as { ok: boolean; message: string }
    assert.equal(queued.ok, true)
    assert.equal(queued.message, '已加入支线队列（/btw）')

    // Queued race: if a real turn emits working while /btw is in-flight, rollback restores working state.
    currentAgents = [{ ...currentAgents[0], state: 'done' }]
    await run.emit('agent.status.changed', {
      workspaceId: 'ws-btw',
      paneKey: 'structured-agent-session-chat-1:pane-1',
      state: 'done',
      receivedAt: Date.now()
    })
    await delay(500)
    onSend = async () => {
      await run.emit('agent.status.changed', {
        workspaceId: 'ws-btw',
        paneKey: 'structured-agent-session-chat-1:pane-1',
        state: 'working',
        receivedAt: Date.now()
      })
    }
    const raced = await run.request('suggest.sendBtw', {
      expectedWorkspaceKey: 'ws-btw',
      expectedSessionId: 'chat-1',
      text: '竞态测试'
    }) as { ok: boolean; message: string }
    onSend = undefined
    assert.equal(raced.ok, true)
    assert.equal(raced.message, '已加入支线队列（/btw）')
    snap = await run.request('suggest.get') as typeof snap
    assert.equal(snap.status, 'working')

    // Terminal target rejects /btw.
    host.respond('agents.list', {
      agents: [{ terminalId: 'term-1', title: 'bash', agent: 'codex', state: 'done', stateStartedAt: 1, sessionId: 'term-session-1' }]
    })
    currentAgents = [
      {
        kind: 'terminal',
        agent: 'codex',
        orcaSessionId: 'term-session-1',
        hostId: 'local',
        paneKey: 'term-pane:1',
        title: 'Terminal Codex',
        state: 'done',
        updatedAt: 20
      }
    ]
    await run.request('suggest.refreshWorkspace')
    await run.request('suggest.selectSession', { orcaSessionId: 'term-session-1' })
    const termSnap = await run.request('suggest.get') as {
      targetKind: string | null
      contextUsage?: { threadId?: string } | null
    }
    assert.equal(termSnap.targetKind, 'terminal')
    const termRes = await run.request('suggest.sendBtw', {
      expectedWorkspaceKey: 'ws-btw',
      expectedSessionId: 'term-session-1',
      expectedThreadId: termSnap.contextUsage?.threadId ?? '',
      text: '终端追问'
    }) as { ok: boolean; message: string }
    assert.equal(termRes.ok, false)
    assert.equal(termRes.message, '支线（/btw）仅支持聊天会话')
  } finally {
    globalThis.fetch = originalFetch
    await run.deactivate()
  }
})
