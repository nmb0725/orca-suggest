import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
import { assert, mockHost, mount, mountWorker, test } from 'orca/testing'
import * as panel from './panel'
import {
  DEFAULT_THINKING_EFFORT,
  createEmptySnapshot,
  formatThinkingEffortShort,
  getPredictionProfile,
  normalizeThinkingEffort,
  parseSuggestionsFromContent
} from './shared'

test('thinking effort helpers normalize values, build profiles, and strip thinking tags', () => {
  assert.equal(DEFAULT_THINKING_EFFORT, 'off')
  assert.equal(normalizeThinkingEffort('high'), 'high')
  assert.equal(normalizeThinkingEffort('  MEDIUM '), 'medium')
  assert.equal(normalizeThinkingEffort('default'), 'default')
  assert.equal(normalizeThinkingEffort('low'), 'low')
  assert.equal(normalizeThinkingEffort('unknown'), 'off')
  assert.equal(normalizeThinkingEffort(null), 'off')

  assert.equal(formatThinkingEffortShort('off'), '')
  assert.equal(formatThinkingEffortShort('default'), '默认')
  assert.equal(formatThinkingEffortShort('low'), '低')
  assert.equal(formatThinkingEffortShort('medium'), '中')
  assert.equal(formatThinkingEffortShort('high'), '高')

  const off = getPredictionProfile('off')
  assert.equal(off.deep, false)
  assert.equal(off.maxTokens, 300)
  assert.equal(off.timeoutMs, 8000)
  assert.equal(off.temperature, 0.25)
  assert.equal(off.maxContextMessages, 4)
  assert.equal(off.readEntryLimit, 40)
  assert.equal(off.earlierHead, 160)
  assert.equal(off.earlierTail, 190)
  assert.equal(off.latestHead, 650)
  assert.equal(off.latestTail, 950)
  assert.equal(off.terminalLines, 80)
  assert.equal(off.terminalChars, 1600)

  const def = getPredictionProfile('default')
  assert.equal(def.deep, true)
  assert.equal(def.maxTokens, 2560)
  assert.equal(def.timeoutMs, 40000)
  assert.equal(def.maxContextMessages, 6)

  const low = getPredictionProfile('low')
  assert.equal(low.maxTokens, 1536)
  assert.equal(low.timeoutMs, 25000)

  const medium = getPredictionProfile('medium')
  assert.equal(medium.maxTokens, 3072)
  assert.equal(medium.timeoutMs, 45000)

  const high = getPredictionProfile('high')
  assert.equal(high.deep, true)
  assert.equal(high.maxTokens, 6144)
  assert.equal(high.timeoutMs, 65000)
  assert.equal(high.temperature, 0.55)
  assert.equal(high.maxContextMessages, 8)
  assert.equal(high.latestHead, 2000)
  assert.equal(high.latestTail, 3000)

  // Paired <think>...</think>
  assert.deepEqual(
    parseSuggestionsFromContent('<think>先分析约束条件</think>{"suggestions":["A1","A2","A3"]}'),
    ['A1', 'A2', 'A3']
  )
  // Prefilled lone </think>
  assert.deepEqual(
    parseSuggestionsFromContent('推理内容到这里\n</think>\n{"suggestions":["B1","B2","B3"]}'),
    ['B1', 'B2', 'B3']
  )
  // <thinking> and <thought> tags
  assert.deepEqual(
    parseSuggestionsFromContent('<thinking>x</thinking><thought>y</thought>{"suggestions":["C1","C2"]}'),
    ['C1', 'C2']
  )
  // Unclosed <think>
  assert.deepEqual(
    parseSuggestionsFromContent('<think>还没有闭合就截断了{"suggestions":["不应该输出"]}'),
    []
  )
})

