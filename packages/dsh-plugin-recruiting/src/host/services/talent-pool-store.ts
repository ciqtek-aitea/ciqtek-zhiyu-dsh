import { createHash, randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import zlib from 'node:zlib'
import type {
  ArchivedOriginalResume,
  CandidateAttachment,
  CandidateDecision,
  CandidateFollowUpHandle,
  CandidateHandoffProfile,
  CandidatePushState,
  CandidateResumeBlock,
  CandidateUnlockedContact,
  CommunicationConfirmation,
  HumanCalibrationVerdict,
  LiepinOnlineExportFormat,
  OnlineResumeExportSource,
  OriginalResumeBaseInfo,
  OriginalResumeEduItem,
  OriginalResumeJobWant,
  OriginalResumeProjectItem,
  OriginalResumeSection,
  OriginalResumeStructured,
  OriginalResumeWorkItem,
  PlatformId,
  ReviewCandidate,
  ReviewRoundFile,
  SourcingChannel,
  TalentPoolArchivedAttachment,
  TalentPoolArchivedAttachmentVersion,
  TalentPoolCandidateDetail,
  TalentPoolCandidateProfile,
  TalentPoolEvaluationRecord,
  TalentPoolIndexEntry,
  TalentPoolJobCount,
  TalentPoolListResponse,
  TalentPoolOnlineResumeExport,
  TalentPoolStats,
  TalentPoolSyncResult
} from '../../shared/types.js'
import {
  mergeCandidateHandoffProfile,
  mergeCommunicationConfirmations,
  sanitizeCandidateHandoffProfile,
  sanitizeCommunicationConfirmations
} from '../../shared/communication-confirmations.js'
import {
  classifyHumanJudgment,
  isUnratedCandidateLike,
  isVisibleInCalibrationWorkbench,
  type HumanFilterValue
} from '../../shared/calibration-semantics.js'
import {
  isValidPositiveNumericId,
  mergeAliasLists,
  namesExplicitlyConflict,
  sameNamespaceExplicitUidsConflict
} from '../../shared/dedup-semantics.js'
import {
  buildSucceededPushTransactionIndex,
  extractGenuinePushStateTimestamp,
  isPushStateCompatibleWithJob,
  isValidIsoTimestamp,
  matchSucceededPushTransaction,
  mergeSameRankPushStates,
  pickEarlierValidIso,
  pickLaterValidIso,
  stampPushStateJobAttribution
} from '../../shared/push-timestamp.js'
import { normalizeCalibrationTitle } from '../../shared/calibration-scope.js'
import {
  extractSourcingChannelFromResumePayload,
  inferSourcingChannelFromIdentifier,
  normalizeSourcingChannel
} from '../../shared/schemas.js'
import type { ConfigStore } from './config-store.js'
import {
  extractZhilianRuntimeCityMap,
  isNumericZhilianCityCode,
  resolveZhilianCityCode,
  resolveZhilianPurposeCities
} from './zhilian-city-codes.js'

export interface TalentPoolStoreOptions {
  configStore: ConfigStore
  ledgerFilePath?: string
}

export interface ArchiveOriginalResumeMeta {
  uid?: string | null
  platform?: PlatformId
  candidateRef?: string | null
  requestId?: string | null
  jobId?: string | null
  jobTitle?: string | null
  archivedAt?: string | null
  sourcingChannel?: SourcingChannel | null
  accountId?: string | null
  accountLabel?: string | null
  contactMeta?: CandidateFollowUpHandle | null
}

export interface TalentPoolFilter {
  q?: string
  decision?: 'all' | CandidateDecision
  humanFilter?: HumanFilterValue
  foregroundOnly?: boolean
  platform?: 'all' | PlatformId
  accountId?: 'all' | string
  jobTitle?: string
  onlyWithOriginalResume?: boolean
  onlyWithAttachment?: boolean
}

export interface RecordCandidateGreetedInput {
  platform: PlatformId
  uidHints: ReadonlyArray<string | null | undefined>
  accountId?: string | null
  accountLabel?: string | null
  greetedAt?: string | null
  jobId?: string | null
  jobTitle?: string | null
  sourcingChannel?: SourcingChannel | null
  contactMeta?: CandidateFollowUpHandle | null
  name?: string | null
}

export interface ResolvedArchivedAttachment {
  filePath: string
  filename: string
  mimeType: string
  sha256: string
  sizeBytes: number
}

export interface VerifiedFullResumeCheckResult {
  hasFullResume: boolean
  charCount: number
  source: 'talent_pool' | 'liepin_ledger' | 'platform_ledger' | 'none'
}

export interface ArchiveVerifiedOriginalAttachmentInput {
  platform: PlatformId
  uid: string
  localPath: string
  name?: string | null
  jobKey?: string | null
  jobTitle?: string | null
  filename?: string | null
  attachmentId?: string | null
  messageId?: string | null
  attachmentIndex?: number | null
  sentAt?: string | null
  capturedAt?: string | null
  roundId?: string | null
  sourcingChannel?: SourcingChannel | null
  accountId?: string | null
  accountLabel?: string | null
}

export interface ArchiveVerifiedOriginalAttachmentResult {
  uid: string
  platform: PlatformId
  attachment: TalentPoolArchivedAttachment
  /** True when a brand-new verified attachment SHA-256 was archived; false when an identical already-archived SHA-256 was re-ingested. */
  isNewAttachment: boolean
  jobKey?: string | null
  jobTitle?: string | null
  greeted?: boolean
  greetedAt?: string | null
  hasOriginalResume?: boolean
}

export interface ArchiveOnlineResumeExportInput {
  platform: PlatformId
  uid: string
  localPath: string
  format: LiepinOnlineExportFormat
  source?: OnlineResumeExportSource
  filename?: string | null
  sourceResumeSha256?: string | null
  containsContactInfo?: boolean | null
  accountId?: string | null
  accountLabel?: string | null
}

export interface ArchiveOnlineResumeExportResult {
  uid: string
  platform: PlatformId
  onlineResumeExport: TalentPoolOnlineResumeExport
}

export interface ResolvedArchivedOnlineResumeExport {
  filePath: string
  filename: string
  mimeType: string
  sha256: string
  sizeBytes: number
  format: LiepinOnlineExportFormat
}

const KNOWN_PLATFORMS = new Set<PlatformId>(['liepin', 'boss', 'zhilian', '51job'])

export function toPoolEntryKey(
  platform: PlatformId,
  uid: string,
  accountId?: string | null
): string {
  const cleanUid = uid.trim()
  const cleanAccount = typeof accountId === 'string' ? accountId.trim() : ''
  const isSecondary = cleanAccount.length > 0 && cleanAccount !== 'default'
  if (isSecondary) {
    const secondaryPrefix = `${platform}:${cleanAccount}:`
    if (cleanUid.startsWith(secondaryPrefix)) return cleanUid
    const stripped = cleanUid.startsWith(`${platform}:`)
      ? cleanUid.slice(platform.length + 1)
      : cleanUid
    return `${secondaryPrefix}${stripped}`
  }
  const prefix = `${platform}:`
  if (cleanUid.startsWith(prefix)) return cleanUid
  return `${prefix}${cleanUid}`
}

function splitPlatformPrefixedKey(raw: string): {
  platform: PlatformId | null
  accountId: string | null
  uid: string
} {
  const trimmed = raw.trim()
  for (const p of KNOWN_PLATFORMS) {
    if (trimmed.startsWith(`${p}:`)) {
      const rest = trimmed.slice(p.length + 1)
      // Support slot-scoped pool entry keys such as `zhilian:slot-2:12345` (never split `user:...`!)
      const colonIdx = rest.indexOf(':')
      if (colonIdx > 0) {
        const maybeSlot = rest.slice(0, colonIdx).trim()
        const afterSlot = rest.slice(colonIdx + 1).trim()
        if (
          maybeSlot &&
          afterSlot &&
          maybeSlot !== 'user' &&
          /^(?:slot[-_]?\d+|acc[-_]?[a-z0-9_-]+|[a-z]+_acc_[a-z0-9_-]+|default)$/i.test(maybeSlot)
        ) {
          return { platform: p, accountId: maybeSlot, uid: afterSlot }
        }
      }
      return { platform: p, accountId: null, uid: rest }
    }
  }
  return { platform: null, accountId: null, uid: trimmed }
}

interface TalentPoolIndexFile {
  schemaVersion: 1
  syncedAt: string | null
  updatedAt: string
  entries: Record<string, TalentPoolIndexEntry>
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  return null
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) {
    const single = asNonEmptyString(value)
    return single ? [single] : []
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      if (trimmed) out.push(trimmed)
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const obj = item as Record<string, unknown>
      const text =
        asNonEmptyString(obj.nameShow) ??
        asNonEmptyString(obj.name) ??
        asNonEmptyString(obj.tagName) ??
        asNonEmptyString(obj.title) ??
        asNonEmptyString(obj.label) ??
        asNonEmptyString(obj.desc) ??
        asNonEmptyString(obj.descr) ??
        asNonEmptyString(obj.content) ??
        asNonEmptyString(obj.text)
      if (text) out.push(text)
    }
  }
  return out
}

function formatEpochOrDatePoint(raw: unknown, isEnd: boolean): string | null {
  if (raw === null || raw === undefined) return null
  if (raw === 0 || raw === '0') {
    return isEnd ? '至今' : null
  }
  const str = asNonEmptyString(raw)
  if (!str) return null
  if (str === '0' || str === '-1') {
    return isEnd ? '至今' : null
  }
  if (/^\d{12,14}$/.test(str)) {
    const ms = Number(str)
    if (Number.isFinite(ms) && ms > 0) {
      // Shift by +08:00 (China Standard Time) so month boundaries match Zhilian/Chinese resume dates deterministically
      const cst = new Date(ms + 8 * 3600 * 1000)
      const yyyy = cst.getUTCFullYear()
      const mm = String(cst.getUTCMonth() + 1).padStart(2, '0')
      return `${yyyy}.${mm}`
    }
  }
  if (/^\d{9,10}$/.test(str)) {
    const sec = Number(str)
    if (Number.isFinite(sec) && sec > 0) {
      const cst = new Date(sec * 1000 + 8 * 3600 * 1000)
      const yyyy = cst.getUTCFullYear()
      const mm = String(cst.getUTCMonth() + 1).padStart(2, '0')
      return `${yyyy}.${mm}`
    }
  }
  return str
}

function formatPeriod(start: unknown, end: unknown, fallbackSpan?: unknown): string | null {
  const s = formatEpochOrDatePoint(start, false)
  const e = formatEpochOrDatePoint(end, true)
  if (s && e) return `${s} - ${e}`
  if (s) return s
  if (e) return e
  return asNonEmptyString(fallbackSpan)
}

const RESUME_TITLE_PLACEHOLDER_RE =
  /^(?:在线简历|校园简历|标准简历|我的简历|个人简历|附件简历|英文简历|中文简历|简历|未命名简历)$/

export function isResumeTitlePlaceholder(name: string | null | undefined): boolean {
  if (!name) return true
  const trimmed = name.trim()
  if (!trimmed) return true
  return RESUME_TITLE_PLACEHOLDER_RE.test(trimmed)
}

function sanitizeCandidateName(...candidates: unknown[]): string | null {
  for (const raw of candidates) {
    const s = asNonEmptyString(raw)
    if (s && !isResumeTitlePlaceholder(s)) {
      return s
    }
  }
  return null
}

const ZHILIAN_DEGREE_CODE_MAP: Readonly<Record<string, string>> = {
  '1': '博士',
  '2': 'MBA/EMBA',
  '3': '硕士',
  '4': '本科',
  '5': '大专',
  '7': '中专',
  '8': '中技',
  '9': '高中',
  '10': '初中',
  '12': '博士后',
  '13': '大专'
}

function normalizeChineseDegree(...candidates: unknown[]): string | null {
  for (const raw of candidates) {
    const s = asNonEmptyString(raw)
    if (!s) continue
    if (ZHILIAN_DEGREE_CODE_MAP[s]) {
      return ZHILIAN_DEGREE_CODE_MAP[s]
    }
    return s
  }
  return null
}

function normalizeChineseGender(...candidates: unknown[]): string | null {
  for (const raw of candidates) {
    if (raw === 1 || raw === '1') return '男'
    if (raw === 2 || raw === '2') return '女'
    const s = asNonEmptyString(raw)
    if (s) return s
  }
  return null
}

function normalizeWorkYears(...candidates: unknown[]): string | null {
  for (const raw of candidates) {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      if (raw <= 0) return '应届/暂无工作经验'
      return `${raw}年工作经验`
    }
    const s = asNonEmptyString(raw)
    if (!s) continue
    if (/^\d+$/.test(s)) {
      const n = Number(s)
      return n <= 0 ? '应届/暂无工作经验' : `${n}年工作经验`
    }
    return s
  }
  return null
}

function parseFullTimeFlag(...candidates: unknown[]): boolean | null {
  for (const raw of candidates) {
    if (typeof raw === 'boolean') return raw
    if (raw === 1 || raw === '1') return true
    if (raw === 0 || raw === '0') return false
    const s = asNonEmptyString(raw)
    if (!s) continue
    if (/^(?:统招|全日制|普通全日制|统招全日制)$/.test(s)) return true
    if (/^(?:非统招|非全日制|自考|成人高考|函授|网络教育)$/.test(s)) return false
  }
  return null
}

export function toSafeTalentDirName(uid: string): string {
  const trimmed = uid.trim()
  if (!trimmed || trimmed.includes('\0')) {
    throw new Error('INVALID_TALENT_UID')
  }
  const slug = trimmed
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 64)
  const hash = createHash('sha256').update(trimmed).digest('hex').slice(0, 12)
  return `${slug || 'candidate'}-${hash}`
}

export function sanitizeAttachmentFilename(rawFilename: string): string {
  const base = path.basename(rawFilename || '').trim()
  const cleaned = base
    .replace(/[/\\:\0\r\n\t]+/g, '_')
    .replace(/\.\.+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120)
  return cleaned || 'attachment.bin'
}

export function inferMimeTypeFromFilename(filename: string): string {
  const ext = path.extname(filename || '').toLowerCase()
  switch (ext) {
    case '.pdf':
      return 'application/pdf'
    case '.doc':
      return 'application/msword'
    case '.docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case '.png':
      return 'image/png'
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg'
    case '.webp':
      return 'image/webp'
    case '.txt':
      return 'text/plain; charset=utf-8'
    default:
      return 'application/octet-stream'
  }
}

export interface SniffedAttachmentFormat {
  mimeType: string
  ext: string
}

const GENERIC_BINARY_EXTS = new Set(['', '.bin', '.dat', '.tmp', '.octet-stream'])

/**
 * Inspects file magic bytes to detect true document/image format regardless of `.bin` or missing extensions.
 * Supports PDF (`%PDF-`), PNG, JPEG, WebP, OLE2 Word (`.doc`), and OOXML Word (`.docx`).
 */
export function detectAttachmentFormatFromBytes(bytes: Uint8Array): SniffedAttachmentFormat | null {
  if (!bytes || bytes.byteLength < 4) return null
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  // Skip optional UTF-8 BOM or leading ASCII whitespace (up to 32 bytes) before checking `%PDF-`
  let offset = 0
  if (buf.byteLength >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    offset = 3
  }
  while (offset < Math.min(buf.byteLength, 32)) {
    const b = buf[offset]!
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
      offset += 1
    } else {
      break
    }
  }
  if (
    buf.byteLength >= offset + 5 &&
    buf[offset] === 0x25 && // %
    buf[offset + 1] === 0x50 && // P
    buf[offset + 2] === 0x44 && // D
    buf[offset + 3] === 0x46 && // F
    buf[offset + 4] === 0x2d // -
  ) {
    return { mimeType: 'application/pdf', ext: '.pdf' }
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.byteLength >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: '.png' }
  }

  // JPEG: FF D8 FF
  if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: '.jpg' }
  }

  // WebP: RIFF....WEBP
  if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { mimeType: 'image/webp', ext: '.webp' }
  }

  // Legacy Word (.doc) OLE2 Compound File: D0 CF 11 E0 A1 B1 1A E1
  if (
    buf.byteLength >= 8 &&
    buf[0] === 0xd0 &&
    buf[1] === 0xcf &&
    buf[2] === 0x11 &&
    buf[3] === 0xe0 &&
    buf[4] === 0xa1 &&
    buf[5] === 0xb1 &&
    buf[6] === 0x1a &&
    buf[7] === 0xe1
  ) {
    return { mimeType: 'application/msword', ext: '.doc' }
  }

  // Modern Word (.docx) OOXML ZIP container: PK\x03\x04 + `word/` entry marker
  if (
    buf.byteLength >= 30 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    buf[2] === 0x03 &&
    buf[3] === 0x04
  ) {
    const probe = buf.subarray(0, Math.min(buf.byteLength, 65_536))
    if (probe.includes(Buffer.from('word/'))) {
      return {
        mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        ext: '.docx'
      }
    }
  }

  return null
}

/**
 * Normalizes an attachment filename & MIME type using real file magic bytes when the filename
 * carries a generic `.bin`/missing extension or unrecognized MIME type.
 */
export function normalizeAttachmentFilenameWithSniffedFormat(
  rawFilename: string,
  bytes: Uint8Array
): { filename: string; mimeType: string } {
  const safeName = sanitizeAttachmentFilename(rawFilename)
  const ext = path.extname(safeName).toLowerCase()
  const extMime = inferMimeTypeFromFilename(safeName)
  const sniffed = detectAttachmentFormatFromBytes(bytes)
  if (!sniffed) {
    return { filename: safeName, mimeType: extMime }
  }
  if (GENERIC_BINARY_EXTS.has(ext) || extMime === 'application/octet-stream') {
    const stem = ext ? safeName.slice(0, -ext.length) : safeName
    const normalizedName = sanitizeAttachmentFilename(`${stem || 'attachment'}${sniffed.ext}`)
    return { filename: normalizedName, mimeType: sniffed.mimeType }
  }
  return { filename: safeName, mimeType: sniffed.mimeType }
}

/**
 * Safely reads up to 64 KB from the start of a regular file on disk and sniffs its true format.
 */
export async function sniffAttachmentFormatFromFile(
  filePath: string
): Promise<SniffedAttachmentFormat | null> {
  let handle: fs.FileHandle | null = null
  try {
    const lstat = await fs.lstat(filePath)
    if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size <= 0) return null
    const readLen = Math.min(lstat.size, 65_536)
    const buffer = Buffer.alloc(readLen)
    handle = await fs.open(filePath, 'r')
    const { bytesRead } = await handle.read(buffer, 0, readLen, 0)
    if (bytesRead < 4) return null
    return detectAttachmentFormatFromBytes(buffer.subarray(0, bytesRead))
  } catch {
    return null
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

function emptyArchivedAttachment(reason?: string | null): TalentPoolArchivedAttachment {
  return {
    kind: 'none',
    verified: false,
    localPath: null,
    archivedPath: null,
    sha256: null,
    filename: null,
    mimeType: null,
    sizeBytes: null,
    archivedAt: null,
    ...(reason ? { reason } : {})
  }
}

async function ensureDir0700(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    await fs.chmod(dirPath, 0o700).catch(() => undefined)
  }
}

async function atomicWriteJson0600(filePath: string, data: unknown): Promise<void> {
  await ensureDir0700(path.dirname(filePath))
  const tmpPath = `${filePath}.tmp-${randomUUID()}`
  const body = `${JSON.stringify(data, null, 2)}\n`
  const handle = await fs.open(tmpPath, 'wx', 0o600)
  try {
    await handle.writeFile(body, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(tmpPath, filePath)
  if (process.platform !== 'win32') {
    await fs.chmod(filePath, 0o600).catch(() => undefined)
  }
}

async function atomicWriteBuffer0600(filePath: string, content: Buffer): Promise<void> {
  await ensureDir0700(path.dirname(filePath))
  const tmpPath = `${filePath}.tmp-${randomUUID()}`
  const handle = await fs.open(tmpPath, 'wx', 0o600)
  try {
    await handle.writeFile(content)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(tmpPath, filePath)
  if (process.platform !== 'win32') {
    await fs.chmod(filePath, 0o600).catch(() => undefined)
  }
}

async function readJsonFileIfExists<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    return JSON.parse(raw) as T
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    return null
  }
}

function isMaskedOrGenericSurname(name: string): boolean {
  const trimmed = name.trim()
  if (!trimmed) return true
  return /^[\u4e00-\u9fa5]{1,2}(?:先生|女士|小姐|\*+)$/.test(trimmed) || trimmed.includes('*')
}

function isCanonicalUserUid(uid: string | null | undefined): boolean {
  return Boolean(uid && /^user:[a-z0-9_-]{8,}$/i.test(uid.trim()))
}
function isPathInsideDirectory(targetPath: string, parentDir: string): boolean {
  const resolvedTarget = path.resolve(targetPath)
  const resolvedParent = path.resolve(parentDir)
  return (
    resolvedTarget === resolvedParent || resolvedTarget.startsWith(`${resolvedParent}${path.sep}`)
  )
}

function formatFlexibleListItems(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const t = item.trim()
      if (t) out.push(t)
      continue
    }
    const obj = asRecord(item)
    if (!obj) continue
    const pieces = [
      asNonEmptyString(obj.title),
      asNonEmptyString(obj.name),
      asNonEmptyString(obj.journal),
      asNonEmptyString(obj.publishDate),
      asNonEmptyString(obj.period),
      asNonEmptyString(obj.descr),
      asNonEmptyString(obj.description),
      asNonEmptyString(obj.content),
      asNonEmptyString(obj.summary)
    ].filter((x): x is string => Boolean(x))
    if (pieces.length > 0) {
      out.push(pieces.join(' · '))
    } else {
      out.push(JSON.stringify(obj))
    }
  }
  return out
}

function extractBrightRiskItems(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const t = item.trim()
      if (t) out.push(t)
      continue
    }
    const obj = asRecord(item)
    if (!obj) continue
    const title = asNonEmptyString(obj.title) ?? asNonEmptyString(obj.label) ?? asNonEmptyString(obj.tag)
    const desc =
      asNonEmptyString(obj.desc) ??
      asNonEmptyString(obj.descr) ??
      asNonEmptyString(obj.content) ??
      asNonEmptyString(obj.text) ??
      asNonEmptyString(obj.reason)
    if (title && desc && title !== desc) {
      out.push(`${title}：${desc}`)
    } else if (title || desc) {
      out.push((title || desc)!)
    }
  }
  return out
}

export function extractUnmaskedPhone(...candidates: unknown[]): string | null {
  for (const raw of candidates) {
    const str = asNonEmptyString(raw)
    if (!str || str.includes('*')) continue
    const compact = str.replace(/[\s\u00a0-]+/g, '')
    if (/^(?:\+?86)?1[3-9]\d{9}$/.test(compact)) {
      return compact.replace(/^\+?86/, '')
    }
    if (/^0\d{2,3}\d{7,8}$/.test(compact)) {
      return compact
    }
  }
  return null
}

export function extractUnmaskedEmail(...candidates: unknown[]): string | null {
  for (const raw of candidates) {
    const str = asNonEmptyString(raw)
    if (!str || str.length > 160 || str.includes('*') || /\s/.test(str)) continue
    if (/^[^\s@*]+@[^\s@*]+\.[a-zA-Z]{2,}$/.test(str)) {
      return str
    }
  }
  return null
}

export function computePhoneHash(...candidates: unknown[]): string | null {
  const clean = extractUnmaskedPhone(...candidates)
  if (!clean) return null
  return createHash('sha256').update(clean).digest('hex')
}

export function computeEmailHash(...candidates: unknown[]): string | null {
  const clean = extractUnmaskedEmail(...candidates)
  if (!clean) return null
  return createHash('sha256').update(clean.trim().toLowerCase()).digest('hex')
}

interface ExtractedPlatformIdentityBackfill {
  stableNumericUid: string | null
  encryptGeekId: string | null
  candidateId: string | null
  resumeId: string | null
  resumeNumber: string | null
  aliases: string[]
}

function extractPlatformIdentityAliasesFromResumeDetail(
  platform: PlatformId,
  rdv: Record<string, unknown> | null | undefined
): ExtractedPlatformIdentityBackfill {
  if (!rdv) {
    return {
      stableNumericUid: null,
      encryptGeekId: null,
      candidateId: null,
      resumeId: null,
      resumeNumber: null,
      aliases: []
    }
  }
  const aliases: string[] = []
  let stableNumericUid: string | null = null
  let encryptGeekId: string | null = null
  let candidateId: string | null = null
  let resumeId: string | null = null
  let resumeNumber: string | null = null

  if (platform === 'boss') {
    const bossResume = asRecord(rdv.resume) ?? rdv
    const gbi =
      asRecord(bossResume?.geekBaseInfo) ??
      asRecord(asRecord(rdv.geekDetail)?.geekBaseInfo) ??
      asRecord(rdv.geekBaseInfo)
    const rawUserId =
      asNonEmptyString(gbi?.userId) ??
      asNonEmptyString(gbi?.geekId) ??
      asNonEmptyString(gbi?.uid) ??
      asNonEmptyString(rdv.userId) ??
      asNonEmptyString(rdv.geekId)
    if (isValidPositiveNumericId(rawUserId)) {
      stableNumericUid = rawUserId!.trim()
      aliases.push(stableNumericUid)
    }
    encryptGeekId =
      asNonEmptyString(gbi?.encryptGeekId) ??
      asNonEmptyString(bossResume?.encryptGeekId) ??
      asNonEmptyString(rdv.encryptGeekId) ??
      null
    if (encryptGeekId) {
      candidateId = encryptGeekId
      aliases.push(encryptGeekId)
    }
    const secId = asNonEmptyString(rdv.securityId) ?? asNonEmptyString(rdv.candidateRef)
    if (secId) aliases.push(secId)
  } else if (platform === 'zhilian') {
    const respData = asRecord(asRecord(rdv.response)?.data) ?? asRecord(rdv.data) ?? rdv
    const userObj = asRecord(respData?.user)
    const candObj = asRecord(respData?.candidate)
    const resumeObj = asRecord(respData?.resume)
    const reqBody = asRecord(asRecord(rdv.request)?.body)

    const rawUserId =
      asNonEmptyString(userObj?.id) ??
      asNonEmptyString(candObj?.userId) ??
      asNonEmptyString(respData?.userId)
    if (isValidPositiveNumericId(rawUserId)) {
      stableNumericUid = rawUserId!.trim()
      candidateId = stableNumericUid
      aliases.push(stableNumericUid)
    }
    const rawResumeId =
      asNonEmptyString(resumeObj?.id) ?? asNonEmptyString(respData?.resumeId)
    if (rawResumeId && rawResumeId !== '0') {
      resumeId = rawResumeId
      aliases.push(rawResumeId)
    }
    resumeNumber =
      asNonEmptyString(reqBody?.resumeNumber) ??
      asNonEmptyString(respData?.resumeNumber) ??
      asNonEmptyString(rdv.resumeNumber) ??
      asNonEmptyString(rdv.candidateRef) ??
      asNonEmptyString(rdv.uid) ??
      null
    if (resumeNumber && resumeNumber !== '0') aliases.push(resumeNumber)
  }

  return {
    stableNumericUid,
    encryptGeekId,
    candidateId,
    resumeId,
    resumeNumber,
    aliases: mergeAliasLists(aliases)
  }
}

export function extractUnmaskedWechat(...candidates: unknown[]): string | null {
  for (const raw of candidates) {
    const str = asNonEmptyString(raw)
    if (!str || str.length < 4 || str.length > 64 || str.includes('*') || /\s/.test(str)) continue
    if (/^(?:未填写|未知|保密|暂无|无|none|null|n\/a)$/i.test(str)) continue
    return str
  }
  return null
}

function parseOptionalBooleanFlag(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  if (value === 1 || value === '1' || value === 'true') return true
  if (value === 0 || value === '0' || value === 'false') return false
  return null
}

function parseOptionalInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value)) return value
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const n = Number(value.trim())
    return Number.isSafeInteger(n) ? n : null
  }
  return null
}

function deriveUnlockedContactFromBaseInfo(
  baseInfo: OriginalResumeBaseInfo | null | undefined,
  capturedAt: string
): CandidateUnlockedContact | null {
  if (!baseInfo) return null
  const phone = extractUnmaskedPhone(baseInfo.phone)
  const email = extractUnmaskedEmail(baseInfo.email)
  const wechat = extractUnmaskedWechat(baseInfo.wechat)
  if (!phone && !email && !wechat) return null
  return {
    ...(phone ? { phone } : {}),
    ...(email ? { email } : {}),
    ...(wechat ? { wechat } : {}),
    ...(baseInfo.phoneVerified !== undefined && baseInfo.phoneVerified !== null
      ? { phoneVerified: baseInfo.phoneVerified }
      : {}),
    ...(baseInfo.emailVerified !== undefined && baseInfo.emailVerified !== null
      ? { emailVerified: baseInfo.emailVerified }
      : {}),
    ...(baseInfo.mobileType !== undefined && baseInfo.mobileType !== null
      ? { mobileType: baseInfo.mobileType }
      : {}),
    source: 'platform_online_resume',
    capturedAt
  }
}

function mergeUnlockedContact(
  existing: CandidateUnlockedContact | null | undefined,
  incoming: CandidateUnlockedContact | null | undefined
): CandidateUnlockedContact | null {
  if (!existing && !incoming) return null
  const phone = extractUnmaskedPhone(incoming?.phone, existing?.phone)
  const email = extractUnmaskedEmail(incoming?.email, existing?.email)
  const wechat = extractUnmaskedWechat(incoming?.wechat, existing?.wechat)
  if (!phone && !email && !wechat) return null
  return {
    ...(phone ? { phone } : {}),
    ...(email ? { email } : {}),
    ...(wechat ? { wechat } : {}),
    ...(incoming?.phoneVerified !== undefined
      ? { phoneVerified: incoming.phoneVerified }
      : existing?.phoneVerified !== undefined
        ? { phoneVerified: existing.phoneVerified }
        : {}),
    ...(incoming?.emailVerified !== undefined
      ? { emailVerified: incoming.emailVerified }
      : existing?.emailVerified !== undefined
        ? { emailVerified: existing.emailVerified }
        : {}),
    ...(incoming?.mobileType !== undefined
      ? { mobileType: incoming.mobileType }
      : existing?.mobileType !== undefined
        ? { mobileType: existing.mobileType }
        : {}),
    source: 'platform_online_resume',
    capturedAt:
      pickEarlierValidIso(existing?.capturedAt, incoming?.capturedAt) ??
      incoming?.capturedAt ??
      existing?.capturedAt ??
      new Date().toISOString()
  }
}

