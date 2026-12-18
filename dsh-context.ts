import { spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { type ContextCategoryItem, toFiniteNumber, toNonNegNum, toPosInt } from './shared'

const DSH_SESSIONS_DIR = join(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'sessions')
const ORCA_BOTS_DIR = join(homedir(), '.orca', 'bots')
const ZSTD_BIN =
  process.env.ZSTD_BIN?.trim() ||
  (process.platform === 'win32'
    ? 'zstd'
    : existsSync('/opt/homebrew/bin/zstd')
      ? '/opt/homebrew/bin/zstd'
      : existsSync('/usr/local/bin/zstd')
        ? '/usr/local/bin/zstd'
        : 'zstd')
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const LOCAL_PROVIDERS = new Set([
  'omlx',
  'ollama',
  'lmstudio',
  'local',
  'vllm',
  'llama.cpp',
  'llamacpp'
])
const SESSION_FILE_RE = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/i

export const DSH_SUMMARY_REQUEST_PROMPT = [
  '请立即为当前会话生成一份高密度「交接摘要」，用于无缝迁移到全新的干净上下文继续工作。',
  '严格要求：',
  '1. 本轮不要调用任何工具、不要修改任何文件、不要执行命令，仅基于已有对话直接总结。',
  '2. 必须且仅在 <HANDOFF_SUMMARY> 与 </HANDOFF_SUMMARY> 标签内输出结构化中文摘要，不要额外寒暄。',
  '3. 摘要按以下 5 节精炼列出（保留关键文件路径、命令、约束与未决项，剔除过时试错过程）：',
  '   - ## 当前目标',
  '   - ## 已完成与涉及文件',
  '   - ## 关键决策与约束',
  '   - ## 当前状态与未决问题',
  '   - ## 下一步建议'
].join('\n')

export type DshContextCategoryItem = ContextCategoryItem

export type DshParsedContext = {
  provider: string
  model: string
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
  categories: DshContextCategoryItem[]
}

export type DshSessionCandidate = {
  sessionId: string
  filePath: string
  mtimeMs: number
  size: number
  stamp: string
}

type ScannedSessionEntry = {
  sessionId: string
  filePath: string
  mtimeMs: number
  size: number
  newestMtimeMs: number
}

/**
 * Encode a workspace cwd into the directory slug used under `~/.dsh/sessions`.
 */
export function encodeDshCwd(cwd: string): string | null {
  if (!cwd) return null
  let encoded = ''
  let prevSep = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!prevSep) encoded += '-'
      prevSep = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      encoded += ch
      prevSep = false
    } else {
      encoded += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      prevSep = false
    }
  }
  const trimmed = (encoded.replace(/^-+/, '') || 'root').slice(0, 251)
  return `--${trimmed}--`
}

function scanDshSessionDir(parentDir: string): ScannedSessionEntry[] {
  if (!existsSync(parentDir)) return []
  const out: ScannedSessionEntry[] = []
  try {
    for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const subDir = join(parentDir, entry.name)
      let bestZstd: { filePath: string; mtimeMs: number; size: number } | null = null
      let bestJsonl: { filePath: string; mtimeMs: number; size: number } | null = null
      let newestMtimeMs = -1

      try {
        for (const f of readdirSync(subDir, { withFileTypes: true })) {
          if (!f.isFile() && !f.isSymbolicLink()) continue
          if (!SESSION_FILE_RE.test(f.name)) continue
          const filePath = join(subDir, f.name)
          try {
            const st = statSync(filePath)
            if (!st.isFile()) continue
            if (st.mtimeMs > newestMtimeMs) newestMtimeMs = st.mtimeMs
            const rec = { filePath, mtimeMs: st.mtimeMs, size: st.size }
            if (f.name.toLowerCase().endsWith('.zstd')) {
              if (!bestZstd || rec.mtimeMs > bestZstd.mtimeMs) bestZstd = rec
            } else if (!bestJsonl || rec.mtimeMs > bestJsonl.mtimeMs) {
              bestJsonl = rec
            }
          } catch {
            // ignore stat error
          }
        }
      } catch {
        continue
      }

      const chosen = bestZstd ?? bestJsonl
      if (!chosen) continue
      out.push({
        sessionId: entry.name,
        filePath: chosen.filePath,
        mtimeMs: chosen.mtimeMs,
        size: chosen.size,
        newestMtimeMs
      })
    }
  } catch {
    return []
  }
  return out
}