test('panel displays thinking effort badge, deep loading text, and saves selected effort', async () => {
  const savedPayloads: unknown[] = []
  const snapshot = {
    ...createEmptySnapshot(),
    status: 'ready' as const,
    targetKind: 'chat' as const,
    workspaceKey: 'ws-1',
    activeSessionId: 'chat-1',
    model: 'qw38',
    thinkingEffort: 'high' as const,
    suggestions: ['带约束推进', '深追问竞态', '定向验证']
  }

  const host = mockHost({
    requests: {
      'suggest.get': snapshot,
      'suggest.getSettings': {
        baseUrl: 'http://127.0.0.1:8000/v1',
        model: 'qw38',
        apiKey: '',
        hasFallbackApiKey: false,
        thinkingEffort: 'off'
      },
      'suggest.saveSettings': (input: unknown) => {
        savedPayloads.push(input)
        return {
          ok: true,
          message: '设置已保存',
          snapshot: { ...snapshot, thinkingEffort: 'high' }
        }
      }
    }
  })

  const ui = await mount(panel, { host })
  try {
    assert.ok(ui.find({ type: 'Badge', text: 'qw38 · 高' }))

    await ui.press(ui.find({ type: 'IconButton', label: '模型接口设置' })!)
    const effortSelect = ui.find({ type: 'Select', label: '思考深度' })!
    assert.equal(ui.valueOf(effortSelect), 'off')
    assert.equal(ui.find({ text: /已启用深度模式/ }), null)

    await ui.select(effortSelect, 'high')
    assert.ok(ui.find({ text: /已启用深度模式/ }))

    await ui.press(ui.find({ type: 'Button', text: '保存并重试' })!)
    assert.equal(savedPayloads.length, 1)
    assert.deepEqual(savedPayloads[0], {
      baseUrl: 'http://127.0.0.1:8000/v1',
      model: 'qw38',
      apiKey: '',
      thinkingEffort: 'high',
      retry: true
    })
    assert.deepEqual(ui.errors, [])
    assert.deepEqual(ui.warnings, [])
  } finally {
    await ui.unmount()
  }

  const loadingHost = mockHost({
    requests: {
      'suggest.get': { ...snapshot, status: 'loading' as const, thinkingEffort: 'medium' as const }
    }
  })
  const loadingUi = await mount(panel, { host: loadingHost })
  try {
    assert.ok(loadingUi.find({ text: '正在深度思考并预测下一句…' }))
    assert.deepEqual(loadingUi.errors, [])
    assert.deepEqual(loadingUi.warnings, [])
  } finally {
    await loadingUi.unmount()
  }
})