function extractContactFromSocialList(
  rawList: unknown
): { phone: string | null; email: string | null; wechat: string | null } {
  let phone: string | null = null
  let email: string | null = null
  let wechat: string | null = null
  if (!Array.isArray(rawList)) return { phone, email, wechat }
  for (const item of rawList) {
    if (typeof item === 'string') {
      if (!email) email = extractUnmaskedEmail(item)
      if (!phone) phone = extractUnmaskedPhone(item)
      continue
    }
    const obj = asRecord(item)
    if (!obj) continue
    const label = [
      asNonEmptyString(obj.type),
      asNonEmptyString(obj.typeName),
      asNonEmptyString(obj.name),
      asNonEmptyString(obj.label)
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    const val = obj.value ?? obj.account ?? obj.content ?? obj.text ?? obj.number
    if (!phone) {
      phone = extractUnmaskedPhone(
        obj.phone,
        obj.mobile,
        obj.mobilephone,
        /phone|mobile|手机|电话/.test(label) ? val : null
      )
    }
    if (!email) {
      email = extractUnmaskedEmail(obj.email, /mail|邮箱/.test(label) ? val : null, val)
    }
    if (!wechat) {
      wechat = extractUnmaskedWechat(
        obj.wechat,
        obj.weixin,
        obj.wx,
        /wechat|weixin|wx|微信/.test(label) ? val : null
      )
    }
  }
  return { phone, email, wechat }
}

export function extractUnlockedContactFieldsFromResumeDetail(
  platform: PlatformId,
  resumeDetailVo: Record<string, unknown> | null | undefined
): Partial<OriginalResumeBaseInfo> | null {
  if (!resumeDetailVo) return null
  if (platform === 'liepin') {
    const baseObj = asRecord(resumeDetailVo.baseInfo)
    if (!baseObj) return null
    const mobileType = parseOptionalInt(baseObj.mobileType)
    const allowMobile = mobileType === 3 || (mobileType !== 0 && mobileType !== 1 && mobileType !== 2)
    const phone = allowMobile ? extractUnmaskedPhone(baseObj.realMobile, baseObj.mobile) : null
    const email = extractUnmaskedEmail(baseObj.email)
    const phoneVerified = parseOptionalBooleanFlag(baseObj.verifyMobile)
    const emailVerified = parseOptionalBooleanFlag(baseObj.verifyEmail)
    if (!phone && !email && mobileType === null && phoneVerified === null && emailVerified === null) {
      return null
    }
    return {
      ...(phone ? { phone } : {}),
      ...(email ? { email } : {}),
      ...(phoneVerified !== null ? { phoneVerified } : {}),
      ...(emailVerified !== null ? { emailVerified } : {}),
      ...(mobileType !== null ? { mobileType } : {})
    }
  }

  const responseObj = asRecord(resumeDetailVo.response)
  const responseData = asRecord(responseObj?.data) ?? asRecord(resumeDetailVo.data) ?? resumeDetailVo
  const detailObj =
    asRecord(responseData?.detail) ??
    asRecord(resumeDetailVo.detail) ??
    asRecord(responseData?.geekDetail) ??
    asRecord(resumeDetailVo.geekDetail) ??
    null
  const resumeObj =
    asRecord(detailObj?.resume) ??
    asRecord(responseData?.resume) ??
    asRecord(resumeDetailVo.resume) ??
    detailObj ??
    responseData
  const geekDetailObj =
    asRecord(resumeObj?.geekDetail) ??
    asRecord(detailObj?.geekDetail) ??
    asRecord(responseData?.geekDetail) ??
    null
  const userObj =
    asRecord(responseData?.user) ??
    asRecord(detailObj?.user) ??
    asRecord(resumeObj?.user) ??
    asRecord(resumeDetailVo.user) ??
    null
  const candidateObj =
    asRecord(detailObj?.candidate) ??
    asRecord(resumeObj?.candidate) ??
    asRecord(responseData?.candidate) ??
    null

  // Collect all candidate base/contact containers across BOSS (`geekBaseInfo`, `geekDetail`, `contactInfo`),
  // Zhilian (`user`, `resume`), and 51job (`detail.baseInfo`, lowercase `detail.baseinfo`, `contact`).
  const containers: Array<Record<string, unknown>> = []
  const pushIfObj = (val: unknown) => {
    const rec = asRecord(val)
    if (rec && !containers.includes(rec)) containers.push(rec)
  }
  pushIfObj(userObj)
  pushIfObj(resumeObj?.baseInfo)
  pushIfObj(resumeObj?.baseinfo)
  pushIfObj(resumeObj?.geekBaseInfo)
  pushIfObj(resumeObj?.userInfo)
  pushIfObj(resumeObj?.contactInfo)
  pushIfObj(resumeObj?.contact)
  pushIfObj(geekDetailObj?.geekBaseInfo)
  pushIfObj(geekDetailObj?.baseInfo)
  pushIfObj(geekDetailObj?.contactInfo)
  pushIfObj(geekDetailObj?.contact)
  pushIfObj(geekDetailObj)
  pushIfObj(detailObj?.baseInfo)
  pushIfObj(detailObj?.baseinfo)
  pushIfObj(detailObj?.geekBaseInfo)
  pushIfObj(detailObj?.contactInfo)
  pushIfObj(detailObj?.contact)
  pushIfObj(asRecord(detailObj?.baseInfo)?.contact)
  pushIfObj(asRecord(detailObj?.baseinfo)?.contact)
  pushIfObj(asRecord(resumeObj?.baseInfo)?.contact)
  pushIfObj(asRecord(resumeObj?.baseinfo)?.contact)
  pushIfObj(candidateObj)
  pushIfObj(resumeObj)
  pushIfObj(detailObj)
  pushIfObj(responseData)
  pushIfObj(resumeDetailVo)

  const phoneCandidates: unknown[] = []
  const emailCandidates: unknown[] = []
  const wechatCandidates: unknown[] = []
  let phoneVerified: boolean | null = null
  let emailVerified: boolean | null = null

  for (const c of containers) {
    // Zhilian `user.unlockedPhone` can be either a plaintext phone number string OR a boolean flag.
    phoneCandidates.push(
      c.unlockedPhone,
      c.realMobile,
      c.phone,
      c.mobile,
      c.mobilephone,
      c.mobilePhone,
      c.telephone,
      c.tel,
      c.sensitivePhone
    )
    emailCandidates.push(c.email, c.mail, c.emailAddress)
    wechatCandidates.push(c.wechat, c.weixin, c.wx, c.wechatId, c.weixinId, c.wxNumber)
    if (phoneVerified === null) {
      const flag = parseOptionalBooleanFlag(c.phoneVerified ?? c.verifyMobile ?? c.unlockedPhone)
      if (flag !== null) {
        phoneVerified = flag
      } else if (extractUnmaskedPhone(c.unlockedPhone)) {
        phoneVerified = true
      }
    }
    if (emailVerified === null) {
      const flag = parseOptionalBooleanFlag(c.emailVerified ?? c.verifyEmail)
      if (flag !== null) emailVerified = flag
    }
  }

  const socialContacts = extractContactFromSocialList(
    resumeObj?.geekSocialContactList ??
      geekDetailObj?.geekSocialContactList ??
      detailObj?.geekSocialContactList ??
      resumeObj?.socialContacts ??
      detailObj?.socialContacts
  )

  const phone = extractUnmaskedPhone(...phoneCandidates, socialContacts.phone)
  const email = extractUnmaskedEmail(...emailCandidates, socialContacts.email)
  const wechat = extractUnmaskedWechat(...wechatCandidates, socialContacts.wechat)

  if (!phone && !email && !wechat && phoneVerified === null && emailVerified === null) {
    return null
  }
  return {
    ...(phone ? { phone } : {}),
    ...(email ? { email } : {}),
    ...(wechat ? { wechat } : {}),
    ...(phoneVerified !== null ? { phoneVerified } : {}),
    ...(emailVerified !== null ? { emailVerified } : {})
  }
}

export function needsUnlockedOnlineResumeRefresh(detail: TalentPoolCandidateDetail | null): boolean {
  if (!detail?.originalResume) return true
  const platform = detail.profile.platform
  if (
    platform !== 'liepin' &&
    platform !== 'boss' &&
    platform !== 'zhilian' &&
    platform !== '51job'
  ) {
    return false
  }
  const derivedFromBaseInfo = deriveUnlockedContactFromBaseInfo(
    detail.originalResume.structured.baseInfo,
    detail.originalResume.archivedAt
  )
  const rawPatch = extractUnlockedContactFieldsFromResumeDetail(
    platform,
    detail.originalResume.resumeDetailVo
  )
  const derivedFromRaw = rawPatch
    ? deriveUnlockedContactFromBaseInfo(
        rawPatch as OriginalResumeBaseInfo,
        detail.originalResume.archivedAt
      )
    : null
  const contact = mergeUnlockedContact(
    mergeUnlockedContact(derivedFromRaw, derivedFromBaseInfo),
    detail.profile.unlockedContact
  )
  const hasPhone = Boolean(extractUnmaskedPhone(contact?.phone))
  const hasEmail = Boolean(extractUnmaskedEmail(contact?.email))
  const hasWechat = Boolean(extractUnmaskedWechat(contact?.wechat))
  if (platform === 'liepin') {
    const mobileType =
      contact?.mobileType ??
      detail.originalResume.structured.baseInfo.mobileType ??
      rawPatch?.mobileType ??
      parseOptionalInt(asRecord(detail.originalResume.resumeDetailVo?.baseInfo)?.mobileType)
    if (mobileType === 3) return false
    if (hasPhone && hasEmail) return false
    return true
  }
  // BOSS / Zhilian / 51job: skip extra network call if any unmasked contact is already captured
  if (hasPhone || hasEmail || hasWechat) return false
  return true
}

export function extractStructuredOriginalResume(
  resumeDetailVo: Record<string, unknown> | null,
  intentionVo: Record<string, unknown> | null,
  resumeBrightRiskVo: Record<string, unknown> | null
): OriginalResumeStructured {
  const baseObj = asRecord(resumeDetailVo?.baseInfo)
  const mobileType = parseOptionalInt(baseObj?.mobileType)
  const allowLiepinMobile =
    mobileType === 3 || (mobileType !== 0 && mobileType !== 1 && mobileType !== 2)
  const phone = allowLiepinMobile
    ? extractUnmaskedPhone(baseObj?.realMobile, baseObj?.mobile)
    : null
  const email = extractUnmaskedEmail(baseObj?.email)
  const phoneVerified = parseOptionalBooleanFlag(baseObj?.verifyMobile)
  const emailVerified = parseOptionalBooleanFlag(baseObj?.verifyEmail)
  const baseInfo: OriginalResumeBaseInfo = {
    name: asNonEmptyString(baseObj?.name),
    sex: asNonEmptyString(baseObj?.sexName),
    age: asNonEmptyString(baseObj?.age),
    city: asNonEmptyString(baseObj?.dqName),
    company: asNonEmptyString(baseObj?.company),
    title: asNonEmptyString(baseObj?.title),
    industry: asNonEmptyString(baseObj?.industryName),
    salary: asNonEmptyString(baseObj?.salaryShow),
    workYears: asNonEmptyString(baseObj?.workYearsDescr),
    workStatus: asNonEmptyString(baseObj?.workStatusName),
    refreshDate: asNonEmptyString(resumeDetailVo?.refreshDate),
    ...(phone ? { phone } : {}),
    ...(email ? { email } : {}),
    ...(phoneVerified !== null ? { phoneVerified } : {}),
    ...(emailVerified !== null ? { emailVerified } : {}),
    ...(mobileType !== null ? { mobileType } : {})
  }

  const jobWants: OriginalResumeJobWant[] = []
  const rawJobWantInfos = Array.isArray(resumeDetailVo?.jobWantInfos)
    ? resumeDetailVo.jobWantInfos
    : []
  for (const item of rawJobWantInfos) {
    const obj = asRecord(item)
    if (!obj) continue
    jobWants.push({
      titles: asStringArray(obj.jobTitleName ?? obj.jobTitleNames),
      industries: asStringArray(obj.industryNames ?? obj.industryName),
      cities: asStringArray(obj.dqName ?? obj.dqNames),
      salary: asNonEmptyString(obj.salaryShow),
      labels: asStringArray(obj.labels)
    })
  }
  if (jobWants.length === 0) {
    const singleWant = asRecord(resumeDetailVo?.jobWant)
    if (singleWant) {
      const titles = asStringArray(singleWant.jobTitleNames ?? singleWant.jobTitleName)
      const industries = asStringArray(singleWant.industryNames ?? singleWant.industryName)
      const cities = asStringArray(singleWant.dqNames ?? singleWant.dqName)
      const salary = asNonEmptyString(singleWant.salaryShow)
      const labels = asStringArray(singleWant.labels)
      if (titles.length || industries.length || cities.length || salary || labels.length) {
        jobWants.push({ titles, industries, cities, salary, labels })
      }
    }
  }

  const eduExperiences: OriginalResumeEduItem[] = []
  const rawEdus = Array.isArray(resumeDetailVo?.eduExperiences) ? resumeDetailVo.eduExperiences : []
  for (const item of rawEdus) {
    const obj = asRecord(item)
    if (!obj) continue
    const school = asNonEmptyString(obj.school) ?? '未知院校'
    const tzVal = obj.tz
    const isFullTime =
      typeof tzVal === 'boolean'
        ? tzVal
        : tzVal === 1 || tzVal === '1' || tzVal === '统招'
          ? true
          : tzVal === 0 || tzVal === '0'
            ? false
            : null
    eduExperiences.push({
      school,
      major: asNonEmptyString(obj.special),
      degree: asNonEmptyString(obj.degreeName) ?? asNonEmptyString(obj.degree),
      period: formatPeriod(obj.startShow, obj.endShow, obj.eduTimeSpan),
      duration: asNonEmptyString(obj.eduTimeSpan),
      tags: asStringArray(obj.tags),
      tips: asNonEmptyString(obj.tips),
      isFullTime
    })
  }

  const workExperiences: OriginalResumeWorkItem[] = []
  const rawWorks = Array.isArray(resumeDetailVo?.workExperiences)
    ? resumeDetailVo.workExperiences
    : []
  for (const item of rawWorks) {
    const obj = asRecord(item)
    if (!obj) continue
    // Preserve full verbatim duty (NEVER truncate!)
    const duty = typeof obj.duty === 'string' ? obj.duty.trim() : ''
    workExperiences.push({
      company: asNonEmptyString(obj.compName) ?? '未知公司',
      title: asNonEmptyString(obj.title) ?? asNonEmptyString(obj.jobTitleName),
      period: formatPeriod(obj.startShow, obj.endShow, obj.timespan),
      duration: asNonEmptyString(obj.timespan),
      industry: asNonEmptyString(obj.industryName),
      companyScale: asNonEmptyString(obj.compScaleName),
      companyKind: asNonEmptyString(obj.compKindName),
      workType: asNonEmptyString(obj.workTypeName),
      subordinate: asNonEmptyString(obj.subordinate),
      duty,
      tips: asNonEmptyString(obj.tips)
    })
  }

  const projectExperiences: OriginalResumeProjectItem[] = []
  const rawProjects = Array.isArray(resumeDetailVo?.projectExperiences)
    ? resumeDetailVo.projectExperiences
    : []
  for (const item of rawProjects) {
    const obj = asRecord(item)
    if (!obj) continue
    // Preserve full verbatim descr, duty, achievement (NEVER truncate!)
    const descr = typeof obj.descr === 'string' ? obj.descr.trim() : ''
    const duty = typeof obj.duty === 'string' && obj.duty.trim() ? obj.duty.trim() : null
    const achievement =
      typeof obj.achievement === 'string' && obj.achievement.trim() ? obj.achievement.trim() : null
    projectExperiences.push({
      name: asNonEmptyString(obj.projectName) ?? '未命名项目',
      role: asNonEmptyString(obj.title),
      company: asNonEmptyString(obj.compName),
      period: formatPeriod(obj.startShow, obj.endShow, obj.timespan),
      duration: asNonEmptyString(obj.timespan),
      descr,
      duty,
      achievement,
      tips: asNonEmptyString(obj.tips)
    })
  }

  const languages = asStringArray(resumeDetailVo?.languages)
  const tags = asStringArray(resumeDetailVo?.usercTags)
  const selfDescr =
    typeof resumeDetailVo?.selfDescr === 'string' && resumeDetailVo.selfDescr.trim()
      ? resumeDetailVo.selfDescr.trim()
      : null
  const additionalInfo =
    typeof resumeDetailVo?.additionalInfo === 'string' && resumeDetailVo.additionalInfo.trim()
      ? resumeDetailVo.additionalInfo.trim()
      : null
  const credentialNames = asStringArray(resumeDetailVo?.credentialNames)
  const researchExperiences = formatFlexibleListItems(resumeDetailVo?.researchExperiences)
  const paperAchievements = formatFlexibleListItems(resumeDetailVo?.paperAchievements)

  const brights = extractBrightRiskItems(resumeBrightRiskVo?.brights)
  const risks = extractBrightRiskItems(resumeBrightRiskVo?.risks)

  const intentionGuide = asRecord(intentionVo?.intentionGuideVo)
  const intentionSummary =
    asNonEmptyString(intentionGuide?.guideText) ??
    asNonEmptyString(intentionGuide?.title) ??
    asNonEmptyString(intentionVo?.intentionDesc) ??
    null

  return {
    baseInfo,
    jobWants,
    eduExperiences,
    workExperiences,
    projectExperiences,
    languages,
    tags,
    selfDescr,
    additionalInfo,
    credentialNames,
    researchExperiences,
    paperAchievements,
    brights,
    risks,
    intentionSummary
  }
}

export function buildFullTextFromStructured(structured: OriginalResumeStructured): string {
  const lines: string[] = []
  const b = structured.baseInfo
  const baseLine = [
    b.name,
    b.sex,
    b.age ? `${b.age}岁` : null,
    b.workYears,
    b.city,
    b.company,
    b.title,
    b.salary,
    b.workStatus
  ]
    .filter(Boolean)
    .join(' | ')
  if (baseLine) {
    lines.push('【基本信息】', baseLine, '')
  }
  if (structured.jobWants.length > 0) {
    lines.push('【求职意向】')
    for (const w of structured.jobWants) {
      const part = [
        w.titles.length ? `期望职位：${w.titles.join('、')}` : null,
        w.cities.length ? `期望城市：${w.cities.join('、')}` : null,
        w.industries.length ? `期望行业：${w.industries.join('、')}` : null,
        w.salary ? `期望薪资：${w.salary}` : null
      ]
        .filter(Boolean)
        .join(' | ')
      if (part) lines.push(part)
    }
    lines.push('')
  }
  if (structured.eduExperiences.length > 0) {
    lines.push('【教育经历】')
    for (const e of structured.eduExperiences) {
      lines.push(
        [e.period, e.school, e.major, e.degree, e.isFullTime ? '统招' : null]
          .filter(Boolean)
          .join(' | ')
      )
    }
    lines.push('')
  }
  if (structured.workExperiences.length > 0) {
    lines.push('【工作经历】')
    for (const w of structured.workExperiences) {
      lines.push([w.period, w.company, w.title, w.duration].filter(Boolean).join(' | '))
      if (w.duty) lines.push(w.duty)
      lines.push('')
    }
  }
  if (structured.projectExperiences.length > 0) {
    lines.push('【项目经历】')
    for (const p of structured.projectExperiences) {
      lines.push([p.period, p.name, p.role, p.company].filter(Boolean).join(' | '))
      if (p.descr) lines.push(`项目描述：${p.descr}`)
      if (p.duty) lines.push(`个人职责：${p.duty}`)
      if (p.achievement) lines.push(`项目业绩：${p.achievement}`)
      lines.push('')
    }
  }
  if (structured.selfDescr) {
    lines.push('【自我评价】', structured.selfDescr, '')
  }
  if (structured.tags.length > 0) {
    lines.push('【技能标签】', structured.tags.join('、'), '')
  }
  if (structured.languages.length > 0) {
    lines.push('【语言能力】', structured.languages.join('、'), '')
  }
  if (structured.additionalInfo) {
    lines.push('【附加信息】', structured.additionalInfo, '')
  }
  return lines.join('\n').trim()
}

function buildResumeBlocksFromStructured(
  structured: OriginalResumeStructured
): CandidateResumeBlock[] {
  const blocks: CandidateResumeBlock[] = []
  for (const w of structured.workExperiences) {
    blocks.push({
      period: w.period || w.duration || '',
      org: [w.company, w.title].filter(Boolean).join(' · '),
      detail: w.duty || [w.industry, w.companyScale].filter(Boolean).join(' · ')
    })
  }
  return blocks
}

function summarizeEducationFromStructured(structured: OriginalResumeStructured): string | null {
  const top = structured.eduExperiences[0]
  if (!top) return null
  return [top.school, top.major, top.degree].filter(Boolean).join(' · ')
}

function asFirstNonEmptyStringArray(...candidates: unknown[]): string[] {
  for (const candidate of candidates) {
    const arr = asStringArray(candidate)
    if (arr.length > 0) return arr
  }
  return []
}

function resolveFirstZhilianCity(
  candidates: readonly unknown[],
  runtimeCityMap: ReadonlyMap<string, string> | null
): string | null {
  for (const raw of candidates) {
    const resolved = resolveZhilianCityCode(raw, runtimeCityMap)
    if (resolved) return resolved
  }
  return null
}

function extractZhilianCareerStateLabel(payload: Record<string, unknown> | null): string | null {
  if (!payload) return null
  const responseObj = asRecord(payload.response)
  const responseData = asRecord(responseObj?.data)
  const detailObj =
    asRecord(payload.detail) ??
    asRecord(payload.resume) ??
    asRecord(responseData?.detail) ??
    asRecord(responseData?.resume) ??
    responseData ??
    payload
  const userObj =
    asRecord(responseData?.user) ??
    asRecord(payload.user) ??
    asRecord(detailObj?.user) ??
    null
  const baseSource =
    asRecord(detailObj?.baseInfo) ??
    asRecord(detailObj?.userInfo) ??
    asRecord(detailObj?.candidate) ??
    asRecord(responseData?.candidate) ??
    asRecord(payload.candidate) ??
    detailObj
  return (
    asNonEmptyString(userObj?.careerStateLabel) ??
    asNonEmptyString(baseSource?.careerStateLabel) ??
    asNonEmptyString(detailObj?.careerStateLabel) ??
    null
  )
}

function buildSectionsFromStructured(
  structured: OriginalResumeStructured,
  options?: { platform?: PlatformId }
): OriginalResumeSection[] {
  const sections: OriginalResumeSection[] = []
  const b = structured.baseInfo
  const baseLine = [
    b.name,
    b.sex,
    b.age ? `${b.age}岁` : null,
    b.workYears,
    b.city,
    b.company,
    b.title,
    b.salary,
    b.workStatus
  ]
    .filter(Boolean)
    .join(' | ')
  if (baseLine) {
    sections.push({ id: 'base', title: '基本信息', text: baseLine })
  }
  if (structured.jobWants.length > 0) {
    const intentLines = structured.jobWants
      .map((w) =>
        [
          w.titles.length ? `期望职位：${w.titles.join('、')}` : null,
          w.cities.length ? `期望城市：${w.cities.join('、')}` : null,
          w.industries.length ? `期望行业：${w.industries.join('、')}` : null,
          w.salary ? `期望薪资：${w.salary}` : null
        ]
          .filter(Boolean)
          .join(' | ')
      )
      .filter(Boolean)
    if (intentLines.length > 0) {
      sections.push({
        id: 'jobWants',
        title: '求职意向',
        text: intentLines.join('\n'),
        itemCount: intentLines.length
      })
    }
  }
  if (structured.eduExperiences.length > 0) {
    const eduLines = structured.eduExperiences
      .map((e) =>
        [e.period, e.school, e.major, e.degree, e.isFullTime ? '统招' : null]
          .filter(Boolean)
          .join(' | ')
      )
      .filter(Boolean)
    if (eduLines.length > 0) {
      sections.push({
        id: 'edu',
        title: '教育经历',
        text: eduLines.join('\n'),
        itemCount: eduLines.length
      })
    }
  }
  if (structured.workExperiences.length > 0) {
    const workChunks = structured.workExperiences
      .map((w) => {
        const header = [w.period, w.company, w.title, w.duration].filter(Boolean).join(' | ')
        return [header, w.duty].filter(Boolean).join('\n')
      })
      .filter(Boolean)
    if (workChunks.length > 0) {
      sections.push({
        id: 'work',
        title: '工作经历',
        text: workChunks.join('\n\n'),
        itemCount: workChunks.length
      })
    }
  }
  if (structured.projectExperiences.length > 0) {
    const projChunks = structured.projectExperiences
      .map((p) => {
        const header = [p.period, p.name, p.role, p.company].filter(Boolean).join(' | ')
        return [
          header,
          p.descr ? `项目描述：${p.descr}` : null,
          p.duty ? `个人职责：${p.duty}` : null,
          p.achievement ? `项目业绩：${p.achievement}` : null
        ]
          .filter(Boolean)
          .join('\n')
      })
      .filter(Boolean)
    if (projChunks.length > 0) {
      sections.push({
        id: 'project',
        title: '项目经历',
        text: projChunks.join('\n\n'),
        itemCount: projChunks.length
      })
    }
  }
  if (structured.selfDescr) {
    sections.push({ id: 'selfDescr', title: '自我评价', text: structured.selfDescr })
  }
  if (structured.tags.length > 0) {
    sections.push({ id: 'tags', title: '技能标签', text: structured.tags.join('、') })
  }
  if (structured.languages.length > 0) {
    sections.push({ id: 'languages', title: '语言能力', text: structured.languages.join('、') })
  }
  if (structured.additionalInfo) {
    const isBossWasmBody =
      options?.platform === 'boss' && structured.workExperiences.every((w) => !w.duty)
    sections.push({
      id: 'additionalInfo',
      title: isBossWasmBody ? '在线简历完整正文' : '附加信息',
      text: structured.additionalInfo
    })
  }
  return sections
}

function extractSectionsFromCompleteness(
  completeness: Record<string, unknown> | null
): OriginalResumeSection[] {
  if (!completeness || !Array.isArray(completeness.sections)) return []
  const sections: OriginalResumeSection[] = []
  for (const item of completeness.sections) {
    const obj = asRecord(item)
    if (!obj) continue
    const id = asNonEmptyString(obj.id) ?? `sec-${sections.length + 1}`
    const title = asNonEmptyString(obj.title) ?? id
    const text = typeof obj.text === 'string' ? obj.text : ''
    if (!text.trim()) continue
    sections.push({
      id,
      title,
      text,
      ...(typeof obj.itemCount === 'number' ? { itemCount: obj.itemCount } : {}),
      ...(typeof obj.sha256 === 'string' && obj.sha256 ? { sha256: obj.sha256 } : {})
    })
  }
  return sections
}

function mergeContactMeta(
  prev?: CandidateFollowUpHandle | null,
  next?: CandidateFollowUpHandle | null
): CandidateFollowUpHandle | null {
  if (!prev && !next) return null
  const boss =
    prev?.boss || next?.boss
      ? {
          numericUid: next?.boss?.numericUid ?? prev?.boss?.numericUid ?? null,
          securityId: next?.boss?.securityId ?? prev?.boss?.securityId ?? null,
          friendSource: next?.boss?.friendSource ?? prev?.boss?.friendSource ?? null
        }
      : undefined
  const zhilian =
    prev?.zhilian || next?.zhilian
      ? {
          userId: next?.zhilian?.userId ?? prev?.zhilian?.userId ?? null,
          resumeNumber: next?.zhilian?.resumeNumber ?? prev?.zhilian?.resumeNumber ?? null,
          jobNumber: next?.zhilian?.jobNumber ?? prev?.zhilian?.jobNumber ?? null
        }
      : undefined
  return {
    candidateRef: next?.candidateRef ?? prev?.candidateRef ?? null,
    jobId: next?.jobId ?? prev?.jobId ?? null,
    ...(boss ? { boss } : {}),
    ...(zhilian ? { zhilian } : {})
  }
}

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false
    }
    return true
  }
  const objA = a as Record<string, unknown>
  const objB = b as Record<string, unknown>
  const keysA = Object.keys(objA).filter((k) => objA[k] !== undefined)
  const keysB = Object.keys(objB).filter((k) => objB[k] !== undefined)
  if (keysA.length !== keysB.length) return false
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, k)) return false
    if (!deepEqualJson(objA[k], objB[k])) return false
  }
  return true
}

function areProfilesSubstantivelyEqual(
  a: TalentPoolCandidateProfile,
  b: TalentPoolCandidateProfile
): boolean {
  const { updatedAt: _ua, ...restA } = a
  const { updatedAt: _ub, ...restB } = b
  return deepEqualJson(restA, restB)
}

function mergeProfilePushState(
  a: CandidatePushState | null | undefined,
  b: CandidatePushState | null | undefined
): CandidatePushState | null {
  if (!a) return b ? { ...b } : null
  if (!b) return { ...a }
  const rank = (s: CandidatePushState['status']): number => {
    if (s === 'succeeded') return 5
    if (s === 'unknown') return 4
    if (s === 'pushing') return 3
    if (s === 'failed') return 2
    return 1
  }
  const rankA = rank(a.status)
  const rankB = rank(b.status)
  if (rankB > rankA) return { ...b }
  if (rankA > rankB) return { ...a }
  return mergeSameRankPushStates(a, b)
}

function isEvaluationJobTrusted(ev: Pick<TalentPoolEvaluationRecord, 'jobTitle' | 'jobTitleSource'>): boolean {
  if (ev.jobTitleSource === 'unattributed' || ev.jobTitleSource === 'batch_inferred') return false
  return Boolean(asNonEmptyString(ev.jobTitle))
}

function collectDistinctEvaluatedJobTitles(profile: TalentPoolCandidateProfile): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const pushTitle = (raw: string | null | undefined) => {
    const clean = asNonEmptyString(raw)
    if (!clean) return
    const norm = normalizeCalibrationTitle(clean)
    if (!norm || seen.has(norm)) return
    seen.add(norm)
    out.push(clean)
  }
  for (const ev of profile.evaluations) {
    if (isEvaluationJobTrusted(ev)) {
      pushTitle(ev.jobTitle)
    }
    if (ev.pushState?.pushedJobTitle) {
      pushTitle(ev.pushState.pushedJobTitle)
    }
  }
  if (
    profile.evaluations.length === 0 &&
    profile.latestJobTitleSource !== 'unattributed' &&
    profile.latestJobTitleSource !== 'batch_inferred'
  ) {
    pushTitle(profile.latestJobTitle)
  }
  if (profile.latestPushState?.pushedJobTitle) {
    pushTitle(profile.latestPushState.pushedJobTitle)
  }
  return out
}

function recoverPushStateAttributionFromEvaluations(
  pushState: CandidatePushState | null | undefined,
  evaluations: readonly TalentPoolEvaluationRecord[],
  fallbackAccountId?: string | null
): CandidatePushState | null {
  if (!pushState) return null
  if (pushState.status === 'not_pushed') return { ...pushState }
  if (pushState.pushedJobTitle?.trim()) {
    return stampPushStateJobAttribution(pushState, { accountId: fallbackAccountId })
  }
  const targetBatchId = asNonEmptyString(pushState.batchId)
  const matchingEvals = evaluations.filter((ev) => {
    if (ev.pushState.status !== pushState.status) return false
    if (targetBatchId) {
      return asNonEmptyString(ev.pushState.batchId) === targetBatchId
    }
    return true
  })
  const trustedFromMatches = matchingEvals
    .map((ev) => ({
      jobTitle:
        asNonEmptyString(ev.pushState.pushedJobTitle) ??
        (isEvaluationJobTrusted(ev) ? asNonEmptyString(ev.jobTitle) : null),
      jobKey:
        asNonEmptyString(ev.pushState.pushedJobKey) ??
        (isEvaluationJobTrusted(ev) ? asNonEmptyString(ev.jobKey) : null),
      accountId: asNonEmptyString(ev.pushState.pushedAccountId) ?? asNonEmptyString(fallbackAccountId),
      roundId: asNonEmptyString(ev.pushState.pushedRoundId) ?? asNonEmptyString(ev.roundId)
    }))
    .filter((item) => Boolean(item.jobTitle))
  const uniqueMatchTitles = new Set(
    trustedFromMatches.map((m) => normalizeCalibrationTitle(m.jobTitle))
  )
  if (uniqueMatchTitles.size === 1 && trustedFromMatches.length > 0) {
    return stampPushStateJobAttribution(pushState, trustedFromMatches[0]!)
  }
  if (matchingEvals.length === 0) {
    const trustedAll = evaluations
      .filter((ev) => isEvaluationJobTrusted(ev))
      .map((ev) => ({
        jobTitle: asNonEmptyString(ev.jobTitle),
        jobKey: asNonEmptyString(ev.jobKey),
        accountId: asNonEmptyString(fallbackAccountId),
        roundId: asNonEmptyString(ev.roundId)
      }))
    const uniqueAllTitles = new Set(trustedAll.map((m) => normalizeCalibrationTitle(m.jobTitle)))
    if (uniqueAllTitles.size === 1 && trustedAll.length > 0) {
      return stampPushStateJobAttribution(pushState, trustedAll[0]!)
    }
  }
  return stampPushStateJobAttribution(pushState, { accountId: fallbackAccountId })
}

function buildPushedJobHistoryFromProfile(
  profile: TalentPoolCandidateProfile,
  resolvedLatestPushState: CandidatePushState | null
): NonNullable<TalentPoolIndexEntry['pushedJobHistory']> {
  const byBatch = new Map<
    string,
    NonNullable<TalentPoolIndexEntry['pushedJobHistory']>[number]
  >()
  const upsertEntry = (entry: NonNullable<TalentPoolIndexEntry['pushedJobHistory']>[number]) => {
    const prev = byBatch.get(entry.batchId)
    if (!prev) {
      byBatch.set(entry.batchId, entry)
      return
    }
    byBatch.set(entry.batchId, {
      batchId: entry.batchId,
      jobTitle: prev.jobTitle ?? entry.jobTitle ?? null,
      jobKey: prev.jobKey ?? entry.jobKey ?? null,
      accountId: prev.accountId ?? entry.accountId ?? null,
      roundId: prev.roundId ?? entry.roundId ?? null,
      pushedAt: pickEarlierValidIso(prev.pushedAt, entry.pushedAt) ?? prev.pushedAt ?? entry.pushedAt ?? null
    })
  }

  for (const ev of profile.evaluations) {
    const ps = ev.pushState
    if (!ps || ps.status !== 'succeeded' || !asNonEmptyString(ps.batchId)) continue
    const trusted = isEvaluationJobTrusted(ev)
    const jobTitle = asNonEmptyString(ps.pushedJobTitle) ?? (trusted ? asNonEmptyString(ev.jobTitle) : null)
    const jobKey = asNonEmptyString(ps.pushedJobKey) ?? (trusted ? asNonEmptyString(ev.jobKey) : null)
    upsertEntry({
      batchId: ps.batchId!.trim(),
      jobTitle,
      jobKey,
      accountId: asNonEmptyString(ps.pushedAccountId) ?? asNonEmptyString(profile.accountId),
      roundId: asNonEmptyString(ps.pushedRoundId) ?? asNonEmptyString(ev.roundId),
      pushedAt: ps.pushedAt ?? ps.autoPushedAt ?? ps.reconciledAt ?? null
    })
  }

  if (
    resolvedLatestPushState &&
    resolvedLatestPushState.status === 'succeeded' &&
    asNonEmptyString(resolvedLatestPushState.batchId)
  ) {
    upsertEntry({
      batchId: resolvedLatestPushState.batchId!.trim(),
      jobTitle: asNonEmptyString(resolvedLatestPushState.pushedJobTitle),
      jobKey: asNonEmptyString(resolvedLatestPushState.pushedJobKey),
      accountId:
        asNonEmptyString(resolvedLatestPushState.pushedAccountId) ??
        asNonEmptyString(profile.accountId),
      roundId: asNonEmptyString(resolvedLatestPushState.pushedRoundId),
      pushedAt:
        resolvedLatestPushState.pushedAt ??
        resolvedLatestPushState.autoPushedAt ??
        resolvedLatestPushState.reconciledAt ??
        null
    })
  }
  return [...byBatch.values()]
}

function buildIndexEntryFromProfile(
  profile: TalentPoolCandidateProfile,
  dirName: string
): TalentPoolIndexEntry {
  const latestEval = profile.evaluations[0]
  const latestHumanVerdict = latestEval?.humanVerdict ?? profile.latestHumanVerdict ?? null
  const latestAiDecision = latestEval?.aiDecision ?? profile.latestAiDecision ?? null
  const latestEvidence = latestEval ? latestEval.evidence.map((e) => ({ ...e })) : []
  const humanJudgment = classifyHumanJudgment({
    humanVerdict: latestHumanVerdict,
    aiDecision: latestAiDecision,
    decision: profile.latestDecision,
    score: profile.latestScore,
    evidence: latestEvidence
  })
  const mergedAliases = mergeAliasLists(
    profile.aliases,
    profile.candidateRef,
    profile.candidateId,
    profile.resumeId
  ).filter((a) => a !== profile.uid)
  const resolvedPhoneHash =
    profile.phoneHash ?? computePhoneHash(profile.unlockedContact?.phone)
  const resolvedEmailHash =
    profile.emailHash ?? computeEmailHash(profile.unlockedContact?.email)
  const safeConfirmations = sanitizeCommunicationConfirmations(profile.communicationConfirmations, {
    defaultPlatform: profile.platform
  })
  const safeHandoffProfile = sanitizeCandidateHandoffProfile(profile.handoffProfile)
  const evaluatedJobTitles = collectDistinctEvaluatedJobTitles(profile)
  const mergedLatestPushState = recoverPushStateAttributionFromEvaluations(
    mergeProfilePushState(latestEval?.pushState, profile.latestPushState),
    profile.evaluations,
    profile.accountId
  )
  const pushedJobHistory = buildPushedJobHistoryFromProfile(profile, mergedLatestPushState)
  return {
    uid: profile.uid,
    dirName,
    platform: profile.platform,
    ...(profile.accountId ? { accountId: profile.accountId } : {}),
    ...(profile.accountLabel ? { accountLabel: profile.accountLabel } : {}),
    candidateRef: profile.candidateRef,
    candidateId: profile.candidateId,
    resumeId: profile.resumeId,
    ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
    ...(resolvedPhoneHash ? { phoneHash: resolvedPhoneHash } : {}),
    ...(resolvedEmailHash ? { emailHash: resolvedEmailHash } : {}),
    name: profile.name,
    city: profile.city,
    education: profile.education,
    experienceYears: profile.experienceYears,
    currentTitle: profile.currentTitle,
    company: profile.company,
    salary: profile.salary,
    latestDecision: profile.latestDecision,
    latestScore: profile.latestScore,
    latestJobKey: latestEval
      ? latestEval.jobTitleSource === 'unattributed' || latestEval.jobTitleSource === 'batch_inferred'
        ? null
        : (latestEval.jobKey ?? null)
      : (profile.latestJobKey ?? profile.contactMeta?.jobId ?? null),
    latestJobTitle: latestEval
      ? latestEval.jobTitleSource === 'unattributed' || latestEval.jobTitleSource === 'batch_inferred'
        ? null
        : (latestEval.jobTitle ?? null)
      : profile.latestJobTitle,
    ...(latestEval?.jobTitleSource !== undefined
      ? { latestJobTitleSource: latestEval.jobTitleSource }
      : profile.latestJobTitleSource !== undefined
        ? { latestJobTitleSource: profile.latestJobTitleSource }
        : {}),
    latestRoundId: profile.latestRoundId,
    latestSummary: profile.latestSummary,
    latestEvidence,
    latestGaps: latestEval ? [...latestEval.gaps] : [],
    latestDraftReason: latestEval?.draftReason ?? profile.latestDraftReason ?? null,
    latestAiDecision,
    latestHumanVerdict,
    // Item #573 P1-5: Strictly pair (calibrationNote, calibrationNoteSource) from the SAME evaluation record
    latestCalibrationNote:
      latestEval && latestEval.calibrationNote !== undefined
        ? latestEval.calibrationNote
        : latestEval
          ? null
          : (profile.latestCalibrationNote ?? null),
    latestCalibrationNoteSource:
      latestEval && latestEval.calibrationNote !== undefined
        ? (latestEval.calibrationNoteSource ?? null)
        : latestEval
          ? null
          : (profile.latestCalibrationNoteSource ?? null),
    ...(safeConfirmations.length > 0
      ? {
          communicationConfirmationCount: safeConfirmations.length,
          communicationConfirmations: safeConfirmations
        }
      : {}),
    ...(safeHandoffProfile ? { handoffProfile: safeHandoffProfile } : {}),
    humanJudgment,
    sourcingChannel:
      profile.sourcingChannel ??
      latestEval?.sourcingChannel ??
      inferSourcingChannelFromIdentifier(profile.latestRoundId) ??
      null,
    ...(profile.greeted ? { greeted: true } : {}),
    ...(profile.greetedAt ? { greetedAt: profile.greetedAt } : {}),
    ...(profile.greetedAccountId ? { greetedAccountId: profile.greetedAccountId } : {}),
    ...(profile.greetedAccountLabel ? { greetedAccountLabel: profile.greetedAccountLabel } : {}),
    ...(profile.contactMeta ? { contactMeta: profile.contactMeta } : {}),
    latestPushState: mergedLatestPushState,
    ...(evaluatedJobTitles.length > 0 ? { evaluatedJobTitles } : {}),
    ...(pushedJobHistory.length > 0 ? { pushedJobHistory } : {}),
    evaluationCount: profile.evaluationCount,
    hasOriginalResume: profile.hasOriginalResume,
    originalResumeSha256: profile.originalResumeSha256,
    originalResumeCharCount: profile.originalResumeCharCount,
    originalResumeArchivedAt: profile.originalResumeArchivedAt,
    hasUnlockedPhone: Boolean(extractUnmaskedPhone(profile.unlockedContact?.phone)),
    hasUnlockedEmail: Boolean(extractUnmaskedEmail(profile.unlockedContact?.email)),
    hasOnlineResumeExport: Boolean(
      profile.onlineResumeExport?.kind === 'platform_online_export' &&
        profile.onlineResumeExport.verified === true
    ),
    ...(profile.onlineResumeExport?.kind === 'platform_online_export' &&
    profile.onlineResumeExport.verified === true
      ? {
          onlineResumeExportFormat: profile.onlineResumeExport.format,
          onlineResumeExportSha256: profile.onlineResumeExport.sha256 ?? null,
          onlineResumeExportFilename: profile.onlineResumeExport.filename ?? null,
          onlineResumeExportSource: profile.onlineResumeExport.source,
          onlineResumeExportSizeBytes: profile.onlineResumeExport.sizeBytes ?? null,
          onlineResumeExportArchivedAt: profile.onlineResumeExport.archivedAt ?? null
        }
      : {}),
    attachmentVerified:
      profile.attachment.kind === 'original_attachment' && profile.attachment.verified,
    attachmentFilename: profile.attachment.filename,
    attachmentSha256: profile.attachment.sha256,
    attachmentLocalPath: profile.attachment.localPath,
    attachmentSizeBytes: profile.attachment.sizeBytes,
    attachmentReason: profile.attachment.reason ?? null,
    attachmentArchivedAt: profile.attachment.archivedAt ?? null,
    ...(profile.attachment.attachmentIds && profile.attachment.attachmentIds.length > 0
      ? { attachmentIds: profile.attachment.attachmentIds }
      : {}),
    ...(profile.attachment.archivedVersions && profile.attachment.archivedVersions.length > 0
      ? { archivedVersions: profile.attachment.archivedVersions }
      : {}),
    latestPushStatus: mergedLatestPushState?.status ?? null,
    firstSeenAt: profile.firstSeenAt,
    lastEvaluatedAt: profile.lastEvaluatedAt,
    updatedAt: profile.updatedAt
  }
}