/**
 * Resolve an Orca bot directory under `~/.orca/bots` by matching `bot.json` `name`.
 */
export function resolveOrcaBotDir(botName: string): string | null {
  const target = botName.trim().toLowerCase()
  if (!target || !existsSync(ORCA_BOTS_DIR)) return null

  const matches: Array<{ dirPath: string; hasSessionDir: boolean; newestMtime: number }> = []
  try {
    for (const entry of readdirSync(ORCA_BOTS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dirPath = join(ORCA_BOTS_DIR, entry.name)
      const botJsonPath = join(dirPath, 'bot.json')
      if (!existsSync(botJsonPath)) continue
      try {
        const meta = JSON.parse(readFileSync(botJsonPath, 'utf8')) as { name?: unknown }
        if (typeof meta?.name !== 'string' || meta.name.trim().toLowerCase() !== target) {
          continue
        }
        const slug = encodeDshCwd(dirPath)
        const sessionDir = slug ? join(DSH_SESSIONS_DIR, slug) : ''
        const hasSessionDir = Boolean(sessionDir && existsSync(sessionDir))
        let newestMtime = -1
        if (hasSessionDir) {
          for (const item of scanDshSessionDir(sessionDir)) {
            if (item.newestMtimeMs > newestMtime) newestMtime = item.newestMtimeMs
          }
        }
        matches.push({ dirPath, hasSessionDir, newestMtime })
      } catch {
        // ignore invalid bot.json
      }
    }
  } catch {
    return null
  }

  if (matches.length === 0) return null
  matches.sort((a, b) => {
    if (a.hasSessionDir !== b.hasSessionDir) return a.hasSessionDir ? -1 : 1
    if (a.newestMtime !== b.newestMtime) return b.newestMtime - a.newestMtime
    return a.dirPath.localeCompare(b.dirPath)
  })
  return matches[0].dirPath
}

function resolveDshSessionParentDir(cwd: string): string | null {
  const slug = encodeDshCwd(cwd)
  if (!slug) return null
  const candidate = join(DSH_SESSIONS_DIR, slug)
  if (existsSync(candidate)) return candidate
  try {
    const real = realpathSync(cwd)
    if (real && real !== cwd) {
      const realSlug = encodeDshCwd(real)
      if (realSlug) {
        const realCandidate = join(DSH_SESSIONS_DIR, realSlug)
        if (existsSync(realCandidate)) return realCandidate
      }
    }
  } catch {
    // ignore realpath errors
  }
  return null
}

/**
 * List DSH session transcript candidates for a local workspace cwd, ordered best-first.
 */
export function listDshSessionCandidates(
  cwd: string,
  preferredSessionId?: string | null,
  targetUpdatedAt?: number | null
): DshSessionCandidate[] {
  const parentDir = resolveDshSessionParentDir(cwd)
  if (!parentDir) return []

  const candidates: DshSessionCandidate[] = scanDshSessionDir(parentDir).map((item) => ({
    sessionId: item.sessionId,
    filePath: item.filePath,
    mtimeMs: item.mtimeMs,
    size: item.size,
    stamp: `${item.filePath}:${Math.round(item.mtimeMs)}:${item.size}`
  }))

  if (candidates.length <= 1) return candidates

  const pref = preferredSessionId?.trim() || ''
  const preferred: DshSessionCandidate[] = []
  const others: DshSessionCandidate[] = []
  for (const c of candidates) {
    if (pref && c.sessionId === pref) preferred.push(c)
    else others.push(c)
  }

  const CLOSE_WINDOW_MS = 5 * 60 * 1000
  const hasUpdatedAt =
    typeof targetUpdatedAt === 'number' && Number.isFinite(targetUpdatedAt) && targetUpdatedAt > 0
  if (hasUpdatedAt) {
    const close = others.filter((c) => Math.abs(c.mtimeMs - targetUpdatedAt) <= CLOSE_WINDOW_MS)
    if (close.length > 0) {
      close.sort((a, b) => {
        const da = Math.abs(a.mtimeMs - targetUpdatedAt)
        const db = Math.abs(b.mtimeMs - targetUpdatedAt)
        return da !== db ? da - db : b.mtimeMs - a.mtimeMs
      })
      const rest = others
        .filter((c) => Math.abs(c.mtimeMs - targetUpdatedAt) > CLOSE_WINDOW_MS)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
      return [...preferred, ...close, ...rest]
    }
  }

  others.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return [...preferred, ...others]
}

function runZstdCli(input: Buffer): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(ZSTD_BIN, ['-dc'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    })
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      if (process.platform === 'win32') proc.kill()
      else proc.kill('SIGKILL')
      reject(new Error('zstd -dc timed out after 5s'))
    }, 5000)

    proc.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk))
    proc.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk))
    proc.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    proc.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        code,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks).toString('utf8')
      })
    })
    proc.stdin.on('error', () => {
      // ignore EPIPE if child exits early
    })
    proc.stdin.end(input)
  })
}

