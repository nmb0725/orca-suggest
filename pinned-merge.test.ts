import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import * as panel from './panel'
import {
  appendDraftPrompt,
  createEmptySnapshot,
  mergePinnedPrompts
} from './shared'

const baseSnapshot = {
  ...createEmptySnapshot(),
  status: 'ready' as const,
  targetKind: 'chat' as const,
  workspaceKey: 'ws-merge',
  activeSessionId: 'chat-1',
  suggestions: []
}

test('mergePinnedPrompts reverses newest-first order and appendDraftPrompt preserves existing draft', () => {
  assert.equal(mergePinnedPrompts([]), '')
  assert.equal(mergePinnedPrompts(['  ', '']), '')
  assert.equal(mergePinnedPrompts(['唯一一条']), '唯一一条')
  assert.equal(
    mergePinnedPrompts(['第二条', '第一条']),
    '1. 第一条\n2. 第二条'
  )
  assert.equal(
    mergePinnedPrompts(['  第三条 ', '第一条', '  ', '第一条', '第二条']),
    '1. 第二条\n2. 第一条\n3. 第三条'
  )

  assert.equal(appendDraftPrompt('', '第一条'), '第一条')
  assert.equal(appendDraftPrompt('   \n  ', '  第一条  '), '第一条')
  assert.equal(appendDraftPrompt('第一条', '第二条'), '第一条\n第二条')
  assert.equal(appendDraftPrompt('第一条\n  ', '第二条'), '第一条\n第二条')
  assert.equal(appendDraftPrompt('第一条', '   '), '第一条')
})

test('shortlist hides merge for one item, appends to draft, and merges 2+ items on send', async () => {
  const sentCalls: unknown[] = []
  const host = mockHost({
    requests: {
      'suggest.get': { ...baseSnapshot, pinned: ['唯一备选'] },
      'suggest.send': (input: unknown) => {
        sentCalls.push(input)
        return { ok: true, message: '已发送' }
      }
    }
  })

  const singleUi = await mount(panel, { host })
  try {
    assert.equal(singleUi.find({ text: '合并发送' }), null)
    const draftBox = singleUi.find({ type: 'Textarea', label: '编辑草稿' })!
    await singleUi.press({ text: '追加草稿' })
    assert.equal(singleUi.valueOf(draftBox), '唯一备选')
    assert.deepEqual(singleUi.errors, [])
  } finally {
    await singleUi.unmount()
  }

  const multiHost = mockHost({
    requests: {
      'suggest.get': { ...baseSnapshot, pinned: ['第二条', '第一条'] },
      'suggest.send': (input: unknown) => {
        sentCalls.push(input)
        return { ok: true, message: '已发送' }
      }
    }
  })
  const multiUi = await mount(panel, { host: multiHost })
  try {
    const appendButtons = multiUi.findAll({ text: '追加草稿' })
    assert.equal(appendButtons.length, 2)
    const draftBox = multiUi.find({ type: 'Textarea', label: '编辑草稿' })!

    await multiUi.press(appendButtons[0])
    assert.equal(multiUi.valueOf(draftBox), '第二条')
    await multiUi.press(appendButtons[1])
    assert.equal(multiUi.valueOf(draftBox), '第二条\n第一条')

    const mergeButton = multiUi.find({ text: '合并发送' })
    assert.ok(mergeButton)
    assert.equal(mergeButton!.props.variant, 'solid')
    assert.equal(mergeButton!.props.tone, 'accent')
    const clearButton = multiUi.find({ type: 'IconButton', label: '清空备选夹' })
    assert.ok(clearButton)
    assert.equal(clearButton!.props.icon, 'delete')
    assert.equal(clearButton!.props.variant, 'ghost')
    assert.equal(clearButton!.props.tone, 'neutral')
    assert.deepEqual(multiUi.warnings, [])
    await multiUi.press(mergeButton!)
    assert.deepEqual(sentCalls, [
      {
        expectedWorkspaceKey: 'ws-merge',
        expectedSessionId: 'chat-1',
        expectedThreadId: '',
        text: '1. 第一条\n2. 第二条',
        unpinItems: ['第二条', '第一条']
      }
    ])
    assert.deepEqual(multiUi.errors, [])
  } finally {
    await multiUi.unmount()
  }

  const termUi = await mount(panel, {
    host: mockHost({
      requests: {
        'suggest.get': {
          ...baseSnapshot,
          targetKind: 'terminal',
          pinned: ['第二条', '第一条']
        }
      }
    })
  })
  try {
    const mergeFillButton = termUi.find({ text: '合并填入' })
    assert.ok(mergeFillButton)
    assert.equal(mergeFillButton!.props.icon, 'terminal')
    assert.deepEqual(termUi.errors, [])
  } finally {
    await termUi.unmount()
  }
})

test('worker unpins only sent unpinItems and preserves pins on failed send', async () => {
  const originalExecFile = childProcess.execFile
  const sends: string[][] = []
  const agents = [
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

  childProcess.execFile = ((
    _bin: string,
    args: string[],
    _options: unknown,
    done: (err: unknown, output?: unknown) => void
  ) => {
    if (args[0] === 'agent' && args[1] === 'list') {
      done(null, { stdout: JSON.stringify({ ok: true, result: { agents } }) })
      return
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      sends.push(args)
      done(null, { stdout: JSON.stringify({ ok: true, result: { status: 'accepted' } }) })
      return
    }
    done(null, { stdout: JSON.stringify({ ok: true, result: { agents: [] } }) })
  }) as unknown as typeof childProcess.execFile
  syncBuiltinESMExports()

  const worker = await import('./worker').finally(() => {
    childProcess.execFile = originalExecFile
    syncBuiltinESMExports()
  })

  const context = {
    workspaceId: 'ws-merge',
    displayName: 'ws-merge',
    branch: 'main',
    terminals: []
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
    await run.request('suggest.pin', { text: 'A' })
    await run.request('suggest.pin', { text: 'B' })
    await run.request('suggest.pin', { text: 'C' })

    // Failed send (wrong session -> TARGET_CHANGED) keeps all pins intact.
    const failed = await run.request('suggest.send', {
      expectedWorkspaceKey: 'ws-merge',
      expectedSessionId: 'wrong-session',
      text: '1. A\n2. B',
      unpinItems: ['B', 'A']
    }) as { ok: boolean }
    assert.equal(failed.ok, false)
    let snap = await run.request('suggest.get') as { pinned: string[] }
    assert.deepEqual(snap.pinned, ['C', 'B', 'A'])

    // Successful merged send removes only unpinItems and keeps C.
    const ok = await run.request('suggest.send', {
      expectedWorkspaceKey: 'ws-merge',
      expectedSessionId: 'chat-1',
      text: '1. A\n2. B',
      unpinItems: ['B', 'A']
    }) as { ok: boolean }
    assert.equal(ok.ok, true)
    assert.equal(sends.length, 1)
    assert.equal(sends[0][3], '1. A\n2. B')
    snap = await run.request('suggest.get') as { pinned: string[] }
    assert.deepEqual(snap.pinned, ['C'])
  } finally {
    await run.deactivate()
  }
})