function computeTalentPoolStats(entries: readonly TalentPoolIndexEntry[]): TalentPoolStats {
  let withOriginalResumeCount = 0
  let withAttachmentCount = 0
  const decisionCounts = {
    recommend: 0,
    review: 0,
    reject: 0,
    unreviewed: 0
  }
  const jobMap = new Map<string, number>()

  for (const e of entries) {
    if (e.hasOriginalResume) withOriginalResumeCount += 1
    if (e.attachmentVerified) withAttachmentCount += 1
    if (e.latestDecision === 'recommend') decisionCounts.recommend += 1
    else if (e.latestDecision === 'review') decisionCounts.review += 1
    else if (e.latestDecision === 'reject') decisionCounts.reject += 1
    else decisionCounts.unreviewed += 1

    const jobLabel = e.latestJobTitle?.trim()
    if (jobLabel) {
      jobMap.set(jobLabel, (jobMap.get(jobLabel) ?? 0) + 1)
    }
  }

  const jobCounts: TalentPoolJobCount[] = [...jobMap.entries()]
    .map(([jobTitle, count]) => ({ jobTitle, count }))
    .sort((a, b) => b.count - a.count || a.jobTitle.localeCompare(b.jobTitle, 'zh-CN'))

  return {
    totalCount: entries.length,
    withOriginalResumeCount,
    withAttachmentCount,
    decisionCounts,
    jobCounts
  }
}

function extractGenericPlatformResume(
  platform: PlatformId,
  innerData: Record<string, unknown>,
  completeness: Record<string, unknown> | null
): {
  structured: OriginalResumeStructured
  fullText: string
  uidHint: string | null
  candidateIdHint: string | null
  candidateRefHint: string | null
  resumeIdHint: string | null
  aliasesHint: string[]
  bossStableNumericUid: string | null
  bossEncryptGeekId: string | null
  sourceLabel: string
} | null {
  const responseObj = asRecord(innerData.response)
  const responseData = asRecord(responseObj?.data)
  const detailObj =
    asRecord(innerData.detail) ??
    asRecord(innerData.resume) ??
    asRecord(innerData.geekDetail) ??
    asRecord(responseData?.detail) ??
    asRecord(responseData?.resume) ??
    responseData ??
    innerData

  const userObj =
    asRecord(responseData?.user) ??
    asRecord(innerData.user) ??
    asRecord(detailObj?.user) ??
    null
  const candidateObj =
    asRecord(detailObj?.candidate) ??
    asRecord(responseData?.candidate) ??
    asRecord(innerData.candidate) ??
    null

  const explicitText =
    (typeof completeness?.text === 'string' && completeness.text.trim()) ||
    (typeof detailObj?.onlineResumeText === 'string' && detailObj.onlineResumeText.trim()) ||
    (typeof innerData.onlineResumeText === 'string' && innerData.onlineResumeText.trim()) ||
    (typeof innerData.resumeText === 'string' && innerData.resumeText.trim()) ||
    (typeof innerData.fullText === 'string' && innerData.fullText.trim()) ||
    (typeof innerData.text === 'string' && innerData.text.trim()) ||
    (typeof detailObj?.resumeText === 'string' && detailObj.resumeText.trim()) ||
    (typeof detailObj?.fullText === 'string' && detailObj.fullText.trim()) ||
    (typeof detailObj?.text === 'string' && detailObj.text.trim()) ||
    null

  const baseSource =
    asRecord(detailObj?.baseInfo) ??
    asRecord(detailObj?.baseinfo) ??
    asRecord(detailObj?.geekBaseInfo) ??
    asRecord(detailObj?.userInfo) ??
    candidateObj ??
    detailObj

  // Prefer candidate/user object name (e.g. Zhilian `response.data.user.name`) and strictly filter out
  // resume template titles like "在线简历" / "校园简历" (`response.data.resume.name`).
  const name = sanitizeCandidateName(
    userObj?.name,
    userObj?.userName,
    candidateObj?.name,
    candidateObj?.userName,
    baseSource?.userName,
    baseSource?.geekName,
    baseSource?.candidateName,
    baseSource?.name,
    innerData.userName,
    innerData.candidateName,
    innerData.name
  )

  const runtimeCityMap = platform === 'zhilian' ? extractZhilianRuntimeCityMap(innerData) : null

  const groupedJobWants = new Map<string, OriginalResumeJobWant>()
  const rawPurposes = Array.isArray(detailObj?.purposes)
    ? detailObj.purposes
    : Array.isArray(responseData?.purposes)
      ? responseData.purposes
      : Array.isArray(innerData.purposes)
        ? innerData.purposes
        : []
  for (const item of rawPurposes) {
    const obj = asRecord(item)
    if (!obj) continue
    const titles = asFirstNonEmptyStringArray(
      obj.jobTypeLabel,
      obj.jobTitle,
      obj.positionName,
      obj.jobNatureLabel
    )
    const industries = asFirstNonEmptyStringArray(
      obj.industryLabel,
      obj.industryName,
      obj.industry
    )
    const cities =
      platform === 'zhilian'
        ? resolveZhilianPurposeCities(obj, runtimeCityMap)
        : asFirstNonEmptyStringArray(obj.cityLabel, obj.cityName, obj.workCity, obj.city)
    const salaryLabel =
      asNonEmptyString(obj.salaryLabel) ??
      asNonEmptyString(obj.salaryShow) ??
      asNonEmptyString(obj.salary)
    const labels = asStringArray(obj.labels)
    const jobNature = asNonEmptyString(obj.jobNatureLabel) ?? asNonEmptyString(obj.jobNature) ?? ''
    if (titles.length || industries.length || cities.length || salaryLabel || labels.length) {
      const groupKey = JSON.stringify([titles, industries, salaryLabel ?? '', jobNature])
      const existing = groupedJobWants.get(groupKey)
      if (existing) {
        for (const c of cities) {
          if (!existing.cities.includes(c)) existing.cities.push(c)
        }
        for (const l of labels) {
          if (!existing.labels.includes(l)) existing.labels.push(l)
        }
      } else {
        groupedJobWants.set(groupKey, {
          titles: [...titles],
          industries: [...industries],
          cities: [...cities],
          salary: salaryLabel,
          labels: [...labels]
        })
      }
    }
  }
  const jobWants: OriginalResumeJobWant[] = [...groupedJobWants.values()]
  if (jobWants.length === 0) {
    const preferredCity =
      platform === 'zhilian'
        ? resolveFirstZhilianCity(
            [
              detailObj?.preferredCityName,
              detailObj?.preferredCity,
              responseData?.preferredCity,
              detailObj?.expectCity,
              responseData?.expectCity
            ],
            runtimeCityMap
          )
        : asNonEmptyString(detailObj?.preferredCityName) ??
          asNonEmptyString(detailObj?.preferredCity) ??
          asNonEmptyString(responseData?.preferredCity)
    if (preferredCity) {
      jobWants.push({
        titles: [],
        industries: [],
        cities: [preferredCity],
        salary: null,
        labels: []
      })
    }
  }

  const rawEdus =
    (Array.isArray(detailObj?.eduExperiences) && detailObj.eduExperiences) ||
    (Array.isArray(detailObj?.eduExpList) && detailObj.eduExpList) ||
    (Array.isArray(detailObj?.geekEduExpList) && detailObj.geekEduExpList) ||
    (Array.isArray(detailObj?.educations) && detailObj.educations) ||
    (Array.isArray(detailObj?.educationExperiences) && detailObj.educationExperiences) ||
    []
  const eduExperiences: OriginalResumeEduItem[] = []
  for (const item of rawEdus) {
    const obj = asRecord(item)
    if (!obj) continue
    const periodLabel =
      asNonEmptyString(obj.educationTimeLabel) ??
      asNonEmptyString(obj.timeLabel) ??
      asNonEmptyString(obj.period) ??
      formatPeriod(
        obj.beginTime ?? obj.startDate ?? obj.startDateDesc ?? obj.startTime ?? obj.startShow,
        obj.endTime ?? obj.endDate ?? obj.endDateDesc ?? obj.endShow,
        obj.eduTimeSpan
      )
    eduExperiences.push({
      school: asNonEmptyString(obj.schoolName) ?? asNonEmptyString(obj.school) ?? '未知院校',
      major:
        asNonEmptyString(obj.major) ??
        asNonEmptyString(obj.majorName) ??
        asNonEmptyString(obj.special),
      degree: normalizeChineseDegree(
        obj.educationLabel,
        obj.degreeName,
        obj.educationName,
        obj.degreeLabel,
        obj.degree,
        obj.education
      ),
      period: periodLabel,
      duration: asNonEmptyString(obj.duration) ?? asNonEmptyString(obj.eduTimeSpan),
      tags: asStringArray(obj.tags),
      tips: asNonEmptyString(obj.tips),
      isFullTime: parseFullTimeFlag(
        obj.educationFullTimeLabel,
        obj.isFullTime,
        obj.fullTime,
        obj.tz
      )
    })
  }

  const rawWorks =
    (Array.isArray(detailObj?.workExperiences) && detailObj.workExperiences) ||
    (Array.isArray(detailObj?.workExpList) && detailObj.workExpList) ||
    (Array.isArray(detailObj?.geekWorkExpList) && detailObj.geekWorkExpList) ||
    (Array.isArray(detailObj?.works) && detailObj.works) ||
    []
  const workExperiences: OriginalResumeWorkItem[] = []
  for (const item of rawWorks) {
    const obj = asRecord(item)
    if (!obj) continue
    const periodLabel =
      asNonEmptyString(obj.workTimeLabel) ??
      asNonEmptyString(obj.timeLabel) ??
      asNonEmptyString(obj.period) ??
      formatPeriod(
        obj.beginTime ??
          obj.startDate ??
          obj.startYearMonStr ??
          obj.startDateDesc ??
          obj.startTime ??
          obj.startShow,
        obj.endTime ??
          obj.endDate ??
          obj.endYearMonStr ??
          obj.endDateDesc ??
          obj.endShow,
        obj.timespan ?? obj.workYearDesc
      )
    workExperiences.push({
      company:
        asNonEmptyString(obj.orgName) ??
        asNonEmptyString(obj.simpleOrgName) ??
        asNonEmptyString(obj.companyName) ??
        asNonEmptyString(obj.company) ??
        asNonEmptyString(obj.compName) ??
        '未知公司',
      title:
        asNonEmptyString(obj.jobTitle) ??
        asNonEmptyString(obj.positionName) ??
        asNonEmptyString(obj.title) ??
        asNonEmptyString(obj.jobTypeLabel),
      period: periodLabel,
      duration:
        asNonEmptyString(obj.duration) ??
        asNonEmptyString(obj.timespan) ??
        asNonEmptyString(obj.workYearDesc),
      industry:
        asNonEmptyString(obj.industryLabel) ??
        asNonEmptyString(obj.industryName) ??
        asNonEmptyString(obj.industry),
      companyScale: asNonEmptyString(obj.companyScale) ?? asNonEmptyString(obj.orgScaleLabel),
      companyKind: asNonEmptyString(obj.companyKind) ?? asNonEmptyString(obj.orgPropertyLabel),
      workType: asNonEmptyString(obj.workType),
      subordinate: asNonEmptyString(obj.subordinate),
      duty:
        (typeof obj.description === 'string' && obj.description.trim()) ||
        (typeof obj.duty === 'string' && obj.duty.trim()) ||
        (typeof obj.responsibility === 'string' && obj.responsibility.trim()) ||
        (typeof obj.workDesc === 'string' && obj.workDesc.trim()) ||
        '',
      tips: asNonEmptyString(obj.tips)
    })
  }

  const rawProjects =
    (Array.isArray(detailObj?.projectExperiences) && detailObj.projectExperiences) ||
    (Array.isArray(detailObj?.projectExpList) && detailObj.projectExpList) ||
    (Array.isArray(detailObj?.geekProjExpList) && detailObj.geekProjExpList) ||
    (Array.isArray(detailObj?.projects) && detailObj.projects) ||
    []
  const projectExperiences: OriginalResumeProjectItem[] = []
  for (const item of rawProjects) {
    const obj = asRecord(item)
    if (!obj) continue
    const periodLabel =
      asNonEmptyString(obj.timeLabel) ??
      asNonEmptyString(obj.projectTimeLabel) ??
      asNonEmptyString(obj.period) ??
      formatPeriod(
        obj.beginTime ??
          obj.startDate ??
          obj.startDateDesc ??
          obj.startYearMonStr ??
          obj.startTime ??
          obj.startShow,
        obj.endTime ??
          obj.endDate ??
          obj.endDateDesc ??
          obj.endYearMonStr ??
          obj.endShow,
        obj.timespan ?? obj.workYearDesc
      )
    projectExperiences.push({
      name: asNonEmptyString(obj.name) ?? asNonEmptyString(obj.projectName) ?? '未命名项目',
      role:
        asNonEmptyString(obj.role) ??
        asNonEmptyString(obj.roleName) ??
        asNonEmptyString(obj.title),
      company:
        asNonEmptyString(obj.orgName) ??
        asNonEmptyString(obj.companyName) ??
        asNonEmptyString(obj.company),
      period: periodLabel,
      duration:
        asNonEmptyString(obj.duration) ??
        asNonEmptyString(obj.timespan) ??
        asNonEmptyString(obj.workYearDesc),
      descr:
        (typeof obj.description === 'string' && obj.description.trim()) ||
        (typeof obj.descr === 'string' && obj.descr.trim()) ||
        (typeof obj.projectDesc === 'string' && obj.projectDesc.trim()) ||
        '',
      duty: asNonEmptyString(obj.duty) ?? asNonEmptyString(obj.responsibility),
      achievement: asNonEmptyString(obj.achievement) ?? asNonEmptyString(obj.performance),
      tips: asNonEmptyString(obj.tips)
    })
  }

  const latestWork = workExperiences[0]
  const city =
    platform === 'zhilian'
      ? resolveFirstZhilianCity(
          [
            userObj?.livingCityName,
            userObj?.cityName,
            baseSource?.cityName,
            baseSource?.dqName,
            detailObj?.preferredCityName,
            userObj?.livingCity,
            userObj?.city,
            userObj?.cityId,
            userObj?.livingCityId,
            baseSource?.city,
            baseSource?.cityId,
            baseSource?.livingCity,
            detailObj?.preferredCity,
            detailObj?.expectCity,
            baseSource?.expectCity,
            jobWants[0]?.cities[0],
            userObj?.huKouCityId
          ],
          runtimeCityMap
        )
      : asNonEmptyString(userObj?.livingCityName) ??
        asNonEmptyString(userObj?.livingCity) ??
        asNonEmptyString(userObj?.cityName) ??
        asNonEmptyString(userObj?.city) ??
        asNonEmptyString(baseSource?.cityName) ??
        asNonEmptyString(baseSource?.city) ??
        asNonEmptyString(baseSource?.dqName) ??
        asNonEmptyString(baseSource?.livingCity) ??
        asNonEmptyString(detailObj?.preferredCityName) ??
        asNonEmptyString(detailObj?.preferredCity) ??
        jobWants[0]?.cities[0] ??
        null
  const company =
    asNonEmptyString(baseSource?.company) ??
    asNonEmptyString(baseSource?.companyName) ??
    asNonEmptyString(baseSource?.lastCompany) ??
    (latestWork && latestWork.company !== '未知公司' ? latestWork.company : null)
  const title =
    asNonEmptyString(baseSource?.title) ??
    asNonEmptyString(baseSource?.positionName) ??
    asNonEmptyString(baseSource?.jobTitle) ??
    latestWork?.title ??
    null
  const workYears = normalizeWorkYears(
    userObj?.workYearsLabel,
    userObj?.workYears,
    baseSource?.workYearsDescr,
    baseSource?.workYearDesc,
    baseSource?.workYears,
    baseSource?.workYear
  )
  const salary =
    asNonEmptyString(baseSource?.salary) ??
    asNonEmptyString(baseSource?.expectSalary) ??
    asNonEmptyString(baseSource?.salaryShow) ??
    jobWants[0]?.salary ??
    null

  const selfDescr =
    asNonEmptyString(detailObj?.selfEvaluation) ??
    asNonEmptyString(detailObj?.selfDescr) ??
    asNonEmptyString(detailObj?.advantage) ??
    asNonEmptyString(responseData?.selfEvaluation) ??
    asNonEmptyString(baseSource?.advantage) ??
    null

  const rawAge = asNonEmptyString(userObj?.age ?? baseSource?.age ?? baseSource?.ageDesc)
  const normalizedAge = rawAge ? rawAge.replace(/岁+$/, '').trim() || rawAge : null
  const activeTimeDesc = asNonEmptyString(baseSource?.activeTimeDesc)
  const workStatus =
    asNonEmptyString(userObj?.careerStateLabel) ??
    asNonEmptyString(userObj?.workStatusLabel) ??
    asNonEmptyString(baseSource?.careerStateLabel) ??
    asNonEmptyString(baseSource?.workStatusLabel) ??
    asNonEmptyString(baseSource?.workStatus) ??
    asNonEmptyString(baseSource?.applyStatusDesc) ??
    asNonEmptyString(detailObj?.careerStateLabel) ??
    activeTimeDesc
  const refreshDate =
    formatEpochOrDatePoint(
      detailObj?.refreshDate ?? detailObj?.updatedAt ?? detailObj?.modifyTime,
      false
    ) ?? (workStatus !== activeTimeDesc ? activeTimeDesc : null)

  const hasDetailedWorkDuty = workExperiences.some((w) => Boolean(w.duty && w.duty.trim()))
  const hasDetailedProjectText = projectExperiences.some((p) =>
    Boolean(
      (p.descr && p.descr.trim()) ||
        (p.duty && p.duty.trim()) ||
        (p.achievement && p.achievement.trim())
    )
  )
  let additionalInfo = asNonEmptyString(detailObj?.additionalInfo)
  if (
    explicitText &&
    !additionalInfo &&
    ((platform === 'boss' && !hasDetailedWorkDuty) ||
      (!selfDescr && !hasDetailedWorkDuty && !hasDetailedProjectText))
  ) {
    additionalInfo = explicitText
  }

  const extractedContact = extractUnlockedContactFieldsFromResumeDetail(platform, innerData)
  const genericPhone = extractedContact?.phone ?? null
  const genericEmail = extractedContact?.email ?? null
  const genericWechat = extractedContact?.wechat ?? null
  const genericPhoneVerified = extractedContact?.phoneVerified ?? null
  const genericEmailVerified = extractedContact?.emailVerified ?? null

  const structured: OriginalResumeStructured = {
    baseInfo: {
      name,
      sex: normalizeChineseGender(
        userObj?.genderLabel,
        userObj?.gender,
        userObj?.sex,
        baseSource?.sexName,
        baseSource?.sex,
        baseSource?.gender
      ),
      age: normalizedAge,
      city,
      company,
      title,
      industry: asNonEmptyString(baseSource?.industry) ?? latestWork?.industry ?? null,
      salary,
      workYears,
      workStatus,
      refreshDate,
      ...(genericPhone ? { phone: genericPhone } : {}),
      ...(genericEmail ? { email: genericEmail } : {}),
      ...(genericWechat ? { wechat: genericWechat } : {}),
      ...(genericPhoneVerified !== null ? { phoneVerified: genericPhoneVerified } : {}),
      ...(genericEmailVerified !== null ? { emailVerified: genericEmailVerified } : {})
    },
    jobWants,
    eduExperiences,
    workExperiences,
    projectExperiences,
    languages: asStringArray(detailObj?.languages),
    tags: asStringArray(detailObj?.tags ?? detailObj?.skills),
    selfDescr,
    additionalInfo,
    credentialNames: asStringArray(detailObj?.certificates ?? detailObj?.credentialNames),
    researchExperiences: [],
    paperAchievements: [],
    brights: [],
    risks: [],
    intentionSummary: null
  }

  const builtText = buildFullTextFromStructured(structured)
  const fullText = explicitText || builtText
  if (!fullText || fullText.trim().length === 0) {
    return null
  }

  const bossPositiveNumericId =
    [
      innerData.uid,
      innerData.rawUid,
      innerData.geekId,
      innerData.userId,
      detailObj?.uid,
      detailObj?.userId,
      baseSource?.userId,
      baseSource?.geekId,
      baseSource?.uid
    ]
      .map((v) => asNonEmptyString(v))
      .find((v) => isValidPositiveNumericId(v)) ?? null
  const bossEncryptGeekId =
    asNonEmptyString(baseSource?.encryptGeekId) ??
    asNonEmptyString(detailObj?.encryptGeekId) ??
    asNonEmptyString(innerData.encryptGeekId) ??
    null
  const rdvIdentity = extractPlatformIdentityAliasesFromResumeDetail(platform, innerData)

  const uidHint =
    platform === 'boss'
      ? bossPositiveNumericId ??
        bossEncryptGeekId ??
        asNonEmptyString(detailObj?.securityId) ??
        asNonEmptyString(innerData.securityId) ??
        null
      : [
          asNonEmptyString(innerData.uid),
          asNonEmptyString(innerData.rawUid),
          asNonEmptyString(innerData.geekId),
          asNonEmptyString(innerData.userId),
          asNonEmptyString(detailObj?.uid),
          asNonEmptyString(detailObj?.userId),
          asNonEmptyString(baseSource?.userId),
          asNonEmptyString(baseSource?.geekId),
          asNonEmptyString(baseSource?.uid),
          asNonEmptyString(detailObj?.resumeNumber),
          asNonEmptyString(detailObj?.number),
          asNonEmptyString(detailObj?.securityId),
          asNonEmptyString(userObj?.id),
          rdvIdentity.resumeNumber,
          rdvIdentity.stableNumericUid
        ].find((v) => Boolean(v && v !== '0')) ?? null
  const candidateIdHint =
    platform === 'boss'
      ? bossEncryptGeekId ?? bossPositiveNumericId ?? null
      : platform === 'zhilian'
        ? rdvIdentity.candidateId ??
          (isValidPositiveNumericId(userObj?.id) ? asNonEmptyString(userObj?.id) : null) ??
          (isValidPositiveNumericId(baseSource?.userId) ? asNonEmptyString(baseSource?.userId) : null) ??
          null
        : bossEncryptGeekId ??
          (isValidPositiveNumericId(baseSource?.userId) ? asNonEmptyString(baseSource?.userId) : null) ??
          uidHint
  const candidateRefHint =
    asNonEmptyString(innerData.candidateRef) ??
    asNonEmptyString(innerData.securityId) ??
    asNonEmptyString(innerData.resumeNumber) ??
    asNonEmptyString(detailObj?.candidateRef) ??
    asNonEmptyString(detailObj?.securityId) ??
    asNonEmptyString(detailObj?.resumeNumber) ??
    asNonEmptyString(detailObj?.number) ??
    rdvIdentity.resumeNumber ??
    null
  const resumeIdHint =
    asNonEmptyString(innerData.resumeId) ??
    asNonEmptyString(detailObj?.resumeId) ??
    rdvIdentity.resumeId ??
    asNonEmptyString(detailObj?.resumeNumber) ??
    asNonEmptyString(detailObj?.number) ??
    null
  const aliasesHint = mergeAliasLists(
    rdvIdentity.aliases,
    bossPositiveNumericId,
    bossEncryptGeekId,
    uidHint,
    candidateIdHint,
    candidateRefHint,
    resumeIdHint
  )

  return {
    structured,
    fullText,
    uidHint,
    candidateIdHint,
    candidateRefHint,
    resumeIdHint,
    aliasesHint,
    bossStableNumericUid: bossPositiveNumericId,
    bossEncryptGeekId,
    sourceLabel: asNonEmptyString(innerData.source) ?? `${platform}-online-resume`
  }
}

function hasDuplicateUngroupedJobWants(jobWants: readonly OriginalResumeJobWant[]): boolean {
  if (jobWants.length < 2) return false
  const seen = new Set<string>()
  for (const w of jobWants) {
    const key = JSON.stringify([w.titles, w.industries, w.salary ?? ''])
    if (seen.has(key)) return true
    seen.add(key)
  }
  return false
}

function needsZhilianResumeRehydration(archived: ArchivedOriginalResume): boolean {
  if (archived.platform !== 'zhilian') return false
  const detailVo = asRecord(archived.resumeDetailVo)
  if (!detailVo) return false

  if (/期望城市：[^\n|]*\d+/.test(archived.fullText || '')) {
    return true
  }

  const baseCity = archived.structured?.baseInfo?.city
  if (baseCity && isNumericZhilianCityCode(baseCity)) {
    return true
  }

  const wants = archived.structured?.jobWants ?? []
  if (wants.some((w) => w.cities.some((c) => isNumericZhilianCityCode(c)))) {
    return true
  }
  if (hasDuplicateUngroupedJobWants(wants)) {
    return true
  }

  if (!archived.structured?.baseInfo?.workStatus && extractZhilianCareerStateLabel(detailVo)) {
    return true
  }

  return false
}

/**
 * Safely re-derives `structured`, `sections`, `fullText`, and `charCount` from a legacy
 * archived Zhilian `original-resume.json` carrying `resumeDetailVo` while keeping all
 * provenance/audit metadata (`responseSha256`, `archivedAt`, `requestId`, `uid`,
 * `candidateRef`, `candidateId`, `resumeId`, `jobId`, `source`) strictly untouched.
 */
export function rehydrateArchivedZhilianResumeIfNeeded(
  archived: ArchivedOriginalResume
): ArchivedOriginalResume {
  if (!needsZhilianResumeRehydration(archived)) return archived
  const detailVo = asRecord(archived.resumeDetailVo)
  if (!detailVo) return archived

  const rederived = extractGenericPlatformResume('zhilian', detailVo, null)
  if (!rederived) return archived

  const builtText = buildFullTextFromStructured(rederived.structured)
  const fullText = builtText || rederived.fullText
  if (!fullText.trim()) return archived

  const sections = buildSectionsFromStructured(rederived.structured, { platform: 'zhilian' })
  return {
    ...archived,
    structured: rederived.structured,
    sections,
    fullText,
    charCount: fullText.length
  }
}

function extractBossDetailRecord(detailVo: Record<string, unknown>): Record<string, unknown> {
  const responseObj = asRecord(detailVo.response)
  const responseData = asRecord(responseObj?.data)
  return (
    asRecord(detailVo.detail) ??
    asRecord(detailVo.resume) ??
    asRecord(detailVo.geekDetail) ??
    asRecord(responseData?.detail) ??
    asRecord(responseData?.resume) ??
    responseData ??
    detailVo
  )
}

function needsBossResumeRehydration(archived: ArchivedOriginalResume): boolean {
  if (archived.platform !== 'boss') return false
  const detailVo = asRecord(archived.resumeDetailVo)
  if (!detailVo) return false

  const detailObj = extractBossDetailRecord(detailVo)
  const structured = archived.structured

  const rawWorks = Array.isArray(detailObj.geekWorkExpList) ? detailObj.geekWorkExpList : []
  const rawEdus = Array.isArray(detailObj.geekEduExpList) ? detailObj.geekEduExpList : []
  const rawProjs = Array.isArray(detailObj.geekProjExpList) ? detailObj.geekProjExpList : []

  if (rawWorks.length > 0 && (structured?.workExperiences?.length ?? 0) === 0) {
    return true
  }
  if (rawEdus.length > 0 && (structured?.eduExperiences?.length ?? 0) === 0) {
    return true
  }
  if (rawProjs.length > 0 && (structured?.projectExperiences?.length ?? 0) === 0) {
    return true
  }

  const rawOnlineText =
    (typeof detailObj.onlineResumeText === 'string' && detailObj.onlineResumeText.trim()) ||
    (typeof detailVo.onlineResumeText === 'string' && detailVo.onlineResumeText.trim()) ||
    (typeof detailVo.resumeText === 'string' && detailVo.resumeText.trim()) ||
    (typeof detailObj.resumeText === 'string' && detailObj.resumeText.trim()) ||
    (typeof archived.fullText === 'string' && archived.fullText.trim()) ||
    null

  const hasWorkDuty = (structured?.workExperiences ?? []).some((w) =>
    Boolean(w.duty && w.duty.trim())
  )
  if (rawOnlineText && !structured?.additionalInfo && !hasWorkDuty) {
    return true
  }

  return false
}

/**
 * Safely re-derives `structured`, `sections`, `fullText`, and `charCount` in memory from a legacy
 * archived BOSS `original-resume.json` carrying `resumeDetailVo` (with `geekWorkExpList`,
 * `geekEduExpList`, `geekProjExpList`, and WASM-decoded `onlineResumeText`/`resumeText`) with ZERO
 * network calls while keeping all provenance/audit metadata and unlocked contacts strictly intact.
 */
export function rehydrateArchivedBossResumeIfNeeded(
  archived: ArchivedOriginalResume
): ArchivedOriginalResume {
  if (!needsBossResumeRehydration(archived)) return archived
  const detailVo = asRecord(archived.resumeDetailVo)
  if (!detailVo) return archived

  const rederived = extractGenericPlatformResume(
    'boss',
    detailVo,
    asRecord(archived.completeness)
  )
  if (!rederived) return archived

  const prevBase = archived.structured?.baseInfo
  const nextBase = rederived.structured.baseInfo
  const mergedBaseInfo: OriginalResumeBaseInfo = {
    ...nextBase,
    name: nextBase.name ?? prevBase?.name ?? null,
    sex: nextBase.sex ?? prevBase?.sex ?? null,
    age: nextBase.age ?? prevBase?.age ?? null,
    city: nextBase.city ?? prevBase?.city ?? null,
    company: nextBase.company ?? prevBase?.company ?? null,
    title: nextBase.title ?? prevBase?.title ?? null,
    industry: nextBase.industry ?? prevBase?.industry ?? null,
    salary: nextBase.salary ?? prevBase?.salary ?? null,
    workYears: nextBase.workYears ?? prevBase?.workYears ?? null,
    workStatus: nextBase.workStatus ?? prevBase?.workStatus ?? null,
    refreshDate: nextBase.refreshDate ?? prevBase?.refreshDate ?? null,
    ...((nextBase.phone ?? prevBase?.phone) ? { phone: nextBase.phone ?? prevBase?.phone } : {}),
    ...((nextBase.email ?? prevBase?.email) ? { email: nextBase.email ?? prevBase?.email } : {}),
    ...((nextBase.wechat ?? prevBase?.wechat)
      ? { wechat: nextBase.wechat ?? prevBase?.wechat }
      : {}),
    ...(nextBase.phoneVerified !== undefined
      ? { phoneVerified: nextBase.phoneVerified }
      : prevBase?.phoneVerified !== undefined
        ? { phoneVerified: prevBase.phoneVerified }
        : {}),
    ...(nextBase.emailVerified !== undefined
      ? { emailVerified: nextBase.emailVerified }
      : prevBase?.emailVerified !== undefined
        ? { emailVerified: prevBase.emailVerified }
        : {}),
    ...(nextBase.mobileType !== undefined
      ? { mobileType: nextBase.mobileType }
      : prevBase?.mobileType !== undefined
        ? { mobileType: prevBase.mobileType }
        : {})
  }

  const hasRederivedWorkDuty = rederived.structured.workExperiences.some((w) =>
    Boolean(w.duty && w.duty.trim())
  )
  const fallbackOnlineText =
    !hasRederivedWorkDuty && typeof archived.fullText === 'string' && archived.fullText.trim()
      ? archived.fullText.trim()
      : null
  const mergedStructured: OriginalResumeStructured = {
    ...rederived.structured,
    baseInfo: mergedBaseInfo,
    additionalInfo:
      rederived.structured.additionalInfo ??
      archived.structured?.additionalInfo ??
      fallbackOnlineText
  }

  const fullText =
    rederived.fullText || archived.fullText || buildFullTextFromStructured(mergedStructured)
  if (!fullText.trim()) return archived

  const sections = buildSectionsFromStructured(mergedStructured, { platform: 'boss' })
  return {
    ...archived,
    structured: mergedStructured,
    sections,
    fullText,
    charCount: fullText.length
  }
}

export class TalentPoolStore {
  private readonly configStore: ConfigStore
  private readonly explicitLedgerFilePath?: string
  private writeQueue: Promise<void> = Promise.resolve()
  private hydratedOnce = false
  private lastHydratedLedgerSignature: string | null = null
  private inFlightHydration: Promise<void> | null = null
  private readonly hydratedRoundStatSignatures = new Map<string, string>()
  private readonly contactHashCheckedSignatures = new Map<string, string>()
  private indexCache: {
    filePath: string
    mtimeNs: bigint
    ctimeNs: bigint
    size: bigint
    ino: bigint
    index: TalentPoolIndexFile
  } | null = null
  private readonly profileJobHistoryCache = new Map<
    string,
    {
      mtimeNs: bigint
      ctimeNs: bigint
      size: bigint
      ino: bigint
      history: {
        evaluatedJobTitles: string[]
        pushedJobHistory: NonNullable<TalentPoolIndexEntry['pushedJobHistory']>
      } | null
    }
  >()

  constructor(options: TalentPoolStoreOptions) {
    this.configStore = options.configStore
    this.explicitLedgerFilePath = options.ledgerFilePath
  }

  getRootDir(): string {
    return path.join(this.configStore.getWorkbenchDir(), 'talent-pool')
  }

  getIndexFilePath(): string {
    return path.join(this.getRootDir(), 'index.json')
  }

  getCandidateDir(uid: string): string {
    return path.join(this.getRootDir(), 'candidates', toSafeTalentDirName(uid))
  }

  getLedgerFilePath(platform: PlatformId = 'liepin'): string {
    if (platform === 'liepin' && this.explicitLedgerFilePath) return this.explicitLedgerFilePath
    return path.join(
      this.configStore.getHrWorkspace(),
      '招聘档案',
      platform,
      `${platform}-ledger.sqlite`
    )
  }

  async getLedgerFilePathForSlot(
    platform: PlatformId = 'liepin',
    accountId?: string | null
  ): Promise<string> {
    const cleanAcc = typeof accountId === 'string' && accountId.trim() ? accountId.trim() : null
    if (!cleanAcc || cleanAcc === 'default') {
      return this.getLedgerFilePath(platform)
    }
    try {
      const slots = await this.configStore.listPlatformAccountSlots(platform)
      const matched = slots.find((s) => s.accountId === cleanAcc)
      if (matched) {
        return path.join(matched.workspaceDir, '招聘档案', platform, `${platform}-ledger.sqlite`)
      }
    } catch {
      // Fallback to conventional slot workspace path
    }
    return path.join(
      this.configStore.getHrWorkspace(),
      'accounts',
      platform,
      cleanAcc,
      '招聘档案',
      platform,
      `${platform}-ledger.sqlite`
    )
  }

