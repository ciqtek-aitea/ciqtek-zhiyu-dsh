import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  BeisenInterviewEvaluationConclusion,
  BeisenInterviewInterviewerEvaluation,
  BeisenInterviewRoundSummary,
  BeisenInterviewSummary,
  BeisenInterviewWatchRecord
} from '../../shared/types.js'
import { beisenAsiaShanghaiDateTimeSchema, beisenGuidSchema } from '../../shared/schemas.js'
import type { BeisenCallOptions, BeisenCallResult } from './beisen-service.js'
import { writeJsonFileAtomically0600 } from './beisen-web-session-bridge.js'
import { redactSecrets } from './secret-store.js'

const PRESIGNED_URL_RE =
  /https?:\/\/[^\s"'<>)]+(?:signature|sig|expires|token|x-amz|ossaccesskeyid|q-sign|auth|secret)[^\s"'<>)]*/gi
const GENERIC_HTTP_URL_RE = /https?:\/\/[^\s"'<>)]+/gi
const CN_ID_CARD_RE = /\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/g
const BANK_CARD_RE = /\b\d{16,19}\b/g
const CN_MOBILE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g

const BLOCKED_RAW_KEY_RE =
  /url|download|signature|token|secret|password|cookie|authorization|certificateNumber|idCard|bankAccount|payCard|mobile|phone/i

export function sanitizeEvaluationText(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const cleaned = redactSecrets(trimmed)
    .replace(PRESIGNED_URL_RE, '[REDACTED_URL]')
    .replace(GENERIC_HTTP_URL_RE, '[REDACTED_URL]')
    .replace(CN_ID_CARD_RE, '[REDACTED_ID]')
    .replace(BANK_CARD_RE, '[REDACTED_CARD]')
    .replace(CN_MOBILE_RE, '[REDACTED_PHONE]')
    .trim()
  return cleaned || null
}

function normalizeConclusion(raw: unknown): BeisenInterviewEvaluationConclusion {
  if (raw === undefined || raw === null) return 'unknown'
  const text = String(raw).trim().toLowerCase()
  if (!text) return 'unknown'
  if (
    text === '1' ||
    text === 'pass' ||
    text === 'passed' ||
    text.includes('通过') ||
    text.includes('推荐') ||
    text.includes('录用')
  ) {
    return 'pass'
  }
  if (
    text === '2' ||
    text === 'reject' ||
    text === 'rejected' ||
    text === 'fail' ||
    text === 'failed' ||
    text.includes('淘汰') ||
    text.includes('不通过') ||
    text.includes('拒绝')
  ) {
    return 'reject'
  }
  if (
    text === '0' ||
    text === 'pending' ||
    text.includes('待') ||
    text.includes('未评') ||
    text.includes('暂缓')
  ) {
    return 'pending'
  }
  return 'unknown'
}

function asArrayOfObjects(val: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(val)) {
    return val.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
  }
  if (val && typeof val === 'object') {
    const obj = val as Record<string, unknown>
    for (const key of ['items', 'Items', 'list', 'List', 'data', 'Data', 'evaluations', 'files']) {
      if (Array.isArray(obj[key])) {
        return (obj[key] as unknown[]).filter(
          (x): x is Record<string, unknown> => Boolean(x && typeof x === 'object')
        )
      }
    }
    return [obj]
  }
  return []
}

function pickStr(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
    if (typeof val === 'number' && Number.isFinite(val)) return String(val)
  }
  return null
}