/**
 * Decompress a `.jsonl.zstd` or plain `.jsonl` buffer, tolerating an incomplete trailing frame.
 */
export async function decompressDshBuffer(buf: Buffer, isZstd: boolean): Promise<string> {
  if (!isZstd) return buf.toString('utf8')
  if (buf.length === 0) return ''

  const nativeZstd = (zlib as unknown as { zstdDecompressSync?: (input: Uint8Array) => Buffer })
    .zstdDecompressSync
  if (typeof nativeZstd === 'function') {
    try {
      return nativeZstd(buf).toString('utf8')
    } catch {
      let searchEnd = buf.length
      for (let attempt = 0; attempt < 6; attempt++) {
        const idx = buf.lastIndexOf(ZSTD_MAGIC, searchEnd - 1)
        if (idx <= 0) break
        try {
          return nativeZstd(buf.subarray(0, idx)).toString('utf8')
        } catch {
          searchEnd = idx
        }
      }
    }
  }

  const first = await runZstdCli(buf)
  if (first.code === 0) {
    return first.stdout.toString('utf8')
  }

  let searchEnd = buf.length
  for (let attempt = 0; attempt < 6; attempt++) {
    const idx = buf.lastIndexOf(ZSTD_MAGIC, searchEnd - 1)
    if (idx <= 0) break
    const retry = await runZstdCli(buf.subarray(0, idx)).catch(() => null)
    if (retry && retry.code === 0) {
      return retry.stdout.toString('utf8')
    }
    searchEnd = idx
  }

  throw new Error(first.stderr.trim() || `zstd -dc exited with ${first.code ?? 'null'}`)
}

/**
 * Read and decompress a local DSH session file (`session.v4.jsonl.zstd` or `.jsonl`).
 */
export async function decompressDshFile(filePath: string): Promise<string> {
  const buf = readFileSync(filePath)
  const isZstd = filePath.toLowerCase().endsWith('.zstd')
  return decompressDshBuffer(buf, isZstd)
}

/**
 * Format provider + model into a concise sidebar badge label (clamped to <= 20 chars).
 */
export function formatDshModelLabel(provider: string, model: string): string {
  const prov = provider.trim().toLowerCase()
  const rawModel = model.trim()
  const isLocal = LOCAL_PROVIDERS.has(prov)

  const clamp20 = (val: string): string =>
    val.length <= 20 ? val : `${val.slice(0, 19).trimEnd()}…`

  if (!rawModel) {
    if (isLocal) return clamp20(`${prov} 本地`.trim())
    return prov ? clamp20(prov) : 'DSH'
  }

  let clean = rawModel.replace(/\s*\([^)]*\)\s*/g, ' ').trim()
  clean = clean.replace(/-(?:high|xhigh|medium|low|trial)$/i, '').trim()
  const low = clean.toLowerCase()

  let badge: string
  if (low.startsWith('deepseek-v4-')) {
    const tail = clean.slice('deepseek-v4-'.length).replace(/-/g, ' ').trim()
    badge = tail ? `DS4 ${tail[0].toUpperCase()}${tail.slice(1)}` : 'DS4'
  } else if (low === 'deepseek-flash') {
    badge = 'DS Flash'
  } else if (low === 'deepseek-reasoner' || low === 'deepseek-r1') {
    badge = 'DS R1'
  } else if (low === 'deepseek-chat') {
    badge = 'DS Chat'
  } else if (low === 'deepseek-v3') {
    badge = 'DS V3'
  } else if (low.startsWith('deepseek-')) {
    const tail = clean.slice('deepseek-'.length).replace(/-/g, ' ').trim()
    badge = tail ? `DS ${tail}` : 'DeepSeek'
  } else {
    badge = clean
  }

  if (isLocal && !badge.includes('本地')) {
    badge = badge.length + 3 <= 20 ? `${badge} 本地` : `${badge.slice(0, 17).trimEnd()} 本地`
  }

  return clamp20(badge.trim())
}