  private runSerialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task)
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    )
    return next
  }

  private async readIndex(): Promise<TalentPoolIndexFile> {
    const filePath = this.getIndexFilePath()
    let stBefore: BigIntStats | null = null
    try {
      stBefore = await fs.stat(filePath, { bigint: true })
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.indexCache = null
        return {
          schemaVersion: 1,
          syncedAt: null,
          updatedAt: new Date().toISOString(),
          entries: {}
        }
      }
      stBefore = null
    }

    if (
      stBefore &&
      this.indexCache &&
      this.indexCache.filePath === filePath &&
      this.indexCache.mtimeNs === stBefore.mtimeNs &&
      this.indexCache.ctimeNs === stBefore.ctimeNs &&
      this.indexCache.size === stBefore.size &&
      this.indexCache.ino === stBefore.ino
    ) {
      return {
        ...this.indexCache.index,
        entries: { ...this.indexCache.index.entries }
      }
    }

    const existing = await readJsonFileIfExists<TalentPoolIndexFile>(filePath)
    if (existing && existing.schemaVersion === 1 && existing.entries) {
      const normalizedEntries: Record<string, TalentPoolIndexEntry> = {}
      for (const [rawKey, entry] of Object.entries(existing.entries)) {
        if (!entry || typeof entry !== 'object') continue
        const plat: PlatformId = KNOWN_PLATFORMS.has(entry.platform) ? entry.platform : 'liepin'
        const canonicalKey = toPoolEntryKey(plat, entry.uid || rawKey, entry.accountId)
        normalizedEntries[canonicalKey] = {
          ...entry,
          platform: plat
        }
      }
      const normalized: TalentPoolIndexFile = {
        ...existing,
        entries: normalizedEntries
      }
      if (stBefore) {
        const stAfter = await fs.stat(filePath, { bigint: true }).catch(() => null)
        if (
          stAfter &&
          stAfter.mtimeNs === stBefore.mtimeNs &&
          stAfter.ctimeNs === stBefore.ctimeNs &&
          stAfter.size === stBefore.size &&
          stAfter.ino === stBefore.ino
        ) {
          this.indexCache = {
            filePath,
            mtimeNs: stAfter.mtimeNs,
            ctimeNs: stAfter.ctimeNs,
            size: stAfter.size,
            ino: stAfter.ino,
            index: {
              ...normalized,
              entries: { ...normalizedEntries }
            }
          }
        } else {
          this.indexCache = null
        }
      }
      return normalized
    }
    this.indexCache = null
    return {
      schemaVersion: 1,
      syncedAt: null,
      updatedAt: new Date().toISOString(),
      entries: {}
    }
  }

  private async writeIndex(index: TalentPoolIndexFile): Promise<void> {
    const filePath = this.getIndexFilePath()
    this.indexCache = null
    index.updatedAt = new Date().toISOString()
    await atomicWriteJson0600(filePath, index)
    const st = await fs.stat(filePath, { bigint: true }).catch(() => null)
    if (st) {
      this.indexCache = {
        filePath,
        mtimeNs: st.mtimeNs,
        ctimeNs: st.ctimeNs,
        size: st.size,
        ino: st.ino,
        index: {
          ...index,
          entries: { ...index.entries }
        }
      }
    }
  }

  private async readProfileByDir(dirName: string): Promise<TalentPoolCandidateProfile | null> {
    const profilePath = path.join(this.getRootDir(), 'candidates', dirName, 'profile.json')
    return readJsonFileIfExists<TalentPoolCandidateProfile>(profilePath)
  }

  /**
   * Lightweight read-only helper that reads ONLY `profile.json` for a single candidate directory
   * (zero `readIndex()`, zero `original-resume.json` read/rehydration) with stat-keyed caching.
   */
  async readProfileJobHistoryByDir(dirName: string): Promise<{
    evaluatedJobTitles: string[]
    pushedJobHistory: NonNullable<TalentPoolIndexEntry['pushedJobHistory']>
  } | null> {
    const cleanDir = dirName.trim()
    if (!cleanDir) return null
    const profilePath = path.join(this.getRootDir(), 'candidates', cleanDir, 'profile.json')
    let stBefore: BigIntStats
    try {
      stBefore = await fs.stat(profilePath, { bigint: true })
    } catch {
      this.profileJobHistoryCache.delete(profilePath)
      return null
    }
    const cached = this.profileJobHistoryCache.get(profilePath)
    if (
      cached &&
      cached.mtimeNs === stBefore.mtimeNs &&
      cached.ctimeNs === stBefore.ctimeNs &&
      cached.size === stBefore.size &&
      cached.ino === stBefore.ino
    ) {
      return cached.history
        ? {
            evaluatedJobTitles: [...cached.history.evaluatedJobTitles],
            pushedJobHistory: cached.history.pushedJobHistory.map((h) => ({ ...h }))
          }
        : null
    }
    const profile = await readJsonFileIfExists<TalentPoolCandidateProfile>(profilePath)
    const history = profile
      ? {
          evaluatedJobTitles: collectDistinctEvaluatedJobTitles(profile),
          pushedJobHistory: buildPushedJobHistoryFromProfile(
            profile,
            recoverPushStateAttributionFromEvaluations(
              mergeProfilePushState(profile.evaluations[0]?.pushState, profile.latestPushState),
              profile.evaluations,
              profile.accountId
            )
          )
        }
      : null
    const stAfter = await fs.stat(profilePath, { bigint: true }).catch(() => null)
    if (
      stAfter &&
      stAfter.mtimeNs === stBefore.mtimeNs &&
      stAfter.ctimeNs === stBefore.ctimeNs &&
      stAfter.size === stBefore.size &&
      stAfter.ino === stBefore.ino
    ) {
      if (this.profileJobHistoryCache.size >= 2000 && !this.profileJobHistoryCache.has(profilePath)) {
        const oldestKey = this.profileJobHistoryCache.keys().next().value
        if (oldestKey !== undefined) this.profileJobHistoryCache.delete(oldestKey)
      }
      this.profileJobHistoryCache.set(profilePath, {
        mtimeNs: stAfter.mtimeNs,
        ctimeNs: stAfter.ctimeNs,
        size: stAfter.size,
        ino: stAfter.ino,
        history: history
          ? {
              evaluatedJobTitles: [...history.evaluatedJobTitles],
              pushedJobHistory: history.pushedJobHistory.map((h) => ({ ...h }))
            }
          : null
      })
    }
    return history
  }

  private async readOriginalResumeByDir(dirName: string): Promise<ArchivedOriginalResume | null> {
    const resumePath = path.join(this.getRootDir(), 'candidates', dirName, 'original-resume.json')
    const archived = await readJsonFileIfExists<ArchivedOriginalResume>(resumePath)
    if (!archived) return null
    return rehydrateArchivedBossResumeIfNeeded(rehydrateArchivedZhilianResumeIfNeeded(archived))
  }

  async readOriginalResume(
    uid: string,
    platform?: PlatformId,
    accountId?: string | null
  ): Promise<ArchivedOriginalResume | null> {
    const index = await this.readIndex()
    const cleanAccId =
      typeof accountId === 'string' && accountId.trim() ? accountId.trim() : null
    const entry = this.resolveIndexEntry(index, uid, platform, cleanAccId)
    if (!entry && cleanAccId && cleanAccId !== 'default') {
      return null
    }
    const dirName = entry?.dirName ?? toSafeTalentDirName(uid)
    return this.readOriginalResumeByDir(dirName)
  }

  private async getLiepinLedgerSignature(): Promise<string> {
    const ledgerPath = this.getLedgerFilePath('liepin')
    const parts: string[] = []
    for (const target of [ledgerPath, `${ledgerPath}-wal`]) {
      try {
        const st = await fs.stat(target)
        if (st.isFile()) {
          parts.push(`${path.basename(target)}:${Math.trunc(st.mtimeMs)}:${st.size}`)
        }
      } catch {
        // Ignore missing ledger / WAL files
      }
    }
    return parts.length > 0 ? parts.join('|') : 'missing'
  }

  private findMatchingEntryKeyInIndex(
    index: TalentPoolIndexFile,
    hints: {
      platform?: PlatformId
      accountId?: string | null
      uid?: string | null
      candidateRef?: string | null
      candidateId?: string | null
      resumeId?: string | null
      aliases?: readonly string[]
      attachmentSha256?: string | null
      originalResumeSha256?: string | null
      phoneHash?: string | null
      emailHash?: string | null
      name?: string | null
    }
  ): string | null {
    const plat = hints.platform
    const requestedAccScope =
      hints.accountId !== undefined
        ? (typeof hints.accountId === 'string' && hints.accountId.trim() ? hints.accountId.trim() : 'default')
        : null
    let cachedPairs: Array<[string, TalentPoolIndexEntry]> | null = null
    const getPairs = (): Array<[string, TalentPoolIndexEntry]> => {
      if (cachedPairs === null) {
        cachedPairs = Object.entries(index.entries).filter(([, entry]) => {
          if (plat && entry.platform !== plat) return false
          if (requestedAccScope !== null) {
            const entryAcc = entry.accountId?.trim() || 'default'
            if (entryAcc !== requestedAccScope) return false
          }
          return true
        })
      }
      return cachedPairs
    }

    const rankMatchedEntries = (matches: Array<[string, TalentPoolIndexEntry]>): string | null => {
      if (matches.length === 0) return null
      matches.sort((a, b) => {
        const attDiff = Number(b[1].attachmentVerified) - Number(a[1].attachmentVerified)
        if (attDiff !== 0) return attDiff
        const origDiff = Number(b[1].hasOriginalResume) - Number(a[1].hasOriginalResume)
        if (origDiff !== 0) return origDiff
        return Number(isCanonicalUserUid(b[1].uid)) - Number(isCanonicalUserUid(a[1].uid))
      })
      return matches[0]![0]
    }

    const findBestAliasMatch = (
      alias: string | null | undefined,
      allowCanonicalTargets: boolean
    ): string | null => {
      const trimmed = alias?.trim()
      if (!trimmed || trimmed === '0') return null
      const matches = getPairs().filter(([, e]) => {
        if (!allowCanonicalTargets && isCanonicalUserUid(e.uid)) return false
        return (
          e.uid === trimmed ||
          e.candidateRef === trimmed ||
          e.candidateId === trimmed ||
          e.resumeId === trimmed ||
          Boolean(e.aliases?.includes(trimmed))
        )
      })
      return rankMatchedEntries(matches)
    }

    const findByCryptographicContent = (): string | null => {
      const contentCompatible = (e: TalentPoolIndexEntry): boolean => {
        if (namesExplicitlyConflict(hints.name, e.name)) return false
        if (sameNamespaceExplicitUidsConflict(plat ?? e.platform, hints.uid, e.uid)) return false
        return true
      }
      const attSha = hints.attachmentSha256?.trim().toLowerCase()
      if (attSha && /^[a-f0-9]{64}$/i.test(attSha)) {
        const attMatches = getPairs().filter(
          ([, e]) =>
            e.attachmentVerified &&
            e.attachmentSha256?.trim().toLowerCase() === attSha &&
            contentCompatible(e)
        )
        const best = rankMatchedEntries(attMatches)
        if (best) return best
      }
      const origSha = hints.originalResumeSha256?.trim().toLowerCase()
      if (origSha && /^[a-f0-9]{64}$/i.test(origSha)) {
        const origMatches = getPairs().filter(
          ([, e]) =>
            e.originalResumeSha256?.trim().toLowerCase() === origSha &&
            contentCompatible(e)
        )
        const best = rankMatchedEntries(origMatches)
        if (best) return best
      }
      const phoneHash = hints.phoneHash?.trim().toLowerCase()
      if (phoneHash && /^[a-f0-9]{64}$/i.test(phoneHash)) {
        const phoneMatches = getPairs().filter(
          ([, e]) => e.phoneHash?.trim().toLowerCase() === phoneHash
        )
        const best = rankMatchedEntries(phoneMatches)
        if (best) return best
      }
      const emailHash = hints.emailHash?.trim().toLowerCase()
      if (emailHash && /^[a-f0-9]{64}$/i.test(emailHash)) {
        const emailMatches = getPairs().filter(
          ([, e]) => e.emailHash?.trim().toLowerCase() === emailHash
        )
        const best = rankMatchedEntries(emailMatches)
        if (best) return best
      }
      return null
    }

    let directStubKey: string | null = null
    if (hints.uid && hints.uid.trim() !== '0') {
      let directKey: string | null = null
      const entryMatchesRequestedAccount = (entry: TalentPoolIndexEntry | undefined): boolean => {
        if (!entry) return false
        if (requestedAccScope === null) return true
        return (entry.accountId?.trim() || 'default') === requestedAccScope
      }
      if (plat && requestedAccScope) {
        const accScopedKey = toPoolEntryKey(plat, hints.uid, requestedAccScope)
        if (entryMatchesRequestedAccount(index.entries[accScopedKey])) {
          directKey = accScopedKey
        }
      }
      if (
        !directKey &&
        index.entries[hints.uid] &&
        (!plat || index.entries[hints.uid].platform === plat) &&
        entryMatchesRequestedAccount(index.entries[hints.uid])
      ) {
        directKey = hints.uid
      } else if (!directKey && plat && (!requestedAccScope || requestedAccScope === 'default')) {
        const scopedKey = toPoolEntryKey(plat, hints.uid)
        if (entryMatchesRequestedAccount(index.entries[scopedKey])) directKey = scopedKey
      } else if (!directKey && !requestedAccScope) {
        const liepinKey = toPoolEntryKey('liepin', hints.uid)
        if (index.entries[liepinKey]) directKey = liepinKey
      }
      if (directKey) {
        const directEntry = index.entries[directKey]
        if (
          directEntry &&
          (directEntry.hasOriginalResume || isCanonicalUserUid(directEntry.uid))
        ) {
          return directKey
        }
        directStubKey = directKey
      }
    }

    // Never cross-link two distinct canonical `user:<encodeUsercId>` identities by name/other heuristics,
    // while still allowing exact ref/id matching onto an existing non-canonical stub (e.g. `lp_*`).
    if (isCanonicalUserUid(hints.uid)) {
      const stubByRef = findBestAliasMatch(hints.candidateRef, false)
      if (stubByRef) return stubByRef
      const stubByCid = findBestAliasMatch(hints.candidateId, false)
      if (stubByCid) return stubByCid
      const stubByRid = findBestAliasMatch(hints.resumeId, false)
      if (stubByRid) return stubByRid
      for (const alias of hints.aliases ?? []) {
        const stubByAlias = findBestAliasMatch(alias, false)
        if (stubByAlias) return stubByAlias
      }
      return directStubKey
    }

    if (hints.uid && hints.uid.trim() !== '0') {
      const byUidOrAlias = findBestAliasMatch(hints.uid, true)
      if (byUidOrAlias) return byUidOrAlias
    }
    if (directStubKey) return directStubKey

    const byRef = findBestAliasMatch(hints.candidateRef, true)
    if (byRef) return byRef
    const byCid = findBestAliasMatch(hints.candidateId, true)
    if (byCid) return byCid
    const byRid = findBestAliasMatch(hints.resumeId, true)
    if (byRid) return byRid
    for (const alias of hints.aliases ?? []) {
      const byAlias = findBestAliasMatch(alias, true)
      if (byAlias) return byAlias
    }
    const byContent = findByCryptographicContent()
    if (byContent) return byContent
    // Name-only fallback is STRICTLY forbidden whenever an explicit uid or candidateRef is provided
    // and the existing entry has a conflicting uid or candidateRef (prevents cross-person overwrite!).
    if (
      hints.name &&
      !isMaskedOrGenericSurname(hints.name) &&
      !isResumeTitlePlaceholder(hints.name)
    ) {
      const hasExplicitIdentity = Boolean(hints.uid || hints.candidateRef)
      const matched = getPairs().filter(([, e]) => {
        if (e.name !== hints.name) return false
        if (!hasExplicitIdentity) return true
        const targetHasConflictingUid = Boolean(e.uid && (!hints.uid || e.uid !== hints.uid))
        const targetHasConflictingRef = Boolean(
          e.candidateRef && (!hints.candidateRef || e.candidateRef !== hints.candidateRef)
        )
        if (targetHasConflictingUid || targetHasConflictingRef) return false
        return !e.uid
      })
      if (matched.length === 1) return matched[0][0]
    }
    return null
  }

  private async archiveAttachmentIfVerified(
    uid: string,
    dirName: string,
    incoming: CandidateAttachment | undefined,
    existing: TalentPoolArchivedAttachment | undefined
  ): Promise<TalentPoolArchivedAttachment> {
    const candidateAttachmentsDir = path.join(
      this.getRootDir(),
      'candidates',
      dirName,
      'attachments'
    )

    // Strict Strategy 2: ONLY archive genuine verified original attachment files. Never forge PDFs!
    if (incoming && incoming.kind === 'original_attachment' && incoming.localPath) {
      const rawLocal = incoming.localPath.trim()
      if (!rawLocal || !path.isAbsolute(rawLocal) || rawLocal.includes('\0')) {
        return existing?.verified ? existing : emptyArchivedAttachment(incoming.reason)
      }
      try {
        const lstat = await fs.lstat(rawLocal)
        if (lstat.isSymbolicLink() || !lstat.isFile()) {
          return existing?.verified ? existing : emptyArchivedAttachment('附件路径不是有效普通文件')
        }
        const bytes = await fs.readFile(rawLocal)
        if (bytes.byteLength === 0) {
          return existing?.verified ? existing : emptyArchivedAttachment('附件原件为空文件')
        }
        const actualSha256 = createHash('sha256').update(bytes).digest('hex')
        if (
          incoming.sha256 &&
          incoming.sha256.trim().toLowerCase() !== actualSha256.toLowerCase()
        ) {
          // Hash mismatch -> refuse to mark verified
          return existing?.verified ? existing : emptyArchivedAttachment('附件 SHA-256 校验不一致')
        }

        const { filename: safeName, mimeType } = normalizeAttachmentFilenameWithSniffedFormat(
          incoming.filename || path.basename(rawLocal),
          bytes
        )
        const archivedFilename = `${actualSha256}-${safeName}`
        const archivedPath = path.resolve(candidateAttachmentsDir, archivedFilename)
        if (!isPathInsideDirectory(archivedPath, candidateAttachmentsDir)) {
          throw new Error('ATTACHMENT_PATH_TRAVERSAL_FORBIDDEN')
        }

        await ensureDir0700(candidateAttachmentsDir)
        let alreadyExistsValid = false
        try {
          const stat = await fs.lstat(archivedPath)
          if (stat.isFile() && !stat.isSymbolicLink() && stat.size === bytes.byteLength) {
            const existingBytes = await fs.readFile(archivedPath)
            const existingSha = createHash('sha256').update(existingBytes).digest('hex')
            alreadyExistsValid = existingSha.toLowerCase() === actualSha256.toLowerCase()
          }
        } catch {
          alreadyExistsValid = false
        }
        if (!alreadyExistsValid) {
          await atomicWriteBuffer0600(archivedPath, bytes)
        }

        // Historical backlog watermark protection: re-archiving the EXACT same verified SHA-256
        // MUST preserve its original `archivedAt` timestamp so old attachments can NEVER bypass `enabledAt`!
        // Item #720 R3-P1-4: Also check ALL prior `archivedVersions` (not just the latest top-level `existing.sha256`)
        // so re-downloading historical version A after archiving C still preserves A's original `archivedAt`!
        const priorSameShaVersion = (existing?.archivedVersions ?? []).find(
          (v) =>
            v.sha256.trim().toLowerCase() === actualSha256.toLowerCase() &&
            Boolean(v.archivedAt?.trim())
        )
        const preservedOriginalArchivedAt =
          priorSameShaVersion?.archivedAt ??
          (existing?.verified &&
          existing.sha256 &&
          existing.sha256.trim().toLowerCase() === actualSha256.toLowerCase() &&
          existing.archivedAt
            ? existing.archivedAt
            : null)
        const archivedAt = preservedOriginalArchivedAt ?? new Date().toISOString()
        const incomingAttId = asNonEmptyString(incoming.attachmentId)
        const incomingMsgId = asNonEmptyString(incoming.attachmentMessageId)
        const incomingIdx =
          typeof incoming.attachmentIndex === 'number' &&
          Number.isSafeInteger(incoming.attachmentIndex) &&
          incoming.attachmentIndex >= 0
            ? incoming.attachmentIndex
            : null
        const incomingSentAt = asNonEmptyString(incoming.attachmentSentAt)
        const mergedAttachmentIds = [
          ...new Set([
            ...(existing?.attachmentIds ?? []),
            ...(incomingAttId ? [incomingAttId] : []),
            ...(incomingMsgId ? [incomingMsgId] : [])
          ])
        ].slice(-30)
        const existingVersions: TalentPoolArchivedAttachmentVersion[] = Array.isArray(
          existing?.archivedVersions
        )
          ? existing.archivedVersions.map((v) => ({ ...v }))
          : existing?.verified && existing.archivedPath && existing.sha256 && existing.filename
            ? [
                {
                  // Item #720 R3-P1-3: Match legacy version IDs strictly by exact complete token equality
                  // (NEVER substring `.includes()` or ambiguous prefix matching like `att-A` matching `att-AB-resume.pdf`)!
                  attachmentId: (() => {
                    const legacyIds = [
                      ...new Set((existing.attachmentIds ?? []).map((x) => x.trim()).filter(Boolean))
                    ]
                    if (legacyIds.length === 1) return legacyIds[0]!
                    if (legacyIds.length === 0) return null
                    const baseName = path.basename(existing.filename!).trim()
                    const ext = path.extname(baseName)
                    const stem = ext ? baseName.slice(0, -ext.length) : baseName
                    const exactStemMatches = legacyIds.filter(
                      (id) => stem === id || baseName === id
                    )
                    if (exactStemMatches.length === 1) return exactStemMatches[0]!
                    const zhilianNum = /^(\d{10,24})(?:[-_.]|$)/.exec(baseName)?.[1] ?? null
                    if (zhilianNum) {
                      const zMatches = legacyIds.filter((id) => id === zhilianNum)
                      if (zMatches.length === 1) return zMatches[0]!
                    }
                    const job51Match = /(51job-attachment:[a-f0-9]{64})/i.exec(baseName)?.[1] ?? null
                    if (job51Match) {
                      const jMatches = legacyIds.filter(
                        (id) => id.toLowerCase() === job51Match.toLowerCase()
                      )
                      if (jMatches.length === 1) return jMatches[0]!
                    }
                    return null
                  })(),
                  messageId: null,
                  attachmentIndex: null,
                  filename: existing.filename,
                  archivedPath: existing.archivedPath,
                  sha256: existing.sha256,
                  sizeBytes: existing.sizeBytes ?? 0,
                  mimeType: existing.mimeType ?? 'application/octet-stream',
                  sentAt: null,
                  archivedAt: existing.archivedAt ?? archivedAt
                }
              ]
            : []
        const newVersionEntry: TalentPoolArchivedAttachmentVersion = {
          ...(incomingAttId ? { attachmentId: incomingAttId } : { attachmentId: null }),
          ...(incomingMsgId ? { messageId: incomingMsgId } : { messageId: null }),
          ...(incomingIdx !== null ? { attachmentIndex: incomingIdx } : { attachmentIndex: null }),
          filename: safeName,
          archivedPath,
          sha256: actualSha256,
          sizeBytes: bytes.byteLength,
          mimeType,
          ...(incomingSentAt ? { sentAt: incomingSentAt } : { sentAt: null }),
          archivedAt
        }
        const matchIdx = existingVersions.findIndex((v) => {
          if (incomingAttId && v.attachmentId === incomingAttId) return true
          if (incomingMsgId && v.messageId === incomingMsgId) return true
          if (
            !incomingAttId &&
            !incomingMsgId &&
            incomingIdx !== null &&
            v.attachmentIndex === incomingIdx &&
            !v.attachmentId &&
            !v.messageId &&
            v.sha256.toLowerCase() === actualSha256.toLowerCase() &&
            v.archivedPath === archivedPath
          ) {
            return true
          }
          if (
            !incomingAttId &&
            !incomingMsgId &&
            incomingIdx === null &&
            v.attachmentIndex == null &&
            !v.attachmentId &&
            !v.messageId &&
            v.sha256.toLowerCase() === actualSha256.toLowerCase() &&
            v.archivedPath === archivedPath
          ) {
            return true
          }
          return false
        })
        if (matchIdx >= 0) {
          const prevV = existingVersions[matchIdx]!
          existingVersions[matchIdx] = {
            ...prevV,
            ...newVersionEntry,
            attachmentId: incomingAttId ?? prevV.attachmentId ?? null,
            messageId: incomingMsgId ?? prevV.messageId ?? null,
            attachmentIndex: incomingIdx !== null ? incomingIdx : (prevV.attachmentIndex ?? null),
            sentAt: incomingSentAt ?? prevV.sentAt ?? null,
            archivedAt:
              prevV.sha256.toLowerCase() === actualSha256.toLowerCase()
                ? prevV.archivedAt
                : archivedAt
          }
        } else {
          existingVersions.push(newVersionEntry)
        }
        const archivedVersions = existingVersions.slice(-30)
        return {
          kind: 'original_attachment',
          verified: true,
          localPath: rawLocal,
          archivedPath,
          sha256: actualSha256,
          filename: safeName,
          mimeType,
          sizeBytes: bytes.byteLength,
          archivedAt,
          ...(mergedAttachmentIds.length > 0 ? { attachmentIds: mergedAttachmentIds } : {}),
          ...(archivedVersions.length > 0 ? { archivedVersions } : {}),
          reason: null
        }
      } catch (err) {
        if ((err as Error).message === 'ATTACHMENT_PATH_TRAVERSAL_FORBIDDEN') {
          throw err
        }
        // If localPath does not exist on disk, preserve existing verified archive if present;
        // otherwise keep metadata unverified or none.
        if (existing?.verified && existing.archivedPath) {
          return existing
        }
        if (incoming.verified && incoming.sha256 && incoming.filename) {
          return {
            kind: 'original_attachment',
            verified: true,
            localPath: rawLocal,
            archivedPath: null,
            sha256: incoming.sha256,
            filename: sanitizeAttachmentFilename(incoming.filename),
            mimeType: inferMimeTypeFromFilename(incoming.filename),
            sizeBytes: null,
            archivedAt: null,
            reason: null
          }
        }
        return emptyArchivedAttachment(incoming.reason)
      }
    }

    if (existing && existing.kind === 'original_attachment' && existing.verified) {
      return existing
    }
    return emptyArchivedAttachment(incoming?.reason)
  }

  /**
   * Public Strategy 2 verified original attachment archival API:
   * Verifies `localPath` is an existing regular non-empty file, computes real SHA-256 + size + MIME,
   * archives it safely under `.workbench/talent-pool/candidates/<dir>/attachments/`, and creates or
   * updates the `${platform}:${uid}` candidate record while preserving existing resume, evaluations,
   * and canonical `pushState`.
   */
  async archiveVerifiedOriginalAttachment(
    input: ArchiveVerifiedOriginalAttachmentInput
  ): Promise<ArchiveVerifiedOriginalAttachmentResult> {
    return this.runSerialized(async () => {
      const rawLocal = input.localPath.trim()
      if (!rawLocal || !path.isAbsolute(rawLocal) || rawLocal.includes('\0')) {
        const err = new Error('ATTACHMENT_PATH_INVALID: 附件路径必须为有效绝对路径') as Error & {
          code?: string
        }
        err.code = 'ATTACHMENT_PATH_INVALID'
        throw err
      }
      const lstat = await fs.lstat(rawLocal)
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        const err = new Error('ATTACHMENT_FILE_INVALID: 附件路径不是有效普通文件') as Error & {
          code?: string
        }
        err.code = 'ATTACHMENT_FILE_INVALID'
        throw err
      }
      const bytes = await fs.readFile(rawLocal)
      if (bytes.byteLength === 0) {
        const err = new Error('ATTACHMENT_FILE_EMPTY: 附件原件为空文件') as Error & {
          code?: string
        }
        err.code = 'ATTACHMENT_FILE_EMPTY'
        throw err
      }
      const actualSha256 = createHash('sha256').update(bytes).digest('hex')
      const safeFilename = sanitizeAttachmentFilename(
        asNonEmptyString(input.filename) ?? path.basename(rawLocal)
      )

      const platform = input.platform
      const rawUid = input.uid.trim()
      if (!rawUid) {
        const err = new Error('ATTACHMENT_UID_REQUIRED: 归档附件原件必须提供候选人 uid') as Error & {
          code?: string
        }
        err.code = 'ATTACHMENT_UID_REQUIRED'
        throw err
      }

      const index = await this.readIndex()
      const incomingAccountId = asNonEmptyString(input.accountId)
      const incomingAccountLabel = asNonEmptyString(input.accountLabel)
      const matchedKey = this.findMatchingEntryKeyInIndex(index, {
        platform,
        accountId: incomingAccountId ?? undefined,
        uid: rawUid,
        attachmentSha256: actualSha256,
        name: asNonEmptyString(input.name)
      })
      const matchedEntry = matchedKey ? index.entries[matchedKey] : undefined
      const canonicalUid = matchedEntry?.uid ?? rawUid
      const resolvedAccountId = incomingAccountId ?? matchedEntry?.accountId ?? null
      const entryKey = toPoolEntryKey(platform, canonicalUid, resolvedAccountId)
      const existingEntry = index.entries[entryKey] ?? matchedEntry
      const dirName =
        existingEntry?.dirName ??
        toSafeTalentDirName(
          platform === 'liepin' && (!resolvedAccountId || resolvedAccountId === 'default')
            ? canonicalUid
            : entryKey
        )
      const candidateDir = path.join(this.getRootDir(), 'candidates', dirName)
      await ensureDir0700(candidateDir)

      const existingProfile = await this.readProfileByDir(dirName)
      const prevVerifiedSha =
        existingProfile?.attachment?.verified && existingProfile.attachment.sha256
          ? existingProfile.attachment.sha256.trim().toLowerCase()
          : null
      const archivedAttachment = await this.archiveAttachmentIfVerified(
        canonicalUid,
        dirName,
        {
          kind: 'original_attachment',
          verified: true,
          localPath: rawLocal,
          sha256: actualSha256,
          filename: safeFilename,
          ...(asNonEmptyString(input.attachmentId)
            ? { attachmentId: asNonEmptyString(input.attachmentId) }
            : {}),
          ...(asNonEmptyString(input.messageId)
            ? { attachmentMessageId: asNonEmptyString(input.messageId) }
            : {}),
          ...(typeof input.attachmentIndex === 'number' &&
          Number.isSafeInteger(input.attachmentIndex) &&
          input.attachmentIndex >= 0
            ? { attachmentIndex: input.attachmentIndex }
            : {}),
          ...(asNonEmptyString(input.sentAt)
            ? { attachmentSentAt: asNonEmptyString(input.sentAt) }
            : {})
        },
        existingProfile?.attachment
      )
      const prevKnownShas = new Set<string>([
        ...(prevVerifiedSha ? [prevVerifiedSha] : []),
        ...(existingProfile?.attachment?.archivedVersions ?? [])
          .map((v) => v.sha256?.trim().toLowerCase())
          .filter((s): s is string => Boolean(s))
      ])
      const isNewAttachment = !prevKnownShas.has(actualSha256.trim().toLowerCase())
      if (!archivedAttachment.verified) {
        const err = new Error(
          archivedAttachment.reason || 'ATTACHMENT_ARCHIVE_FAILED: 附件原件核验归档失败'
        ) as Error & { code?: string }
        err.code = 'ATTACHMENT_ARCHIVE_FAILED'
        throw err
      }

      const nowIso = new Date().toISOString()
      const capturedAt = asNonEmptyString(input.capturedAt) ?? nowIso
      const incomingName = asNonEmptyString(input.name)
      const incomingJobKey = asNonEmptyString(input.jobKey)
      const incomingJobTitle = asNonEmptyString(input.jobTitle)
      const incomingRoundId = asNonEmptyString(input.roundId)
      const incomingSourcingChannel =
        normalizeSourcingChannel(input.sourcingChannel) ??
        inferSourcingChannelFromIdentifier(incomingRoundId)

      const mergedAliases = mergeAliasLists(
        existingProfile?.aliases,
        rawUid !== canonicalUid ? rawUid : null
      ).filter((a) => a !== canonicalUid)
      const candidateProfile: TalentPoolCandidateProfile = existingProfile
        ? {
            ...existingProfile,
            platform,
            ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
            ...(incomingAccountLabel ?? existingProfile.accountLabel
              ? { accountLabel: incomingAccountLabel ?? existingProfile.accountLabel }
              : {}),
            ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
            name:
              existingProfile.name &&
              existingProfile.name !== canonicalUid &&
              !isResumeTitlePlaceholder(existingProfile.name)
                ? existingProfile.name
                : incomingName ?? existingProfile.name ?? canonicalUid,
            latestJobKey: existingProfile.latestJobKey ?? incomingJobKey ?? null,
            latestJobTitle: existingProfile.latestJobTitle ?? incomingJobTitle,
            latestRoundId: existingProfile.latestRoundId ?? incomingRoundId,
            sourcingChannel: existingProfile.sourcingChannel ?? incomingSourcingChannel ?? null,
            attachment: archivedAttachment,
            updatedAt: existingProfile.updatedAt
          }
        : {
            schemaVersion: 1,
            uid: canonicalUid,
            platform,
            ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
            ...(incomingAccountLabel ? { accountLabel: incomingAccountLabel } : {}),
            candidateRef: null,
            candidateId: null,
            resumeId: null,
            encodeUsercId: canonicalUid.startsWith('user:')
              ? canonicalUid.slice('user:'.length)
              : null,
            name: incomingName ?? canonicalUid,
            city: null,
            education: null,
            experienceYears: null,
            currentTitle: null,
            company: null,
            salary: null,
            latestDecision: null,
            latestScore: null,
            latestJobKey: incomingJobKey ?? null,
            latestJobTitle: incomingJobTitle,
            latestRoundId: incomingRoundId,
            latestSummary: null,
            latestDraftReason: null,
            sourcingChannel: incomingSourcingChannel ?? null,
            latestPushState: null,
            evaluationCount: 0,
            evaluations: [],
            hasOriginalResume: false,
            originalResumeSha256: null,
            originalResumeCharCount: null,
            originalResumeArchivedAt: null,
            attachment: archivedAttachment,
            firstSeenAt: capturedAt,
            lastEvaluatedAt: capturedAt,
            updatedAt: nowIso
          }

      const profileUnchanged = Boolean(
        existingProfile && areProfilesSubstantivelyEqual(existingProfile, candidateProfile)
      )
      const profile: TalentPoolCandidateProfile = profileUnchanged
        ? existingProfile!
        : existingProfile
          ? { ...candidateProfile, updatedAt: nowIso }
          : candidateProfile

      if (!profileUnchanged) {
        await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), profile)
      }
      const nextEntry = buildIndexEntryFromProfile(profile, dirName)
      if (!profileUnchanged || !index.entries[entryKey] || !deepEqualJson(index.entries[entryKey], nextEntry)) {
        index.entries[entryKey] = nextEntry
        await this.writeIndex(index)
      }

      return {
        uid: canonicalUid,
        platform,
        attachment: archivedAttachment,
        isNewAttachment,
        jobKey: profile.latestJobKey ?? null,
        jobTitle: profile.latestJobTitle ?? null,
        greeted: Boolean(profile.greeted),
        greetedAt: profile.greetedAt ?? null,
        hasOriginalResume: profile.hasOriginalResume
      }
    })
  }

  /**
   * Persists canonical `pushState` (e.g., pre-push auto-push failures like `ZHIYU_AUTH_REQUIRED`
   * before a round exists, or status updates) directly into `profile.json` and `index.json`.
   * Never downgrades `succeeded` or exit-code-4 `unknown` states.
   */
  async recordCandidatePushState(params: {
    platform: PlatformId
    uid: string
    accountId?: string | null
    pushState: CandidatePushState
  }): Promise<TalentPoolCandidateProfile | null> {
    return this.runSerialized(async () => {
      const index = await this.readIndex()
      const matchedKey = this.findMatchingEntryKeyInIndex(index, {
        platform: params.platform,
        accountId: asNonEmptyString(params.accountId) ?? undefined,
        uid: params.uid.trim()
      })
      if (!matchedKey) return null
      const entry = index.entries[matchedKey]
      if (!entry) return null
      const existingProfile = await this.readProfileByDir(entry.dirName)
      if (!existingProfile) return null

      const existingState = existingProfile.latestPushState
      // Never overwrite succeeded or exit-code-4 locked unknown with a lower-priority state
      if (
        existingState &&
        (existingState.status === 'succeeded' || existingState.status === 'unknown') &&
        params.pushState.status !== 'succeeded' &&
        params.pushState.status !== 'unknown'
      ) {
        return existingProfile
      }

      const profileHasTrustedLatestJob =
        existingProfile.latestJobTitleSource !== 'unattributed' &&
        existingProfile.latestJobTitleSource !== 'batch_inferred' &&
        Boolean(asNonEmptyString(existingProfile.latestJobTitle))
      const incomingPushState: CandidatePushState = stampPushStateJobAttribution(
        { ...params.pushState },
        {
          jobTitle: profileHasTrustedLatestJob ? existingProfile.latestJobTitle : null,
          jobKey: profileHasTrustedLatestJob ? existingProfile.latestJobKey : null,
          accountId: params.accountId ?? existingProfile.accountId ?? null,
          roundId: existingProfile.latestRoundId ?? null
        }
      )
      const recoveredExistingState = recoverPushStateAttributionFromEvaluations(
        existingState,
        existingProfile.evaluations,
        existingProfile.accountId
      )
      const nextPushState: CandidatePushState =
        recoveredExistingState && recoveredExistingState.status === incomingPushState.status
          ? (mergeProfilePushState(recoveredExistingState, incomingPushState) ?? incomingPushState)
          : incomingPushState
      const nextEvaluations = existingProfile.evaluations.map((ev, idx) =>
        idx === 0
          ? {
              ...ev,
              pushState: mergeProfilePushState(ev.pushState, nextPushState) ?? nextPushState
            }
          : ev
      )
      const candidateProfile: TalentPoolCandidateProfile = {
        ...existingProfile,
        latestPushState: nextPushState,
        evaluations: nextEvaluations,
        updatedAt: existingProfile.updatedAt
      }
      if (areProfilesSubstantivelyEqual(existingProfile, candidateProfile)) {
        return existingProfile
      }
      const nowIso = new Date().toISOString()
      const updatedProfile: TalentPoolCandidateProfile = {
        ...candidateProfile,
        updatedAt: nowIso
      }
      const candidateDir = path.join(this.getRootDir(), 'candidates', entry.dirName)
      await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), updatedProfile)
      index.entries[matchedKey] = buildIndexEntryFromProfile(updatedProfile, entry.dirName)
      await this.writeIndex(index)
      return updatedProfile
    })
  }

  /**
   * Losslessly archives a `recruit_liepin_resume` payload into `original-resume.json`
   * and updates the candidate's `profile.json` and `index.json`. Never truncates any fields.
   */
  async archiveOriginalResumeFromPayload(
    payload: Record<string, unknown>,
    meta: ArchiveOriginalResumeMeta = {}
  ): Promise<ArchivedOriginalResume | null> {
    return this.runSerialized(async () => {
      const index = await this.readIndex()
      const archived = await this.archiveOriginalResumeUnlocked(index, payload, meta)
      if (archived) {
        await this.writeIndex(index)
      }
      return archived
    })
  }

  private async archiveOriginalResumeUnlocked(
    index: TalentPoolIndexFile,
    rawPayload: Record<string, unknown>,
    meta: ArchiveOriginalResumeMeta = {},
    options: { preserveTimestampsDuringHydration?: boolean } = {}
  ): Promise<ArchivedOriginalResume | null> {
    const innerData = asRecord(rawPayload.data) ?? rawPayload
    const detail = asRecord(innerData.detail)
    const resumeDetailVo = asRecord(detail?.resumeDetailVo) ?? asRecord(innerData.resumeDetailVo)
    const intentionVo = asRecord(detail?.intentionVo)
    const resumeBrightRiskVo = asRecord(detail?.resumeBrightRiskVo)
    const completeness = asRecord(innerData.completeness)
    const platform: PlatformId = meta.platform ?? 'liepin'

    const genericExtracted =
      !resumeDetailVo && (platform !== 'liepin' || !completeness)
        ? extractGenericPlatformResume(platform, innerData, completeness)
        : null

    if (!resumeDetailVo && !completeness && !genericExtracted) {
      return null
    }

    const encodeUsercId = asNonEmptyString(resumeDetailVo?.encodeUsercId)
    const candidateId =
      asNonEmptyString(innerData.candidateId) ??
      genericExtracted?.candidateIdHint ??
      genericExtracted?.uidHint ??
      null
    const resumeId =
      asNonEmptyString(innerData.resumeId) ??
      asNonEmptyString(resumeDetailVo?.resId) ??
      genericExtracted?.resumeIdHint ??
      null
    const jobId = asNonEmptyString(innerData.jobId) ?? asNonEmptyString(meta.jobId)
    const resolvedCandObj =
      innerData.resolvedCandidate &&
      typeof innerData.resolvedCandidate === 'object' &&
      !Array.isArray(innerData.resolvedCandidate)
        ? (innerData.resolvedCandidate as Record<string, unknown>)
        : null
    const verifiedBossRef =
      platform === 'boss'
        ? asNonEmptyString(resolvedCandObj?.securityId) ??
          asNonEmptyString(resolvedCandObj?.candidateRef) ??
          null
        : null
    const candidateRef =
      verifiedBossRef ?? asNonEmptyString(meta.candidateRef) ?? genericExtracted?.candidateRefHint ?? null
    const requestId = asNonEmptyString(meta.requestId)

    const structured =
      resumeDetailVo || !genericExtracted
        ? extractStructuredOriginalResume(resumeDetailVo, intentionVo, resumeBrightRiskVo)
        : genericExtracted.structured

    const metaAccountId = asNonEmptyString(meta.accountId)
    const metaAccountLabel = asNonEmptyString(meta.accountLabel)
    const bossStableNumericUid =
      platform === 'boss' &&
      genericExtracted?.bossStableNumericUid &&
      isValidPositiveNumericId(genericExtracted.bossStableNumericUid)
        ? genericExtracted.bossStableNumericUid
        : platform === 'boss' &&
            genericExtracted?.uidHint &&
            isValidPositiveNumericId(genericExtracted.uidHint)
          ? genericExtracted.uidHint
          : null
    const bossEncryptGeekId =
      platform === 'boss' ? genericExtracted?.bossEncryptGeekId ?? null : null
    const rawMetaUid = asNonEmptyString(meta.uid)
    const rawMetaUidIsInvalidOrEphemeralBoss =
      platform === 'boss' &&
      Boolean(
        rawMetaUid &&
          (rawMetaUid === '0' || (!isValidPositiveNumericId(rawMetaUid) && rawMetaUid.length > 64))
      )
    const effectiveMetaUid =
      platform === 'boss' && (rawMetaUidIsInvalidOrEphemeralBoss || (rawMetaUid && !isValidPositiveNumericId(rawMetaUid)))
        ? bossStableNumericUid ?? bossEncryptGeekId ?? (rawMetaUid === '0' ? null : rawMetaUid)
        : rawMetaUid === '0' && platform === 'boss'
          ? bossStableNumericUid ?? bossEncryptGeekId ?? null
          : rawMetaUid

    const rawCompletenessText =
      typeof completeness?.text === 'string' && completeness.text.trim().length > 0
        ? completeness.text
        : null
    const fullText =
      rawCompletenessText ?? genericExtracted?.fullText ?? buildFullTextFromStructured(structured)
    if (!fullText.trim()) return null

    const responseSha256 =
      asNonEmptyString(completeness?.responseSha256) ??
      createHash('sha256')
        .update(JSON.stringify({ platform, resumeDetailVo, completeness, fullText }))
        .digest('hex')
    const archivedAt = asNonEmptyString(meta.archivedAt) ?? new Date().toISOString()
    const derivedUnlockedContact = deriveUnlockedContactFromBaseInfo(structured.baseInfo, archivedAt)
    const incomingPhoneHash = computePhoneHash(
      derivedUnlockedContact?.phone,
      structured.baseInfo.phone
    )
    const incomingEmailHash = computeEmailHash(
      derivedUnlockedContact?.email,
      structured.baseInfo.email
    )
    const incomingAliases = mergeAliasLists(
      genericExtracted?.aliasesHint,
      rawMetaUid && rawMetaUid !== '0' ? rawMetaUid : null,
      candidateRef,
      candidateId,
      resumeId,
      bossStableNumericUid,
      bossEncryptGeekId
    )

    const matchedKey = this.findMatchingEntryKeyInIndex(index, {
      platform,
      accountId: metaAccountId ?? undefined,
      uid:
        effectiveMetaUid ??
        (encodeUsercId ? `user:${encodeUsercId}` : null) ??
        bossStableNumericUid ??
        bossEncryptGeekId ??
        genericExtracted?.uidHint ??
        null,
      candidateRef,
      candidateId,
      resumeId,
      aliases: incomingAliases,
      originalResumeSha256: responseSha256,
      phoneHash: incomingPhoneHash,
      emailHash: incomingEmailHash,
      name: structured.baseInfo.name
    })
    const matchedEntry = matchedKey ? index.entries[matchedKey] : undefined

    const matchedUidIsUsable =
      Boolean(matchedEntry?.uid) &&
      !(
        platform === 'boss' &&
        (matchedEntry!.uid === '0' ||
          (!isValidPositiveNumericId(matchedEntry!.uid) &&
            matchedEntry!.uid.length > 64 &&
            Boolean(bossStableNumericUid || bossEncryptGeekId)))
      )

    const canonicalUid =
      effectiveMetaUid ??
      (encodeUsercId ? `user:${encodeUsercId}` : null) ??
      (platform === 'boss' && (bossStableNumericUid ?? bossEncryptGeekId)
        ? bossStableNumericUid ?? bossEncryptGeekId
        : (matchedUidIsUsable ? matchedEntry?.uid : null) ??
          candidateRef ??
          genericExtracted?.uidHint) ??
      (matchedUidIsUsable ? matchedEntry?.uid : null) ??
      candidateRef ??
      genericExtracted?.uidHint ??
      candidateId ??
      resumeId

    if (!canonicalUid || (platform === 'boss' && canonicalUid === '0')) return null

    const resolvedAccountId = metaAccountId ?? matchedEntry?.accountId ?? null
    const entryKey = toPoolEntryKey(platform, canonicalUid, resolvedAccountId)
    const directEntry = index.entries[entryKey]
    const stubEntry = matchedKey && matchedKey !== entryKey ? matchedEntry : undefined
    const existingEntry = directEntry ?? (matchedEntry?.uid === canonicalUid ? matchedEntry : undefined)
    const dirName =
      existingEntry?.dirName ??
      toSafeTalentDirName(
        platform === 'liepin' && (!resolvedAccountId || resolvedAccountId === 'default')
          ? canonicalUid
          : entryKey
      )
    const candidateDir = path.join(this.getRootDir(), 'candidates', dirName)
    await ensureDir0700(candidateDir)

    const existingProfile = await this.readProfileByDir(dirName)
    const stubProfile =
      stubEntry && stubEntry.dirName !== dirName
        ? await this.readProfileByDir(stubEntry.dirName)
        : null
    const effectiveArchivedAt =
      existingProfile?.hasOriginalResume &&
      existingProfile.originalResumeSha256 === responseSha256 &&
      isValidIsoTimestamp(existingProfile.originalResumeArchivedAt)
        ? (pickEarlierValidIso(existingProfile.originalResumeArchivedAt, archivedAt) ??
          existingProfile.originalResumeArchivedAt)
        : archivedAt

    const completenessSections = extractSectionsFromCompleteness(completeness)
    const sections =
      completenessSections.length > 0
        ? completenessSections
        : buildSectionsFromStructured(structured, { platform })

    const archived: ArchivedOriginalResume = {
      schemaVersion: 1,
      uid: canonicalUid,
      platform,
      candidateRef,
      candidateId,
      resumeId,
      jobId,
      requestId,
      archivedAt: effectiveArchivedAt,
      source:
        asNonEmptyString(innerData.source) ??
        genericExtracted?.sourceLabel ??
        `${platform}-online-resume`,
      responseSha256,
      charCount: fullText.length,
      fullText,
      sections,
      structured,
      resumeDetailVo: resumeDetailVo
        ? (JSON.parse(JSON.stringify(resumeDetailVo)) as Record<string, unknown>)
        : platform !== 'liepin'
          ? (JSON.parse(JSON.stringify(innerData)) as Record<string, unknown>)
          : null,
      intentionVo: intentionVo ? (JSON.parse(JSON.stringify(intentionVo)) as Record<string, unknown>) : null,
      resumeBrightRiskVo: resumeBrightRiskVo
        ? (JSON.parse(JSON.stringify(resumeBrightRiskVo)) as Record<string, unknown>)
        : null,
      completeness: completeness
        ? (JSON.parse(JSON.stringify(completeness)) as Record<string, unknown>)
        : null
    }

    const originalResumePath = path.join(candidateDir, 'original-resume.json')
    let originalResumeAlreadyUnchanged = false
    if (
      existingProfile?.hasOriginalResume &&
      existingProfile.originalResumeSha256 === responseSha256 &&
      existingProfile.originalResumeArchivedAt === effectiveArchivedAt
    ) {
      try {
        await fs.access(originalResumePath)
        originalResumeAlreadyUnchanged = true
      } catch {
        originalResumeAlreadyUnchanged = false
      }
    }
    if (!originalResumeAlreadyUnchanged) {
      await atomicWriteJson0600(originalResumePath, archived)
    }

    const nowIso = new Date().toISOString()
    const effectiveDerivedUnlockedContact = deriveUnlockedContactFromBaseInfo(
      structured.baseInfo,
      effectiveArchivedAt
    )
    const eduSummary = summarizeEducationFromStructured(structured)
    const resolvedSourcingChannel =
      normalizeSourcingChannel(meta.sourcingChannel) ??
      extractSourcingChannelFromResumePayload(innerData) ??
      extractSourcingChannelFromResumePayload(rawPayload) ??
      existingProfile?.sourcingChannel ??
      stubProfile?.sourcingChannel ??
      null
    const inferredContactMeta: CandidateFollowUpHandle = {
      candidateRef: candidateRef ?? null,
      jobId: jobId ?? null,
      ...(platform === 'boss'
        ? {
            boss: {
              numericUid: bossStableNumericUid ?? (/^\d+$/.test(canonicalUid) ? canonicalUid : null),
              securityId:
                candidateRef && !/^\d+$/.test(candidateRef) ? candidateRef : null,
              friendSource: null
            }
          }
        : {}),
      ...(platform === 'zhilian'
        ? {
            zhilian: {
              userId: canonicalUid,
              resumeNumber: candidateRef ?? resumeId ?? null,
              jobNumber: jobId ?? null
            }
          }
        : {})
    }
    const mergedContactMeta = mergeContactMeta(
      mergeContactMeta(stubProfile?.contactMeta, existingProfile?.contactMeta),
      mergeContactMeta(inferredContactMeta, meta.contactMeta)
    )
    const metaJobTitle = asNonEmptyString(meta.jobTitle)
    const mergedUnlockedContact = mergeUnlockedContact(
      mergeUnlockedContact(stubProfile?.unlockedContact, existingProfile?.unlockedContact),
      effectiveDerivedUnlockedContact
    )
    const profileAliases = mergeAliasLists(
      existingProfile?.aliases,
      stubProfile?.aliases,
      incomingAliases,
      stubProfile?.uid && stubProfile.uid !== canonicalUid ? stubProfile.uid : null
    ).filter((a) => a !== canonicalUid)
    const resolvedPhoneHash =
      incomingPhoneHash ??
      computePhoneHash(mergedUnlockedContact?.phone) ??
      existingProfile?.phoneHash ??
      stubProfile?.phoneHash ??
      null
    const resolvedEmailHash =
      incomingEmailHash ??
      computeEmailHash(mergedUnlockedContact?.email) ??
      existingProfile?.emailHash ??
      stubProfile?.emailHash ??
      null
    let profile: TalentPoolCandidateProfile = existingProfile
      ? {
          ...existingProfile,
          platform,
          ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
          ...(metaAccountLabel ?? existingProfile.accountLabel
            ? { accountLabel: metaAccountLabel ?? existingProfile.accountLabel }
            : {}),
          candidateRef: candidateRef ?? existingProfile.candidateRef,
          candidateId: candidateId ?? existingProfile.candidateId,
          resumeId: resumeId ?? existingProfile.resumeId,
          encodeUsercId: encodeUsercId ?? existingProfile.encodeUsercId,
          ...(profileAliases.length > 0 ? { aliases: profileAliases } : {}),
          ...(resolvedPhoneHash ? { phoneHash: resolvedPhoneHash } : {}),
          ...(resolvedEmailHash ? { emailHash: resolvedEmailHash } : {}),
          name:
            existingProfile.name &&
            existingProfile.name !== canonicalUid &&
            !isResumeTitlePlaceholder(existingProfile.name)
              ? existingProfile.name
              : structured.baseInfo.name ?? existingProfile.name ?? canonicalUid,
          city: structured.baseInfo.city ?? existingProfile.city,
          education: eduSummary ?? existingProfile.education,
          experienceYears: structured.baseInfo.workYears ?? existingProfile.experienceYears,
          currentTitle: structured.baseInfo.title ?? existingProfile.currentTitle,
          company: structured.baseInfo.company ?? existingProfile.company,
          salary: structured.baseInfo.salary ?? existingProfile.salary,
          latestJobKey: jobId ?? existingProfile.latestJobKey ?? null,
          latestJobTitle: existingProfile.latestJobTitle ?? metaJobTitle ?? null,
          sourcingChannel: resolvedSourcingChannel,
          ...(mergedContactMeta ? { contactMeta: mergedContactMeta } : {}),
          ...(mergedUnlockedContact ? { unlockedContact: mergedUnlockedContact } : {}),
          hasOriginalResume: true,
          originalResumeSha256: responseSha256,
          originalResumeCharCount: fullText.length,
          originalResumeArchivedAt: effectiveArchivedAt,
          updatedAt: existingProfile.updatedAt
        }
      : {
          schemaVersion: 1,
          uid: canonicalUid,
          platform,
          ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
          ...(metaAccountLabel ? { accountLabel: metaAccountLabel } : {}),
          candidateRef,
          candidateId,
          resumeId,
          encodeUsercId,
          ...(profileAliases.length > 0 ? { aliases: profileAliases } : {}),
          ...(resolvedPhoneHash ? { phoneHash: resolvedPhoneHash } : {}),
          ...(resolvedEmailHash ? { emailHash: resolvedEmailHash } : {}),
          name: structured.baseInfo.name ?? canonicalUid,
          city: structured.baseInfo.city,
          education: eduSummary,
          experienceYears: structured.baseInfo.workYears,
          currentTitle: structured.baseInfo.title,
          company: structured.baseInfo.company,
          salary: structured.baseInfo.salary,
          latestDecision: null,
          latestScore: null,
          latestJobKey: jobId ?? null,
          latestJobTitle: metaJobTitle ?? null,
          latestRoundId: null,
          latestSummary: null,
          latestDraftReason: null,
          sourcingChannel: resolvedSourcingChannel,
          ...(mergedContactMeta ? { contactMeta: mergedContactMeta } : {}),
          ...(mergedUnlockedContact ? { unlockedContact: mergedUnlockedContact } : {}),
          latestPushState: null,
          evaluationCount: 0,
          evaluations: [],
          hasOriginalResume: true,
          originalResumeSha256: responseSha256,
          originalResumeCharCount: fullText.length,
          originalResumeArchivedAt: effectiveArchivedAt,
          attachment: emptyArchivedAttachment(),
          firstSeenAt: effectiveArchivedAt,
          lastEvaluatedAt: effectiveArchivedAt,
          updatedAt: options.preserveTimestampsDuringHydration ? effectiveArchivedAt : nowIso
        }

    const profileUnchanged = Boolean(
      !stubProfile && existingProfile && areProfilesSubstantivelyEqual(existingProfile, profile)
    )
    if (stubProfile) {
      profile = await this.mergeStubProfileIntoCanonicalUnlocked(
        dirName,
        profile,
        stubProfile,
        stubEntry?.dirName
      )
    } else if (existingProfile && !profileUnchanged) {
      profile = {
        ...profile,
        updatedAt: options.preserveTimestampsDuringHydration
          ? (pickLaterValidIso(existingProfile.updatedAt, effectiveArchivedAt) ??
            existingProfile.updatedAt)
          : nowIso
      }
    }

    if (!profileUnchanged) {
      await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), profile)
    }
    const nextEntry = buildIndexEntryFromProfile(profile, dirName)
    if (!profileUnchanged || !index.entries[entryKey] || !deepEqualJson(index.entries[entryKey], nextEntry)) {
      index.entries[entryKey] = nextEntry
    }
    if (matchedKey && matchedKey !== entryKey && stubEntry && !isCanonicalUserUid(stubEntry.uid)) {
      delete index.entries[matchedKey]
    }
    return archived
  }

  private async mergeStubProfileIntoCanonicalUnlocked(
    canonicalDirName: string,
    canonical: TalentPoolCandidateProfile,
    stub: TalentPoolCandidateProfile,
    stubDirName?: string | null
  ): Promise<TalentPoolCandidateProfile> {
    const evalByRound = new Map<string, TalentPoolEvaluationRecord>()
    for (const ev of [...stub.evaluations, ...canonical.evaluations]) {
      const prev = evalByRound.get(ev.roundId)
      if (!prev) {
        evalByRound.set(ev.roundId, ev)
        continue
      }
      const prevTs = Date.parse(prev.evaluatedAt) || 0
      const curTs = Date.parse(ev.evaluatedAt) || 0
      if (curTs > prevTs || (curTs === prevTs && ev.evidence.length > prev.evidence.length)) {
        evalByRound.set(ev.roundId, ev)
      }
    }
    const mergedEvaluations = [...evalByRound.values()].sort(
      (a, b) => (Date.parse(b.evaluatedAt) || 0) - (Date.parse(a.evaluatedAt) || 0)
    )
    const latestEval = mergedEvaluations[0] ?? null

    // Copy original-resume.json from stub if canonical doesn't have one yet
    let mergedHasOriginalResume = Boolean(canonical.hasOriginalResume)
    let mergedOriginalResumeSha256 = canonical.originalResumeSha256 ?? null
    let mergedOriginalResumeCharCount = canonical.originalResumeCharCount ?? null
    let mergedOriginalResumeArchivedAt = canonical.originalResumeArchivedAt ?? null
    if (!mergedHasOriginalResume && stub.hasOriginalResume) {
      if (stubDirName && stubDirName !== canonicalDirName) {
        const stubOrigPath = path.join(
          this.getRootDir(),
          'candidates',
          stubDirName,
          'original-resume.json'
        )
        const targetDir = path.join(this.getRootDir(), 'candidates', canonicalDirName)
        const targetOrigPath = path.join(targetDir, 'original-resume.json')
        try {
          const origRaw = await fs.readFile(stubOrigPath, 'utf8')
          const origObj = JSON.parse(origRaw) as Record<string, unknown>
          origObj.uid = canonical.uid
          await ensureDir0700(targetDir)
          await atomicWriteJson0600(targetOrigPath, origObj)
          mergedHasOriginalResume = true
          mergedOriginalResumeSha256 = stub.originalResumeSha256 ?? mergedOriginalResumeSha256
          mergedOriginalResumeCharCount =
            stub.originalResumeCharCount ?? mergedOriginalResumeCharCount
          mergedOriginalResumeArchivedAt =
            stub.originalResumeArchivedAt ?? mergedOriginalResumeArchivedAt
        } catch {
          // Keep existing canonical state if stub original-resume.json is unreadable
        }
      } else {
        mergedHasOriginalResume = true
        mergedOriginalResumeSha256 = stub.originalResumeSha256 ?? mergedOriginalResumeSha256
        mergedOriginalResumeCharCount =
          stub.originalResumeCharCount ?? mergedOriginalResumeCharCount
        mergedOriginalResumeArchivedAt =
          stub.originalResumeArchivedAt ?? mergedOriginalResumeArchivedAt
      }
    }

    let mergedAttachment = canonical.attachment
    if (
      (!mergedAttachment || !mergedAttachment.verified) &&
      stub.attachment?.kind === 'original_attachment' &&
      stub.attachment.verified
    ) {
      const candidateAttachmentsDir = path.join(
        this.getRootDir(),
        'candidates',
        canonicalDirName,
        'attachments'
      )
      let archivedPath = stub.attachment.archivedPath
      if (archivedPath && !isPathInsideDirectory(archivedPath, candidateAttachmentsDir)) {
        try {
          await ensureDir0700(candidateAttachmentsDir)
          const safeName = path.basename(archivedPath)
          const targetPath = path.join(candidateAttachmentsDir, safeName)
          const buf = await fs.readFile(archivedPath)
          await fs.writeFile(targetPath, buf, { mode: 0o600 })
          archivedPath = targetPath
        } catch {
          // Keep original archivedPath if copy fails
        }
      }
      mergedAttachment = {
        ...stub.attachment,
        archivedPath
      }
    }

    let mergedOnlineResumeExport = canonical.onlineResumeExport?.verified
      ? canonical.onlineResumeExport
      : stub.onlineResumeExport?.verified
        ? stub.onlineResumeExport
        : undefined
    if (
      !canonical.onlineResumeExport?.verified &&
      stub.onlineResumeExport?.verified &&
      stub.onlineResumeExport.archivedPath
    ) {
      const canonicalExportDir = path.join(
        this.getRootDir(),
        'candidates',
        canonicalDirName,
        'online-export'
      )
      let nextExportPath = stub.onlineResumeExport.archivedPath
      if (!isPathInsideDirectory(nextExportPath, canonicalExportDir)) {
        try {
          await ensureDir0700(canonicalExportDir)
          const safeName = path.basename(nextExportPath)
          const targetPath = path.join(canonicalExportDir, safeName)
          const buf = await fs.readFile(nextExportPath)
          await fs.writeFile(targetPath, buf, { mode: 0o600 })
          nextExportPath = targetPath
        } catch {
          // Keep original archivedPath if copy fails
        }
      }
      mergedOnlineResumeExport = {
        ...stub.onlineResumeExport,
        archivedPath: nextExportPath
      }
    }

    const pickPushState = (
      a: CandidatePushState | null | undefined,
      b: CandidatePushState | null | undefined
    ): CandidatePushState | null => {
      if (!a) return b ? { ...b } : null
      if (!b) return { ...a }
      const rank = (s: CandidatePushState['status']): number => {
        if (s === 'unknown') return 5
        if (s === 'succeeded') return 4
        if (s === 'pushing') return 3
        if (s === 'failed') return 2
        return 1
      }
      const rankA = rank(a.status)
      const rankB = rank(b.status)
      if (rankB > rankA) return { ...b }
      if (rankA > rankB) return { ...a }
      return mergeSameRankPushStates(a, b)
    }

    const pickSourcingChannel = (
      a: SourcingChannel | null | undefined,
      b: SourcingChannel | null | undefined
    ): SourcingChannel | null => {
      if (a && a !== 'im') return a
      if (b && b !== 'im') return b
      return a ?? b ?? null
    }

    const inferredAliasRef =
      !isCanonicalUserUid(stub.uid) && stub.uid !== canonical.uid ? stub.uid : null
    const firstSeenMs = Math.min(
      Date.parse(canonical.firstSeenAt) || Number.MAX_SAFE_INTEGER,
      Date.parse(stub.firstSeenAt) || Number.MAX_SAFE_INTEGER
    )
    const lastEvalMs = Math.max(
      Date.parse(canonical.lastEvaluatedAt) || 0,
      Date.parse(stub.lastEvaluatedAt) || 0,
      latestEval ? Date.parse(latestEval.evaluatedAt) || 0 : 0
    )

    const mergedUnlockedContact =
      canonical.unlockedContact || stub.unlockedContact
        ? mergeUnlockedContact(stub.unlockedContact, canonical.unlockedContact)
        : undefined
    const mergedAliases = mergeAliasLists(
      canonical.aliases,
      stub.aliases,
      canonical.candidateRef,
      canonical.candidateId,
      canonical.resumeId,
      stub.uid !== canonical.uid ? stub.uid : null,
      stub.candidateRef,
      stub.candidateId,
      stub.resumeId
    ).filter((a) => a !== canonical.uid)
    const mergedPhoneHash =
      canonical.phoneHash ??
      stub.phoneHash ??
      computePhoneHash(mergedUnlockedContact?.phone) ??
      null
    const mergedEmailHash =
      canonical.emailHash ??
      stub.emailHash ??
      computeEmailHash(mergedUnlockedContact?.email) ??
      null
    const canonicalNewer = (Date.parse(canonical.updatedAt) || 0) >= (Date.parse(stub.updatedAt) || 0)
    const mergedConfirmations = canonicalNewer
      ? mergeCommunicationConfirmations(
          stub.communicationConfirmations,
          canonical.communicationConfirmations,
          { defaultPlatform: canonical.platform }
        )
      : mergeCommunicationConfirmations(
          canonical.communicationConfirmations,
          stub.communicationConfirmations,
          { defaultPlatform: canonical.platform }
        )
    const mergedHandoffProfile = canonicalNewer
      ? mergeCandidateHandoffProfile(stub.handoffProfile, canonical.handoffProfile)
      : mergeCandidateHandoffProfile(canonical.handoffProfile, stub.handoffProfile)

    return {
      ...canonical,
      candidateRef: canonical.candidateRef ?? stub.candidateRef ?? inferredAliasRef,
      candidateId: canonical.candidateId ?? stub.candidateId,
      resumeId: canonical.resumeId ?? stub.resumeId,
      ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
      ...(mergedPhoneHash ? { phoneHash: mergedPhoneHash } : {}),
      ...(mergedEmailHash ? { emailHash: mergedEmailHash } : {}),
      name:
        canonical.name &&
        canonical.name !== canonical.uid &&
        !isResumeTitlePlaceholder(canonical.name)
          ? canonical.name
          : stub.name || canonical.name,
      city: canonical.city ?? stub.city,
      education: canonical.education ?? stub.education,
      experienceYears: canonical.experienceYears ?? stub.experienceYears,
      currentTitle: canonical.currentTitle ?? stub.currentTitle,
      company: canonical.company ?? stub.company,
      salary: canonical.salary ?? stub.salary,
      latestDecision: latestEval?.decision ?? canonical.latestDecision ?? stub.latestDecision,
      latestScore: latestEval?.score ?? canonical.latestScore ?? stub.latestScore,
      latestJobKey: latestEval
        ? latestEval.jobTitleSource === 'unattributed' || latestEval.jobTitleSource === 'batch_inferred'
          ? null
          : (latestEval.jobKey ?? null)
        : (canonical.latestJobKey ?? stub.latestJobKey ?? null),
      latestJobTitle: latestEval
        ? latestEval.jobTitleSource === 'unattributed' || latestEval.jobTitleSource === 'batch_inferred'
          ? null
          : (latestEval.jobTitle ?? null)
        : (canonical.latestJobTitle ?? stub.latestJobTitle),
      ...(latestEval?.jobTitleSource !== undefined
        ? { latestJobTitleSource: latestEval.jobTitleSource }
        : canonical.latestJobTitleSource !== undefined
          ? { latestJobTitleSource: canonical.latestJobTitleSource }
          : stub.latestJobTitleSource !== undefined
            ? { latestJobTitleSource: stub.latestJobTitleSource }
            : {}),
      latestRoundId: latestEval?.roundId ?? canonical.latestRoundId ?? stub.latestRoundId,
      latestSummary: latestEval?.summary ?? canonical.latestSummary ?? stub.latestSummary,
      latestDraftReason:
        latestEval?.draftReason ?? canonical.latestDraftReason ?? stub.latestDraftReason,
      latestAiDecision:
        latestEval?.aiDecision ?? canonical.latestAiDecision ?? stub.latestAiDecision ?? null,
      latestHumanVerdict:
        latestEval?.humanVerdict ?? canonical.latestHumanVerdict ?? stub.latestHumanVerdict ?? null,
      latestCalibrationNote:
        latestEval
          ? (latestEval.calibrationNote ?? null)
          : canonical.latestCalibrationNote !== undefined
            ? canonical.latestCalibrationNote
            : (stub.latestCalibrationNote ?? null),
      latestCalibrationNoteSource:
        latestEval
          ? (latestEval.calibrationNote !== undefined ? (latestEval.calibrationNoteSource ?? null) : null)
          : canonical.latestCalibrationNote !== undefined
            ? (canonical.latestCalibrationNoteSource ?? null)
            : (stub.latestCalibrationNoteSource ?? null),
      ...(mergedConfirmations.length > 0
        ? { communicationConfirmations: mergedConfirmations }
        : {}),
      ...(mergedHandoffProfile ? { handoffProfile: mergedHandoffProfile } : {}),
      sourcingChannel: pickSourcingChannel(canonical.sourcingChannel, stub.sourcingChannel),
      ...(canonical.greeted || stub.greeted ? { greeted: true } : {}),
      ...(canonical.greetedAt || stub.greetedAt
        ? { greetedAt: canonical.greetedAt ?? stub.greetedAt ?? null }
        : {}),
      ...(canonical.greetedAccountId || stub.greetedAccountId
        ? { greetedAccountId: canonical.greetedAccountId ?? stub.greetedAccountId ?? null }
        : {}),
      ...(canonical.greetedAccountLabel || stub.greetedAccountLabel
        ? { greetedAccountLabel: canonical.greetedAccountLabel ?? stub.greetedAccountLabel ?? null }
        : {}),
      ...(canonical.contactMeta || stub.contactMeta
        ? { contactMeta: mergeContactMeta(stub.contactMeta, canonical.contactMeta) }
        : {}),
      ...(mergedUnlockedContact ? { unlockedContact: mergedUnlockedContact } : {}),
      ...(mergedOnlineResumeExport ? { onlineResumeExport: mergedOnlineResumeExport } : {}),
      latestPushState: pickPushState(
        pickPushState(canonical.latestPushState, stub.latestPushState),
        latestEval?.pushState
      ),
      evaluationCount: mergedEvaluations.length,
      evaluations: mergedEvaluations,
      hasOriginalResume: mergedHasOriginalResume,
      originalResumeSha256: mergedOriginalResumeSha256,
      originalResumeCharCount: mergedOriginalResumeCharCount,
      originalResumeArchivedAt: mergedOriginalResumeArchivedAt,
      attachment: mergedAttachment,
      firstSeenAt:
        firstSeenMs < Number.MAX_SAFE_INTEGER
          ? new Date(firstSeenMs).toISOString()
          : canonical.firstSeenAt,
      lastEvaluatedAt: lastEvalMs > 0 ? new Date(lastEvalMs).toISOString() : canonical.lastEvaluatedAt,
      updatedAt:
        pickLaterValidIso(canonical.updatedAt, stub.updatedAt) ?? canonical.updatedAt
    }
  }

  private async createDedupPreMigrationBackupUnlocked(): Promise<string | null> {
    const workbenchDir = this.configStore.getWorkbenchDir()
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backupDir = path.join(workbenchDir, 'backups', `dedup-pre-migration-${stamp}`)
    const filesToCopy: Array<{ src: string; destName: string }> = [
      { src: this.getIndexFilePath(), destName: 'talent-pool-index.json' },
      { src: path.join(workbenchDir, 'batches', 'index.json'), destName: 'batches-index.json' }
    ]
    let copiedAny = false
    for (const item of filesToCopy) {
      try {
        const content = await fs.readFile(item.src)
        if (!copiedAny) {
          await ensureDir0700(backupDir)
          copiedAny = true
        }
        await fs.writeFile(path.join(backupDir, item.destName), content, { mode: 0o600 })
      } catch {
        // Source file may not exist yet in fresh workspaces
      }
    }
    return copiedAny ? backupDir : null
  }

  private async rewriteMergedUidsInBatchesIndexUnlocked(
    uidRedirectMap: ReadonlyMap<string, string>
  ): Promise<void> {
    if (uidRedirectMap.size === 0) return
    const batchesIndexPath = path.join(this.configStore.getWorkbenchDir(), 'batches', 'index.json')
    const raw = await readJsonFileIfExists<{
      schemaVersion: 1
      updatedAt: string
      batches: Array<{
        platform: PlatformId
        members: Array<{ uid: string; [key: string]: unknown }>
        [key: string]: unknown
      }>
    }>(batchesIndexPath)
    if (!raw || !Array.isArray(raw.batches)) return
    let changed = false
    for (const batch of raw.batches) {
      if (!Array.isArray(batch.members)) continue
      for (const member of batch.members) {
        const redirectKey = `${batch.platform}:${member.uid}`
        const targetUid = uidRedirectMap.get(redirectKey)
        if (targetUid && targetUid !== member.uid) {
          member.uid = targetUid
          changed = true
        }
      }
    }
    if (changed) {
      raw.updatedAt = new Date().toISOString()
      await atomicWriteJson0600(batchesIndexPath, raw)
    }
  }

  /**
   * Idempotently backfills missing aliases/contact hashes from local `original-resume.json` / `profile.json`,
   * repairs legacy BOSS `uid="0"` & ephemeral 748-char `securityId` UIDs, and merges any same-platform
   * split duplicates (by alias tokens, `attachment.sha256`, `originalResumeSha256`, `phoneHash`, or `emailHash`)
   * with a non-destructive pre-migration backup under `.workbench/backups/dedup-pre-migration-<ts>/`.
   */
  private async consolidateAliasEntriesUnlocked(index: TalentPoolIndexFile): Promise<boolean> {
    let backupCreated = false
    const ensureBackupBeforeMutation = async () => {
      if (backupCreated) return
      backupCreated = true
      await this.createDedupPreMigrationBackupUnlocked().catch(() => undefined)
    }

    let consolidated = false
    const uidRedirectMap = new Map<string, string>()

    // Phase A: Zero-network backfill of aliases, contact hashes, and legacy BOSS UID promotion
    const snapshotKeys = Object.keys(index.entries)
    for (const key of snapshotKeys) {
      const entry = index.entries[key]
      if (!entry) continue
      const needsBossPromotion =
        entry.platform === 'boss' &&
        (entry.uid === '0' || (!isValidPositiveNumericId(entry.uid) && entry.uid.length > 64))
      const needsZhilianBackfill =
        entry.platform === 'zhilian' &&
        entry.hasOriginalResume &&
        (!entry.candidateId || !entry.resumeId)
      const contactHashSig = `${entry.originalResumeSha256 ?? ''}|${entry.originalResumeArchivedAt ?? ''}|${entry.hasUnlockedPhone ? 1 : 0}|${entry.hasUnlockedEmail ? 1 : 0}|${entry.updatedAt ?? ''}`
      const needsContactHashBackfill =
        entry.hasOriginalResume &&
        !entry.phoneHash &&
        !entry.emailHash &&
        this.contactHashCheckedSignatures.get(key) !== contactHashSig
      const needsUnlockedHashBackfill =
        (entry.hasUnlockedPhone && !entry.phoneHash) ||
        (entry.hasUnlockedEmail && !entry.emailHash)

      if (
        !needsBossPromotion &&
        !needsZhilianBackfill &&
        !needsContactHashBackfill &&
        !needsUnlockedHashBackfill
      ) {
        continue
      }

      const profile = await this.readProfileByDir(entry.dirName)
      if (!profile) continue
      const orig = entry.hasOriginalResume
        ? await this.readOriginalResumeByDir(entry.dirName)
        : null
      const idBackfill = extractPlatformIdentityAliasesFromResumeDetail(
        entry.platform,
        orig?.resumeDetailVo
      )
      const nextPhoneHash =
        profile.phoneHash ??
        computePhoneHash(profile.unlockedContact?.phone, orig?.structured?.baseInfo?.phone) ??
        null
      const nextEmailHash =
        profile.emailHash ??
        computeEmailHash(profile.unlockedContact?.email, orig?.structured?.baseInfo?.email) ??
        null

      let promotedUid = profile.uid
      if (needsBossPromotion) {
        const bossCandidateUid =
          idBackfill.stableNumericUid ??
          idBackfill.encryptGeekId ??
          (profile.candidateId && profile.candidateId !== '0' && profile.candidateId.length <= 64
            ? profile.candidateId
            : null)
        if (bossCandidateUid && bossCandidateUid !== profile.uid) {
          promotedUid = bossCandidateUid
        }
      }

      const nextCandidateId = profile.candidateId ?? idBackfill.candidateId ?? null
      const nextResumeId = profile.resumeId ?? idBackfill.resumeId ?? null
      const nextAliases = mergeAliasLists(
        profile.aliases,
        idBackfill.aliases,
        profile.uid !== promotedUid && profile.uid !== '0' ? profile.uid : null,
        profile.candidateRef,
        nextCandidateId,
        nextResumeId
      ).filter((a) => a !== promotedUid)

      const aliasListChanged =
        nextAliases.length !== (profile.aliases?.length ?? 0) ||
        nextAliases.some((a, i) => profile.aliases?.[i] !== a)
      const profileChanged =
        promotedUid !== profile.uid ||
        nextCandidateId !== profile.candidateId ||
        nextResumeId !== profile.resumeId ||
        nextPhoneHash !== (profile.phoneHash ?? null) ||
        nextEmailHash !== (profile.emailHash ?? null) ||
        aliasListChanged

      if (!profileChanged) {
        if (entry.hasOriginalResume && !nextPhoneHash && !nextEmailHash) {
          if (
            this.contactHashCheckedSignatures.size >= 20_000 &&
            !this.contactHashCheckedSignatures.has(key)
          ) {
            this.contactHashCheckedSignatures.clear()
          }
          this.contactHashCheckedSignatures.set(key, contactHashSig)
        }
        continue
      }

      await ensureBackupBeforeMutation()

      const updatedProfile: TalentPoolCandidateProfile = {
        ...profile,
        uid: promotedUid,
        candidateId: nextCandidateId,
        resumeId: nextResumeId,
        ...(nextAliases.length > 0 ? { aliases: nextAliases } : {}),
        ...(nextPhoneHash ? { phoneHash: nextPhoneHash } : {}),
        ...(nextEmailHash ? { emailHash: nextEmailHash } : {}),
        updatedAt: profile.updatedAt
      }

      if (promotedUid !== profile.uid) {
        const oldUid = profile.uid
        const targetKey = toPoolEntryKey(entry.platform, promotedUid, entry.accountId)
        const existingTargetEntry = index.entries[targetKey]
        if (existingTargetEntry && targetKey !== key) {
          const targetProfile = await this.readProfileByDir(existingTargetEntry.dirName)
          if (targetProfile) {
            const merged = await this.mergeStubProfileIntoCanonicalUnlocked(
              existingTargetEntry.dirName,
              targetProfile,
              updatedProfile,
              entry.dirName
            )
            const targetDir = path.join(
              this.getRootDir(),
              'candidates',
              existingTargetEntry.dirName
            )
            await ensureDir0700(targetDir)
            await atomicWriteJson0600(path.join(targetDir, 'profile.json'), merged)
            index.entries[targetKey] = buildIndexEntryFromProfile(
              merged,
              existingTargetEntry.dirName
            )
          }
          delete index.entries[key]
        } else {
          const candidateDir = path.join(this.getRootDir(), 'candidates', entry.dirName)
          await ensureDir0700(candidateDir)
          await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), updatedProfile)
          if (orig) {
            await atomicWriteJson0600(path.join(candidateDir, 'original-resume.json'), {
              ...orig,
              uid: promotedUid
            })
          }
          delete index.entries[key]
          index.entries[targetKey] = buildIndexEntryFromProfile(updatedProfile, entry.dirName)
        }
        uidRedirectMap.set(`${entry.platform}:${oldUid}`, promotedUid)
      } else {
        const candidateDir = path.join(this.getRootDir(), 'candidates', entry.dirName)
        await ensureDir0700(candidateDir)
        await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), updatedProfile)
        index.entries[key] = buildIndexEntryFromProfile(updatedProfile, entry.dirName)
      }
      consolidated = true
    }

    // Phase B: Same-platform + account-scoped union-find clustering across aliases & cryptographic content hashes
    const entries = Object.entries(index.entries)
    if (entries.length < 2) {
      if (uidRedirectMap.size > 0) {
        await this.rewriteMergedUidsInBatchesIndexUnlocked(uidRedirectMap)
      }
      return consolidated
    }

    const parent = new Map<string, string>()
    const findRoot = (k: string): string => {
      let cur = k
      while (parent.get(cur) !== cur) {
        cur = parent.get(cur)!
      }
      let walker = k
      while (parent.get(walker) !== cur) {
        const next = parent.get(walker)!
        parent.set(walker, cur)
        walker = next
      }
      return cur
    }
    const unionKeys = (a: string, b: string) => {
      const ra = findRoot(a)
      const rb = findRoot(b)
      if (ra !== rb) parent.set(rb, ra)
    }

    for (const [k] of entries) parent.set(k, k)

    const tokenOwners = new Map<string, string>()
    const bindToken = (scope: string, token: string | null | undefined, entryKey: string) => {
      const trimmed = token?.trim()
      if (!trimmed || trimmed === '0') return
      const fullToken = `${scope}::${trimmed}`
      const owner = tokenOwners.get(fullToken)
      if (!owner) {
        tokenOwners.set(fullToken, entryKey)
        return
      }
      if (owner === entryKey) return
      const ownerEntry = index.entries[owner]
      const curEntry = index.entries[entryKey]
      if (!ownerEntry || !curEntry) return
      // Never cross-link two distinct canonical Liepin `user:*` identities by alias token alone
      if (
        isCanonicalUserUid(ownerEntry.uid) &&
        isCanonicalUserUid(curEntry.uid) &&
        ownerEntry.uid !== curEntry.uid
      ) {
        return
      }
      unionKeys(owner, entryKey)
    }

    const contentOwners = new Map<string, string>()
    const bindContentHash = (
      scope: string,
      kind: 'att' | 'orig' | 'phone' | 'email',
      hash: string | null | undefined,
      entryKey: string
    ) => {
      const clean = hash?.trim().toLowerCase()
      if (!clean || !/^[a-f0-9]{64}$/i.test(clean)) return
      const fullKey = `${scope}::${kind}::${clean}`
      const owner = contentOwners.get(fullKey)
      if (!owner) {
        contentOwners.set(fullKey, entryKey)
        return
      }
      if (owner !== entryKey) {
        const ownerEntry = index.entries[owner]
        const curEntry = index.entries[entryKey]
        if (
          (kind === 'att' || kind === 'orig') &&
          ownerEntry &&
          curEntry &&
          (namesExplicitlyConflict(ownerEntry.name, curEntry.name) ||
            sameNamespaceExplicitUidsConflict(ownerEntry.platform, ownerEntry.uid, curEntry.uid))
        ) {
          return
        }
        unionKeys(owner, entryKey)
      }
    }

    for (const [key, entry] of entries) {
      const acc = entry.accountId?.trim() || 'default'
      const scope = `${entry.platform}::${acc}`
      bindToken(scope, entry.uid, key)
      bindToken(scope, entry.candidateRef, key)
      bindToken(scope, entry.candidateId, key)
      bindToken(scope, entry.resumeId, key)
      for (const alias of entry.aliases ?? []) {
        bindToken(scope, alias, key)
      }
      if (entry.attachmentVerified && entry.attachmentSha256) {
        bindContentHash(scope, 'att', entry.attachmentSha256, key)
      }
      if (entry.originalResumeSha256) {
        bindContentHash(scope, 'orig', entry.originalResumeSha256, key)
      }
      if (entry.phoneHash) {
        bindContentHash(scope, 'phone', entry.phoneHash, key)
      }
      if (entry.emailHash) {
        bindContentHash(scope, 'email', entry.emailHash, key)
      }
    }

    const clusters = new Map<string, string[]>()
    for (const [key] of entries) {
      const root = findRoot(key)
      const list = clusters.get(root)
      if (list) list.push(key)
      else clusters.set(root, [key])
    }

    const pushStatusPriority = (status: string | null | undefined): number => {
      if (status === 'unknown') return 5
      if (status === 'succeeded') return 4
      if (status === 'pushing') return 3
      if (status === 'failed') return 2
      return 1
    }
    const uidStabilityScore = (entry: TalentPoolIndexEntry): number => {
      if (entry.uid === '0') return 0
      if (entry.platform === 'boss') {
        if (isValidPositiveNumericId(entry.uid)) return 3
        if (entry.uid.length <= 64) return 2
        return 1
      }
      if (isCanonicalUserUid(entry.uid)) return 4
      if (entry.platform === 'zhilian') {
        if (entry.uid.length === 32) return 3
        if (isValidPositiveNumericId(entry.uid)) return 2
        return 1
      }
      return 2
    }

    for (const clusterKeys of clusters.values()) {
      if (clusterKeys.length < 2) continue
      const sortedCluster = [...clusterKeys].sort((ka, kb) => {
        const a = index.entries[ka]!
        const b = index.entries[kb]!
        const stabDiff = uidStabilityScore(b) - uidStabilityScore(a)
        if (stabDiff !== 0) return stabDiff
        const pushDiff =
          pushStatusPriority(b.latestPushState?.status ?? b.latestPushStatus) -
          pushStatusPriority(a.latestPushState?.status ?? a.latestPushStatus)
        if (pushDiff !== 0) return pushDiff
        const origDiff = Number(b.hasOriginalResume) - Number(a.hasOriginalResume)
        if (origDiff !== 0) return origDiff
        const attDiff = Number(b.attachmentVerified) - Number(a.attachmentVerified)
        if (attDiff !== 0) return attDiff
        return b.evaluationCount - a.evaluationCount
      })

      const canonicalKey = sortedCluster[0]!
      const canonicalEntry = index.entries[canonicalKey]
      if (!canonicalEntry) continue
      let canonicalProfile = await this.readProfileByDir(canonicalEntry.dirName)
      if (!canonicalProfile) continue

      await ensureBackupBeforeMutation()

      for (const stubKey of sortedCluster.slice(1)) {
        const stubEntry = index.entries[stubKey]
        if (!stubEntry || stubKey === canonicalKey) continue
        const stubProfile =
          stubEntry.dirName !== canonicalEntry.dirName
            ? await this.readProfileByDir(stubEntry.dirName)
            : null
        if (stubProfile) {
          canonicalProfile = await this.mergeStubProfileIntoCanonicalUnlocked(
            canonicalEntry.dirName,
            canonicalProfile,
            stubProfile,
            stubEntry.dirName
          )
        }
        uidRedirectMap.set(`${stubEntry.platform}:${stubEntry.uid}`, canonicalEntry.uid)
        delete index.entries[stubKey]
        consolidated = true
      }

      const canonicalDir = path.join(this.getRootDir(), 'candidates', canonicalEntry.dirName)
      await ensureDir0700(canonicalDir)
      await atomicWriteJson0600(path.join(canonicalDir, 'profile.json'), canonicalProfile)
      index.entries[canonicalKey] = buildIndexEntryFromProfile(
        canonicalProfile,
        canonicalEntry.dirName
      )
    }

    if (uidRedirectMap.size > 0) {
      await this.rewriteMergedUidsInBatchesIndexUnlocked(uidRedirectMap)
    }

    return consolidated
  }

  /**
   * Records ALL candidates from a saved review round (regardless of recommend/review/reject)
   * into the permanent cross-round talent pool, preserving historical evaluations,
   * archiving verified original attachments, and linking lossless original resumes.
   */
  async recordRoundEvaluations(round: ReviewRoundFile): Promise<ReviewCandidate[]> {
    return this.runSerialized(async () => {
      const index = await this.readIndex()
      const enriched = await this.recordRoundEvaluationsUnlocked(index, round)
      await this.writeIndex(index)
      return enriched
    })
  }

  private async recordRoundEvaluationsUnlocked(
    index: TalentPoolIndexFile,
    round: ReviewRoundFile,
    options: { preserveTimestampsDuringHydration?: boolean } = {}
  ): Promise<ReviewCandidate[]> {
    const nowIso = new Date().toISOString()
    const evaluatedAt = round.updatedAt || nowIso
    const enrichedCandidates: ReviewCandidate[] = []

    const roundHasExplicitCandidateJobAttribution = round.candidates.some(
      (c) =>
        Object.prototype.hasOwnProperty.call(c, 'jobTitle') ||
        Object.prototype.hasOwnProperty.call(c, 'jobKey') ||
        Object.prototype.hasOwnProperty.call(c, 'jobTitleSource')
    )

    for (const candidate of round.candidates) {
      const candidatePlatform: PlatformId = candidate.platform ?? round.platform
      const incomingRoundAccountId = asNonEmptyString(candidate.accountId) ?? undefined
      const matchedKey = this.findMatchingEntryKeyInIndex(index, {
        platform: candidatePlatform,
        accountId: incomingRoundAccountId,
        uid: candidate.uid,
        name: candidate.name
      })
      const existingEntry = matchedKey ? index.entries[matchedKey] : undefined
      const preferExistingUid = Boolean(
        existingEntry?.uid &&
          (isCanonicalUserUid(existingEntry.uid) || existingEntry.hasOriginalResume)
      )
      const uid =
        (preferExistingUid ? existingEntry?.uid : null) ||
        candidate.uid ||
        existingEntry?.uid ||
        ''
      const candidateAccountId = asNonEmptyString(candidate.accountId) ?? existingEntry?.accountId ?? null
      const candidateAccountLabel =
        asNonEmptyString(candidate.accountLabel) ?? existingEntry?.accountLabel ?? null
      const entryKey = toPoolEntryKey(candidatePlatform, uid, candidateAccountId)
      const inferredAliasRef =
        candidate.uid && candidate.uid !== uid && !isCanonicalUserUid(candidate.uid)
          ? candidate.uid
          : null
      const dirName =
        existingEntry?.dirName ??
        toSafeTalentDirName(
          candidatePlatform === 'liepin' && (!candidateAccountId || candidateAccountId === 'default')
            ? uid
            : entryKey
        )
      const candidateDir = path.join(this.getRootDir(), 'candidates', dirName)
      await ensureDir0700(candidateDir)

      const existingProfile = await this.readProfileByDir(dirName)
      const archivedResume = await this.readOriginalResumeByDir(dirName)

      const resolvedSourcingChannel =
        normalizeSourcingChannel(candidate.sourcingChannel) ??
        existingProfile?.sourcingChannel ??
        inferSourcingChannelFromIdentifier(round.roundId) ??
        null

      const prevEvaluations = existingProfile?.evaluations ?? []
      const prevEvalForRound = prevEvaluations.find((ev) => ev.roundId === round.roundId)
      const incomingConfirmations = sanitizeCommunicationConfirmations(
        candidate.communicationConfirmations,
        { defaultPlatform: candidatePlatform }
      )
      const mergedEvalConfirmations = mergeCommunicationConfirmations(
        prevEvalForRound?.communicationConfirmations,
        incomingConfirmations,
        { defaultPlatform: candidatePlatform }
      )
      const mergedProfileConfirmations = mergeCommunicationConfirmations(
        existingProfile?.communicationConfirmations,
        mergedEvalConfirmations,
        { defaultPlatform: candidatePlatform }
      )
      const mergedHandoffProfile = mergeCandidateHandoffProfile(
        existingProfile?.handoffProfile,
        candidate.handoffProfile
      )

      const hasOwnJobTitle = Object.prototype.hasOwnProperty.call(candidate, 'jobTitle')
      const hasOwnJobKey = Object.prototype.hasOwnProperty.call(candidate, 'jobKey')
      const isExplicitUntrustedJob =
        candidate.jobTitleSource === 'batch_inferred' ||
        candidate.jobTitleSource === 'unattributed'
      const cleanCandJobTitle = isExplicitUntrustedJob ? null : asNonEmptyString(candidate.jobTitle)
      const cleanCandJobKey =
        isExplicitUntrustedJob || !cleanCandJobTitle ? null : asNonEmptyString(candidate.jobKey)
      let evalJobTitle: string | null
      let evalJobKey: string | null
      let evalJobTitleSource: 'candidate' | 'unattributed'
      if (cleanCandJobTitle) {
        evalJobTitle = cleanCandJobTitle
        const roundTitle = asNonEmptyString(round.jobContext.title)
        const matchesRoundTitle =
          Boolean(roundTitle) &&
          normalizeCalibrationTitle(cleanCandJobTitle) === normalizeCalibrationTitle(roundTitle)
        evalJobKey =
          cleanCandJobKey ??
          (hasOwnJobKey && candidate.jobKey === null
            ? null
            : matchesRoundTitle
              ? asNonEmptyString(round.jobContext.key)
              : null)
        evalJobTitleSource = 'candidate'
      } else if (
        isExplicitUntrustedJob ||
        hasOwnJobTitle ||
        (hasOwnJobKey && candidate.jobKey === null) ||
        roundHasExplicitCandidateJobAttribution
      ) {
        // Item #573 P1-6: NEVER blindly backfill round.jobContext.title onto null/empty/omitted-jobTitle candidates!
        evalJobTitle = null
        evalJobKey = null
        evalJobTitleSource = 'unattributed'
      } else {
        // Legacy single-job round where no candidate carried per-candidate job fields
        evalJobTitle = asNonEmptyString(round.jobContext.title)
        evalJobKey = evalJobTitle ? asNonEmptyString(round.jobContext.key) : null
        evalJobTitleSource = evalJobTitle ? 'candidate' : 'unattributed'
      }

      const stampedIncomingPushState = stampPushStateJobAttribution(candidate.pushState, {
        jobTitle: evalJobTitleSource === 'candidate' ? evalJobTitle : null,
        jobKey: evalJobTitleSource === 'candidate' ? evalJobKey : null,
        accountId: candidateAccountId,
        roundId: round.roundId
      })
      const mergedEvalPushState =
        mergeProfilePushState(prevEvalForRound?.pushState, stampedIncomingPushState) ?? {
          ...stampedIncomingPushState
        }

      const evaluation: TalentPoolEvaluationRecord = {
        roundId: round.roundId,
        platform: round.platform,
        jobKey: evalJobKey,
        jobTitle: evalJobTitle,
        jobTitleSource: evalJobTitleSource,
        ...(round.jobContext.requirements ? { jobRequirements: round.jobContext.requirements } : {}),
        ...(round.jobContext.jobPromptKey ? { jobPromptKey: round.jobContext.jobPromptKey } : {}),
        ...(typeof round.jobContext.jobPromptVersion === 'number'
          ? { jobPromptVersion: round.jobContext.jobPromptVersion }
          : {}),
        ...(round.jobContext.jobPromptUpdatedAt
          ? { jobPromptUpdatedAt: round.jobContext.jobPromptUpdatedAt }
          : {}),
        ...(round.jobContext.jobPromptCalibrationStatus
          ? { jobPromptCalibrationStatus: round.jobContext.jobPromptCalibrationStatus }
          : {}),
        decision: candidate.decision,
        score: candidate.score,
        summary: candidate.summary,
        evidence: candidate.evidence.map((e) => ({ ...e })),
        gaps: [...candidate.gaps],
        draftReason: candidate.draftReason,
        ...(candidate.aiDecision ? { aiDecision: candidate.aiDecision } : {}),
        ...(candidate.humanVerdict ? { humanVerdict: candidate.humanVerdict } : {}),
        ...(candidate.calibrationNote !== undefined
          ? { calibrationNote: candidate.calibrationNote }
          : {}),
        ...(candidate.calibrationNoteSource !== undefined
          ? { calibrationNoteSource: candidate.calibrationNoteSource }
          : {}),
        ...(mergedEvalConfirmations.length > 0
          ? { communicationConfirmations: mergedEvalConfirmations }
          : {}),
        ...(resolvedSourcingChannel ? { sourcingChannel: resolvedSourcingChannel } : {}),
        pushState: mergedEvalPushState,
        evaluatedAt
      }

      const mergedEvaluations = [
        ...prevEvaluations.filter((ev) => ev.roundId !== round.roundId),
        evaluation
      ].sort((a, b) => Date.parse(b.evaluatedAt) - Date.parse(a.evaluatedAt))

      const latestEval = mergedEvaluations[0] ?? evaluation
      const archivedAttachment = await this.archiveAttachmentIfVerified(
        uid,
        dirName,
        candidate.attachment,
        existingProfile?.attachment
      )

      const hasOriginalResume = Boolean(archivedResume || existingProfile?.hasOriginalResume)
      const originalResumeSha256 =
        archivedResume?.responseSha256 ?? existingProfile?.originalResumeSha256 ?? null
      const originalResumeCharCount =
        archivedResume?.charCount ?? existingProfile?.originalResumeCharCount ?? null
      const originalResumeArchivedAt =
        archivedResume?.archivedAt ?? existingProfile?.originalResumeArchivedAt ?? null

      const sameRoundAsExisting = Boolean(
        existingProfile && existingProfile.latestRoundId === latestEval.roundId
      )
      const latestEvalHasCalibrationNote = latestEval.calibrationNote !== undefined
      const latestEvalUntrustedJob =
        latestEval.jobTitleSource === 'unattributed' ||
        latestEval.jobTitleSource === 'batch_inferred'

      const profile: TalentPoolCandidateProfile = {
        schemaVersion: 1,
        uid,
        platform: round.platform,
        ...(candidateAccountId ? { accountId: candidateAccountId } : {}),
        ...(candidateAccountLabel ? { accountLabel: candidateAccountLabel } : {}),
        candidateRef:
          archivedResume?.candidateRef ?? existingProfile?.candidateRef ?? inferredAliasRef ?? null,
        candidateId: archivedResume?.candidateId ?? existingProfile?.candidateId ?? null,
        resumeId: archivedResume?.resumeId ?? existingProfile?.resumeId ?? null,
        encodeUsercId:
          existingProfile?.encodeUsercId ??
          (uid.startsWith('user:') ? uid.slice('user:'.length) : null),
        ...(existingProfile?.aliases?.length ? { aliases: existingProfile.aliases } : {}),
        ...(existingProfile?.phoneHash ? { phoneHash: existingProfile.phoneHash } : {}),
        ...(existingProfile?.emailHash ? { emailHash: existingProfile.emailHash } : {}),
        name: candidate.name || existingProfile?.name || uid,
        city: candidate.city ?? existingProfile?.city ?? archivedResume?.structured.baseInfo.city ?? null,
        education:
          candidate.education ??
          existingProfile?.education ??
          (archivedResume ? summarizeEducationFromStructured(archivedResume.structured) : null),
        experienceYears:
          candidate.experienceYears ??
          existingProfile?.experienceYears ??
          archivedResume?.structured.baseInfo.workYears ??
          null,
        currentTitle:
          candidate.currentTitle ??
          existingProfile?.currentTitle ??
          archivedResume?.structured.baseInfo.title ??
          null,
        company:
          candidate.company ??
          existingProfile?.company ??
          archivedResume?.structured.baseInfo.company ??
          null,
        salary:
          candidate.salary ??
          existingProfile?.salary ??
          archivedResume?.structured.baseInfo.salary ??
          null,
        latestDecision: latestEval.decision,
        latestScore: latestEval.score,
        latestJobKey: latestEvalUntrustedJob ? null : (latestEval.jobKey ?? null),
        latestJobTitle: latestEvalUntrustedJob ? null : (latestEval.jobTitle ?? null),
        latestJobTitleSource:
          latestEval.jobTitleSource ?? (latestEval.jobTitle ? 'candidate' : 'unattributed'),
        latestRoundId: latestEval.roundId,
        latestSummary: latestEval.summary,
        latestDraftReason: latestEval.draftReason,
        latestAiDecision:
          latestEval.aiDecision ??
          (sameRoundAsExisting ? (existingProfile?.latestAiDecision ?? null) : null),
        latestHumanVerdict:
          latestEval.humanVerdict ??
          (sameRoundAsExisting ? (existingProfile?.latestHumanVerdict ?? null) : null),
        // Item #573 P1-5: Strictly pair (calibrationNote, calibrationNoteSource) from the SAME evaluation record;
        // NEVER inherit previous round's `hr_manual` marker onto a new round's note!
        latestCalibrationNote: latestEvalHasCalibrationNote
          ? latestEval.calibrationNote!
          : sameRoundAsExisting
            ? (existingProfile?.latestCalibrationNote ?? null)
            : null,
        latestCalibrationNoteSource: latestEvalHasCalibrationNote
          ? (latestEval.calibrationNoteSource ?? null)
          : sameRoundAsExisting
            ? (existingProfile?.latestCalibrationNoteSource ?? null)
            : null,
        ...(mergedProfileConfirmations.length > 0
          ? { communicationConfirmations: mergedProfileConfirmations }
          : {}),
        ...(mergedHandoffProfile ? { handoffProfile: mergedHandoffProfile } : {}),
        sourcingChannel: resolvedSourcingChannel,
        ...(existingProfile?.greeted ? { greeted: true } : {}),
        ...(existingProfile?.greetedAt ? { greetedAt: existingProfile.greetedAt } : {}),
        ...(existingProfile?.greetedAccountId
          ? { greetedAccountId: existingProfile.greetedAccountId }
          : {}),
        ...(existingProfile?.greetedAccountLabel
          ? { greetedAccountLabel: existingProfile.greetedAccountLabel }
          : {}),
        ...(existingProfile?.contactMeta ? { contactMeta: existingProfile.contactMeta } : {}),
        ...(existingProfile?.unlockedContact
          ? { unlockedContact: existingProfile.unlockedContact }
          : {}),
        ...(existingProfile?.onlineResumeExport
          ? { onlineResumeExport: existingProfile.onlineResumeExport }
          : {}),
        latestPushState: mergeProfilePushState(
          recoverPushStateAttributionFromEvaluations(
            existingProfile?.latestPushState,
            prevEvaluations,
            candidateAccountId
          ),
          latestEval.pushState
        ),
        evaluationCount: mergedEvaluations.length,
        evaluations: mergedEvaluations,
        hasOriginalResume,
        originalResumeSha256,
        originalResumeCharCount,
        originalResumeArchivedAt,
        attachment: archivedAttachment,
        firstSeenAt: existingProfile?.firstSeenAt ?? evaluatedAt,
        lastEvaluatedAt: latestEval.evaluatedAt,
        updatedAt: existingProfile
          ? existingProfile.updatedAt
          : options.preserveTimestampsDuringHydration
            ? evaluatedAt
            : nowIso
      }

      const profileUnchanged = Boolean(
        existingProfile && areProfilesSubstantivelyEqual(existingProfile, profile)
      )
      const finalProfile: TalentPoolCandidateProfile = profileUnchanged
        ? existingProfile!
        : existingProfile
          ? {
              ...profile,
              updatedAt: options.preserveTimestampsDuringHydration
                ? (pickLaterValidIso(existingProfile.updatedAt, evaluatedAt) ??
                  existingProfile.updatedAt)
                : nowIso
            }
          : profile

      if (!profileUnchanged) {
        await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), finalProfile)
      }
      const nextEntry = buildIndexEntryFromProfile(finalProfile, dirName)
      if (!profileUnchanged || !index.entries[entryKey] || !deepEqualJson(index.entries[entryKey], nextEntry)) {
        index.entries[entryKey] = nextEntry
      }

      const hydratedAttachment: CandidateAttachment =
        archivedAttachment.kind === 'original_attachment' && archivedAttachment.verified
          ? {
              kind: 'original_attachment',
              verified: true,
              localPath:
                archivedAttachment.archivedPath ??
                archivedAttachment.localPath ??
                candidate.attachment.localPath ??
                null,
              sha256: archivedAttachment.sha256 ?? candidate.attachment.sha256 ?? null,
              filename: archivedAttachment.filename ?? candidate.attachment.filename ?? null,
              ...(archivedAttachment.reason !== undefined
                ? { reason: archivedAttachment.reason }
                : {})
            }
          : candidate.attachment

      const {
        communicationConfirmations: _rawCandidateConfirmations,
        handoffProfile: _rawCandidateHandoff,
        ...candidateRest
      } = candidate
      enrichedCandidates.push({
        ...candidateRest,
        platform: candidatePlatform,
        ...(resolvedSourcingChannel ? { sourcingChannel: resolvedSourcingChannel } : {}),
        ...(mergedProfileConfirmations.length > 0
          ? { communicationConfirmations: mergedProfileConfirmations }
          : {}),
        ...(mergedHandoffProfile ? { handoffProfile: mergedHandoffProfile } : {}),
        attachment: hydratedAttachment,
        pushState:
          finalProfile.latestPushState &&
          isPushStateCompatibleWithJob(finalProfile.latestPushState, {
            platform: candidatePlatform,
            accountId: candidateAccountId,
            jobTitle: evalJobTitle,
            jobKey: evalJobKey,
            roundId: round.roundId,
            evaluatedJobTitles: nextEntry.evaluatedJobTitles
          })
            ? finalProfile.latestPushState
            : mergedEvalPushState,
        hasArchivedOriginalResume: hasOriginalResume,
        originalResumeSha256,
        originalResumeCharCount,
        originalResumeArchivedAt
      })
    }

    return enrichedCandidates
  }

  /**
   * Persists HR calibration feedback (`humanVerdict`, `calibrationNote`, `decision`, `aiDecision`, `draftReason`)
   * directly on a talent-pool candidate profile even when the candidate has no bound review `roundId` yet.
   */
  async updateCandidateCalibration(
    uid: string,
    patch: {
      platform?: PlatformId
      accountId?: string | null
      decision?: CandidateDecision
      draftReason?: string
      aiDecision?: CandidateDecision
      humanVerdict?: HumanCalibrationVerdict
      calibrationNote?: string
      calibrationNoteSource?: 'hr_manual' | null
      communicationConfirmations?: CommunicationConfirmation[]
      handoffProfile?: CandidateHandoffProfile
    }
  ): Promise<TalentPoolIndexEntry | null> {
    return this.runSerialized(async () => {
      const index = await this.readIndex()
      const cleanUid = uid.trim()
      if (!cleanUid) return null
      const cleanAccId =
        typeof patch.accountId === 'string' && patch.accountId.trim()
          ? patch.accountId.trim()
          : undefined
      let matchedKey = this.findMatchingEntryKeyInIndex(index, {
        platform: patch.platform,
        ...(cleanAccId !== undefined ? { accountId: cleanAccId } : {}),
        uid: cleanUid
      })
      if (!matchedKey && cleanAccId === 'default') {
        matchedKey = this.findMatchingEntryKeyInIndex(index, {
          platform: patch.platform,
          uid: cleanUid
        })
      }
      const existingEntry = matchedKey ? index.entries[matchedKey] : undefined
      if (!matchedKey || !existingEntry) return null

      const dirName = existingEntry.dirName
      const candidateDir = path.join(this.getRootDir(), 'candidates', dirName)
      await ensureDir0700(candidateDir)
      const existingProfile = await this.readProfileByDir(dirName)
      if (!existingProfile) return null

      const nowIso = new Date().toISOString()
      const incomingConfirmations = patch.communicationConfirmations
        ? sanitizeCommunicationConfirmations(patch.communicationConfirmations, {
            defaultPlatform: existingProfile.platform
          })
        : []
      const mergedConfirmations = mergeCommunicationConfirmations(
        existingProfile.communicationConfirmations,
        incomingConfirmations,
        { defaultPlatform: existingProfile.platform }
      )
      const mergedHandoffProfile = mergeCandidateHandoffProfile(
        existingProfile.handoffProfile,
        patch.handoffProfile
      )
      const nextEvaluations = existingProfile.evaluations.map((ev, idx) => {
        if (idx !== 0) return ev
        const mergedEvConfirmations =
          incomingConfirmations.length > 0
            ? mergeCommunicationConfirmations(ev.communicationConfirmations, incomingConfirmations, {
                defaultPlatform: existingProfile.platform
              })
            : ev.communicationConfirmations
        return {
          ...ev,
          ...(patch.aiDecision && !ev.aiDecision ? { aiDecision: patch.aiDecision } : {}),
          ...(patch.decision !== undefined ? { decision: patch.decision } : {}),
          ...(patch.draftReason !== undefined ? { draftReason: patch.draftReason } : {}),
          ...(patch.humanVerdict !== undefined ? { humanVerdict: patch.humanVerdict } : {}),
          ...(patch.calibrationNote !== undefined ? { calibrationNote: patch.calibrationNote } : {}),
          ...(patch.calibrationNoteSource !== undefined
            ? { calibrationNoteSource: patch.calibrationNoteSource }
            : patch.calibrationNote !== undefined
              ? { calibrationNoteSource: null }
              : {}),
          ...(mergedEvConfirmations && mergedEvConfirmations.length > 0
            ? { communicationConfirmations: mergedEvConfirmations }
            : {})
        }
      })

      const prevDecision = existingProfile.latestDecision ?? 'review'
      const unrated = isUnratedCandidateLike({
        score: existingProfile.latestScore,
        evidence: existingProfile.evaluations[0]?.evidence ?? []
      })
      const nextAiDecision = unrated
        ? patch.aiDecision === 'reject'
          ? 'review'
          : (patch.aiDecision ?? existingProfile.latestAiDecision ?? 'review')
        : (patch.aiDecision ?? existingProfile.latestAiDecision ?? prevDecision)
      const {
        communicationConfirmations: _existingConfirmations,
        handoffProfile: _existingHandoff,
        ...existingProfileRest
      } = existingProfile
      const nextProfile: TalentPoolCandidateProfile = {
        ...existingProfileRest,
        latestDecision: patch.decision ?? existingProfile.latestDecision,
        latestDraftReason:
          patch.draftReason !== undefined ? patch.draftReason : existingProfile.latestDraftReason,
        latestAiDecision: nextAiDecision,
        latestHumanVerdict:
          patch.humanVerdict !== undefined
            ? patch.humanVerdict
            : existingProfile.latestHumanVerdict ?? null,
        latestCalibrationNote:
          patch.calibrationNote !== undefined
            ? patch.calibrationNote
            : existingProfile.latestCalibrationNote ?? null,
        latestCalibrationNoteSource:
          patch.calibrationNoteSource !== undefined
            ? patch.calibrationNoteSource
            : patch.calibrationNote !== undefined
              ? null
              : existingProfile.latestCalibrationNoteSource ?? null,
        ...(mergedConfirmations.length > 0
          ? { communicationConfirmations: mergedConfirmations }
          : {}),
        ...(mergedHandoffProfile ? { handoffProfile: mergedHandoffProfile } : {}),
        evaluations: nextEvaluations,
        updatedAt: existingProfile.updatedAt
      }

      const profileUnchanged = areProfilesSubstantivelyEqual(existingProfile, nextProfile)
      const finalProfile: TalentPoolCandidateProfile = profileUnchanged
        ? existingProfile
        : { ...nextProfile, updatedAt: nowIso }

      if (!profileUnchanged) {
        await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), finalProfile)
      }
      const nextEntry = buildIndexEntryFromProfile(finalProfile, dirName)
      if (!profileUnchanged || !deepEqualJson(index.entries[matchedKey], nextEntry)) {
        index.entries[matchedKey] = nextEntry
        await this.writeIndex(index)
      }
      return nextEntry
    })
  }

  /**
   * Marks a candidate as explicitly greeted (`greeted: true`, `greetedAt`, `greetedAccountId`)
   * in `profile.json` and `index.json` so they are promoted into the foreground Calibration Workbench.
   */
  async recordCandidateGreeted(
    input: RecordCandidateGreetedInput
  ): Promise<TalentPoolIndexEntry | null> {
    return this.runSerialized(async () => {
      const index = await this.readIndex()
      const cleanHints = mergeAliasLists(
        input.uidHints,
        input.contactMeta?.candidateRef,
        input.contactMeta?.zhilian?.resumeNumber,
        input.contactMeta?.zhilian?.userId,
        input.contactMeta?.boss?.numericUid,
        input.contactMeta?.boss?.securityId
      )
      if (cleanHints.length === 0) return null

      const platform = input.platform
      const accountId = asNonEmptyString(input.accountId)
      const accountLabel = asNonEmptyString(input.accountLabel)
      const greetedAt = asNonEmptyString(input.greetedAt) ?? new Date().toISOString()
      const jobId = asNonEmptyString(input.jobId)
      const jobTitle = asNonEmptyString(input.jobTitle)
      const sourcingChannel = normalizeSourcingChannel(input.sourcingChannel)

      let matchedKey: string | null = null
      for (const hint of cleanHints) {
        const key = this.findMatchingEntryKeyInIndex(index, {
          platform,
          accountId: accountId ?? undefined,
          uid: hint,
          candidateRef: hint,
          candidateId: hint,
          resumeId: hint
        })
        if (key) {
          matchedKey = key
          break
        }
      }

      const nowIso = new Date().toISOString()
      if (matchedKey && index.entries[matchedKey]) {
        const existingEntry = index.entries[matchedKey]!
        const existingProfile = await this.readProfileByDir(existingEntry.dirName)
        if (existingProfile) {
          const mergedMeta = mergeContactMeta(existingProfile.contactMeta, {
            ...(input.contactMeta ?? {}),
            ...(jobId ? { jobId } : {})
          })
          const mergedAliases = mergeAliasLists(
            existingProfile.aliases,
            cleanHints
          ).filter((a) => a !== existingProfile.uid)
          const nextProfile: TalentPoolCandidateProfile = {
            ...existingProfile,
            ...(accountId && !existingProfile.accountId ? { accountId } : {}),
            ...(accountLabel && !existingProfile.accountLabel ? { accountLabel } : {}),
            ...(jobId && !existingProfile.latestJobKey ? { latestJobKey: jobId } : {}),
            ...(jobTitle && !existingProfile.latestJobTitle ? { latestJobTitle: jobTitle } : {}),
            ...(sourcingChannel && !existingProfile.sourcingChannel ? { sourcingChannel } : {}),
            ...(mergedAliases.length > 0 ? { aliases: mergedAliases } : {}),
            greeted: true,
            greetedAt: existingProfile.greetedAt ?? greetedAt,
            greetedAccountId: accountId ?? existingProfile.greetedAccountId ?? existingProfile.accountId ?? 'default',
            greetedAccountLabel: accountLabel ?? existingProfile.greetedAccountLabel ?? existingProfile.accountLabel ?? null,
            ...(mergedMeta ? { contactMeta: mergedMeta } : {}),
            updatedAt: existingProfile.updatedAt
          }
          const profileUnchanged = areProfilesSubstantivelyEqual(existingProfile, nextProfile)
          const finalProfile: TalentPoolCandidateProfile = profileUnchanged
            ? existingProfile
            : { ...nextProfile, updatedAt: nowIso }
          const candidateDir = path.join(this.getRootDir(), 'candidates', existingEntry.dirName)
          if (!profileUnchanged) {
            await ensureDir0700(candidateDir)
            await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), finalProfile)
          }
          const nextEntry = buildIndexEntryFromProfile(finalProfile, existingEntry.dirName)
          if (!profileUnchanged || !deepEqualJson(index.entries[matchedKey], nextEntry)) {
            index.entries[matchedKey] = nextEntry
            await this.writeIndex(index)
          }
          return nextEntry
        }
      }

      const canonicalUid = cleanHints[0]!
      const entryKey = toPoolEntryKey(platform, canonicalUid, accountId)
      const dirName = toSafeTalentDirName(
        platform === 'liepin' && (!accountId || accountId === 'default')
          ? canonicalUid
          : entryKey
      )
      const candidateDir = path.join(this.getRootDir(), 'candidates', dirName)
      await ensureDir0700(candidateDir)
      const profile: TalentPoolCandidateProfile = {
        schemaVersion: 1,
        uid: canonicalUid,
        platform,
        ...(accountId ? { accountId } : {}),
        ...(accountLabel ? { accountLabel } : {}),
        candidateRef: input.contactMeta?.candidateRef ?? cleanHints[1] ?? canonicalUid,
        candidateId: null,
        resumeId: null,
        encodeUsercId: null,
        ...(cleanHints.filter((a) => a !== canonicalUid).length > 0
          ? { aliases: cleanHints.filter((a) => a !== canonicalUid) }
          : {}),
        name: asNonEmptyString(input.name) ?? canonicalUid,
        city: null,
        education: null,
        experienceYears: null,
        currentTitle: null,
        company: null,
        salary: null,
        latestDecision: null,
        latestScore: null,
        latestJobKey: jobId ?? null,
        latestJobTitle: jobTitle ?? null,
        latestRoundId: null,
        latestSummary: null,
        latestDraftReason: null,
        sourcingChannel: sourcingChannel ?? null,
        greeted: true,
        greetedAt,
        greetedAccountId: accountId ?? 'default',
        greetedAccountLabel: accountLabel ?? null,
        ...(input.contactMeta ? { contactMeta: input.contactMeta } : {}),
        latestPushState: null,
        evaluationCount: 0,
        evaluations: [],
        hasOriginalResume: false,
        originalResumeSha256: null,
        originalResumeCharCount: null,
        originalResumeArchivedAt: null,
        attachment: emptyArchivedAttachment(),
        firstSeenAt: greetedAt,
        lastEvaluatedAt: greetedAt,
        updatedAt: nowIso
      }
      await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), profile)
      const nextEntry = buildIndexEntryFromProfile(profile, dirName)
      index.entries[entryKey] = nextEntry
      await this.writeIndex(index)
      return nextEntry
    })
  }

  /**
   * Enriches incoming or loaded round candidates with archived original resume metadata
   * (and optionally attaches full original resume text / work blocks for verbatim grounding).
   */
  async enrichRoundCandidates(
    candidates: readonly ReviewCandidate[],
    options: {
      includeGroundingFallback?: boolean
      platform?: PlatformId
      accountId?: string | null
      canonicalizeUid?: boolean
    } = {}
  ): Promise<ReviewCandidate[]> {
    await this.ensureHydratedOnce()
    const index = await this.readIndex()
    const out: ReviewCandidate[] = []
    const defaultAccountId = asNonEmptyString(options.accountId)

    for (const candidate of candidates) {
      const targetAccountId = asNonEmptyString(candidate.accountId) ?? defaultAccountId ?? undefined
      const matchedKey = this.findMatchingEntryKeyInIndex(index, {
        platform: candidate.platform ?? options.platform,
        accountId: targetAccountId,
        uid: candidate.uid,
        name: candidate.name
      })
      const entry = matchedKey ? index.entries[matchedKey] : undefined
      const resolvedUid =
        options.canonicalizeUid && entry?.uid ? entry.uid : candidate.uid
      const resolvedAccountId = targetAccountId ?? asNonEmptyString(entry?.accountId) ?? undefined
      const resolvedAccountLabel =
        asNonEmptyString(candidate.accountLabel) ?? asNonEmptyString(entry?.accountLabel) ?? undefined
      const resolvedSourcingChannel =
        normalizeSourcingChannel(candidate.sourcingChannel) ??
        entry?.sourcingChannel ??
        undefined
      // Hydrate verified disk attachment & monotonic pushState so omitting attachment/pushState in save_review
      // NEVER downgrades or strips real host-archived state!
      const hydratedAttachment: CandidateAttachment =
        entry?.attachmentVerified && entry.attachmentSha256 && entry.attachmentLocalPath
          ? {
              kind: 'original_attachment',
              verified: true,
              localPath: entry.attachmentLocalPath,
              sha256: entry.attachmentSha256,
              filename: entry.attachmentFilename ?? candidate.attachment.filename ?? null,
              ...(entry.attachmentReason !== undefined ? { reason: entry.attachmentReason } : {})
            }
          : candidate.attachment
      const entryPushMatchesCandidateJob = isPushStateCompatibleWithJob(entry?.latestPushState, {
        platform: candidate.platform ?? options.platform ?? null,
        accountId: candidate.accountId ?? entry?.accountId ?? null,
        jobTitle: candidate.jobTitle ?? null,
        jobKey: candidate.jobKey ?? null,
        roundId: candidate.roundId ?? null,
        evaluatedJobTitles: entry?.evaluatedJobTitles
      })
      const hydratedPushState: CandidatePushState = entryPushMatchesCandidateJob
        ? (mergeProfilePushState(entry?.latestPushState, candidate.pushState) ?? candidate.pushState)
        : candidate.pushState
      const preloadedConfirmations =
        entry?.communicationConfirmations && entry.communicationConfirmations.length > 0
          ? candidate.communicationConfirmations && candidate.communicationConfirmations.length > 0
            ? [
                ...entry.communicationConfirmations.map((c) => ({ ...c })),
                ...candidate.communicationConfirmations
              ]
            : entry.communicationConfirmations.map((c) => ({ ...c }))
          : candidate.communicationConfirmations
      const preloadedHandoffProfile = mergeCandidateHandoffProfile(
        entry?.handoffProfile,
        candidate.handoffProfile
      )
      if (!entry || !entry.hasOriginalResume) {
        out.push({
          ...candidate,
          uid: resolvedUid,
          ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
          ...(resolvedAccountLabel ? { accountLabel: resolvedAccountLabel } : {}),
          attachment: hydratedAttachment,
          pushState: hydratedPushState,
          ...(resolvedSourcingChannel ? { sourcingChannel: resolvedSourcingChannel } : {}),
          ...(preloadedConfirmations !== undefined
            ? { communicationConfirmations: preloadedConfirmations }
            : {}),
          ...(preloadedHandoffProfile ? { handoffProfile: preloadedHandoffProfile } : {}),
          hasArchivedOriginalResume: Boolean(candidate.hasArchivedOriginalResume),
          originalResumeSha256: candidate.originalResumeSha256 ?? null,
          originalResumeCharCount: candidate.originalResumeCharCount ?? null,
          originalResumeArchivedAt: candidate.originalResumeArchivedAt ?? null
        })
        continue
      }

      let rawResumeText = candidate.rawResumeText
      let resumeBlocks = candidate.resumeBlocks

      if (options.includeGroundingFallback) {
        const archived = await this.readOriginalResumeByDir(entry.dirName)
        if (archived) {
          if (!rawResumeText || rawResumeText.trim().length < archived.fullText.length) {
            rawResumeText = archived.fullText
          }
          if (!resumeBlocks || resumeBlocks.length === 0) {
            const builtBlocks = buildResumeBlocksFromStructured(archived.structured)
            if (builtBlocks.length > 0) {
              resumeBlocks = builtBlocks
            }
          }
        }
      }

      out.push({
        ...candidate,
        uid: resolvedUid,
        ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
        ...(resolvedAccountLabel ? { accountLabel: resolvedAccountLabel } : {}),
        attachment: hydratedAttachment,
        pushState: hydratedPushState,
        ...(resolvedSourcingChannel ? { sourcingChannel: resolvedSourcingChannel } : {}),
        ...(preloadedConfirmations !== undefined
          ? { communicationConfirmations: preloadedConfirmations }
          : {}),
        ...(preloadedHandoffProfile ? { handoffProfile: preloadedHandoffProfile } : {}),
        ...(rawResumeText !== undefined ? { rawResumeText } : {}),
        ...(resumeBlocks !== undefined ? { resumeBlocks } : {}),
        hasArchivedOriginalResume: true,
        originalResumeSha256: entry.originalResumeSha256,
        originalResumeCharCount: entry.originalResumeCharCount,
        originalResumeArchivedAt: entry.originalResumeArchivedAt
      })
    }

    return out
  }

  async ensureHydratedOnce(): Promise<void> {
    const currentSig = await this.getLiepinLedgerSignature()
    if (this.hydratedOnce && this.lastHydratedLedgerSignature === currentSig) {
      return
    }
    if (this.inFlightHydration) {
      await this.inFlightHydration
      const postSig = await this.getLiepinLedgerSignature()
      if (this.hydratedOnce && this.lastHydratedLedgerSignature === postSig) {
        return
      }
    }
    const incrementalRounds = this.hydratedOnce
    const run = this.hydrateFromLiepinLedgerAndRounds({
      skipIfSignatureMatches: currentSig,
      incrementalRounds
    })
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        if (this.inFlightHydration === run) {
          this.inFlightHydration = null
        }
      })
    this.inFlightHydration = run
    await run
  }

  /**
   * Idempotent, zero-network read-only hydration from local `liepin-ledger.sqlite`
   * (`actions` confirmed resumes + `people` + `candidate_sources`) and all
   * `<hrWorkspace>/.workbench/rounds/<roundId>/review-candidates.json` files.
   */
  async hydrateFromLiepinLedgerAndRounds(
    options: {
      skipIfSignatureMatches?: string
      incrementalRounds?: boolean
    } = {}
  ): Promise<TalentPoolSyncResult> {
    return this.runSerialized(async () => {
      const preLedgerSig = await this.getLiepinLedgerSignature()
      if (
        options.skipIfSignatureMatches !== undefined &&
        this.hydratedOnce &&
        this.lastHydratedLedgerSignature === preLedgerSig
      ) {
        const cachedIndex = await this.readIndex()
        return {
          syncedAt: cachedIndex.syncedAt ?? new Date().toISOString(),
          ledgerFound: preLedgerSig !== 'missing',
          ledgerResumesArchived: 0,
          roundsScanned: 0,
          candidatesUpdated: 0,
          totalInPool: Object.keys(cachedIndex.entries).length
        }
      }
      const index = await this.readIndex()
      const syncedAt = new Date().toISOString()
      let ledgerFound = false
      let ledgerResumesArchived = 0
      let roundsScanned = 0
      let candidatesUpdated = 0

      // 1. Read-only SQLite ledger scan across default workspace + all active secondary account workspaces
      const ledgerTargets: Array<{
        ledgerPath: string
        accountId: string | null
        accountLabel: string | null
      }> = [{ ledgerPath: this.getLedgerFilePath(), accountId: null, accountLabel: null }]
      try {
        const liepinSlots = await this.configStore.listPlatformAccountSlots('liepin')
        for (const slot of liepinSlots) {
          if (slot.accountId === 'default') continue
          const slotLedger = path.join(slot.workspaceDir, '招聘档案', 'liepin', 'liepin-ledger.sqlite')
          if (!ledgerTargets.some((t) => t.ledgerPath === slotLedger)) {
            ledgerTargets.push({
              ledgerPath: slotLedger,
              accountId: slot.accountId,
              accountLabel: slot.label
            })
          }
        }
      } catch {
        // Fallback to primary ledger only
      }

      for (const target of ledgerTargets) {
        const ledgerPath = target.ledgerPath
        let ledgerExists = false
        try {
          const stat = await fs.stat(ledgerPath)
          ledgerExists = stat.isFile()
        } catch {
          ledgerExists = false
        }
        if (!ledgerExists) continue

        ledgerFound = true
        let db: DatabaseSync | null = null
        try {
          db = new DatabaseSync(ledgerPath, { readOnly: true })
          const tableRows = db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>
          const tableSet = new Set(tableRows.map((r) => r.name))

          const refToUid = new Map<string, string>()
          const candidateIdToUid = new Map<string, string>()
          const resumeIdToUid = new Map<string, string>()
          const nameToUids = new Map<string, Set<string>>()
          const liepinSourceById = new Map<string, SourcingChannel>()

          const recordLiepinSource = (
            id: string | null | undefined,
            channel: SourcingChannel | null
          ) => {
            if (!id || !channel) return
            const prev = liepinSourceById.get(id)
            if (!prev || (prev === 'im' && channel !== 'im')) {
              liepinSourceById.set(id, channel)
            }
          }

          const registerLookup = (
            uid: string,
            name?: string | null,
            recordJson?: string | null,
            ref?: string | null,
            explicitSource?: string | null
          ) => {
            if (!uid) return
            if (ref) refToUid.set(ref, uid)
            if (name) {
              const bucket = nameToUids.get(name) ?? new Set<string>()
              bucket.add(uid)
              nameToUids.set(name, bucket)
            }
            let srcChannel = normalizeSourcingChannel(explicitSource)
            if (recordJson) {
              try {
                const rec = JSON.parse(recordJson) as Record<string, unknown>
                const cid = asNonEmptyString(rec.candidateId)
                const rid = asNonEmptyString(rec.resumeId)
                const enc = asNonEmptyString(rec.usercIdEncode)
                srcChannel = srcChannel ?? normalizeSourcingChannel(rec.source)
                if (cid) candidateIdToUid.set(cid, uid)
                if (rid) resumeIdToUid.set(rid, uid)
                if (enc && !uid.startsWith('user:')) {
                  candidateIdToUid.set(enc, uid)
                }
                if (srcChannel) {
                  recordLiepinSource(cid, srcChannel)
                  recordLiepinSource(rid, srcChannel)
                  if (enc) recordLiepinSource(`user:${enc}`, srcChannel)
                }
              } catch {
                // Ignore malformed record JSON
              }
            }
            if (srcChannel) {
              recordLiepinSource(uid, srcChannel)
              recordLiepinSource(ref, srcChannel)
            }
          }

          if (tableSet.has('people')) {
            const peopleRows = db
              .prepare('SELECT uid, name, record FROM people')
              .all() as Array<{ uid: string; name: string; record: string }>
            for (const p of peopleRows) {
              registerLookup(p.uid, p.name, p.record)
            }
          }

          if (tableSet.has('candidate_sources')) {
            const csCols = (
              db.prepare("PRAGMA table_info('candidate_sources')").all() as Array<{ name: string }>
            ).map((c) => c.name)
            const hasSourceCol = csCols.includes('source')
            const srcRows = db
              .prepare(
                hasSourceCol
                  ? 'SELECT ref, uid, source, record FROM candidate_sources'
                  : 'SELECT ref, uid, record FROM candidate_sources'
              )
              .all() as Array<{ ref: string; uid: string; source?: string | null; record: string }>
            for (const s of srcRows) {
              registerLookup(s.uid, null, s.record, s.ref, s.source ?? null)
            }
          }

          if (tableSet.has('actions')) {
            const greetedAtById = new Map<string, string>()
            const actionRows = db
              .prepare(
                "SELECT request_id, input, budget, status, result, created_at, updated_at FROM actions WHERE status = 'confirmed' ORDER BY updated_at ASC"
              )
              .all() as Array<{
              request_id: string
              input: string
              budget: string
              status: string
              result: string | null
              created_at: string
              updated_at: string
            }>

            for (const row of actionRows) {
              if (!row.result) continue
              let inputObj: Record<string, unknown> | null = null
              let resultObj: Record<string, unknown> | null = null
              try {
                inputObj = asRecord(JSON.parse(row.input))
              } catch {
                inputObj = null
              }
              try {
                resultObj = asRecord(JSON.parse(row.result))
              } catch {
                resultObj = null
              }
              if (!resultObj) continue

              const inputKind = asNonEmptyString(inputObj?.kind)?.toLowerCase()
              const resultData = asRecord(resultObj.data) ?? resultObj
              if (inputKind === 'greet' || row.budget === 'greet') {
                const greetTs = row.updated_at || row.created_at
                for (const idVal of [
                  asNonEmptyString(inputObj?.candidateRef),
                  asNonEmptyString(inputObj?.uid),
                  asNonEmptyString(resultData.candidateRef),
                  asNonEmptyString(resultData.uid),
                  asNonEmptyString(resultData.candidateId),
                  asNonEmptyString(resultData.resumeId)
                ]) {
                  if (idVal && greetTs && !greetedAtById.has(idVal)) {
                    greetedAtById.set(idVal, greetTs)
                    const mappedUid = refToUid.get(idVal) ?? candidateIdToUid.get(idVal) ?? resumeIdToUid.get(idVal)
                    if (mappedUid && !greetedAtById.has(mappedUid)) {
                      greetedAtById.set(mappedUid, greetTs)
                    }
                  }
                }
                continue
              }
              const detailObj = asRecord(resultData.detail)
              const hasResumePayload = Boolean(
                detailObj?.resumeDetailVo || resultData.completeness
              )
              if (inputKind !== 'resume' && !(row.budget === 'view' && hasResumePayload)) {
                continue
              }
              if (!hasResumePayload) continue

              const rdv = asRecord(detailObj?.resumeDetailVo)
              const encUsercId = asNonEmptyString(rdv?.encodeUsercId)
              const candidateRef = asNonEmptyString(inputObj?.candidateRef)
              const candidateId = asNonEmptyString(resultData.candidateId)
              const resumeId =
                asNonEmptyString(resultData.resumeId) ?? asNonEmptyString(rdv?.resId)
              const baseName = asNonEmptyString(asRecord(rdv?.baseInfo)?.name)
              const uniqueNameMatch =
                baseName &&
                !isMaskedOrGenericSurname(baseName) &&
                nameToUids.get(baseName)?.size === 1
                  ? [...nameToUids.get(baseName)!][0]
                  : null

              const resolvedUid =
                (encUsercId ? `user:${encUsercId}` : null) ??
                (candidateRef ? refToUid.get(candidateRef) ?? null : null) ??
                (candidateId ? candidateIdToUid.get(candidateId) ?? null : null) ??
                (resumeId ? resumeIdToUid.get(resumeId) ?? null : null) ??
                uniqueNameMatch ??
                candidateId ??
                resumeId ??
                candidateRef

              const actionSourcingChannel =
                (resolvedUid ? liepinSourceById.get(resolvedUid) : undefined) ??
                (candidateRef ? liepinSourceById.get(candidateRef) : undefined) ??
                (candidateId ? liepinSourceById.get(candidateId) : undefined) ??
                (resumeId ? liepinSourceById.get(resumeId) : undefined) ??
                null

              const archived = await this.archiveOriginalResumeUnlocked(
                index,
                resultObj,
                {
                  uid: resolvedUid,
                  platform: 'liepin',
                  accountId: target.accountId,
                  accountLabel: target.accountLabel,
                  candidateRef,
                  requestId: row.request_id,
                  jobId: asNonEmptyString(inputObj?.jobId) ?? asNonEmptyString(resultData.jobId),
                  sourcingChannel: actionSourcingChannel,
                  archivedAt: row.updated_at || row.created_at
                },
                { preserveTimestampsDuringHydration: true }
              )
              if (archived) {
                ledgerResumesArchived += 1
              }
            }

            // Backfill confirmed Liepin greet timestamps from ledger actions onto matching profiles
            if (greetedAtById.size > 0) {
              const targetAccScope = target.accountId ?? 'default'
              for (const [entryKey, entry] of Object.entries(index.entries)) {
                if (entry.platform !== 'liepin' || entry.greeted) continue
                if ((entry.accountId?.trim() || 'default') !== targetAccScope) continue
                const greetedTs =
                  greetedAtById.get(entry.uid) ??
                  (entry.candidateRef ? greetedAtById.get(entry.candidateRef) : undefined) ??
                  (entry.candidateId ? greetedAtById.get(entry.candidateId) : undefined) ??
                  (entry.resumeId ? greetedAtById.get(entry.resumeId) : undefined) ??
                  null
                if (!greetedTs) continue
                const profile = await this.readProfileByDir(entry.dirName)
                if (!profile) continue
                const updatedProfile: TalentPoolCandidateProfile = {
                  ...profile,
                  greeted: true,
                  greetedAt: profile.greetedAt ?? greetedTs,
                  greetedAccountId: profile.greetedAccountId ?? target.accountId ?? 'default',
                  greetedAccountLabel: profile.greetedAccountLabel ?? target.accountLabel ?? null
                }
                const candidateDir = path.join(this.getRootDir(), 'candidates', entry.dirName)
                await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), updatedProfile)
                index.entries[entryKey] = buildIndexEntryFromProfile(updatedProfile, entry.dirName)
              }
            }
          }

          // Backfill Liepin sourcingChannel onto existing index entries matching this ledger's account scope
          const targetAccScope = target.accountId ?? 'default'
          for (const [entryKey, entry] of Object.entries(index.entries)) {
            if (entry.platform !== 'liepin' || entry.sourcingChannel) continue
            if ((entry.accountId?.trim() || 'default') !== targetAccScope) continue
            const matchedSource =
              liepinSourceById.get(entry.uid) ??
              (entry.candidateRef ? liepinSourceById.get(entry.candidateRef) : undefined) ??
              (entry.candidateId ? liepinSourceById.get(entry.candidateId) : undefined) ??
              (entry.resumeId ? liepinSourceById.get(entry.resumeId) : undefined) ??
              null
            if (!matchedSource) continue
            const profile = await this.readProfileByDir(entry.dirName)
            if (!profile) continue
            const updatedProfile: TalentPoolCandidateProfile = {
              ...profile,
              sourcingChannel: matchedSource
            }
            const candidateDir = path.join(this.getRootDir(), 'candidates', entry.dirName)
            await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), updatedProfile)
            index.entries[entryKey] = buildIndexEntryFromProfile(updatedProfile, entry.dirName)
          }
        } catch {
          // Graceful degradation if SQLite file is unreadable or locked
        } finally {
          db?.close()
        }
      }

      // 1b. Merge any previously split alias stubs (e.g. `liepin:lp_*`) into canonical `user:*` entries
      await this.consolidateAliasEntriesUnlocked(index)

      // 2. Scan local review rounds (recommend / review / reject ALL recorded!)
      //    When re-hydrating automatically after a Liepin ledger update (`incrementalRounds: true`),
      //    skip round files whose `(mtimeNs, ctimeNs, size, ino)` have not changed since last hydration.
      const roundSummaries = await this.configStore.listRounds().catch(() => [])
      const seenRoundIds = new Set<string>()
      for (const summary of roundSummaries) {
        seenRoundIds.add(summary.roundId)
        let roundStatSig: string | null = null
        if (typeof this.configStore.getRoundFilePath === 'function') {
          try {
            const rst = await fs.stat(this.configStore.getRoundFilePath(summary.roundId), {
              bigint: true
            })
            roundStatSig = `${rst.mtimeNs}:${rst.ctimeNs}:${rst.size}:${rst.ino}`
          } catch {
            roundStatSig = null
          }
        }
        if (
          options.incrementalRounds === true &&
          roundStatSig !== null &&
          this.hydratedRoundStatSignatures.get(summary.roundId) === roundStatSig
        ) {
          continue
        }
        const round = await this.configStore.readRoundIfExists(summary.roundId)
        if (!round) continue
        roundsScanned += 1
        const recorded = await this.recordRoundEvaluationsUnlocked(index, round, {
          preserveTimestampsDuringHydration: true
        })
        candidatesUpdated += recorded.length
        if (roundStatSig !== null) {
          this.hydratedRoundStatSignatures.set(summary.roundId, roundStatSig)
        }
      }
      for (const cachedRoundId of this.hydratedRoundStatSignatures.keys()) {
        if (!seenRoundIds.has(cachedRoundId)) {
          this.hydratedRoundStatSignatures.delete(cachedRoundId)
        }
      }

      // 2b. Re-consolidate after round scan ONLY if any round was actually scanned
      if (roundsScanned > 0) {
        await this.consolidateAliasEntriesUnlocked(index)
      }

      // 3. Zero-network backfill of sourcingChannel for ALL platforms (e.g. Zhilian enterScene,
      //    roundId identifiers, and attachment-only IM downloads) so historical candidates immediately show source pills
      for (const [entryKey, entry] of Object.entries(index.entries)) {
        if (entry.sourcingChannel) continue
        let inferredChannel: SourcingChannel | null = null
        if (entry.hasOriginalResume) {
          const orig = await this.readOriginalResumeByDir(entry.dirName)
          if (orig) {
            inferredChannel =
              extractSourcingChannelFromResumePayload(orig.resumeDetailVo) ??
              normalizeSourcingChannel(orig.source)
          }
        }
        if (!inferredChannel) {
          inferredChannel = inferSourcingChannelFromIdentifier(entry.latestRoundId)
        }
        if (!inferredChannel && entry.attachmentVerified && !entry.hasOriginalResume) {
          inferredChannel = 'im'
        }
        if (!inferredChannel) continue
        const profile = await this.readProfileByDir(entry.dirName)
        if (!profile) continue
        const updatedProfile: TalentPoolCandidateProfile = {
          ...profile,
          sourcingChannel: inferredChannel
        }
        const candidateDir = path.join(this.getRootDir(), 'candidates', entry.dirName)
        await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), updatedProfile)
        index.entries[entryKey] = buildIndexEntryFromProfile(updatedProfile, entry.dirName)
      }

      // 3b. Self-heal any legacy `.bin` / `application/octet-stream` verified attachments using magic-byte sniffing
      for (const [entryKey, entry] of Object.entries(index.entries)) {
        if (!entry.attachmentVerified) continue
        const currentFilename = entry.attachmentFilename ?? ''
        const ext = path.extname(currentFilename).toLowerCase()
        if (!GENERIC_BINARY_EXTS.has(ext) && inferMimeTypeFromFilename(currentFilename) !== 'application/octet-stream') {
          continue
        }
        const profile = await this.readProfileByDir(entry.dirName)
        if (!profile || !profile.attachment.verified) continue
        const repairedAtt = await this.maybeRepairVerifiedAttachmentMetadata(entry.dirName, profile.attachment)
        if (!repairedAtt) continue
        const updatedProfile: TalentPoolCandidateProfile = {
          ...profile,
          attachment: repairedAtt
        }
        const candidateDir = path.join(this.getRootDir(), 'candidates', entry.dirName)
        await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), updatedProfile)
        index.entries[entryKey] = buildIndexEntryFromProfile(updatedProfile, entry.dirName)
      }

      // 3c. Zero-network backfill of genuine `pushedAt` from local `.workbench/push-transactions/*.json`
      //     (or existing `autoPushedAt`/`reconciledAt`). NEVER fabricates `now` or falls back to
      //     `profile.updatedAt`, and ALWAYS preserves `profile.updatedAt`.
      const pushTransactions = await this.configStore.listPushTransactions().catch(() => [])
      const succeededTxIndex = buildSucceededPushTransactionIndex(pushTransactions)
      for (const [entryKey, entry] of Object.entries(index.entries)) {
        const pushStatus = entry.latestPushState?.status ?? entry.latestPushStatus ?? null
        if (pushStatus !== 'succeeded') continue
        if (isValidIsoTimestamp(entry.latestPushState?.pushedAt)) continue

        const matchedTx = matchSucceededPushTransaction(entry, succeededTxIndex)
        const genuinePushedAt =
          matchedTx?.pushedAt ?? extractGenuinePushStateTimestamp(entry.latestPushState)
        if (!genuinePushedAt) continue

        const profile = await this.readProfileByDir(entry.dirName)
        if (!profile) continue
        const existingPushState: CandidatePushState = profile.latestPushState ?? {
          status: 'succeeded',
          requestId: matchedTx?.transaction.requestId ?? null,
          batchId: matchedTx?.transaction.batchId ?? null
        }
        if (isValidIsoTimestamp(existingPushState.pushedAt)) {
          index.entries[entryKey] = buildIndexEntryFromProfile(profile, entry.dirName)
          continue
        }
        const backfilledPushState: CandidatePushState = stampPushStateJobAttribution(
          {
            ...existingPushState,
            status: 'succeeded',
            requestId: existingPushState.requestId ?? matchedTx?.transaction.requestId ?? null,
            batchId: existingPushState.batchId ?? matchedTx?.transaction.batchId ?? null,
            pushedAt: genuinePushedAt,
            ...(existingPushState.pushMode || matchedTx?.transaction.pushMode
              ? { pushMode: existingPushState.pushMode ?? matchedTx?.transaction.pushMode }
              : {})
          },
          {
            jobTitle:
              matchedTx?.transaction.sourceJobTitle ??
              matchedTx?.transaction.batchContextSnapshot?.title ??
              matchedTx?.transaction.recommendedJobTitle ??
              null,
            jobKey:
              matchedTx?.transaction.effectiveJobContextKey ??
              matchedTx?.transaction.batchContextSnapshot?.key ??
              matchedTx?.transaction.autoPushJobKey ??
              null,
            accountId: matchedTx?.transaction.accountId ?? profile.accountId ?? null,
            roundId: matchedTx?.transaction.roundId ?? null
          }
        )
        const backfilledEvaluations = profile.evaluations.map((ev) => {
          if (ev.pushState.status !== 'succeeded' || isValidIsoTimestamp(ev.pushState.pushedAt)) {
            return ev
          }
          return {
            ...ev,
            pushState: mergeSameRankPushStates(ev.pushState, backfilledPushState)
          }
        })
        const updatedProfile: TalentPoolCandidateProfile = {
          ...profile,
          latestPushState: backfilledPushState,
          evaluations: backfilledEvaluations
        }
        const candidateDir = path.join(this.getRootDir(), 'candidates', entry.dirName)
        await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), updatedProfile)
        index.entries[entryKey] = buildIndexEntryFromProfile(updatedProfile, entry.dirName)
      }

      index.syncedAt = syncedAt
      await this.writeIndex(index)
      this.hydratedOnce = true
      this.lastHydratedLedgerSignature = preLedgerSig

      return {
        syncedAt,
        ledgerFound,
        ledgerResumesArchived,
        roundsScanned,
        candidatesUpdated,
        totalInPool: Object.keys(index.entries).length
      }
    })
  }

  async listTalentPool(filter: TalentPoolFilter = {}): Promise<TalentPoolListResponse> {
    await this.ensureHydratedOnce()
    const index = await this.readIndex()
    let indexUpgraded = false
    for (const [uid, entry] of Object.entries(index.entries)) {
      if (entry.latestEvidence === undefined) {
        const profile = await this.readProfileByDir(entry.dirName)
        if (profile) {
          index.entries[uid] = buildIndexEntryFromProfile(profile, entry.dirName)
          indexUpgraded = true
        }
      }
    }
    if (indexUpgraded) {
      await this.runSerialized(async () => {
        const current = await this.readIndex()
        for (const [uid, upgraded] of Object.entries(index.entries)) {
          if (current.entries[uid] && current.entries[uid].latestEvidence === undefined) {
            current.entries[uid] = upgraded
          }
        }
        await this.writeIndex(current)
      })
    }

    const allEntries = Object.values(index.entries).sort(
      (a, b) => Date.parse(b.lastEvaluatedAt) - Date.parse(a.lastEvaluatedAt)
    )
    const stats = computeTalentPoolStats(allEntries)
    const query = (filter.q ?? '').trim().toLowerCase()
    const jobTitleFilter = (filter.jobTitle ?? '').trim()

    const filtered: TalentPoolIndexEntry[] = []
    for (const entry of allEntries) {
      if (filter.foregroundOnly && !isVisibleInCalibrationWorkbench(entry)) {
        continue
      }
      if (filter.platform && filter.platform !== 'all' && entry.platform !== filter.platform) {
        continue
      }
      if (filter.accountId && filter.accountId !== 'all') {
        const entryAcc = entry.accountId?.trim() || 'default'
        if (entryAcc !== filter.accountId) {
          continue
        }
      }
      if (filter.decision && filter.decision !== 'all' && entry.latestDecision !== filter.decision) {
        continue
      }
      if (filter.humanFilter && filter.humanFilter !== 'all') {
        const judgment = classifyHumanJudgment(entry)
        if (judgment !== filter.humanFilter) {
          continue
        }
      }
      if (jobTitleFilter && jobTitleFilter !== 'all') {
        const entryJob = entry.latestJobTitle?.trim() || ''
        if (entryJob !== jobTitleFilter) {
          continue
        }
      }
      if (filter.onlyWithOriginalResume && !entry.hasOriginalResume) {
        continue
      }
      if (filter.onlyWithAttachment && !entry.attachmentVerified) {
        continue
      }

      if (query) {
        const quickHaystack = [
          entry.uid,
          entry.name,
          entry.company,
          entry.currentTitle,
          entry.education,
          entry.city,
          entry.experienceYears,
          entry.latestJobTitle,
          entry.latestSummary
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()

        if (!quickHaystack.includes(query)) {
          let deepMatched = false
          const profile = await this.readProfileByDir(entry.dirName)
          if (profile) {
            const evalText = profile.evaluations
              .map((ev) =>
                [
                  ev.jobTitle,
                  ev.summary,
                  ev.draftReason,
                  ...ev.gaps,
                  ...ev.evidence.map((item) => `${item.claim} ${item.sourceQuote}`)
                ].join(' ')
              )
              .join(' ')
              .toLowerCase()
            if (evalText.includes(query)) deepMatched = true
          }
          if (!deepMatched && entry.hasOriginalResume) {
            const orig = await this.readOriginalResumeByDir(entry.dirName)
            if (orig) {
              const origText = [
                orig.fullText,
                ...orig.structured.tags,
                ...orig.structured.languages,
                orig.structured.selfDescr ?? ''
              ]
                .join(' ')
                .toLowerCase()
              if (origText.includes(query)) deepMatched = true
            }
          }
          if (!deepMatched) continue
        }
      }

      filtered.push(entry)
    }

    return {
      items: filtered,
      stats,
      syncedAt: index.syncedAt
    }
  }

  private resolveIndexEntry(
    index: TalentPoolIndexFile,
    uidOrKey: string,
    platform?: PlatformId,
    accountId?: string | null
  ): TalentPoolIndexEntry | null {
    const trimmed = uidOrKey.trim()
    if (!trimmed) return null
    const split = splitPlatformPrefixedKey(trimmed)
    const effectivePlatform = platform ?? split.platform
    const explicitAccId =
      typeof accountId === 'string' && accountId.trim() ? accountId.trim() : null
    const cleanAccId = explicitAccId ?? split.accountId

    let directMatch: TalentPoolIndexEntry | null = null
    if (effectivePlatform && cleanAccId) {
      const accScoped = index.entries[toPoolEntryKey(effectivePlatform, split.uid, cleanAccId)]
      if (accScoped && (accScoped.accountId?.trim() || 'default') === cleanAccId) {
        directMatch = accScoped
      }
    }
    if (
      !directMatch &&
      index.entries[trimmed] &&
      (!platform || index.entries[trimmed].platform === platform) &&
      (!cleanAccId || (index.entries[trimmed].accountId?.trim() || 'default') === cleanAccId)
    ) {
      directMatch = index.entries[trimmed]
    } else if (!directMatch && effectivePlatform && (!cleanAccId || cleanAccId === 'default')) {
      const scoped = index.entries[toPoolEntryKey(effectivePlatform, split.uid)]
      if (scoped && (!cleanAccId || (scoped.accountId?.trim() || 'default') === cleanAccId)) {
        directMatch = scoped
      }
    } else if (!directMatch && !cleanAccId) {
      const liepinScoped = index.entries[toPoolEntryKey('liepin', trimmed)]
      if (liepinScoped) directMatch = liepinScoped
    }

    // Short-circuit ONLY when directMatch already satisfies the target account scope AND has a
    // verified original attachment (or when accountId was explicitly scoped and directMatch has full resume).
    // When `cleanAccId` is omitted (unscoped lookup), NEVER let a `default` shell lacking verified attachment
    // shadow a secondary slot (e.g. `slot-2`) that holds a newly archived verified PDF!
    if (
      directMatch &&
      directMatch.attachmentVerified &&
      (directMatch.hasOriginalResume || isCanonicalUserUid(directMatch.uid))
    ) {
      return directMatch
    }

    const rankAndPick = (list: TalentPoolIndexEntry[]): TalentPoolIndexEntry | null => {
      if (list.length === 0) return null
      list.sort((a, b) => {
        const attDiff = Number(b.attachmentVerified) - Number(a.attachmentVerified)
        if (attDiff !== 0) return attDiff
        const origDiff = Number(b.hasOriginalResume) - Number(a.hasOriginalResume)
        if (origDiff !== 0) return origDiff
        const canonDiff = Number(isCanonicalUserUid(b.uid)) - Number(isCanonicalUserUid(a.uid))
        if (canonDiff !== 0) return canonDiff
        const aDefault = (a.accountId?.trim() || 'default') === 'default' ? 1 : 0
        const bDefault = (b.accountId?.trim() || 'default') === 'default' ? 1 : 0
        if (aDefault !== bDefault) return bDefault - aDefault
        return (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
      })
      return list[0]!
    }

    const candidates: TalentPoolIndexEntry[] = []
    for (const entry of Object.values(index.entries)) {
      if (effectivePlatform && entry.platform !== effectivePlatform) continue
      if (
        entry.uid === split.uid ||
        entry.uid === trimmed ||
        entry.candidateRef === split.uid ||
        entry.candidateRef === trimmed ||
        entry.candidateId === split.uid ||
        entry.resumeId === split.uid ||
        Boolean(entry.aliases?.includes(split.uid)) ||
        Boolean(entry.aliases?.includes(trimmed))
      ) {
        candidates.push(entry)
      }
    }
    if (cleanAccId) {
      const exactAccMatches = candidates.filter(
        (e) => (e.accountId?.trim() || 'default') === cleanAccId
      )
      const pickedExact = rankAndPick(exactAccMatches)
      if (pickedExact) return pickedExact
      if (directMatch) return directMatch
      // Safe legacy fallback: ONLY 'default' slot may match legacy records without explicit accountId;
      // secondary slots (e.g. 'slot-2') MUST NEVER borrow 'default'/unscoped archives!
      if (cleanAccId === 'default') {
        const legacyMatches = candidates.filter((e) => !e.accountId || !e.accountId.trim())
        const pickedLegacy = rankAndPick(legacyMatches)
        if (pickedLegacy) return pickedLegacy
      }
      return null
    }
    const pickedAny = rankAndPick(candidates)
    if (pickedAny) return pickedAny
    return directMatch
  }

  private async maybeRepairVerifiedAttachmentMetadata(
    dirName: string,
    attachment: TalentPoolArchivedAttachment
  ): Promise<TalentPoolArchivedAttachment | null> {
    if (attachment.kind !== 'original_attachment' || !attachment.verified) return null
    const currentFilename = attachment.filename || ''
    const currentMime = (attachment.mimeType || '').toLowerCase()
    const ext = path.extname(currentFilename).toLowerCase()
    const needsSniff =
      GENERIC_BINARY_EXTS.has(ext) ||
      !currentMime ||
      currentMime === 'application/octet-stream'
    if (!needsSniff) return null

    const candidateAttachmentsDir = path.join(
      this.getRootDir(),
      'candidates',
      dirName,
      'attachments'
    )
    const probePaths: string[] = []
    if (attachment.archivedPath) {
      const resolved = path.resolve(attachment.archivedPath)
      if (isPathInsideDirectory(resolved, candidateAttachmentsDir)) {
        probePaths.push(resolved)
      }
    }
    if (attachment.localPath && path.isAbsolute(attachment.localPath) && !attachment.localPath.includes('\0')) {
      probePaths.push(attachment.localPath)
    }

    for (const filePath of probePaths) {
      const sniffed = await sniffAttachmentFormatFromFile(filePath)
      if (!sniffed) continue
      const safeName = sanitizeAttachmentFilename(currentFilename || path.basename(filePath))
      const safeExt = path.extname(safeName).toLowerCase()
      const normalizedFilename =
        GENERIC_BINARY_EXTS.has(safeExt) || inferMimeTypeFromFilename(safeName) === 'application/octet-stream'
          ? sanitizeAttachmentFilename(
              `${(safeExt ? safeName.slice(0, -safeExt.length) : safeName) || 'attachment'}${sniffed.ext}`
            )
          : safeName
      if (normalizedFilename === attachment.filename && sniffed.mimeType === attachment.mimeType) {
        return null
      }
      return {
        ...attachment,
        filename: normalizedFilename,
        mimeType: sniffed.mimeType
      }
    }
    return null
  }

  async getTalentPoolCandidate(
    uid: string,
    platform?: PlatformId,
    accountId?: string | null
  ): Promise<TalentPoolCandidateDetail | null> {
    await this.ensureHydratedOnce()
    const index = await this.readIndex()
    const cleanAccId =
      typeof accountId === 'string' && accountId.trim() ? accountId.trim() : null
    const entry = this.resolveIndexEntry(index, uid, platform, cleanAccId)
    if (!entry && cleanAccId && cleanAccId !== 'default') {
      return null
    }
    const dirName = entry?.dirName ?? toSafeTalentDirName(uid)
    const profile = await this.readProfileByDir(dirName)
    if (!profile) return null
    if (platform && profile.platform !== platform) return null
    if (cleanAccId) {
      const profileAccId = profile.accountId?.trim() || 'default'
      if (profileAccId !== cleanAccId) return null
    }
    const originalResume = await this.readOriginalResumeByDir(dirName)
    const repairedAtt = await this.maybeRepairVerifiedAttachmentMetadata(dirName, profile.attachment)
    let normalizedProfile: TalentPoolCandidateProfile = repairedAtt
      ? { ...profile, attachment: repairedAtt }
      : profile
    let normalizedOriginalResume = originalResume
    if (normalizedOriginalResume) {
      // Zero-network read-time backfill for legacy archived resumes (e.g. Zhilian user.phone/email or Liepin baseInfo)
      const rawContact = extractUnlockedContactFieldsFromResumeDetail(
        normalizedProfile.platform,
        normalizedOriginalResume.resumeDetailVo
      )
      if (rawContact) {
        const mergedBaseInfo: OriginalResumeBaseInfo = {
          ...normalizedOriginalResume.structured.baseInfo,
          ...(!normalizedOriginalResume.structured.baseInfo.phone && rawContact.phone
            ? { phone: rawContact.phone }
            : {}),
          ...(!normalizedOriginalResume.structured.baseInfo.email && rawContact.email
            ? { email: rawContact.email }
            : {}),
          ...(!normalizedOriginalResume.structured.baseInfo.wechat && rawContact.wechat
            ? { wechat: rawContact.wechat }
            : {}),
          ...(normalizedOriginalResume.structured.baseInfo.phoneVerified === undefined &&
          rawContact.phoneVerified !== undefined
            ? { phoneVerified: rawContact.phoneVerified }
            : {}),
          ...(normalizedOriginalResume.structured.baseInfo.emailVerified === undefined &&
          rawContact.emailVerified !== undefined
            ? { emailVerified: rawContact.emailVerified }
            : {}),
          ...(normalizedOriginalResume.structured.baseInfo.mobileType === undefined &&
          rawContact.mobileType !== undefined
            ? { mobileType: rawContact.mobileType }
            : {})
        }
        normalizedOriginalResume = {
          ...normalizedOriginalResume,
          structured: {
            ...normalizedOriginalResume.structured,
            baseInfo: mergedBaseInfo
          }
        }
      }
      const backfilledContact = mergeUnlockedContact(
        normalizedProfile.unlockedContact,
        deriveUnlockedContactFromBaseInfo(
          normalizedOriginalResume.structured.baseInfo,
          normalizedOriginalResume.archivedAt
        )
      )
      if (backfilledContact) {
        normalizedProfile = {
          ...normalizedProfile,
          unlockedContact: backfilledContact
        }
      }
    }
    if (
      normalizedProfile.platform === 'zhilian' &&
      normalizedOriginalResume?.structured.baseInfo.city &&
      (!normalizedProfile.city || isNumericZhilianCityCode(normalizedProfile.city))
    ) {
      normalizedProfile = {
        ...normalizedProfile,
        city: normalizedOriginalResume.structured.baseInfo.city
      }
    }
    if (normalizedProfile.platform === 'boss' && normalizedOriginalResume) {
      const bossBase = normalizedOriginalResume.structured.baseInfo
      const bossEdu = summarizeEducationFromStructured(normalizedOriginalResume.structured)
      const nextCompany = normalizedProfile.company ?? bossBase.company ?? null
      const nextTitle = normalizedProfile.currentTitle ?? bossBase.title ?? null
      const nextEducation = normalizedProfile.education ?? bossEdu ?? null
      const nextWorkYears = normalizedProfile.experienceYears ?? bossBase.workYears ?? null
      const nextCity = normalizedProfile.city ?? bossBase.city ?? null
      if (
        nextCompany !== normalizedProfile.company ||
        nextTitle !== normalizedProfile.currentTitle ||
        nextEducation !== normalizedProfile.education ||
        nextWorkYears !== normalizedProfile.experienceYears ||
        nextCity !== normalizedProfile.city
      ) {
        normalizedProfile = {
          ...normalizedProfile,
          company: nextCompany,
          currentTitle: nextTitle,
          education: nextEducation,
          experienceYears: nextWorkYears,
          city: nextCity
        }
      }
    }
    return {
      profile: normalizedProfile,
      originalResume: normalizedOriginalResume
    }
  }

  private async findVerifiedFullResumeInIndex(
    index: TalentPoolIndexFile,
    target: string,
    platform?: PlatformId,
    accountId?: string | null
  ): Promise<TalentPoolIndexEntry | null> {
    const cleanAccId = typeof accountId === 'string' && accountId.trim() ? accountId.trim() : null
    const matchesAccount = (entry: TalentPoolIndexEntry): boolean => {
      if (!cleanAccId) return true
      const entryAcc = entry.accountId?.trim() || 'default'
      return entryAcc === cleanAccId
    }
    const isVerified = (entry: TalentPoolIndexEntry | undefined): entry is TalentPoolIndexEntry =>
      Boolean(
        entry &&
          (!platform || entry.platform === platform) &&
          matchesAccount(entry) &&
          entry.hasOriginalResume === true &&
          (entry.originalResumeCharCount ?? 0) > 0
      )

    const direct = this.resolveIndexEntry(index, target, platform, cleanAccId)
    if (isVerified(direct ?? undefined)) return direct

    const split = splitPlatformPrefixedKey(target)
    const bareTarget = split.uid

    for (const entry of Object.values(index.entries)) {
      if (!isVerified(entry)) continue
      if (
        entry.uid === bareTarget ||
        entry.uid === target ||
        entry.candidateRef === bareTarget ||
        entry.candidateRef === target ||
        entry.candidateId === bareTarget ||
        entry.resumeId === bareTarget
      ) {
        return entry
      }
    }

    // Secondary scan of archived profiles' alias fields (candidateRef / candidateId / resumeId)
    for (const entry of Object.values(index.entries)) {
      if (!isVerified(entry)) continue
      const profile = await this.readProfileByDir(entry.dirName)
      if (!profile) continue
      if (
        profile.uid === bareTarget ||
        profile.uid === target ||
        profile.candidateRef === bareTarget ||
        profile.candidateRef === target ||
        profile.candidateId === bareTarget ||
        profile.resumeId === bareTarget
      ) {
        return entry
      }
      // Legacy BOSS archives saved ephemeral securityId as uid before geekBaseInfo.userId/encryptGeekId extraction.
      // Check archived original-resume.json geekBaseInfo aliases so rotated securityId tokens remain recognized.
      if (entry.platform === 'boss') {
        const archivedResume = await this.readOriginalResumeByDir(entry.dirName)
        const rdv = asRecord(archivedResume?.resumeDetailVo)
        const bossResume = asRecord(rdv?.resume) ?? rdv
        const gbi = asRecord(bossResume?.geekBaseInfo)
        const legacyUserId = asNonEmptyString(gbi?.userId) ?? asNonEmptyString(gbi?.geekId)
        const legacyEncryptGeekId = asNonEmptyString(gbi?.encryptGeekId)
        if (
          (legacyUserId && (legacyUserId === bareTarget || legacyUserId === target)) ||
          (legacyEncryptGeekId &&
            (legacyEncryptGeekId === bareTarget || legacyEncryptGeekId === target))
        ) {
          return entry
        }
      }
    }

    return null
  }

  private async resolveLedgerUidForRef(
    target: string,
    platform: PlatformId = 'liepin',
    accountId?: string | null
  ): Promise<string | null> {
    const ledgerPath = await this.getLedgerFilePathForSlot(platform, accountId)
    try {
      await fs.access(ledgerPath)
    } catch {
      return null
    }
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(ledgerPath, { readOnly: true })
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all() as Array<{ name: string }>
      const tableSet = new Set(tables.map((t) => t.name))
      if (tableSet.has('candidate_sources')) {
        const row = db
          .prepare('SELECT uid FROM candidate_sources WHERE ref = ? OR uid = ? LIMIT 1')
          .get(target, target) as { uid?: string } | undefined
        if (typeof row?.uid === 'string' && row.uid.trim()) {
          return row.uid.trim()
        }
      }
      return null
    } catch {
      return null
    } finally {
      db?.close()
    }
  }

  private async checkPlatformLedgerFullResume(
    platform: PlatformId,
    target: string,
    accountId?: string | null
  ): Promise<VerifiedFullResumeCheckResult | null> {
    if (platform === 'liepin') return null
    const ledgerPath = await this.getLedgerFilePathForSlot(platform, accountId)
    try {
      await fs.access(ledgerPath)
    } catch {
      return null
    }
    let db: DatabaseSync | null = null
    try {
      db = new DatabaseSync(ledgerPath, { readOnly: true })
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all() as Array<{ name: string }>
      const tableSet = new Set(tables.map((t) => t.name))
      if (tableSet.has('actions')) {
        const rows = db
          .prepare(
            "SELECT input, result FROM actions WHERE status = 'confirmed' ORDER BY updated_at DESC LIMIT 200"
          )
          .all() as Array<{ input: string | null; result: string | null }>
        for (const row of rows) {
          if (!row.result) continue
          const inputText = row.input || ''
          if (!inputText.includes(target) && !row.result.includes(target)) continue
          try {
            const inputObj = asRecord(JSON.parse(inputText))
            const resultObj = asRecord(JSON.parse(row.result))
            if (!resultObj) continue
            const kind = asNonEmptyString(inputObj?.kind)?.toLowerCase()
            const inner = asRecord(resultObj.data) ?? resultObj
            const completeness = asRecord(inner.completeness)
            const textLen =
              (typeof completeness?.text === 'string' ? completeness.text.trim().length : 0) ||
              (typeof inner.resumeText === 'string' ? inner.resumeText.trim().length : 0)
            if ((kind === 'resume' || textLen > 0) && textLen > 0) {
              return {
                hasFullResume: true,
                charCount: textLen,
                source: 'platform_ledger'
              }
            }
          } catch {
            // Skip malformed JSON
          }
        }
      }
      return null
    } catch {
      return null
    } finally {
      db?.close()
    }
  }

  /**
   * Verifies whether a candidate (identified by `candidateRef` or `uid`) has a genuine,
   * complete online resume archived in `TalentPoolStore` or the platform's SQLite ledger.
   * Supports both legacy 1-arg `(candidateRefOrUid)` and multi-platform 2-arg `(platform, candidateRefOrUid)`.
   * Card summaries (`cardSummary`) NEVER satisfy this check.
   */
  async hasVerifiedFullOnlineResume(
    platformOrRef: PlatformId | string,
    maybeCandidateRefOrUid?: string,
    accountId?: string | null
  ): Promise<VerifiedFullResumeCheckResult> {
    let platform: PlatformId = 'liepin'
    let target: string

    if (maybeCandidateRefOrUid !== undefined) {
      platform = KNOWN_PLATFORMS.has(platformOrRef as PlatformId)
        ? (platformOrRef as PlatformId)
        : 'liepin'
      target = (maybeCandidateRefOrUid || '').trim()
    } else {
      const split = splitPlatformPrefixedKey(platformOrRef || '')
      platform = split.platform ?? 'liepin'
      target = split.uid.trim()
    }

    if (!target) {
      return { hasFullResume: false, charCount: 0, source: 'none' }
    }

    const cleanAccId = typeof accountId === 'string' && accountId.trim() ? accountId.trim() : null

    // 1. Check already-archived TalentPoolStore index/profiles scoped to this platform & accountId
    const initialIndex = await this.readIndex()
    const directHit = await this.findVerifiedFullResumeInIndex(
      initialIndex,
      target,
      platform,
      cleanAccId
    )
    if (directHit) {
      return {
        hasFullResume: true,
        charCount: directHit.originalResumeCharCount ?? 0,
        source: 'talent_pool'
      }
    }

    if (platform === 'liepin') {
      // 2. Real-time read-only sync from liepin-ledger.sqlite (archives resumeDetailVo / completeness.text snapshots)
      await this.hydrateFromLiepinLedgerAndRounds().catch(() => undefined)
      const refreshedIndex = await this.readIndex()
      const hydratedHit = await this.findVerifiedFullResumeInIndex(
        refreshedIndex,
        target,
        'liepin',
        cleanAccId
      )
      if (hydratedHit) {
        return {
          hasFullResume: true,
          charCount: hydratedHit.originalResumeCharCount ?? 0,
          source: 'liepin_ledger'
        }
      }

      // 3. Resolve alternate candidateRef -> canonical uid via slot-scoped liepin-ledger.sqlite candidate_sources
      const mappedUid = await this.resolveLedgerUidForRef(target, 'liepin', cleanAccId)
      if (mappedUid && mappedUid !== target) {
        const mappedHit = await this.findVerifiedFullResumeInIndex(
          refreshedIndex,
          mappedUid,
          'liepin',
          cleanAccId
        )
        if (mappedHit) {
          return {
            hasFullResume: true,
            charCount: mappedHit.originalResumeCharCount ?? 0,
            source: 'liepin_ledger'
          }
        }
      }
    } else {
      const ledgerHit = await this.checkPlatformLedgerFullResume(platform, target, cleanAccId)
      if (ledgerHit) return ledgerHit

      const mappedUid = await this.resolveLedgerUidForRef(target, platform, cleanAccId)
      if (mappedUid && mappedUid !== target) {
        const mappedHit = await this.findVerifiedFullResumeInIndex(
          initialIndex,
          mappedUid,
          platform,
          cleanAccId
        )
        if (mappedHit) {
          return {
            hasFullResume: true,
            charCount: mappedHit.originalResumeCharCount ?? 0,
            source: 'platform_ledger'
          }
        }
      }
    }

    return { hasFullResume: false, charCount: 0, source: 'none' }
  }

  async resolveArchivedAttachment(
    uid: string,
    platform?: PlatformId,
    accountId?: string | null
  ): Promise<ResolvedArchivedAttachment | null> {
    await this.ensureHydratedOnce()
    const index = await this.readIndex()
    const cleanAccId =
      typeof accountId === 'string' && accountId.trim() ? accountId.trim() : null
    const entry = this.resolveIndexEntry(index, uid, platform, cleanAccId)
    if (!entry && cleanAccId && cleanAccId !== 'default') {
      return null
    }
    const dirName = entry?.dirName ?? toSafeTalentDirName(uid)
    const profile = await this.readProfileByDir(dirName)
    if (!profile) return null
    if (platform && profile.platform !== platform) return null
    if (cleanAccId) {
      const profileAccId = profile.accountId?.trim() || 'default'
      if (profileAccId !== cleanAccId) return null
    }
    if (profile.attachment.kind !== 'original_attachment' || !profile.attachment.verified) {
      return null
    }

    const candidateAttachmentsDir = path.join(
      this.getRootDir(),
      'candidates',
      dirName,
      'attachments'
    )
    const candidatePath = profile.attachment.archivedPath
    if (candidatePath) {
      const resolved = path.resolve(candidatePath)
      if (!isPathInsideDirectory(resolved, candidateAttachmentsDir)) {
        return null
      }
      try {
        const lstat = await fs.lstat(resolved)
        if (!lstat.isSymbolicLink() && lstat.isFile()) {
          const baseFilename = sanitizeAttachmentFilename(
            profile.attachment.filename || path.basename(resolved)
          )
          let filename = baseFilename
          let mimeType = profile.attachment.mimeType || inferMimeTypeFromFilename(baseFilename)
          const ext = path.extname(baseFilename).toLowerCase()
          if (GENERIC_BINARY_EXTS.has(ext) || mimeType === 'application/octet-stream') {
            const sniffed = await sniffAttachmentFormatFromFile(resolved)
            if (sniffed) {
              mimeType = sniffed.mimeType
              const stem = ext ? baseFilename.slice(0, -ext.length) : baseFilename
              filename = sanitizeAttachmentFilename(`${stem || 'attachment'}${sniffed.ext}`)
            }
          }
          return {
            filePath: resolved,
            filename,
            mimeType,
            sha256: profile.attachment.sha256 || '',
            sizeBytes: lstat.size
          }
        }
      } catch {
        // Fall through to verified localPath fallback
      }
    }

    // Fallback to original localPath only if regular file matching verified SHA-256
    const localPath = profile.attachment.localPath
    if (localPath && path.isAbsolute(localPath) && !localPath.includes('\0')) {
      try {
        const lstat = await fs.lstat(localPath)
        if (!lstat.isSymbolicLink() && lstat.isFile()) {
          const bytes = await fs.readFile(localPath)
          const actualSha = createHash('sha256').update(bytes).digest('hex')
          if (
            !profile.attachment.sha256 ||
            profile.attachment.sha256.toLowerCase() === actualSha.toLowerCase()
          ) {
            const { filename, mimeType: sniffedMime } = normalizeAttachmentFilenameWithSniffedFormat(
              profile.attachment.filename || path.basename(localPath),
              bytes
            )
            const mimeType =
              profile.attachment.mimeType && profile.attachment.mimeType !== 'application/octet-stream'
                ? profile.attachment.mimeType
                : sniffedMime
            return {
              filePath: localPath,
              filename,
              mimeType,
              sha256: actualSha,
              sizeBytes: bytes.byteLength
            }
          }
        }
      } catch {
        return null
      }
    }

    return null
  }

  /**
   * Archives a platform official online-resume export file (e.g. Liepin `sphinx.generate-doc` PDF/Word)
   * into a physically isolated `candidates/<dir>/online-export/` directory under `profile.onlineResumeExport`.
   * STRICT STRATEGY 2 REDLINE: NEVER writes to `profile.attachment` or `attachments/`.
   */
  async archiveOnlineResumeExport(
    input: ArchiveOnlineResumeExportInput
  ): Promise<ArchiveOnlineResumeExportResult> {
    return this.runSerialized(async () => {
      const rawLocal = input.localPath.trim()
      if (!rawLocal || !path.isAbsolute(rawLocal) || rawLocal.includes('\0')) {
        const err = new Error('ONLINE_EXPORT_PATH_INVALID: 导出文件路径必须为有效绝对路径') as Error & {
          code?: string
        }
        err.code = 'ONLINE_EXPORT_PATH_INVALID'
        throw err
      }
      const lstat = await fs.lstat(rawLocal)
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        const err = new Error('ONLINE_EXPORT_FILE_INVALID: 导出文件路径不是有效普通文件') as Error & {
          code?: string
        }
        err.code = 'ONLINE_EXPORT_FILE_INVALID'
        throw err
      }
      const bytes = await fs.readFile(rawLocal)
      if (bytes.byteLength === 0) {
        const err = new Error('ONLINE_EXPORT_FILE_EMPTY: 导出的在线简历为空文件') as Error & {
          code?: string
        }
        err.code = 'ONLINE_EXPORT_FILE_EMPTY'
        throw err
      }
      const sniffed = detectAttachmentFormatFromBytes(bytes)
      const validFormat =
        input.format === 'pdf'
          ? sniffed?.ext === '.pdf'
          : sniffed?.ext === '.docx' || sniffed?.ext === '.doc'
      if (!validFormat || !sniffed) {
        const err = new Error(
          `ONLINE_EXPORT_FORMAT_MISMATCH: 导出文件魔数与期望格式 (${input.format}) 不符`
        ) as Error & { code?: string }
        err.code = 'ONLINE_EXPORT_FORMAT_MISMATCH'
        throw err
      }

      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const { filename: safeFilename, mimeType } = normalizeAttachmentFilenameWithSniffedFormat(
        asNonEmptyString(input.filename) ?? path.basename(rawLocal),
        bytes
      )
      const platform = input.platform
      const rawUid = input.uid.trim()
      if (!rawUid) {
        const err = new Error('ONLINE_EXPORT_UID_REQUIRED: 缺少候选人 uid') as Error & {
          code?: string
        }
        err.code = 'ONLINE_EXPORT_UID_REQUIRED'
        throw err
      }

      const index = await this.readIndex()
      const incomingAccountId = asNonEmptyString(input.accountId)
      const matchedKey = this.findMatchingEntryKeyInIndex(index, {
        platform,
        accountId: incomingAccountId ?? undefined,
        uid: rawUid
      })
      const matchedEntry = matchedKey ? index.entries[matchedKey] : undefined
      const canonicalUid = matchedEntry?.uid ?? rawUid
      const resolvedAccountId = incomingAccountId ?? matchedEntry?.accountId ?? null
      const entryKey = toPoolEntryKey(platform, canonicalUid, resolvedAccountId)
      const existingEntry = index.entries[entryKey] ?? matchedEntry
      const dirName =
        existingEntry?.dirName ??
        toSafeTalentDirName(
          platform === 'liepin' && (!resolvedAccountId || resolvedAccountId === 'default')
            ? canonicalUid
            : entryKey
        )
      const candidateDir = path.join(this.getRootDir(), 'candidates', dirName)
      const exportDir = path.join(candidateDir, 'online-export')
      await ensureDir0700(exportDir)

      const targetPath = path.join(exportDir, `${sha256.slice(0, 16)}__${safeFilename}`)
      if (!isPathInsideDirectory(targetPath, exportDir)) {
        const err = new Error('ONLINE_EXPORT_PATH_UNSAFE: 导出目标路径非法') as Error & {
          code?: string
        }
        err.code = 'ONLINE_EXPORT_PATH_UNSAFE'
        throw err
      }
      await atomicWriteBuffer0600(targetPath, bytes)

      const nowIso = new Date().toISOString()
      const existingProfile = await this.readProfileByDir(dirName)
      const resolvedSource: OnlineResumeExportSource =
        input.source ??
        (platform === 'zhilian' ? 'zhilian_official_save_local' : 'liepin_sphinx_generate_doc')
      const existingExport = existingProfile?.onlineResumeExport
      const isSameVerifiedExport = Boolean(
        existingExport?.kind === 'platform_online_export' &&
          existingExport.verified &&
          existingExport.sha256 === sha256 &&
          existingExport.format === input.format &&
          isValidIsoTimestamp(existingExport.archivedAt)
      )
      const exportArchivedAt = isSameVerifiedExport ? existingExport!.archivedAt! : nowIso
      const onlineResumeExport: TalentPoolOnlineResumeExport = {
        kind: 'platform_online_export',
        format: input.format,
        verified: true,
        filename: safeFilename,
        localPath: rawLocal,
        archivedPath: targetPath,
        sha256,
        sizeBytes: bytes.byteLength,
        mimeType,
        source: resolvedSource,
        archivedAt: exportArchivedAt,
        sourceResumeSha256:
          asNonEmptyString(input.sourceResumeSha256) ??
          existingProfile?.originalResumeSha256 ??
          null,
        ...(typeof input.containsContactInfo === 'boolean'
          ? { containsContactInfo: input.containsContactInfo }
          : {})
      }

      const candidateProfile: TalentPoolCandidateProfile = existingProfile
        ? {
            ...existingProfile,
            onlineResumeExport,
            updatedAt: existingProfile.updatedAt
          }
        : {
            schemaVersion: 1,
            uid: canonicalUid,
            platform,
            ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
            ...(asNonEmptyString(input.accountLabel)
              ? { accountLabel: asNonEmptyString(input.accountLabel) }
              : {}),
            candidateRef: null,
            candidateId: null,
            resumeId: null,
            encodeUsercId: canonicalUid.startsWith('user:')
              ? canonicalUid.slice('user:'.length)
              : null,
            name: canonicalUid,
            city: null,
            education: null,
            experienceYears: null,
            currentTitle: null,
            company: null,
            salary: null,
            latestDecision: null,
            latestScore: null,
            latestJobKey: null,
            latestJobTitle: null,
            latestRoundId: null,
            latestSummary: null,
            latestDraftReason: null,
            latestPushState: null,
            evaluationCount: 0,
            evaluations: [],
            hasOriginalResume: false,
            originalResumeSha256: null,
            originalResumeCharCount: null,
            originalResumeArchivedAt: null,
            onlineResumeExport,
            attachment: emptyArchivedAttachment(),
            firstSeenAt: nowIso,
            lastEvaluatedAt: nowIso,
            updatedAt: nowIso
          }

      const profileUnchanged = Boolean(
        existingProfile && areProfilesSubstantivelyEqual(existingProfile, candidateProfile)
      )
      const profile: TalentPoolCandidateProfile = profileUnchanged
        ? existingProfile!
        : existingProfile
          ? { ...candidateProfile, updatedAt: nowIso }
          : candidateProfile

      if (!profileUnchanged) {
        await atomicWriteJson0600(path.join(candidateDir, 'profile.json'), profile)
      }
      const nextEntry = buildIndexEntryFromProfile(profile, dirName)
      if (!profileUnchanged || !index.entries[entryKey] || !deepEqualJson(index.entries[entryKey], nextEntry)) {
        index.entries[entryKey] = nextEntry
        await this.writeIndex(index)
      }

      return {
        uid: canonicalUid,
        platform,
        onlineResumeExport
      }
    })
  }

  /**
   * Resolves ONLY a physically isolated `candidates/<dir>/online-export/` file.
   * Never falls back to `attachments/`. Rejects symlinks and path traversal.
   */
  async resolveArchivedOnlineResumeExport(
    uid: string,
    platform?: PlatformId,
    accountId?: string | null
  ): Promise<ResolvedArchivedOnlineResumeExport | null> {
    await this.ensureHydratedOnce()
    const index = await this.readIndex()
    const cleanAccId =
      typeof accountId === 'string' && accountId.trim() ? accountId.trim() : null
    const entry = this.resolveIndexEntry(index, uid, platform, cleanAccId)
    if (!entry && cleanAccId && cleanAccId !== 'default') {
      return null
    }
    const dirName = entry?.dirName ?? toSafeTalentDirName(uid)
    const profile = await this.readProfileByDir(dirName)
    if (!profile) return null
    if (platform && profile.platform !== platform) return null
    if (cleanAccId) {
      const profileAccId = profile.accountId?.trim() || 'default'
      if (profileAccId !== cleanAccId) return null
    }
    const exp = profile.onlineResumeExport
    if (!exp || exp.kind !== 'platform_online_export' || !exp.verified || !exp.archivedPath) {
      return null
    }

    const candidateExportDir = path.join(this.getRootDir(), 'candidates', dirName, 'online-export')
    const resolved = path.resolve(exp.archivedPath)
    if (!isPathInsideDirectory(resolved, candidateExportDir)) {
      return null
    }
    try {
      const lstat = await fs.lstat(resolved)
      if (lstat.isSymbolicLink() || !lstat.isFile()) return null
      const filename = sanitizeAttachmentFilename(exp.filename || path.basename(resolved))
      const mimeType = exp.mimeType || inferMimeTypeFromFilename(filename)
      return {
        filePath: resolved,
        filename,
        mimeType,
        sha256: exp.sha256 || '',
        sizeBytes: lstat.size,
        format: exp.format
      }
    } catch {
      return null
    }
  }

  /**
   * Local-only read-only helper extracting allowlisted `https://*.zhaopin.com` / `https://*.zhaopin.cn`
   * `/URI` contact/action links from an archived Zhilian official PDF.
   * NEVER persisted in `index.json` or logs, and NEVER exposed to Bot / `[DINGTALK_HM_SESSION]` / `@xs` tools.
   */
  async extractArchivedZhilianOnlineExportContactUrls(
    uid: string,
    accountId?: string | null
  ): Promise<string[]> {
    const resolved = await this.resolveArchivedOnlineResumeExport(uid, 'zhilian', accountId)
    if (!resolved || resolved.format !== 'pdf' || resolved.mimeType !== 'application/pdf') {
      return []
    }
    try {
      const bytes = await fs.readFile(resolved.filePath)
      return extractAllowlistedZhaopinPdfContactUrls(bytes)
    } catch {
      return []
    }
  }
}