function pickId(obj: Record<string, unknown>, keys: readonly string[]): string | number | null {
  for (const key of keys) {
    const val = obj[key]
    if (typeof val === 'number' && Number.isFinite(val)) return val
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return null
}

function extractSafeAttachmentSummaries(raw: unknown): string[] {
  const rows = asArrayOfObjects(raw)
  const out: string[] = []
  for (const row of rows) {
    const fileName = pickStr(row, ['fileName', 'FileName', 'name', 'Name', 'title', 'Title'])
    const textSnippet = sanitizeEvaluationText(
      pickStr(row, [
        'summary',
        'Summary',
        'content',
        'Content',
        'comment',
        'Comment',
        'text',
        'Text',
        'remark',
        'Remark'
      ])
    )
    if (fileName && textSnippet) {
      out.push(`${fileName}：${textSnippet}`)
    } else if (textSnippet) {
      out.push(textSnippet)
    } else if (fileName) {
      out.push(`评价附件：${fileName}（已完成安全脱敏，未返回临时下载链接）`)
    } else {
      const safePairs = Object.entries(row)
        .filter(([k, v]) => !BLOCKED_RAW_KEY_RE.test(k) && (typeof v === 'string' || typeof v === 'number'))
        .map(([k, v]) => `${k}=${sanitizeEvaluationText(String(v)) ?? ''}`)
        .filter(Boolean)
      if (safePairs.length > 0) {
        out.push(safePairs.join('，'))
      }
    }
  }
  return out
}

function parseAsiaShanghaiToUtcMs(bareDateTime: string): number {
  const parsed = Date.parse(`${bareDateTime}+08:00`)
  if (!Number.isFinite(parsed)) {
    throw new Error(`INVALID_ASIA_SHANGHAI_DATETIME: ${bareDateTime}`)
  }
  return parsed
}

function computeWatchSchedule(interviewEndTime: string): {
  firstCheckAt: string
  secondCheckAt: string | null
} {
  const endMs = parseAsiaShanghaiToUtcMs(interviewEndTime)
  const firstMs = endMs + 2 * 60 * 60 * 1_000
  const datePart = interviewEndTime.slice(0, 10)
  const endOfWorkdayMs = parseAsiaShanghaiToUtcMs(`${datePart}T17:30:00`)
  return {
    firstCheckAt: new Date(firstMs).toISOString(),
    secondCheckAt: firstMs < endOfWorkdayMs ? new Date(endOfWorkdayMs).toISOString() : null
  }
}

export interface BeisenInterviewReadbackCaller {
  callAction: (options: BeisenCallOptions) => Promise<BeisenCallResult>
}

export interface BeisenInterviewWatchEvent {
  readonly watch: BeisenInterviewWatchRecord
  readonly summary: BeisenInterviewSummary
}

export type BeisenInterviewWatchListener = (event: BeisenInterviewWatchEvent) => void

export interface BeisenInterviewReadbackServiceOptions {
  caller: BeisenInterviewReadbackCaller
  watchesFilePath: string
  nowFn?: () => number
}

interface WatchStoreFile {
  readonly schemaVersion: 1
  readonly updatedAt: string
  readonly watches: BeisenInterviewWatchRecord[]
}

export class BeisenInterviewReadbackService {
  private readonly caller: BeisenInterviewReadbackCaller
  private readonly watchesFilePath: string
  private readonly nowFn: () => number
  private readonly listeners = new Set<BeisenInterviewWatchListener>()
  private schedulerTimer: ReturnType<typeof setInterval> | null = null
  private watchesCache: BeisenInterviewWatchRecord[] | null = null

  constructor(options: BeisenInterviewReadbackServiceOptions) {
    this.caller = options.caller
    this.watchesFilePath = options.watchesFilePath
    this.nowFn = options.nowFn ?? (() => Date.now())
  }

  getWatchesFilePath(): string {
    return this.watchesFilePath
  }

  subscribe(listener: BeisenInterviewWatchListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  async readSummary(options: {
    applyId: string
    candidateName?: string | null
    jobTitle?: string | null
    includeEvaluationFiles?: boolean
  }): Promise<BeisenInterviewSummary> {
    const applyId = options.applyId.trim()
    const interviewsRes = await this.caller.callAction({
      action: 'GetInterviewsByApplyId',
      params: { applyId }
    })

    const interviewRows = asArrayOfObjects(interviewsRes.rows ?? interviewsRes.data)
    const rounds: BeisenInterviewRoundSummary[] = []

    for (const row of interviewRows) {
      const interviewId = pickId(row, ['interviewId', 'InterviewId', 'id', 'Id'])
      const interviewArrangementId = pickId(row, [
        'interviewArrangementId',
        'InterviewArrangementId',
        'arrangementId'
      ])
      const interviewScheduleId = pickId(row, [
        'interviewScheduleId',
        'InterviewScheduleId',
        'scheduleId'
      ])

      const interviewerRawList = Array.isArray(row.interviewers)
        ? (row.interviewers as Array<Record<string, unknown>>)
        : Array.isArray(row.interviewerList)
          ? (row.interviewerList as Array<Record<string, unknown>>)
          : []
      const expectedInterviewerNames = interviewerRawList
        .map((iv) => pickStr(iv, ['name', 'Name', 'interviewerName', 'userName']))
        .filter((x): x is string => Boolean(x))

      const evaluations: BeisenInterviewInterviewerEvaluation[] = []
      if (interviewId !== null) {
        try {
          const evalRes = await this.caller.callAction({
            action: 'GetEvaluationsByInterviewId',
            params: { interviewId }
          })
          const evalRows = asArrayOfObjects(evalRes.rows ?? evalRes.data)
          for (const ev of evalRows) {
            const evaluationId = pickId(ev, [
              'interviewEvaluationId',
              'evaluationId',
              'id',
              'Id'
            ])
            const hasAttachmentFile = Boolean(
              ev.hasAttachmentFile ||
                ev.hasFile ||
                (Array.isArray(ev.fileIds) && ev.fileIds.length > 0) ||
                (Array.isArray(ev.attachments) && ev.attachments.length > 0) ||
                ev.evaluationFileId
            )

            let attachmentSummaries: string[] = []
            if (hasAttachmentFile && options.includeEvaluationFiles !== false) {
              try {
                const fileParams: Record<string, unknown> = {
                  interviewId,
                  ...(evaluationId !== null ? { interviewEvaluationId: evaluationId } : {})
                }
                const fileRes = await this.caller.callAction({
                  action: 'GetInterviewEvaluationFile',
                  params: fileParams
                })
                attachmentSummaries = extractSafeAttachmentSummaries(fileRes.rows ?? fileRes.data)
              } catch {
                attachmentSummaries = ['评价附件存在，暂未能读取文本摘要（已安全忽略临时链接）']
              }
            }

            evaluations.push({
              interviewerId: pickId(ev, ['interviewerId', 'evaluatorId', 'userId', 'InterviewerId']),
              interviewerName: pickStr(ev, [
                'interviewerName',
                'evaluatorName',
                'userName',
                'name'
              ]),
              conclusion: normalizeConclusion(
                ev.result ?? ev.evaluationResult ?? ev.conclusion ?? ev.passStatus ?? ev.status
              ),
              score:
                typeof ev.score === 'number' || typeof ev.score === 'string'
                  ? ev.score
                  : typeof ev.totalScore === 'number' || typeof ev.totalScore === 'string'
                    ? ev.totalScore
                    : null,
              commentSummary: sanitizeEvaluationText(
                pickStr(ev, [
                  'comment',
                  'Comment',
                  'evaluationContent',
                  'content',
                  'remark',
                  'summary',
                  'opinion'
                ])
              ),
              submittedAt: pickStr(ev, ['submittedAt', 'submitTime', 'modifiedTime', 'createdTime']),
              hasAttachmentFile,
              attachmentSummaries
            })
          }
        } catch {
          // Non-fatal: retain round info even if evaluation query returns empty/error
        }
      }

      const submittedNames = new Set(
        evaluations
          .filter((e) => e.conclusion !== 'pending' && e.interviewerName)
          .map((e) => e.interviewerName!)
      )
      const pendingEvaluationInterviewers = expectedInterviewerNames.filter(
        (name) => !submittedNames.has(name)
      )

      rounds.push({
        interviewId,
        interviewArrangementId,
        interviewScheduleId,
        round: pickId(row, ['round', 'interviewRound', 'turn']),
        startTime: pickStr(row, ['interviewStartTime', 'startTime', 'StartTime']),
        endTime: pickStr(row, ['interviewEndTime', 'endTime', 'EndTime']),
        interviewWay: pickStr(row, ['interviewWayName', 'interviewWay', 'interviewTypeName']),
        status: pickStr(row, ['statusName', 'status', 'interviewStatus']),
        applicantReplyStatus: pickStr(row, [
          'applicantReplyStatusName',
          'applicantReplyStatus',
          'replyStatus'
        ]),
        signStatus: pickStr(row, ['signStatusName', 'signStatus', 'signInStatus']),
        evaluations,
        pendingEvaluationInterviewers
      })
    }

    const latestRound = rounds[rounds.length - 1]
    const latestEvals = latestRound?.evaluations ?? []
    const allEvaluationsSubmitted = Boolean(
      latestRound &&
        latestEvals.length > 0 &&
        latestRound.pendingEvaluationInterviewers.length === 0 &&
        latestEvals.every((e) => e.conclusion !== 'pending')
    )

    let overallConclusion: BeisenInterviewEvaluationConclusion = 'pending'
    if (latestEvals.some((e) => e.conclusion === 'reject')) {
      overallConclusion = 'reject'
    } else if (
      allEvaluationsSubmitted &&
      latestEvals.every((e) => e.conclusion === 'pass')
    ) {
      overallConclusion = 'pass'
    } else if (latestEvals.length === 0) {
      overallConclusion = rounds.length > 0 ? 'pending' : 'unknown'
    }

    let nextStepPrompt: string | null = null
    if (overallConclusion === 'pass') {
      nextStepPrompt =
        '该候选人本轮面试已通过，是否需要安排下一轮面试，或进入线下谈薪与后续北森网页 Offer 流程？'
    } else if (latestRound && latestRound.pendingEvaluationInterviewers.length > 0) {
      nextStepPrompt = `目前仍有 ${latestRound.pendingEvaluationInterviewers.length} 位面试官（${latestRound.pendingEvaluationInterviewers.join('、')}）未提交评价，建议提醒补填后再推进。`
    } else if (
      latestRound?.applicantReplyStatus &&
      /拒|未接受|待答复|取消/i.test(latestRound.applicantReplyStatus)
    ) {
      nextStepPrompt = `候选人当前答复状态为「${latestRound.applicantReplyStatus}」，请确认是否需要改期或跟进。`
    }

    return {
      applyId,
      candidateName: options.candidateName?.trim() || null,
      jobTitle: options.jobTitle?.trim() || null,
      checkedAt: new Date(this.nowFn()).toISOString(),
      overallConclusion,
      rounds,
      allEvaluationsSubmitted,
      nextStepPrompt
    }
  }

  private async loadWatches(): Promise<BeisenInterviewWatchRecord[]> {
    if (this.watchesCache) return [...this.watchesCache]
    try {
      const raw = await fs.readFile(this.watchesFilePath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<WatchStoreFile>
      const items = Array.isArray(parsed?.watches) ? parsed.watches : []
      this.watchesCache = items
      return [...items]
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        this.watchesCache = []
        return []
      }
      throw err
    }
  }

  private async saveWatches(watches: BeisenInterviewWatchRecord[]): Promise<void> {
    this.watchesCache = [...watches]
    const payload: WatchStoreFile = {
      schemaVersion: 1,
      updatedAt: new Date(this.nowFn()).toISOString(),
      watches
    }
    await writeJsonFileAtomically0600(this.watchesFilePath, payload)
  }

  async listWatches(): Promise<BeisenInterviewWatchRecord[]> {
    return this.loadWatches()
  }

  async scheduleWatch(input: {
    applyId: string
    interviewEndTime: string
    candidateName?: string | null
    jobTitle?: string | null
  }): Promise<BeisenInterviewWatchRecord> {
    const applyId = beisenGuidSchema.parse(input.applyId).toLowerCase()
    const interviewEndTime = beisenAsiaShanghaiDateTimeSchema.parse(input.interviewEndTime)
    const { firstCheckAt, secondCheckAt } = computeWatchSchedule(interviewEndTime)
    const nowIso = new Date(this.nowFn()).toISOString()

    const watches = await this.loadWatches()
    const existing = watches.find(
      (w) =>
        w.applyId === applyId &&
        w.interviewEndTime === interviewEndTime &&
        w.state === 'pending'
    )
    if (existing) {
      return existing
    }

    const record: BeisenInterviewWatchRecord = {
      watchId: `watch_${randomUUID().slice(0, 12)}`,
      applyId,
      candidateName: input.candidateName?.trim() || null,
      jobTitle: input.jobTitle?.trim() || null,
      interviewEndTime,
      firstCheckAt,
      secondCheckAt,
      checkCount: 0,
      state: 'pending',
      lastSummaryDigest: null,
      updatedAt: nowIso
    }

    watches.push(record)
    await this.saveWatches(watches)
    return record
  }

  async cancelWatch(applyIdOrWatchId: string): Promise<BeisenInterviewWatchRecord | null> {
    const needle = applyIdOrWatchId.trim().toLowerCase()
    const watches = await this.loadWatches()
    let updated: BeisenInterviewWatchRecord | null = null
    const nowIso = new Date(this.nowFn()).toISOString()

    const next = watches.map((w) => {
      if (
        w.state === 'pending' &&
        (w.watchId.toLowerCase() === needle || w.applyId.toLowerCase() === needle)
      ) {
        updated = { ...w, state: 'canceled', updatedAt: nowIso }
        return updated
      }
      return w
    })

    if (updated) {
      await this.saveWatches(next)
    }
    return updated
  }

  async runDueWatches(nowMs = this.nowFn()): Promise<BeisenInterviewWatchEvent[]> {
    const watches = await this.loadWatches()
    const dueEvents: BeisenInterviewWatchEvent[] = []
    let mutated = false

    const next = [...watches]
    for (let i = 0; i < next.length; i += 1) {
      const watch = next[i]!
      if (watch.state !== 'pending' || watch.checkCount >= 2) continue

      const dueAtStr = watch.checkCount === 0 ? watch.firstCheckAt : watch.secondCheckAt
      if (!dueAtStr) {
        next[i] = { ...watch, state: 'expired', updatedAt: new Date(nowMs).toISOString() }
        mutated = true
        continue
      }
      if (nowMs < Date.parse(dueAtStr)) continue

      const summary = await this.readSummary({
        applyId: watch.applyId,
        candidateName: watch.candidateName,
        jobTitle: watch.jobTitle,
        includeEvaluationFiles: true
      })

      const nextCount = watch.checkCount + 1
      const hasMoreChecks = nextCount < 2 && Boolean(watch.secondCheckAt)
      const nextState: BeisenInterviewWatchRecord['state'] = summary.allEvaluationsSubmitted
        ? 'completed'
        : hasMoreChecks
          ? 'pending'
          : 'expired'

      const updatedWatch: BeisenInterviewWatchRecord = {
        ...watch,
        checkCount: nextCount,
        state: nextState,
        lastSummaryDigest: `${summary.overallConclusion} (${summary.rounds.length} 轮)`,
        updatedAt: new Date(nowMs).toISOString()
      }
      next[i] = updatedWatch
      mutated = true

      const ev: BeisenInterviewWatchEvent = { watch: updatedWatch, summary }
      dueEvents.push(ev)
      for (const listener of this.listeners) {
        try {
          listener(ev)
        } catch {
          // Ignore subscriber errors
        }
      }
    }

    if (mutated) {
      await this.saveWatches(next)
    }
    return dueEvents
  }

  startScheduler(intervalMs = 300_000): void {
    if (this.schedulerTimer !== null) return
    const safeInterval = Math.max(10_000, intervalMs)
    this.schedulerTimer = setInterval(() => {
      void this.runDueWatches().catch(() => undefined)
    }, safeInterval)
    this.schedulerTimer.unref?.()
  }

  stopScheduler(): void {
    if (this.schedulerTimer !== null) {
      clearInterval(this.schedulerTimer)
      this.schedulerTimer = null
    }
  }
}

export function defaultBeisenInterviewWatchesPath(workbenchDir: string): string {
  return path.join(workbenchDir, 'beisen-interview-watches.json')
}
