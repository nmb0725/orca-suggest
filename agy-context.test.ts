import { assert, mockHost, mount, test } from 'orca/testing'
import { buildAgyContextUsage } from './context-readers'
import * as panel from './panel'
import {
  type ConversationContextUsage,
  createEmptyContextUsage,
  createEmptySnapshot,
  getContextHealth
} from './shared'

function makeUsage(
  source: ConversationContextUsage['source'],
  usedTokens: number,
  maxTokens: number,
  usedPercent: number | null = maxTokens > 0 ? Math.round((usedTokens / maxTokens) * 1000) / 10 : null
): ConversationContextUsage {
  return {
    ...createEmptyContextUsage(''),
    available: true,
    source,
    usedTokens,
    maxTokens,
    usedPercent,
    freeTokens: maxTokens > 0 ? Math.max(0, maxTokens - usedTokens) : null
  }
}

test('getContextHealth judges AGY by percentage when ceiling is known', () => {
  // AGY Claude 5.5 (840k)
  assert.deepEqual(getContextHealth(makeUsage('antigravity', 200_000, 840_000)), {
    label: '健康',
    tone: 'success',
    strong: false
  })
  assert.deepEqual(getContextHealth(makeUsage('antigravity', 260_000, 840_000)), {
    label: '偏高',
    tone: 'warning',
    strong: false
  })
  assert.deepEqual(getContextHealth(makeUsage('antigravity', 410_000, 840_000)), {
    label: '偏高',
    tone: 'warning',
    strong: false
  })
  assert.deepEqual(getContextHealth(makeUsage('antigravity', 420_000, 840_000)), {
    label: '建议压缩',
    tone: 'warning',
    strong: true
  })
  assert.deepEqual(getContextHealth(makeUsage('antigravity', 672_000, 840_000)), {
    label: '即将压缩',
    tone: 'danger',
    strong: true
  })

  // AGY Gemini (512k)
  assert.deepEqual(getContextHealth(makeUsage('antigravity', 150_000, 512_000)), {
    label: '健康',
    tone: 'success',
    strong: false
  })
  assert.deepEqual(getContextHealth(makeUsage('antigravity', 154_000, 512_000)), {
    label: '偏高',
    tone: 'warning',
    strong: false
  })
  assert.deepEqual(getContextHealth(makeUsage('antigravity', 256_000, 512_000)), {
    label: '建议压缩',
    tone: 'warning',
    strong: true
  })
  assert.deepEqual(getContextHealth(makeUsage('antigravity', 410_000, 512_000)), {
    label: '即将压缩',
    tone: 'danger',
    strong: true
  })
  assert.deepEqual(getContextHealth(makeUsage('antigravity', 525_000, 512_000)), {
    label: '即将压缩',
    tone: 'danger',
    strong: true
  })
})

test('getContextHealth falls back to token thresholds without ceiling and preserves dsh/codex rules', () => {
  assert.deepEqual(getContextHealth(makeUsage('orca-session', 149_999, 0, null)), {
    label: '健康',
    tone: 'success',
    strong: false
  })
  assert.deepEqual(getContextHealth(makeUsage('orca-session', 150_000, 0, null)), {
    label: '偏高',
    tone: 'warning',
    strong: false
  })
  assert.deepEqual(getContextHealth(makeUsage('orca-session', 250_000, 0, null)), {
    label: '建议压缩',
    tone: 'warning',
    strong: true
  })
  assert.deepEqual(getContextHealth(makeUsage('orca-session', 400_000, 0, null)), {
    label: '即将压缩',
    tone: 'danger',
    strong: true
  })

  // Regression checks for dsh and codex branches
  assert.deepEqual(getContextHealth(makeUsage('dsh', 120_000, 400_000, 30)), {
    label: '偏高',
    tone: 'warning',
    strong: false
  })
  assert.deepEqual(getContextHealth(makeUsage('dsh', 240_000, 1_000_000, 24)), {
    label: '临近压缩',
    tone: 'danger',
    strong: true
  })
  assert.equal(getContextHealth(makeUsage('codex', 200_000, 0, null)), null)
  assert.deepEqual(getContextHealth(makeUsage('codex', 160_000, 200_000, 80)), {
    label: '即将压缩',
    tone: 'danger',
    strong: true
  })
})