const ALLOWED_ZHAOPIN_PDF_LINK_SUFFIXES = ['zhaopin.com', 'zhaopin.cn'] as const

function isAllowedZhaopinContactUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 2000) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) {
      return null
    }
    const host = parsed.hostname.toLowerCase()
    const allowed = ALLOWED_ZHAOPIN_PDF_LINK_SUFFIXES.some(
      (suffix) => host === suffix || host.endsWith(`.${suffix}`)
    )
    return allowed ? parsed.href : null
  } catch {
    return null
  }
}

/**
 * Pure read-only PDF `/URI` extractor returning strictly allowlisted `https://*.zhaopin.com` /
 * `https://*.zhaopin.cn` links (deduped, capped at 4) for local HR desktop convenience.
 */
export function extractAllowlistedZhaopinPdfContactUrls(bytes: Buffer): string[] {
  if (!Buffer.isBuffer(bytes) || bytes.byteLength < 5) return []
  if (bytes.subarray(0, 5).toString('latin1') !== '%PDF-') return []

  const found: string[] = []
  const seen = new Set<string>()
  const addRaw = (raw: string) => {
    if (found.length >= 4) return
    const normalized = isAllowedZhaopinContactUrl(raw)
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized)
      found.push(normalized)
    }
  }
  const scanText = (text: string) => {
    for (const m of text.matchAll(/\/URI\s*\(([^)]{1,2000})\)/g)) {
      const unescaped = (m[1] ?? '').replace(/\\([()\\])/g, '$1')
      addRaw(unescaped)
      if (found.length >= 4) return
    }
    for (const m of text.matchAll(/\/URI\s*<([0-9a-fA-F]{2,4000})>/g)) {
      try {
        addRaw(Buffer.from(m[1] ?? '', 'hex').toString('utf8'))
      } catch {
        // Ignore malformed hex string
      }
      if (found.length >= 4) return
    }
  }

  scanText(bytes.toString('latin1'))
  if (found.length >= 4) return found

  // Scan FlateDecode object streams (bounded to avoid decompression bombs)
  const streamToken = Buffer.from('stream')
  const endStreamToken = Buffer.from('endstream')
  let pos = 0
  let streamsScanned = 0
  while (pos < bytes.length && streamsScanned < 64 && found.length < 4) {
    const sIdx = bytes.indexOf(streamToken, pos)
    if (sIdx === -1) break
    let dataStart = sIdx + 6
    if (bytes[dataStart] === 0x0d && bytes[dataStart + 1] === 0x0a) dataStart += 2
    else if (bytes[dataStart] === 0x0a) dataStart += 1
    else {
      pos = dataStart
      continue
    }
    const eIdx = bytes.indexOf(endStreamToken, dataStart)
    if (eIdx === -1) break
    let slice = bytes.subarray(dataStart, eIdx)
    while (slice.length > 0 && (slice[slice.length - 1] === 0x0a || slice[slice.length - 1] === 0x0d)) {
      slice = slice.subarray(0, slice.length - 1)
    }
    streamsScanned += 1
    if (slice.length > 0 && slice.length <= 2 * 1024 * 1024) {
      try {
        const inflated = zlib.inflateSync(slice, { maxOutputLength: 4 * 1024 * 1024 })
        scanText(inflated.toString('latin1'))
      } catch {
        // Ignore non-FlateDecode streams
      }
    }
    pos = eIdx + 9
  }

  return found
}
