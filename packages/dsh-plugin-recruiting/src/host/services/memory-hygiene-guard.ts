import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

export const MEMORY_MAX_CHARS = 160
export const MEMORY_DEDUP_SIMILARITY_THRESHOLD = 0.45
export const MEMORY_DEFAULT_TEMP_TTL_DAYS = 7
export const MEMORY_DEFAULT_MAX_NOTES_PER_BOT = 25

export const MEMORY_TRANSIENT_LOG_REJECTED_CODE = 'MEMORY_TRANSIENT_LOG_REJECTED'
export const MEMORY_OBSOLETE_UI_REJECTED_CODE = 'MEMORY_OBSOLETE_UI_REJECTED'
export const MEMORY_TOO_LONG_CODE = 'MEMORY_TOO_LONG'
export const MEMORY_DUPLICATE_USE_REPLACE_CODE = 'MEMORY_DUPLICATE_USE_REPLACE'

export interface StoredBotMemoryNote {
  id: string
  botId?: string | null
  scope?: string | null
  text: string
  createdAt?: string | number | null
  updatedAt?: string | number | null
  until?: string | null
  [key: string]: unknown
}

export interface MemoryHygieneGuardContext {
  readonly botId?: string | null
  readonly botHandle?: string | null
  readonly isDispatcher?: boolean
  readonly isCommission?: boolean
  readonly isScheduledTurn?: boolean
  readonly botsCacheDir?: string | null
  readonly nowMs?: number
}

export interface MemoryHygieneGuardResult {
  readonly allowed: boolean
  readonly code?: string
  readonly reason?: string
  readonly suggestedReplaceId?: string | null
  readonly suggestedUntil?: string | null
  readonly similarity?: number
}

// Transient round logs / candidate dedup ledgers that belong in SQLite/TalentPool, never in long-term memory
const TRANSIENT_ROUND_LOG_RE =
  /(?:轮断点|轮简报|轮收尾|本轮进度|本轮已|今日累计|今日已|待复\s*\d+|已直推.{0,30}防重推|已推知遇.{0,20}防重推|防重推名单|第\s*\d+\s*轮.{0,12}(?:完成|汇总|小结|断点|收尾)|巡检断点|定时轮收尾|收件待清\s*\d+\s*份|压着\s*\d+\s*份)/i

// Poisoned instructions referencing deleted or nonexistent UI buttons
const OBSOLETE_UI_BUTTON_RE =
  /(?:处理完成[，,]?\s*继续\s*AI|本机诊断|核对并安全清理残留锁|历史旧账归档结案|页签预算开关|BOSS\s*页签预算开关)/i

// Temporary / date-scoped phrasing that MUST carry an expiry (`until`)
const TEMPORARY_DATE_HINT_RE =
  /(?:今天|今日|明天|明日|本周|这周|临时|暂时|先暂停|近期|截至|本月底|\b20\d{2}[-/]\d{1,2}[-/]\d{1,2}\b|\d{1,2}月\d{1,2}日)/i