function estimateContentTokens(content: unknown): number {
  if (content === null || content === undefined) return 0
  if (typeof content === 'string') return Math.max(0, Math.floor(content.length / 4))
  if (Array.isArray(content)) {
    let chars = 0
    for (const item of content) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        if (typeof rec.text === 'string') {
          chars += rec.text.length
        } else if (rec.arguments !== undefined && rec.arguments !== null) {
          chars +=
            typeof rec.arguments === 'string'
              ? rec.arguments.length
              : JSON.stringify(rec.arguments).length
        }
      } else if (typeof item === 'string') {
        chars += item.length
      }
    }
    return Math.max(0, Math.floor(chars / 4))
  }
  if (typeof content === 'object') {
    const rec = content as Record<string, unknown>
    if (typeof rec.content === 'string' || Array.isArray(rec.content)) {
      return estimateContentTokens(rec.content)
    }
    if (typeof rec.text === 'string') {
      return Math.max(0, Math.floor(rec.text.length / 4))
    }
    return Math.max(0, Math.floor(JSON.stringify(content).length / 4))
  }
  return Math.max(0, Math.floor(String(content).length / 4))
}

/**
 * Parse decoded DSH JSONL event text into occupancy telemetry and 4-bucket breakdown.
 */
export function parseDshJsonlContent(text: string): {
  isSubagent: boolean
  parsed: DshParsedContext | null
} {
  let isSubagent = false
  let provider = ''
  let model = ''
  let usedTokens = 0
  let maxTokens = 0
  let toolsDefTokens = 0
  let systemTokens = 0
  let messageTokens = 0
  let toolOutputTokens = 0
  let cacheHitPercent: number | null = null
  let lastTtftMs: number | null = null
  let turnCount = 0
  let toolCount = 0
  let compactions = 0
  let openStepStartMs: number | null = null

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (!line) continue
    let obj: Record<string, unknown>
    try {
      const parsed = JSON.parse(line) as unknown
      if (!parsed || typeof parsed !== 'object') continue
      obj = parsed as Record<string, unknown>
    } catch {
      continue
    }

    const evType = typeof obj.type === 'string' ? obj.type.trim() : ''
    if (!evType) continue
    const evTime = toFiniteNumber(obj.time)
    const data =
      obj.data && typeof obj.data === 'object' ? (obj.data as Record<string, unknown>) : {}

    if (evType === 'session') {
      if (
        obj.origin === 'subagent' ||
        (typeof obj.delegationDepth === 'number' && obj.delegationDepth > 0)
      ) {
        isSubagent = true
      }
      continue
    }

    if (evType === 'model/selection') {
      if (typeof data.provider === 'string' && data.provider.trim()) provider = data.provider.trim()
      if (typeof data.model === 'string' && data.model.trim()) model = data.model.trim()
      continue
    }

    if (evType === 'request/header') {
      const header =
        data.header && typeof data.header === 'object'
          ? (data.header as Record<string, unknown>)
          : data
      const cfg =
        header.config && typeof header.config === 'object'
          ? (header.config as Record<string, unknown>)
          : {}
      if (typeof cfg.provider === 'string' && cfg.provider.trim()) provider = cfg.provider.trim()
      if (typeof cfg.model === 'string' && cfg.model.trim()) model = cfg.model.trim()
      if (Array.isArray(header.tools)) {
        try {
          toolsDefTokens = Math.max(0, Math.floor(JSON.stringify(header.tools).length / 4))
        } catch {
          // ignore
        }
      }
      continue
    }

    if (evType === 'request/context') {
      if (typeof data.provider === 'string' && data.provider.trim()) provider = data.provider.trim()
      if (typeof data.model === 'string' && data.model.trim()) model = data.model.trim()
      let cwRaw: unknown = data.contextWindow
      if (cwRaw && typeof cwRaw === 'object') {
        const cwObj = cwRaw as Record<string, unknown>
        cwRaw = cwObj.tokens ?? cwObj.contextWindow
      }
      const cwInt = toPosInt(cwRaw)
      if (cwInt !== null) maxTokens = cwInt
      continue
    }

    if (evType === 'system/message' || evType === 'developer/message') {
      const msg =
        data.message && typeof data.message === 'object'
          ? (data.message as Record<string, unknown>)
          : data
      systemTokens += estimateContentTokens(msg.content)
      continue
    }

    if (evType === 'user/message') {
      messageTokens += estimateContentTokens(data.content)
      continue
    }

    if (evType === 'turn/start') {
      const tNum = toPosInt(data.turn)
      turnCount = Math.max(turnCount, tNum ?? turnCount + 1)
      continue
    }

    if (evType === 'turn/end') {
      const tNum = toPosInt(data.turn)
      if (tNum !== null) turnCount = Math.max(turnCount, tNum)
      openStepStartMs = null
      continue
    }

    if (evType === 'step/start') {
      openStepStartMs = evTime
      continue
    }

    if (evType === 'step/end') {
      openStepStartMs = null
      continue
    }

    if (evType === 'tool/call') {
      toolCount++
      continue
    }

    if (evType === 'tool/result') {
      const msg =
        data.message && typeof data.message === 'object'
          ? (data.message as Record<string, unknown>)
          : null
      toolOutputTokens += estimateContentTokens(msg ? msg.content : data.content)
      continue
    }

    if (evType === 'compaction/prune') {
      const shadowed = toNonNegNum(data.shadowedTokenCount)
      if (shadowed > 0) {
        toolOutputTokens = Math.max(0, toolOutputTokens - Math.round(shadowed))
      }
      continue
    }

    if (evType === 'compaction/summary') {
      compactions++
      toolOutputTokens = 0
      messageTokens = estimateContentTokens(data.summary)
      continue
    }

    if (evType === 'assistant/message') {
      const msg =
        data.message && typeof data.message === 'object'
          ? (data.message as Record<string, unknown>)
          : {}
      messageTokens += estimateContentTokens(msg.content)

      const usage =
        data.usage && typeof data.usage === 'object'
          ? (data.usage as Record<string, unknown>)
          : null
      if (usage) {
        const inTok = toNonNegNum(usage.inputTokens)
        const cacheRead = toNonNegNum(usage.cacheReadTokens)
        const cacheWrite = toNonNegNum(usage.cacheWriteTokens)
        const outTok = toNonNegNum(usage.outputTokens)
        const totalTok = toNonNegNum(usage.totalTokens)

        let pressure = inTok + cacheRead + cacheWrite
        if (pressure <= 0 && totalTok > 0) {
          pressure = Math.max(0, totalTok - outTok)
        }
        if (pressure > 0) {
          usedTokens = Math.round(pressure)
        }
        const stepIn = inTok + cacheRead + cacheWrite
        if (stepIn > 0) {
          cacheHitPercent = Math.round((cacheRead / stepIn) * 1000) / 10
        }
      }

      if (openStepStartMs !== null && Array.isArray(data.stream)) {
        let firstChunkT: number | null = null
        for (const chunk of data.stream) {
          if (!chunk || typeof chunk !== 'object') continue
          const ch = chunk as Record<string, unknown>
          const t0 = toFiniteNumber(ch.time ?? ch.time0)
          if (t0 !== null && (firstChunkT === null || t0 < firstChunkT)) {
            firstChunkT = t0
          }
        }
        if (firstChunkT !== null && firstChunkT >= openStepStartMs) {
          lastTtftMs = Math.round(firstChunkT - openStepStartMs)
        }
      }
    }
  }

  if (usedTokens <= 0) {
    return { isSubagent, parsed: null }
  }

  const usedPercent =
    maxTokens > 0 ? Math.round((usedTokens / maxTokens) * 1000) / 10 : null
  const freeTokens = maxTokens > 0 ? Math.max(0, maxTokens - usedTokens) : null

  const bucketSpecs = [
    { label: '对话消息', raw: Math.max(0, messageTokens) },
    { label: '工具输出', raw: Math.max(0, toolOutputTokens) },
    { label: '工具定义', raw: Math.max(0, toolsDefTokens) },
    { label: '系统指令', raw: Math.max(0, systemTokens) }
  ]
  const rawSum = bucketSpecs.reduce((acc, b) => acc + b.raw, 0)
  const scaledBuckets =
    rawSum > 0
      ? bucketSpecs.map((b) => Math.round((b.raw / rawSum) * usedTokens))
      : bucketSpecs.map(() => 0)

  if (rawSum > 0) {
    const diff = usedTokens - scaledBuckets.reduce((acc, v) => acc + v, 0)
    if (diff !== 0) {
      let maxIdx = 0
      for (let i = 1; i < bucketSpecs.length; i++) {
        if (bucketSpecs[i].raw > bucketSpecs[maxIdx].raw) maxIdx = i
      }
      scaledBuckets[maxIdx] = Math.max(0, scaledBuckets[maxIdx] + diff)
    }
  }

  const denom = maxTokens > 0 ? maxTokens : usedTokens
  const categories: DshContextCategoryItem[] = []
  for (let i = 0; i < bucketSpecs.length; i++) {
    const tokens = scaledBuckets[i]
    if (tokens <= 0) continue
    categories.push({
      label: bucketSpecs[i].label,
      tokens,
      percent: denom > 0 ? Math.round((tokens / denom) * 1000) / 10 : null
    })
  }
  if (maxTokens > 0 && freeTokens !== null && freeTokens > 0) {
    categories.push({
      label: '剩余空间',
      tokens: freeTokens,
      percent: Math.round((freeTokens / maxTokens) * 1000) / 10
    })
  }

  return {
    isSubagent,
    parsed: {
      provider,
      model,
      modelLabel: formatDshModelLabel(provider, model),
      usedTokens,
      maxTokens,
      usedPercent,
      freeTokens,
      cacheHitPercent,
      lastTtftMs,
      turnCount,
      toolCount,
      compactions,
      categories
    }
  }
}