test('buildAgyContextUsage falls back to reportedMaxTokens on overflow and scopes model fallback to current', () => {
  const overflow = buildAgyContextUsage({
    modelName: 'Orchestrator (Neon)',
    contextWindow: {
      usedTokens: 525_059,
      maxTokens: null,
      reportedMaxTokens: 512_000,
      usedPercent: null
    }
  })
  assert.ok(overflow)
  assert.equal(overflow!.maxTokens, 512_000)
  assert.equal(overflow!.usedPercent, 102.6)
  assert.equal(overflow!.freeTokens, 0)
  assert.deepEqual(getContextHealth(overflow), {
    label: '即将压缩',
    tone: 'danger',
    strong: true
  })

  // Zero maxTokens also falls back cleanly to reportedMaxTokens.
  const zeroMax = buildAgyContextUsage({
    modelName: 'Gemini Neon (High)',
    contextWindow: {
      usedTokens: 512_500,
      maxTokens: 0,
      reportedMaxTokens: 512_000,
      usedPercent: null
    }
  })
  assert.ok(zeroMax)
  assert.equal(zeroMax!.maxTokens, 512_000)
  assert.equal(zeroMax!.freeTokens, 0)

  // Mixed Orchestrator pair: fallback applies only to isCurrent entry.
  const mixed = buildAgyContextUsage({
    modelName: 'Claude Opus 5.5 (High)',
    contextWindow: {
      usedTokens: 860_000,
      maxTokens: null,
      reportedMaxTokens: 840_000,
      usedPercent: null,
      models: [
        {
          shortName: 'Claude Opus 5.5',
          usedTokens: 860_000,
          maxTokens: null,
          usedPercent: null,
          isCurrent: true
        },
        {
          shortName: 'Helium',
          usedTokens: 200_000,
          maxTokens: 512_000,
          usedPercent: 39.1,
          isCurrent: false
        },
        {
          shortName: 'Unknown Exec',
          usedTokens: 100_000,
          maxTokens: null,
          usedPercent: null,
          isCurrent: false
        }
      ]
    }
  })
  assert.ok(mixed)
  assert.equal(mixed!.maxTokens, 840_000)
  assert.deepEqual(mixed!.models, [
    {
      shortName: 'Claude Opus 5.5',
      usedTokens: 860_000,
      maxTokens: 840_000,
      usedPercent: 102.4
    },
    {
      shortName: 'Helium',
      usedTokens: 200_000,
      maxTokens: 512_000,
      usedPercent: 39.1
    },
    {
      shortName: 'Unknown Exec',
      usedTokens: 100_000,
      maxTokens: 0,
      usedPercent: null
    }
  ])

  const noCeiling = buildAgyContextUsage({
    modelName: 'Gemini Neon (High)',
    contextWindow: {
      usedTokens: 120_000,
      maxTokens: null,
      reportedMaxTokens: null,
      usedPercent: null
    }
  })
  assert.ok(noCeiling)
  assert.equal(noCeiling!.maxTokens, 0)
  assert.equal(noCeiling!.usedPercent, null)
  assert.equal(noCeiling!.freeTokens, null)
})

test('panel renders overflowed AGY context usage cleanly and clamps progress to 100', async () => {
  const ctx = buildAgyContextUsage({
    modelName: 'Orchestrator (Neon)',
    contextWindow: {
      usedTokens: 525_059,
      maxTokens: null,
      reportedMaxTokens: 512_000,
      usedPercent: null
    }
  })
  assert.ok(ctx)

  const ui = await mount(panel, {
    host: mockHost({
      requests: {
        'suggest.get': {
          ...createEmptySnapshot(),
          status: 'ready',
          targetKind: 'chat',
          workspaceKey: 'ws-agy',
          activeSessionId: 'chat-agy',
          contextUsage: ctx
        }
      }
    })
  })
  try {
    assert.ok(ui.find({ text: '525.1k / 512k' }))
    assert.ok(ui.find({ text: '102.6% · 剩 0' }))
    assert.ok(ui.find({ text: '即将压缩' }))
    assert.equal(ui.find({ text: '容量上限未知' }), null)
    const progress = ui.find({ type: 'Progress', label: '上下文占用率' })
    assert.ok(progress)
    assert.equal(progress!.props.value, 100)
    assert.deepEqual(ui.warnings, [])
    assert.deepEqual(ui.errors, [])
  } finally {
    await ui.unmount()
  }
})