const STALE_CANDIDATE_DEDUP_RE =
  /(?:防重推|已直推|已推知遇|已打招呼名单|候选人名单|今日打招呼|昨日打招呼|批次\s*#\d+)/i

function normalizeForTrigrams(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s，,。；;！!？?：:、\-—_~·「」『』"“”'‘’（）()[\]【】<>《》*`#]/g, '')
}

export function computeTrigramSimilarity(a: string, b: string): number {
  const na = normalizeForTrigrams(a)
  const nb = normalizeForTrigrams(b)
  if (!na || !nb) return 0
  if (na === nb) return 1
  if (na.length < 3 || nb.length < 3) {
    return na.includes(nb) || nb.includes(na) ? 1 : 0
  }
  const gramsA = new Set<string>()
  for (let i = 0; i <= na.length - 3; i += 1) {
    gramsA.add(na.slice(i, i + 3))
  }
  const gramsB = new Set<string>()
  for (let i = 0; i <= nb.length - 3; i += 1) {
    gramsB.add(nb.slice(i, i + 3))
  }
  let intersection = 0
  for (const g of gramsA) {
    if (gramsB.has(g)) intersection += 1
  }
  const union = gramsA.size + gramsB.size - intersection
  return union > 0 ? intersection / union : 0
}

export function formatIsoDateCst(ms: number): string {
  const cst = new Date(ms + 8 * 3_600_000)
  const y = cst.getUTCFullYear()
  const m = String(cst.getUTCMonth() + 1).padStart(2, '0')
  const d = String(cst.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function resolveNotesFilePathSync(botsCacheDir: string): string {
  const nested = path.join(botsCacheDir, 'memory', 'notes.json')
  try {
    const st = fsSync.lstatSync(nested)
    if (!st.isSymbolicLink() && st.isFile()) return nested
  } catch {
    // fallback to flat notes.json
  }
  return path.join(botsCacheDir, 'notes.json')
}

function readNotesArrayFromDocument(parsed: unknown): {
  notes: StoredBotMemoryNote[]
  shape: 'array' | 'notes_obj' | 'items_obj' | 'dsh_bots_map' | 'unknown'
  rawObject?: Record<string, unknown>
  botKeys?: string[]
  noteOrigin?: WeakMap<StoredBotMemoryNote, { container: 'bot' | 'team'; botId?: string }>
} {
  if (Array.isArray(parsed)) {
    return {
      notes: parsed.filter((x): x is StoredBotMemoryNote => Boolean(x && typeof x === 'object')),
      shape: 'array'
    }
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    if (obj.bots && typeof obj.bots === 'object' && !Array.isArray(obj.bots)) {
      const botsMap = obj.bots as Record<string, unknown>
      const notes: StoredBotMemoryNote[] = []
      const botKeys = Object.keys(botsMap)
      const noteOrigin = new WeakMap<StoredBotMemoryNote, { container: 'bot' | 'team'; botId?: string }>()
      for (const bId of botKeys) {
        const arr = botsMap[bId]
        if (!Array.isArray(arr)) continue
        for (const item of arr) {
          if (item && typeof item === 'object') {
            const noteObj = item as StoredBotMemoryNote
            noteOrigin.set(noteObj, { container: 'bot', botId: bId })
            notes.push(noteObj)
          }
        }
      }
      if (Array.isArray(obj.team)) {
        for (const item of obj.team) {
          if (item && typeof item === 'object') {
            const noteObj = item as StoredBotMemoryNote
            noteOrigin.set(noteObj, { container: 'team' })
            notes.push(noteObj)
          }
        }
      }
      return {
        notes,
        shape: 'dsh_bots_map',
        rawObject: obj,
        botKeys,
        noteOrigin
      }
    }
    if (Array.isArray(obj.notes)) {
      return {
        notes: obj.notes.filter((x): x is StoredBotMemoryNote => Boolean(x && typeof x === 'object')),
        shape: 'notes_obj',
        rawObject: obj
      }
    }
    if (Array.isArray(obj.items)) {
      return {
        notes: obj.items.filter((x): x is StoredBotMemoryNote => Boolean(x && typeof x === 'object')),
        shape: 'items_obj',
        rawObject: obj
      }
    }
  }
  return { notes: [], shape: 'unknown' }
}

function readExistingNotesSync(botsCacheDir?: string | null): StoredBotMemoryNote[] {
  if (!botsCacheDir) return []
  const notesPath = resolveNotesFilePathSync(botsCacheDir)
  try {
    const st = fsSync.lstatSync(notesPath)
    if (st.isSymbolicLink() || !st.isFile()) return []
    const raw = fsSync.readFileSync(notesPath, 'utf8')
    const parsed = JSON.parse(raw) as unknown
    const doc = readNotesArrayFromDocument(parsed)
    if (doc.shape === 'dsh_bots_map' && doc.noteOrigin) {
      return doc.notes.map((n) => {
        const orig = doc.noteOrigin!.get(n)
        return orig?.container === 'bot' && orig.botId && !n.botId
          ? { ...n, botId: orig.botId }
          : n
      })
    }
    return doc.notes
  } catch {
    return []
  }
}

function extractNoteTextFromArgs(args: Record<string, unknown> | null | undefined): string {
  if (!args) return ''
  for (const key of ['text', 'content', 'note', 'memory', 'value'] as const) {
    const v = args[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

function extractReplaceIdFromArgs(args: Record<string, unknown> | null | undefined): string | null {
  if (!args) return null
  for (const key of ['replace_id', 'replaceId', 'id'] as const) {
    const v = args[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return null
}

function extractUntilFromArgs(args: Record<string, unknown> | null | undefined): string | null {
  if (!args) return null
  const v = args.until ?? args.expiresAt ?? args.expires_at
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

/**
 * Pre-write guard for `bots_memory_save` (called from `dsh-plugin.ts` tool guard & pre-execute hooks,
 * zero edits to `dsh-bots`). Mutates `args.until` in place with `+7 days` when temporary/date hints
 * are present without an explicit `until` (only when allowed).
 */
export function evaluateBotsMemorySaveGuard(
  toolName: string,
  args: Record<string, unknown> | null | undefined,
  ctx: MemoryHygieneGuardContext
): MemoryHygieneGuardResult {
  if (toolName !== 'bots_memory_save') return { allowed: true }
  if (ctx.isCommission) return { allowed: true }

  const text = extractNoteTextFromArgs(args)
  if (!text) return { allowed: true }
  const nowMs = ctx.nowMs ?? Date.now()

  // 1. Reject poisoned notes referencing deleted/nonexistent UI buttons
  if (OBSOLETE_UI_BUTTON_RE.test(text)) {
    return {
      allowed: false,
      code: MEMORY_OBSOLETE_UI_REJECTED_CODE,
      reason:
        '记忆准入拦截：该条记忆包含已下线或不存在的旧版界面按钮名称（如「处理完成，继续 AI」「本机诊断」「页签预算开关」），禁止写入长期记忆。'
    }
  }

  // 2. Reject transient round logs from scheduled turns or recruiting specialists (or obvious round-log dumps anywhere)
  const cleanHandle = (ctx.botHandle ?? '').trim().replace(/^@+/, '').toLowerCase()
  const isSpecialist =
    ctx.isDispatcher === false ||
    (cleanHandle.length > 0 && cleanHandle !== 'zp' && cleanHandle !== 'xs')
  if (TRANSIENT_ROUND_LOG_RE.test(text) && (ctx.isScheduledTurn || isSpecialist || /轮断点|轮收尾|已直推.{0,20}防重推/.test(text))) {
    return {
      allowed: false,
      code: MEMORY_TRANSIENT_LOG_REJECTED_CODE,
      reason:
        '记忆准入拦截：轮次断点/当日进度/已直推防重推清单已由本地 SQLite 账本与校准台自动持久化，严禁写入长期记忆（避免记忆膨胀与上下文污染）。'
    }
  }

  // 3. Enforce <= 160 chars hard cap
  if (text.length > MEMORY_MAX_CHARS) {
    return {
      allowed: false,
      code: MEMORY_TOO_LONG_CODE,
      reason: `记忆准入拦截：单条长期记忆长度 ${text.length} 字超过上限（最多 ${MEMORY_MAX_CHARS} 字），请精炼为 1 句核心偏好后再保存。`
    }
  }

  // 4. Duplicate check via 3-gram Jaccard >= 0.45 unless caller already passed `replace_id`
  const replaceId = extractReplaceIdFromArgs(args)
  if (!replaceId && ctx.botsCacheDir) {
    const existingNotes = readExistingNotesSync(ctx.botsCacheDir)
    let bestMatch: { id: string; sim: number } | null = null
    for (const note of existingNotes) {
      if (typeof note.text !== 'string' || !note.text.trim()) continue
      // Scope check: compare against team/shared notes or notes belonging to same bot
      const noteBotId = typeof note.botId === 'string' ? note.botId.trim() : ''
      const scope = typeof note.scope === 'string' ? note.scope.trim().toLowerCase() : ''
      const sameScope =
        !ctx.botId ||
        !noteBotId ||
        noteBotId === ctx.botId ||
        scope === 'team' ||
        scope === 'shared'
      if (!sameScope) continue
      const sim = computeTrigramSimilarity(text, note.text)
      if (sim >= MEMORY_DEDUP_SIMILARITY_THRESHOLD) {
        if (!bestMatch || sim > bestMatch.sim) {
          bestMatch = { id: String(note.id ?? ''), sim }
        }
      }
    }
    if (bestMatch && bestMatch.id) {
      return {
        allowed: false,
        code: MEMORY_DUPLICATE_USE_REPLACE_CODE,
        suggestedReplaceId: bestMatch.id,
        similarity: Number(bestMatch.sim.toFixed(3)),
        reason: `记忆准入拦截：与已有记忆（id=${bestMatch.id}，相似度 ${Math.round(bestMatch.sim * 100)}%）高度重复，请改用 replace_id="${bestMatch.id}" 原地覆盖更新，勿重复新增。`
      }
    }
  }

  // 5. Auto-fill `until` (+7 days) when date/temporary markers appear without explicit expiry
  let suggestedUntil: string | null = null
  const existingUntil = extractUntilFromArgs(args)
  if (!existingUntil && TEMPORARY_DATE_HINT_RE.test(text)) {
    suggestedUntil = formatIsoDateCst(nowMs + MEMORY_DEFAULT_TEMP_TTL_DAYS * 86_400_000)
    if (args && typeof args === 'object') {
      args.until = suggestedUntil
    }
  }

  return {
    allowed: true,
    ...(suggestedUntil ? { suggestedUntil } : {})
  }
}

export type MemoryNoteAuditCategory =
  | 'round_log'
  | 'stale_candidate_dedup'
  | 'obsolete_ui'
  | 'expired'
  | 'duplicate'
  | 'overflow_oldest'
  | 'durable'

export interface AuditedMemoryNoteItem {
  id: string
  botId: string | null
  category: MemoryNoteAuditCategory
  reason: string
  preview: string
  until: string | null
}

export interface AuditAndPruneBotMemoryOptions {
  botsCacheDir: string
  backupsDir: string
  execute?: boolean
  maxNotesPerBot?: number
  nowMs?: number
}

export interface AuditAndPruneBotMemoryResult {
  ok: boolean
  mode: 'preview' | 'executed'
  code?: string
  message: string
  notesPath: string
  backupPath: string | null
  totalBefore: number
  keptCount: number
  prunedCount: number
  countsByCategory: Record<MemoryNoteAuditCategory, number>
  prunedSample: AuditedMemoryNoteItem[]
  keptSample: AuditedMemoryNoteItem[]
}

function parseNoteTimestampMs(note: StoredBotMemoryNote): number {
  for (const field of ['updatedAt', 'createdAt', 'updated', 'at'] as const) {
    const v = note[field]
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v
    if (typeof v === 'string' && v.trim()) {
      const parsed = Date.parse(v.trim())
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
  }
  return 0
}

function parseUntilMs(until?: string | null): number | null {
  if (typeof until !== 'string' || !until.trim()) return null
  const clean = until.trim()
  if (/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    // End of CST day (UTC+8 23:59:59)
    const ms = Date.parse(`${clean}T23:59:59+08:00`)
    return Number.isFinite(ms) ? ms : null
  }
  const ms = Date.parse(clean)
  return Number.isFinite(ms) ? ms : null
}

function redactMemoryPreview(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  return compact.length > 60 ? `${compact.slice(0, 59)}…` : compact
}

/**
 * Audits and optionally prunes bloated `notes.json` across recruiting bots.
 * - Default `execute: false` returns categorized preview with zero writes.
 * - `execute: true` atomically backs up `notes.json` (`0600`) to `.workbench/backups/` before writing pruned notes,
 *   retaining up to `maxNotesPerBot` (default 25) durable long-term preferences per bot.
 */
export async function auditAndPruneBotMemory(
  options: AuditAndPruneBotMemoryOptions
): Promise<AuditAndPruneBotMemoryResult> {
  const nowMs = options.nowMs ?? Date.now()
  const maxNotesPerBot = Math.max(5, Math.min(100, options.maxNotesPerBot ?? MEMORY_DEFAULT_MAX_NOTES_PER_BOT))
  const notesPath = resolveNotesFilePathSync(options.botsCacheDir)

  const emptyCounts: Record<MemoryNoteAuditCategory, number> = {
    round_log: 0,
    stale_candidate_dedup: 0,
    obsolete_ui: 0,
    expired: 0,
    duplicate: 0,
    overflow_oldest: 0,
    durable: 0
  }

  let rawBytes: string
  try {
    const st = await fs.lstat(notesPath)
    if (st.isSymbolicLink() || !st.isFile()) {
      return {
        ok: false,
        mode: options.execute === true ? 'executed' : 'preview',
        code: 'NOTES_FILE_INVALID',
        message: '未找到有效的本机记忆文件（notes.json）。',
        notesPath,
        backupPath: null,
        totalBefore: 0,
        keptCount: 0,
        prunedCount: 0,
        countsByCategory: emptyCounts,
        prunedSample: [],
        keptSample: []
      }
    }
    rawBytes = await fs.readFile(notesPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return {
        ok: true,
        mode: options.execute === true ? 'executed' : 'preview',
        message: '本机尚无记忆文件，无需清理。',
        notesPath,
        backupPath: null,
        totalBefore: 0,
        keptCount: 0,
        prunedCount: 0,
        countsByCategory: emptyCounts,
        prunedSample: [],
        keptSample: []
      }
    }
    throw err
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawBytes)
  } catch {
    return {
      ok: false,
      mode: options.execute === true ? 'executed' : 'preview',
      code: 'NOTES_JSON_CORRUPT',
      message: '本机记忆文件 JSON 解析失败，已中止清理以防误删。',
      notesPath,
      backupPath: null,
      totalBefore: 0,
      keptCount: 0,
      prunedCount: 0,
      countsByCategory: emptyCounts,
      prunedSample: [],
      keptSample: []
    }
  }

  const doc = readNotesArrayFromDocument(parsed)
  const allNotes = doc.notes
  const counts: Record<MemoryNoteAuditCategory, number> = { ...emptyCounts }
  const prunedItems: AuditedMemoryNoteItem[] = []
  const candidatesByBot = new Map<string, Array<{ note: StoredBotMemoryNote; ts: number }>>()

  for (const note of allNotes) {
    const id = String(note.id ?? '')
    const origin = doc.noteOrigin?.get(note)
    const botKey =
      origin?.container === 'bot' && origin.botId
        ? origin.botId
        : origin?.container === 'team'
          ? '__team__'
          : typeof note.botId === 'string' && note.botId.trim()
            ? note.botId.trim()
            : '__shared__'
    const text = typeof note.text === 'string' ? note.text.trim() : ''
    const ts = parseNoteTimestampMs(note)
    const untilMs = parseUntilMs(note.until)
    const ageMs = ts > 0 ? Math.max(0, nowMs - ts) : 0

    let dropCategory: MemoryNoteAuditCategory | null = null
    let dropReason = ''

    if (untilMs !== null && untilMs < nowMs) {
      dropCategory = 'expired'
      dropReason = `已过有效期（until=${note.until}）`
    } else if (OBSOLETE_UI_BUTTON_RE.test(text)) {
      dropCategory = 'obsolete_ui'
      dropReason = '包含已下线或不存在的旧版界面按钮词'
    } else if (STALE_CANDIDATE_DEDUP_RE.test(text) && (ageMs >= 7 * 86_400_000 || ts === 0)) {
      dropCategory = 'stale_candidate_dedup'
      dropReason = '历史候选人防重推/批次流水记录（已由人才库托管）'
    } else if (TRANSIENT_ROUND_LOG_RE.test(text)) {
      dropCategory = 'round_log'
      dropReason = '定时轮/盘点流水账，已由本地账本持久化'
    }

    if (dropCategory) {
      counts[dropCategory] += 1
      prunedItems.push({
        id,
        botId: botKey === '__shared__' ? null : botKey,
        category: dropCategory,
        reason: dropReason,
        preview: redactMemoryPreview(text),
        until: note.until ?? null
      })
      continue
    }

    const bucket = candidatesByBot.get(botKey) ?? []
    bucket.push({ note, ts })
    candidatesByBot.set(botKey, bucket)
  }

  // Deduplicate within each bot (newest wins) and enforce <= maxNotesPerBot
  const keptNotes: StoredBotMemoryNote[] = []
  const keptAudit: AuditedMemoryNoteItem[] = []

  for (const [botKey, bucket] of candidatesByBot.entries()) {
    // Sort newest first so latest preference supersedes older duplicate
    bucket.sort((a, b) => b.ts - a.ts)
    const uniqueForBot: Array<{ note: StoredBotMemoryNote; ts: number }> = []
    for (const entry of bucket) {
      const text = typeof entry.note.text === 'string' ? entry.note.text.trim() : ''
      const dupOf = uniqueForBot.find(
        (existing) =>
          typeof existing.note.text === 'string' &&
          computeTrigramSimilarity(text, existing.note.text) >= MEMORY_DEDUP_SIMILARITY_THRESHOLD
      )
      if (dupOf) {
        counts.duplicate += 1
        prunedItems.push({
          id: String(entry.note.id ?? ''),
          botId: botKey === '__shared__' ? null : botKey,
          category: 'duplicate',
          reason: `与更新记忆（id=${String(dupOf.note.id ?? '')}）重复`,
          preview: redactMemoryPreview(text),
          until: entry.note.until ?? null
        })
        continue
      }
      uniqueForBot.push(entry)
    }

    const keptForBot = uniqueForBot.slice(0, maxNotesPerBot)
    const overflowForBot = uniqueForBot.slice(maxNotesPerBot)
    for (const ov of overflowForBot) {
      counts.overflow_oldest += 1
      prunedItems.push({
        id: String(ov.note.id ?? ''),
        botId: botKey === '__shared__' ? null : botKey,
        category: 'overflow_oldest',
        reason: `超出单 Bot 长期记忆上限（${maxNotesPerBot} 条）`,
        preview: redactMemoryPreview(String(ov.note.text ?? '')),
        until: ov.note.until ?? null
      })
    }
    for (const kept of keptForBot) {
      counts.durable += 1
      keptNotes.push(kept.note)
      keptAudit.push({
        id: String(kept.note.id ?? ''),
        botId: botKey === '__shared__' ? null : botKey,
        category: 'durable',
        reason: '有效长期偏好/规则',
        preview: redactMemoryPreview(String(kept.note.text ?? '')),
        until: kept.note.until ?? null
      })
    }
  }

  let backupPath: string | null = null
  if (options.execute === true && prunedItems.length > 0) {
    await fs.mkdir(options.backupsDir, { recursive: true })
    const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-')
    backupPath = path.join(options.backupsDir, `notes-backup-${stamp}-${randomUUID().slice(0, 6)}.json`)
    await fs.writeFile(backupPath, rawBytes, { encoding: 'utf8', mode: 0o600 })
    if (process.platform !== 'win32') {
      await fs.chmod(backupPath, 0o600).catch(() => undefined)
    }

    const nextDoc = (() => {
      if (doc.shape === 'dsh_bots_map' && doc.rawObject) {
        const nextBots: Record<string, StoredBotMemoryNote[]> = {}
        for (const bId of doc.botKeys ?? []) {
          nextBots[bId] = []
        }
        const nextTeam: StoredBotMemoryNote[] = []
        for (const kNote of keptNotes) {
          const orig = doc.noteOrigin?.get(kNote)
          if (orig?.container === 'team') {
            nextTeam.push(kNote)
          } else if (orig?.container === 'bot' && orig.botId) {
            if (!nextBots[orig.botId]) nextBots[orig.botId] = []
            nextBots[orig.botId]!.push(kNote)
          }
        }
        return {
          ...doc.rawObject,
          bots: nextBots,
          ...(Array.isArray(doc.rawObject.team) ? { team: nextTeam } : {})
        }
      }
      if (doc.shape === 'array') return keptNotes
      if (doc.shape === 'notes_obj' && doc.rawObject) return { ...doc.rawObject, notes: keptNotes }
      if (doc.shape === 'items_obj' && doc.rawObject) return { ...doc.rawObject, items: keptNotes }
      return keptNotes
    })()
    const tmpPath = `${notesPath}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
    await fs.writeFile(tmpPath, `${JSON.stringify(nextDoc, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600
    })
    if (process.platform !== 'win32') {
      await fs.chmod(tmpPath, 0o600).catch(() => undefined)
    }
    await fs.rename(tmpPath, notesPath)
  }

  const mode = options.execute === true ? 'executed' : 'preview'
  const message =
    mode === 'preview'
      ? `记忆盘点预览：共 ${allNotes.length} 条，建议清理 ${prunedItems.length} 条（轮次流水 ${counts.round_log}、过时防重推 ${counts.stale_candidate_dedup}、旧界面毒词 ${counts.obsolete_ui}、过期 ${counts.expired}、重复 ${counts.duplicate}、超限 ${counts.overflow_oldest}），保留长期有效偏好 ${keptNotes.length} 条。传 execute: true 将先备份再执行瘦身。`
      : prunedItems.length > 0
        ? `记忆瘦身完成：已备份原文件并清理 ${prunedItems.length} 条无效/重复记忆，保留 ${keptNotes.length} 条长期有效偏好（原 ${allNotes.length} 条）。`
        : `本机 ${allNotes.length} 条记忆均为有效长期偏好，无需清理。`

  return {
    ok: true,
    mode,
    message,
    notesPath,
    backupPath,
    totalBefore: allNotes.length,
    keptCount: keptNotes.length,
    prunedCount: prunedItems.length,
    countsByCategory: counts,
    prunedSample: prunedItems.slice(0, 20),
    keptSample: keptAudit.slice(0, 20)
  }
}