/**
 * Decompress and parse a DSH session file (`session.v4.jsonl.zstd` or `.jsonl`).
 */
export async function parseDshSessionFile(filePath: string): Promise<{
  isSubagent: boolean
  parsed: DshParsedContext | null
}> {
  const text = await decompressDshFile(filePath)
  return parseDshJsonlContent(text)
}

/**
 * Check whether a local workspace path points to an Orca Bot directory.
 */
export function isOrcaBotDir(dirPath: string | null | undefined): boolean {
  if (!dirPath) return false
  const normalized = dirPath.replace(/\\/g, '/')
  return normalized.includes('/.orca/bots/') || existsSync(join(dirPath, 'bot.json'))
}

/**
 * Extract structured handoff summary text from `<HANDOFF_SUMMARY>` tags or raw response.
 */
export function extractHandoffSummary(rawText: string): string {
  const trimmed = rawText.trim()
  if (!trimmed) return ''
  const tagged = trimmed.match(/<HANDOFF_SUMMARY>\s*([\s\S]*?)\s*<\/HANDOFF_SUMMARY>/i)
  if (tagged?.[1]?.trim()) {
    return tagged[1].trim()
  }
  const unfenced = trimmed
    .replace(/^```(?:markdown|md|text)?\s*\n([\s\S]*?)\n```$/i, '$1')
    .trim()
  return unfenced.length >= 20 ? unfenced : ''
}

/**
 * Build the continuation prompt sent into a fresh DSH chat or copied for manual `/clear`.
 */
export function buildHandoffPrompt(summary: string, sourceTitle?: string | null): string {
  const titleLine = sourceTitle?.trim() ? `（原会话：${sourceTitle.trim()}）` : ''
  return [
    `以下是上一轮会话压缩整理后的交接上下文${titleLine}，请基于这些信息继续工作（先简要确认已接收并列出下一步，除非我已给出明确指令，否则不要擅自改动文件）：`,
    '',
    '<HANDOFF_SUMMARY>',
    summary.trim(),
    '</HANDOFF_SUMMARY>'
  ].join('\n')
}