test('worker supports thinkingEffort modes, fallbacks, deep context, and truncation notice', async () => {
  const originalExecFile = childProcess.execFile
  const originalFetch = globalThis.fetch
  const fetchBodies: Array<Record<string, unknown>> = []
  const readLimits: string[] = []
  let fetchHandler: (body: Record<string, unknown>) => Response = () =>
    ({
      ok: true,
      json: async () => ({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: JSON.stringify({ suggestions: ['方案一', '方案二', '方案三'] }) }
          }
        ],
        usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 }
      })
    }) as Response

  const longAssistantTail = `START_${'中'.repeat(1800)}_MIDDLE_MARKER_${'尾'.repeat(1200)}_END`
  const entries = [
    { kind: 'message', role: 'user', text: 'MSG_1_EARLIEST' },
    { kind: 'message', role: 'assistant', text: 'MSG_2_REPLY' },
    { kind: 'message', role: 'user', text: 'MSG_3_ASK' },
    { kind: 'message', role: 'assistant', text: 'MSG_4_REPLY' },
    { kind: 'message', role: 'user', text: 'MSG_5_ASK' },
    { kind: 'message', role: 'assistant', text: 'MSG_6_REPLY' },
    { kind: 'message', role: 'user', text: 'MSG_7_ASK' },
    { kind: 'message', role: 'assistant', text: longAssistantTail }
  ]

  childProcess.execFile = ((
    _bin: string,
    args: string[],
    _options: unknown,
    done: (err: unknown, output?: unknown) => void
  ) => {
    if (args[0] === 'agent' && args[1] === 'list') {
      done(null, {
        stdout: JSON.stringify({
          ok: true,
          result: {
            agents: [
              {
                kind: 'chat',
                agent: 'codex',
                orcaSessionId: 'chat-1',
                hostId: 'local',
                paneKey: 'structured-agent-session-chat-1:pane-1',
                title: 'Main',
                state: 'done',
                updatedAt: 10
              }
            ]
          }
        })
      })
      return
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      const limitIdx = args.indexOf('--limit')
      if (limitIdx >= 0 && args[limitIdx + 1]) readLimits.push(args[limitIdx + 1])
      done(null, { stdout: JSON.stringify({ ok: true, result: { entries } }) })
      return
    }
    done(null, { stdout: JSON.stringify({ ok: true, result: { agents: [] } }) })
  }) as unknown as typeof childProcess.execFile
  syncBuiltinESMExports()

  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>
    fetchBodies.push(parsed)
    return fetchHandler(parsed)
  }) as typeof globalThis.fetch

  const worker = await import('./worker').finally(() => {
    childProcess.execFile = originalExecFile
    syncBuiltinESMExports()
  })

  const host = mockHost({
    settings: { apiKey: 'test', baseUrl: 'http://127.0.0.1:8000/v1', model: 'qw38' },
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-te',
        displayName: 'ws-te',
        branch: 'main',
        terminals: []
      },
      'workspace.list': { workspaces: [], truncated: false },
      'agents.list': { agents: [] }
    }
  })

  const run = await mountWorker(worker, { host })
  try {
    await run.request('suggest.selectSession', { orcaSessionId: 'chat-1' })

    // 1. Default 'off' mode preserves legacy behavior and 4-message truncation.
    const offSnap = (await run.request('suggest.refresh')) as {
      status: string
      thinkingEffort: string
    }
    assert.equal(offSnap.status, 'ready')
    assert.equal(offSnap.thinkingEffort, 'off')
    assert.equal(readLimits.at(-1), '40')
    const offBody = fetchBodies.at(-1)!
    assert.equal(offBody.max_tokens, 300)
    assert.equal(offBody.temperature, 0.25)
    assert.deepEqual(offBody.chat_template_kwargs, { enable_thinking: false })
    assert.equal('reasoning_effort' in offBody, false)
    const offUserMsg = String((offBody.messages as Array<{ content: string }>)[1].content)
    assert.ok(!offUserMsg.includes('MSG_1_EARLIEST'))
    assert.ok(!offUserMsg.includes('MIDDLE_MARKER'))
    assert.ok(offUserMsg.includes('MSG_5_ASK'))

    // 2. Save 'high' via suggest.saveSettings -> persists, invalidates cache, and re-predicts deeply.
    const saveHigh = (await run.request('suggest.saveSettings', {
      baseUrl: 'http://127.0.0.1:8000/v1',
      model: 'qw38',
      apiKey: 'test',
      thinkingEffort: 'high',
      retry: true
    })) as { ok: boolean; snapshot: { status: string; thinkingEffort: string } }
    assert.equal(saveHigh.ok, true)
    assert.equal(saveHigh.snapshot.thinkingEffort, 'high')
    assert.equal(saveHigh.snapshot.status, 'ready')
    const settingsInfo = (await run.request('suggest.getSettings')) as { thinkingEffort: string }
    assert.equal(settingsInfo.thinkingEffort, 'high')

    assert.equal(readLimits.at(-1), '80')
    const highBody = fetchBodies.at(-1)!
    assert.equal(highBody.max_tokens, 6144)
    assert.equal(highBody.temperature, 0.55)
    assert.equal(highBody.reasoning_effort, 'high')
    assert.deepEqual(highBody.chat_template_kwargs, { enable_thinking: true })
    const highSysMsg = String((highBody.messages as Array<{ content: string }>)[0].content)
    const highUserMsg = String((highBody.messages as Array<{ content: string }>)[1].content)
    assert.ok(highSysMsg.includes('严禁输出'))
    assert.ok(highUserMsg.includes('MSG_1_EARLIEST'))
    assert.ok(highUserMsg.includes('MIDDLE_MARKER'))

    // 3. 'default' mode omits both reasoning_effort and chat_template_kwargs.
    await run.request('suggest.saveSettings', {
      baseUrl: 'http://127.0.0.1:8000/v1',
      model: 'qw38',
      apiKey: 'test',
      thinkingEffort: 'default',
      retry: true
    })
    const defaultBody = fetchBodies.at(-1)!
    assert.equal(defaultBody.max_tokens, 2560)
    assert.equal('reasoning_effort' in defaultBody, false)
    assert.equal('chat_template_kwargs' in defaultBody, false)

    // 4. 400/422 fallback: strict OpenAI server rejects chat_template_kwargs, succeeds with reasoning_effort only.
    await run.request('suggest.saveSettings', {
      baseUrl: 'http://127.0.0.1:8000/v1',
      model: 'qw38',
      apiKey: 'test',
      thinkingEffort: 'medium',
      retry: false
    })
    const strictStart = fetchBodies.length
    fetchHandler = (body) => {
      if ('chat_template_kwargs' in body) {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: { message: 'unknown field chat_template_kwargs' } })
        } as Response
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{ finish_reason: 'stop', message: { content: '["A","B","C"]' } }]
        })
      } as Response
    }
    const strictSnap = (await run.request('suggest.refresh')) as { status: string; suggestions: string[] }
    assert.equal(strictSnap.status, 'ready')
    assert.deepEqual(strictSnap.suggestions, ['A', 'B', 'C'])
    assert.equal(fetchBodies.length - strictStart, 2)
    assert.equal('chat_template_kwargs' in fetchBodies[strictStart], true)
    assert.equal('reasoning_effort' in fetchBodies[strictStart + 1], true)
    assert.equal('chat_template_kwargs' in fetchBodies[strictStart + 1], false)

    // 5. 400/422 fallback: older OMLX rejects reasoning_effort, falls back to chat_template_kwargs only.
    const omlxStart = fetchBodies.length
    fetchHandler = (body) => {
      if ('reasoning_effort' in body) {
        return {
          ok: false,
          status: 422,
          text: async () => JSON.stringify({ error: { message: 'Extra inputs are not permitted' } })
        } as Response
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{ finish_reason: 'stop', message: { content: '["X","Y","Z"]' } }]
        })
      } as Response
    }
    const omlxSnap = (await run.request('suggest.refresh')) as { status: string; suggestions: string[] }
    assert.equal(omlxSnap.status, 'ready')
    assert.deepEqual(omlxSnap.suggestions, ['X', 'Y', 'Z'])
    assert.equal(fetchBodies.length - omlxStart, 3)
    assert.equal('reasoning_effort' in fetchBodies[omlxStart + 2], false)
    assert.deepEqual(fetchBodies[omlxStart + 2].chat_template_kwargs, { enable_thinking: true })

    // 6. 400 model not found stops immediately without fallback retries.
    const notFoundStart = fetchBodies.length
    fetchHandler = () =>
      ({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: { message: 'Model not found: qw38' } })
      }) as Response
    const notFoundSnap = (await run.request('suggest.refresh')) as {
      status: string
      errorKind: string
      notice: string
    }
    assert.equal(notFoundSnap.status, 'error')
    assert.equal(notFoundSnap.errorKind, 'model')
    assert.equal(fetchBodies.length - notFoundStart, 1)

    // 7. Truncation by thinking surfaces notice, preserves across suggest.get without refetch, and recovers on manual refresh.
    fetchHandler = () =>
      ({
        ok: true,
        json: async () => ({
          choices: [
            {
              finish_reason: 'length',
              message: { content: '', reasoning_content: '一直在思考没有输出结果…' }
            }
          ]
        })
      }) as Response
    const truncSnap = (await run.request('suggest.refresh')) as {
      status: string
      errorKind: string | null
      notice: string
      suggestions: string[]
    }
    assert.equal(truncSnap.status, 'idle')
    assert.equal(truncSnap.errorKind, null)
    assert.equal(truncSnap.suggestions.length, 0)
    assert.equal(truncSnap.notice, '思考耗尽输出上限，可调低思考深度或点刷新重试')

    const beforeGet = fetchBodies.length
    const cachedGet = (await run.request('suggest.get')) as { status: string; notice: string }
    assert.equal(cachedGet.status, 'idle')
    assert.equal(cachedGet.notice, '思考耗尽输出上限，可调低思考深度或点刷新重试')
    assert.equal(fetchBodies.length, beforeGet)

    fetchHandler = () =>
      ({
        ok: true,
        json: async () => ({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: '<think>推演完毕</think>{"suggestions":["恢复一","恢复二","恢复三"]}' }
            }
          ]
        })
      }) as Response
    const recovered = (await run.request('suggest.refresh')) as {
      status: string
      notice: string
      suggestions: string[]
    }
    assert.equal(recovered.status, 'ready')
    assert.equal(recovered.notice, '')
    assert.deepEqual(recovered.suggestions, ['恢复一', '恢复二', '恢复三'])
  } finally {
    globalThis.fetch = originalFetch
    await run.deactivate()
  }
})
