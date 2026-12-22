import { inspectStartup } from '../../../bin/desktop-startup.mjs'
import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { CaptureBatchActivityStage, PlatformId } from '../../shared/types.js'
import type { AutoZhiyuPushService } from './auto-zhiyu-push-service.js'
import type { CaptureBatchStore } from './capture-batch-store.js'
import type { TalentPoolStore } from './talent-pool-store.js'

export interface ShellSourcingInspection {
  platform: PlatformId
  stage: CaptureBatchActivityStage
  label: string
  watchPaths: string[]
  jobTitleHint: string | null
  scriptPath: string | null
}

export interface IngestResumeJsonFilesInput {
  platform: PlatformId
  paths: readonly string[]
  talentPoolStore: TalentPoolStore
  captureBatchStore: CaptureBatchStore
  autoZhiyuPushService?: AutoZhiyuPushService
  sessionId?: string | null
  jobTitle?: string | null
  roundId?: string | null
  sinceMs?: number | null
  alreadyIngestedKeys?: Set<string>
  maxDepth?: number
  deterministicDirBatch?: boolean
}

export interface IngestResumeJsonFilesResult {
  platform: PlatformId
  batchId: string | null
  importedCount: number
  skippedCount: number
  uids: string[]
}

const SHELL_LIKE_TOOL_NAME_RE =
  /^(?:bash|bash_persistent|pwsh|pwsh_persistent|powershell|run_code|sh|zsh|shell|exec|execute|terminal|cmd|run_command|run_shell|command_execution|shell_exec|run_terminal)$/i

const PLATFORM_CLI_PATTERNS: ReadonlyArray<{ platform: PlatformId; regex: RegExp }> = [
  {
    platform: 'zhilian',
    regex: /\b(?:recruit-zhilian(?:\.mjs)?|zhilian\/bin\/recruit-zhilian\.mjs)\b/i
  },
  {
    platform: 'liepin',
    regex: /\b(?:recruit-liepin(?:\.mjs)?|liepin\/(?:bin\/recruit-liepin|scripts\/cli)\.mjs)\b/i
  },
  {
    platform: 'boss',
    regex: /\b(?:recruit-boss(?:\.mjs)?|boss\/bin\/recruit-boss\.mjs)\b/i
  },
  {
    platform: '51job',
    regex: /\b(?:recruit-51job(?:\.mjs)?|51job\/bin\/recruit-51job\.mjs)\b/i
  }
]

const IGNORED_JSON_BASENAMES = new Set([
  'index.json',
  'meta.json',
  'summary.json',
  'cursors.json',
  'config.json',
  'manifest.json',
  'package.json',
  'package-lock.json',
  'tsconfig.json'
])

const IGNORED_SUBDIR_NAMES = new Set([
  'history',
  'in',
  'input',
  'inputs',
  'conversations',
  'inbox',
  'node_modules',
  '.git',
  'tmp',
  'logs'
])

const MAX_SCRIPT_INSPECT_BYTES = 16 * 1024

function asRecord(val: unknown): Record<string, unknown> | null {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return null
  return val as Record<string, unknown>
}

function asNonEmptyString(val: unknown): string | null {
  if (typeof val !== 'string') return null
  const trimmed = val.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isShellLikeToolName(toolName: string): boolean {
  const normalized = toolName.trim().toLowerCase()
  if (SHELL_LIKE_TOOL_NAME_RE.test(normalized)) return true
  return /(?:^|[_.-])(?:bash|pwsh|powershell|shell|exec|terminal|command|run_code)(?:$|[_.-])/.test(
    normalized
  )
}

function extractCommandStrings(args: Record<string, unknown> | undefined): {
  commandText: string
  cwd: string | null
} {
  if (!args) return { commandText: '', cwd: null }
  const parts: string[] = []
  for (const key of ['command', 'cmd', 'script', 'code', 'CommandLine', 'input']) {
    const val = args[key]
    if (typeof val === 'string' && val.trim()) {
      parts.push(val.trim())
    }
  }
  if (parts.length === 0) {
    for (const val of Object.values(args)) {
      if (typeof val === 'string' && val.trim()) {
        parts.push(val.trim())
      }
    }
  }
  const cwd =
    asNonEmptyString(args.cwd) ??
    asNonEmptyString(args.workdir) ??
    asNonEmptyString(args.workingDirectory) ??
    asNonEmptyString(args.workingDir) ??
    asNonEmptyString(args.dir) ??
    null
  return { commandText: parts.join('\n'), cwd }
}

function expandHome(rawPath: string): string {
  if (rawPath === '~') return os.homedir()
  if (rawPath.startsWith('~/')) return path.join(os.homedir(), rawPath.slice(2))
  return rawPath
}

function stripSurroundingQuotes(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function resolveMaybeRelativePath(rawPath: string, baseDir: string | null): string | null {
  const cleaned = stripSurroundingQuotes(rawPath).trim()
  if (!cleaned) return null
  const expanded = expandHome(cleaned)
  if (path.isAbsolute(expanded)) return path.normalize(expanded)
  if (baseDir) return path.resolve(baseDir, expanded)
  return path.resolve(expanded)
}

function extractReferencedScriptPaths(commandText: string, baseDir: string | null): string[] {
  const found = new Set<string>()
  const re =
    /(?:^|[\s;&|(])(?:(?:bash|sh|zsh|node)\s+(?:-[A-Za-z]+\s+)*)?(["']?([~/.A-Za-z0-9_@+-][^\s"'`;&|<>()]*\.(?:sh|bash|zsh|mjs|cjs|js))["']?)/g
  let m: RegExpExecArray | null
  while ((m = re.exec(commandText)) !== null) {
    const candidate = m[2]
    if (!candidate) continue
    // Skip CLI binaries themselves (we don't want to read recruiting-skills CLI source)
    if (/recruit-(?:liepin|boss|zhilian|51job)(?:\.mjs)?$/i.test(candidate)) continue
    const resolved = resolveMaybeRelativePath(candidate, baseDir)
    if (resolved) found.add(resolved)
  }
  return [...found]
}

function readScriptPrefixSync(filePath: string): string | null {
  try {
    const stat = fsSync.statSync(filePath)
    if (!stat.isFile()) return null
    const fd = fsSync.openSync(filePath, 'r')
    try {
      const length = Math.min(stat.size, MAX_SCRIPT_INSPECT_BYTES)
      const buf = Buffer.alloc(length)
      const bytesRead = fsSync.readSync(fd, buf, 0, length, 0)
      return buf.subarray(0, bytesRead).toString('utf8')
    } finally {
      fsSync.closeSync(fd)
    }
  } catch {
    return null
  }
}

function parseStaticShellVars(text: string): Map<string, string> {
  const vars = new Map<string, string>()
  vars.set('HOME', os.homedir())
  const lines = text.split(/\r?\n/)
  const assignRe = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.+?)\s*$/
  for (const line of lines) {
    if (/^\s*#/.test(line)) continue
    const m = assignRe.exec(line)
    if (!m) continue
    const name = m[1]!
    // Strip trailing inline comment outside quotes roughly
    let rawVal = m[2]!.trim()
    if (!rawVal.startsWith('"') && !rawVal.startsWith("'")) {
      rawVal = rawVal.split(/\s+#/)[0]!.trim()
    }
    const unquoted = stripSurroundingQuotes(rawVal)
    // Skip command substitutions like $(...) or backticks
    if (unquoted.includes('$(') || unquoted.includes('`')) continue
    vars.set(name, expandHome(unquoted))
  }

  // Iteratively expand $VAR and ${VAR} up to 3 passes (purely static)
  for (let pass = 0; pass < 3; pass += 1) {
    for (const [k, v] of vars.entries()) {
      const expanded = expandShellVars(v, vars)
      if (expanded !== v) vars.set(k, expanded)
    }
  }
  return vars
}

function expandShellVars(value: string, vars: ReadonlyMap<string, string>): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, braced, plain) => {
    const varName = (braced || plain) as string
    return vars.has(varName) ? vars.get(varName)! : full
  })
}

function detectPlatformInText(text: string): PlatformId | null {
  for (const item of PLATFORM_CLI_PATTERNS) {
    if (item.regex.test(text)) return item.platform
  }
  return null
}

function detectSourcingStageInText(
  text: string
): { stage: CaptureBatchActivityStage; label: string } | null {
  const cliLineRe =
    /(?:recruit-(?:zhilian|liepin|boss|51job)(?:\.mjs)?|(?:zhilian|liepin|boss|51job)\/(?:bin\/recruit-[a-z0-9]+|scripts\/cli)\.mjs)([^\n;&|]*)/gi
  let hasResume = false
  let hasAttachments = false
  let hasSearch = false
  let hasInbox = false
  let hasRecommend = false

  let m: RegExpExecArray | null
  while ((m = cliLineRe.exec(text)) !== null) {
    const rest = (m[1] ?? '').trim()
    if (!rest) continue
    if (/\b(?:whoami|jobs|quota|doctor|help|capabilities)\b/i.test(rest)) {
      continue
    }
    if (/\bsearch\b/i.test(rest) && (/\bsearch\s+(?:schema|build|validate|dictionary|preset|apply)\b/i.test(rest) || /--schema-only\b/i.test(rest))) {
      continue
    }
    if (/\b(?:resume|resume-batch)\b/i.test(rest)) {
      hasResume = true
    } else if (/\b(?:attachments|download)\b/i.test(rest)) {
      hasAttachments = true
    } else if (/\b(?:inbox|unread|conversations|history)\b/i.test(rest)) {
      hasInbox = true
    } else if (/\brecommend\b/i.test(rest)) {
      hasRecommend = true
    } else if (/\bsearch\b/i.test(rest)) {
      hasSearch = true
    }
  }

  if (hasResume) return { stage: 'capturing_resumes', label: '正在抓取简历' }
  if (hasAttachments) return { stage: 'checking_attachments', label: '正在核验原件附件' }
  if (hasSearch) return { stage: 'searching', label: '正在检索候选人' }
  if (hasInbox) return { stage: 'browsing', label: '正在查看未读沟通名单' }
  if (hasRecommend) return { stage: 'browsing', label: '正在翻阅推荐名单' }
  return null
}

function extractWatchPaths(
  combinedText: string,
  vars: ReadonlyMap<string, string>,
  baseDir: string | null,
  scriptPath: string | null
): string[] {
  const paths = new Set<string>()

  const addResolved = (raw: string) => {
    const expanded = expandShellVars(stripSurroundingQuotes(raw), vars)
    if (!expanded) return
    // If an unresolved loop variable remains (e.g. `/dir/resume/$uid.json`), take static parent prefix
    if (expanded.includes('$')) {
      const staticPrefix = expanded.split('$')[0] ?? ''
      const dirPart = staticPrefix.endsWith('/')
        ? staticPrefix.replace(/\/+$/, '')
        : path.dirname(staticPrefix)
      if (dirPart && dirPart !== '.' && dirPart !== '/') {
        const resolved = resolveMaybeRelativePath(dirPart, baseDir)
        if (resolved) paths.add(resolved)
      }
      return
    }
    const resolved = resolveMaybeRelativePath(expanded, baseDir)
    if (!resolved) return
    paths.add(resolved)
  }

  // 1. Explicit `--out <path>` / `-o <path>` targets
  const outRe = /(?:--out|-o)\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|<>()]+))/g
  let m: RegExpExecArray | null
  while ((m = outRe.exec(combinedText)) !== null) {
    const target = m[1] ?? m[2] ?? m[3]
    if (target) addResolved(target)
  }

  // 2. Shell variable assignments pointing to capture/resume/attachment folders (e.g. BASE=..., R=$BASE/resume)
  for (const [varName, val] of vars.entries()) {
    if (varName === 'HOME' || !val || val.includes('$')) continue
    const looksLikePath = val.startsWith('/') || val.startsWith('./') || val.startsWith('../')
    if (!looksLikePath) continue
    if (
      /(?:^|\/)(?:resume|resumes|attachments|附件简历)$/i.test(val) ||
      /capture|resume|attach|out|base/i.test(varName)
    ) {
      const resolved = resolveMaybeRelativePath(val, baseDir)
      if (resolved) {
        paths.add(resolved)
        // If BASE dir was declared, also watch `<BASE>/resume`, `<BASE>/resumes`, `<BASE>/attachments`, `<BASE>/附件简历`
        if (!/(?:^|\/)(?:resume|resumes|attachments|附件简历)$/i.test(resolved)) {
          paths.add(path.join(resolved, 'resume'))
          paths.add(path.join(resolved, 'resumes'))
          paths.add(path.join(resolved, 'attachments'))
          paths.add(path.join(resolved, '附件简历'))
        }
      }
    }
  }

  // 3. Script sibling `resume/` / `resumes/` / `attachments/` / `附件简历/` directories
  if (scriptPath) {
    const scriptDir = path.dirname(scriptPath)
    paths.add(path.join(scriptDir, 'resume'))
    paths.add(path.join(scriptDir, 'resumes'))
    paths.add(path.join(scriptDir, 'attachments'))
    paths.add(path.join(scriptDir, '附件简历'))
  }

  // 4. Fallback: if baseDir has an existing `resume`/`resumes`/`attachments`/`附件简历` subdir, include it
  if (baseDir && paths.size === 0) {
    for (const sub of ['resume', 'resumes', 'attachments', '附件简历']) {
      const candidate = path.join(baseDir, sub)
      if (fsSync.existsSync(candidate)) {
        paths.add(candidate)
      }
    }
  }

  return [...paths]
}

/**
 * Inspects a Shell/bash tool invocation (and any referenced local script file up to 16 KB)
 * to detect platform CLI sourcing/resume commands without executing anything.
 * Strictly zero-noise: returns `null` for non-recruiting commands and non-sourcing CLI subcommands
 * (`whoami`, `jobs`, `quota`, `doctor`, `help`, `capabilities`, `search --schema-only`).
 */
export function inspectShellSourcingCommand(
  toolName: string,
  args?: Record<string, unknown>,
  workspaceDir?: string | null
): ShellSourcingInspection | null {
  if (!isShellLikeToolName(toolName)) return null
  const { commandText, cwd } = extractCommandStrings(args)
  if (!commandText) return null

  const effectiveBaseDir = cwd ?? asNonEmptyString(workspaceDir) ?? null
  const scriptPaths = extractReferencedScriptPaths(commandText, effectiveBaseDir)

  let inspectedScriptPath: string | null = null
  const textChunks = [commandText]
  for (const scriptPath of scriptPaths) {
    const content = readScriptPrefixSync(scriptPath)
    if (content) {
      if (!inspectedScriptPath) inspectedScriptPath = scriptPath
      textChunks.push(content)
    }
  }

  const combinedText = textChunks.join('\n')
  const platform = detectPlatformInText(combinedText)
  if (!platform) return null

  const stageInfo = detectSourcingStageInText(combinedText)
  if (!stageInfo) return null

  const vars = parseStaticShellVars(combinedText)
  const watchPaths = extractWatchPaths(
    combinedText,
    vars,
    effectiveBaseDir ?? (inspectedScriptPath ? path.dirname(inspectedScriptPath) : null),
    inspectedScriptPath
  )

  return {
    platform,
    stage: stageInfo.stage,
    label: stageInfo.label,
    watchPaths,
    jobTitleHint: null,
    scriptPath: inspectedScriptPath
  }
}

/**
 * Strictly validates that a parsed JSON object is a real platform candidate resume detail payload
 * (filtering out `index.json`, `history/*.json`, `conversations/*.json`, `in/*.json`, etc.).
 */
export function isValidPlatformResumePayload(platform: PlatformId, raw: unknown): boolean {
  const obj = asRecord(raw)
  if (!obj) return false

  // Reject conversation/message history payloads or plain candidate list envelopes
  const inner = asRecord(obj.data) ?? obj
  if (Array.isArray(inner.messages) && !asRecord(inner.resume) && !asRecord(inner.detail)) {
    return false
  }
  if (
    Array.isArray(inner.conversations) &&
    !asRecord(inner.resume) &&
    !asRecord(inner.detail)
  ) {
    return false
  }

  const responseObj = asRecord(inner.response)
  const responseData = asRecord(responseObj?.data)

  if (platform === 'zhilian') {
    const resumeObj = asRecord(responseData?.resume) ?? asRecord(inner.resume)
    if (!resumeObj || Object.keys(resumeObj).length === 0) return false
    const hasResumeContent =
      Boolean(asRecord(responseData?.user)) ||
      Boolean(asRecord(inner.user)) ||
      Array.isArray(resumeObj.workExperiences) ||
      Array.isArray(resumeObj.educationExperiences) ||
      Array.isArray(resumeObj.purposes) ||
      Boolean(asRecord(resumeObj.baseInfo)) ||
      Boolean(asNonEmptyString(resumeObj.resumeNumber)) ||
      Boolean(asNonEmptyString(resumeObj.id)) ||
      Boolean(asNonEmptyString(resumeObj.name))
    return hasResumeContent
  }

  if (platform === 'liepin') {
    const detailObj = asRecord(inner.detail)
    const resumeDetailVo = asRecord(detailObj?.resumeDetailVo) ?? asRecord(inner.resumeDetailVo)
    const completeness = asRecord(inner.completeness)
    return Boolean(
      (resumeDetailVo && Object.keys(resumeDetailVo).length > 0) ||
        (typeof completeness?.text === 'string' && completeness.text.trim().length > 0)
    )
  }

  // BOSS / 51job
  const detailCandidate =
    asRecord(inner.detail) ??
    asRecord(inner.geekDetail) ??
    asRecord(inner.resume) ??
    asRecord(responseData?.detail) ??
    asRecord(responseData?.resume)
  if (detailCandidate && Object.keys(detailCandidate).length > 0) {
    return true
  }
  const explicitText =
    asNonEmptyString(inner.resumeText) ??
    asNonEmptyString(inner.fullText) ??
    asNonEmptyString(asRecord(inner.completeness)?.text)
  return Boolean(explicitText)
}

interface SiblingIndexLookupEntry {
  uid: string | null
  name: string | null
  jobTitle: string | null
  jobId: string | null
}

const ATTACHMENT_FILE_EXT_RE = /\.(?:pdf|docx?)$/i

function isAttachmentFilePath(filePath: string): boolean {
  return ATTACHMENT_FILE_EXT_RE.test(filePath)
}

function extractDownloadAttachmentRefFromJson(
  raw: unknown,
  jsonFilePath: string
): {
  localPath: string
  filename: string
  uidHint: string | null
  nameHint: string | null
  jobId: string | null
  jobTitle: string | null
  capturedAt: string | null
} | null {
  const root = asRecord(raw)
  if (!root) return null
  const inner = asRecord(root.data) ?? root
  const requestObj = asRecord(inner.request) ?? asRecord(root.request)

  const pickFilePath = (obj: Record<string, unknown> | null): string | null => {
    if (!obj) return null
    for (const key of ['savedPath', 'localPath', 'filePath', 'outputPath', 'saved', 'path', 'file']) {
      const val = asNonEmptyString(obj[key])
      if (val && isAttachmentFilePath(val)) return val
    }
    return null
  }

  let rawTargetPath =
    pickFilePath(inner) ??
    pickFilePath(asRecord(inner.file)) ??
    pickFilePath(root)
  if (!rawTargetPath) {
    const attList = Array.isArray(inner.attachments)
      ? inner.attachments
      : Array.isArray(root.attachments)
        ? root.attachments
        : []
    for (const item of attList) {
      const p = pickFilePath(asRecord(item))
      if (p) {
        rawTargetPath = p
        break
      }
    }
  }
  if (!rawTargetPath) return null

  const resolvedLocalPath = path.isAbsolute(expandHome(rawTargetPath))
    ? path.normalize(expandHome(rawTargetPath))
    : path.resolve(path.dirname(jsonFilePath), rawTargetPath)

  const fileStem = path.basename(jsonFilePath, path.extname(jsonFilePath)).trim() || null
  const attStem = path.basename(resolvedLocalPath, path.extname(resolvedLocalPath)).trim() || null
  const uidHint =
    asNonEmptyString(inner.uid) ??
    asNonEmptyString(inner.userId) ??
    asNonEmptyString(requestObj?.uid) ??
    asNonEmptyString(requestObj?.userId) ??
    asNonEmptyString(requestObj?.candidateRef) ??
    asNonEmptyString(requestObj?.resumeNumber) ??
    fileStem ??
    attStem

  const nameHint =
    asNonEmptyString(inner.name) ??
    asNonEmptyString(inner.candidateName) ??
    asNonEmptyString(requestObj?.name) ??
    asNonEmptyString(requestObj?.candidateName)

  const jobId =
    asNonEmptyString(inner.jobId) ??
    asNonEmptyString(inner.jobNumber) ??
    asNonEmptyString(requestObj?.jobNumber) ??
    asNonEmptyString(requestObj?.jobId)

  const jobTitle =
    asNonEmptyString(inner.jobTitle) ??
    asNonEmptyString(inner.jobName) ??
    asNonEmptyString(requestObj?.jobTitle) ??
    asNonEmptyString(requestObj?.jobName)

  const capturedAt =
    asNonEmptyString(root.fetchedAt) ??
    asNonEmptyString(inner.fetchedAt) ??
    asNonEmptyString(inner.downloadedAt) ??
    asNonEmptyString(root.archivedAt)

  const filename =
    asNonEmptyString(inner.filename) ??
    asNonEmptyString(inner.fileName) ??
    path.basename(resolvedLocalPath)

  return {
    localPath: resolvedLocalPath,
    filename,
    uidHint,
    nameHint,
    jobId,
    jobTitle,
    capturedAt
  }
}

async function loadSiblingIndexLookup(
  filePath: string,
  cache: Map<string, Map<string, SiblingIndexLookupEntry> | null>
): Promise<Map<string, SiblingIndexLookupEntry> | null> {
  const dir = path.dirname(filePath)
  const parentDir = path.dirname(dir)
  const candidateIndexPaths = [path.join(dir, 'index.json'), path.join(parentDir, 'index.json')]

  for (const idxPath of candidateIndexPaths) {
    if (cache.has(idxPath)) {
      const cached = cache.get(idxPath) ?? null
      if (cached) return cached
      continue
    }
    try {
      const raw = await fs.readFile(idxPath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      const rows: unknown[] = Array.isArray(parsed)
        ? parsed
        : Array.isArray(asRecord(parsed)?.items)
          ? (asRecord(parsed)!.items as unknown[])
          : Array.isArray(asRecord(parsed)?.candidates)
            ? (asRecord(parsed)!.candidates as unknown[])
            : []
      if (rows.length === 0) {
        cache.set(idxPath, null)
        continue
      }
      const lookup = new Map<string, SiblingIndexLookupEntry>()
      for (const row of rows) {
        const rec = asRecord(row)
        if (!rec) continue
        const uid =
          asNonEmptyString(rec.uid) ??
          asNonEmptyString(rec.userId) ??
          asNonEmptyString(rec.id) ??
          null
        const name =
          asNonEmptyString(rec.name) ??
          asNonEmptyString(rec.candidateName) ??
          asNonEmptyString(rec.userName) ??
          null
        const jobTitle =
          asNonEmptyString(rec.jobTitle) ??
          asNonEmptyString(rec.jobName) ??
          asNonEmptyString(rec.positionName) ??
          null
        const jobId =
          asNonEmptyString(rec.jobNumber) ??
          asNonEmptyString(rec.jobId) ??
          null
        if (!jobTitle && !jobId && !uid && !name) continue
        const keys = [
          uid,
          asNonEmptyString(rec.userId),
          asNonEmptyString(rec.resumeNumber),
          asNonEmptyString(rec.candidateRef),
          asNonEmptyString(rec.id),
          asNonEmptyString(rec.attachmentFilename),
          asNonEmptyString(rec.filename),
          name
        ].filter((k): k is string => Boolean(k))
        for (const k of keys) {
          lookup.set(k, { uid, name, jobTitle, jobId })
        }
      }
      cache.set(idxPath, lookup.size > 0 ? lookup : null)
      if (lookup.size > 0) return lookup
    } catch {
      cache.set(idxPath, null)
    }
  }
  return null
}

async function collectIngestableFiles(
  targetPaths: readonly string[],
  maxDepth = 2
): Promise<string[]> {
  const files = new Set<string>()

  const isInAttachmentDir = (filePath: string): boolean => {
    const parentName = path.basename(path.dirname(filePath)).toLowerCase()
    return parentName === 'attachments' || parentName === '附件简历'
  }

  const walk = async (currentPath: string, depth: number, explicitFile: boolean): Promise<void> => {
    let stat: fsSync.Stats
    try {
      stat = await fs.stat(currentPath)
    } catch {
      return
    }
    if (stat.isFile()) {
      const lower = currentPath.toLowerCase()
      if (lower.endsWith('.json')) {
        const base = path.basename(currentPath).toLowerCase()
        if (!IGNORED_JSON_BASENAMES.has(base)) {
          files.add(path.resolve(currentPath))
        }
      } else if (isAttachmentFilePath(currentPath) && (explicitFile || isInAttachmentDir(currentPath))) {
        files.add(path.resolve(currentPath))
      }
      return
    }
    if (!stat.isDirectory() || depth > maxDepth) return
    let entries: fsSync.Dirent[]
    try {
      entries = await fs.readdir(currentPath, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const childPath = path.join(currentPath, entry.name)
      if (entry.isDirectory()) {
        if (IGNORED_SUBDIR_NAMES.has(entry.name.toLowerCase())) continue
        if (depth < maxDepth) {
          await walk(childPath, depth + 1, false)
        }
      } else if (entry.isFile()) {
        const lowerName = entry.name.toLowerCase()
        if (lowerName.endsWith('.json') && !IGNORED_JSON_BASENAMES.has(lowerName)) {
          files.add(path.resolve(childPath))
        } else if (isAttachmentFilePath(childPath) && isInAttachmentDir(childPath)) {
          files.add(path.resolve(childPath))
        }
      }
    }
  }

  for (const rawTarget of targetPaths) {
    const resolved = path.resolve(expandHome(rawTarget))
    await walk(resolved, 0, true)
  }

  return [...files].sort()
}

function extractPayloadHints(
  platform: PlatformId,
  parsed: Record<string, unknown>,
  filePath: string
): {
  uidHint: string | null
  candidateRef: string | null
  jobId: string | null
  jobTitle: string | null
  capturedAt: string | null
} {
  const inner = asRecord(parsed.data) ?? parsed
  const requestObj = asRecord(inner.request) ?? asRecord(parsed.request)
  const responseData = asRecord(asRecord(inner.response)?.data)
  const userObj = asRecord(responseData?.user) ?? asRecord(inner.user)
  const resumeObj = asRecord(responseData?.resume) ?? asRecord(inner.resume)
  const fileStem = path.basename(filePath, path.extname(filePath)).trim() || null

  const uidHint =
    asNonEmptyString(inner.uid) ??
    asNonEmptyString(requestObj?.uid) ??
    asNonEmptyString(requestObj?.userId) ??
    asNonEmptyString(userObj?.id) ??
    asNonEmptyString(userObj?.userId) ??
    (platform === 'zhilian' ? fileStem : null)

  const candidateRef =
    asNonEmptyString(inner.candidateRef) ??
    asNonEmptyString(requestObj?.candidateRef) ??
    asNonEmptyString(requestObj?.resumeNumber) ??
    asNonEmptyString(requestObj?.securityId) ??
    asNonEmptyString(resumeObj?.resumeNumber) ??
    asNonEmptyString(resumeObj?.number) ??
    uidHint

  const jobId =
    asNonEmptyString(inner.jobId) ??
    asNonEmptyString(requestObj?.jobNumber) ??
    asNonEmptyString(requestObj?.jobId) ??
    null

  const jobTitle =
    asNonEmptyString(inner.jobTitle) ??
    asNonEmptyString(requestObj?.jobTitle) ??
    asNonEmptyString(requestObj?.jobName) ??
    null

  const capturedAt =
    asNonEmptyString(parsed.fetchedAt) ??
    asNonEmptyString(inner.fetchedAt) ??
    asNonEmptyString(parsed.archivedAt) ??
    asNonEmptyString(inner.archivedAt) ??
    null

  return { uidHint, candidateRef, jobId, jobTitle, capturedAt }
}

/**
 * Losslessly ingests raw platform CLI `resume` JSON files into `TalentPoolStore` + `CaptureBatchStore`.
 * Skips non-resume files (`index.json`, `history/*.json`, `conversations/*.json`, `in/*.json`),
 * optionally enriches missing `jobTitle` from a sibling `index.json`, and is 100% idempotent.
 */
export async function ingestResumeJsonFiles(
  input: IngestResumeJsonFilesInput
): Promise<IngestResumeJsonFilesResult> {
  const {
    platform,
    paths,
    talentPoolStore,
    captureBatchStore,
    autoZhiyuPushService,
    sessionId,
    jobTitle: explicitJobTitle,
    roundId,
    sinceMs,
    alreadyIngestedKeys,
    maxDepth = 2,
    deterministicDirBatch = false
  } = input

  const files = await collectIngestableFiles(paths, maxDepth)
  const indexLookupCache = new Map<string, Map<string, SiblingIndexLookupEntry> | null>()

  let importedCount = 0
  let skippedCount = 0
  let lastBatchId: string | null = null
  const uids: string[] = []
  const seenUids = new Set<string>()
  const hasActiveTurn = captureBatchStore.getActiveTurnContext() !== null

  const computeImportTurnMeta = (filePath: string): { sessionId?: string; turnId?: string } => {
    if (hasActiveTurn || !deterministicDirBatch) return {}
    const dirKey = path.dirname(filePath)
    const hash = createHash('sha256')
      .update(`${platform}|${dirKey}`)
      .digest('hex')
      .slice(0, 12)
    return {
      sessionId: 'import',
      turnId: `import_${platform}_${hash}`
    }
  }

  for (const filePath of files) {
    let stat: fsSync.Stats
    try {
      stat = await fs.stat(filePath)
    } catch {
      skippedCount += 1
      continue
    }
    if (typeof sinceMs === 'number' && Number.isFinite(sinceMs) && stat.mtimeMs < sinceMs) {
      continue
    }
    const dedupeKey = `${filePath}:${Math.floor(stat.mtimeMs)}:${stat.size}`
    if (alreadyIngestedKeys?.has(dedupeKey)) {
      continue
    }

    // Branch A: Direct verified original attachment file (PDF / DOCX / DOC)
    if (isAttachmentFilePath(filePath)) {
      const siblingLookup = await loadSiblingIndexLookup(filePath, indexLookupCache)
      const baseName = path.basename(filePath)
      const stem = path.basename(filePath, path.extname(filePath)).trim()
      const lookupMatch =
        siblingLookup?.get(baseName) ?? siblingLookup?.get(stem) ?? undefined
      const resolvedUid = lookupMatch?.uid ?? stem
      if (!resolvedUid) {
        skippedCount += 1
        continue
      }
      const resolvedJobId = lookupMatch?.jobId ?? null
      const resolvedJobTitle = asNonEmptyString(explicitJobTitle) ?? lookupMatch?.jobTitle ?? null
      const capturedAt = stat.mtime.toISOString()

      const archivedAtt = await talentPoolStore
        .archiveVerifiedOriginalAttachment({
          platform,
          uid: resolvedUid,
          localPath: filePath,
          name: lookupMatch?.name ?? null,
          jobKey: resolvedJobId,
          jobTitle: resolvedJobTitle,
          filename: baseName,
          capturedAt,
          roundId: asNonEmptyString(roundId)
        })
        .catch(() => null)
      if (!archivedAtt) {
        skippedCount += 1
        continue
      }
      const batch = await captureBatchStore.recordAttachmentCapture({
        platform,
        uid: archivedAtt.uid,
        capturedAt,
        roundId: asNonEmptyString(roundId),
        jobKey: resolvedJobId,
        jobTitle: resolvedJobTitle,
        attachmentVerified: true,
        ...computeImportTurnMeta(filePath)
      })
      if (autoZhiyuPushService) {
        await autoZhiyuPushService
          .maybeAutoPushCandidate({
            platform,
            uid: archivedAtt.uid,
            jobKey: resolvedJobId ?? archivedAtt.jobKey ?? null,
            jobTitle: resolvedJobTitle ?? archivedAtt.jobTitle ?? null,
            roundId: asNonEmptyString(roundId),
            trigger: 'attachment_archived',
            isNewAttachment: archivedAtt.isNewAttachment,
            sessionId: sessionId ?? null
          })
          .catch(() => undefined)
      }
      alreadyIngestedKeys?.add(dedupeKey)
      lastBatchId = batch.batchId
      importedCount += 1
      if (!seenUids.has(archivedAtt.uid)) {
        seenUids.add(archivedAtt.uid)
        uids.push(archivedAtt.uid)
      }
      continue
    }

    let parsed: unknown
    try {
      const rawText = await fs.readFile(filePath, 'utf8')
      if (!rawText.trim()) {
        skippedCount += 1
        continue
      }
      parsed = JSON.parse(rawText) as unknown
    } catch {
      // May be mid-write during live polling or malformed JSON -> safely skip without caching key
      skippedCount += 1
      continue
    }

    // Branch B: CLI `download` output JSON pointing to a verified local PDF/Word file
    if (!isValidPlatformResumePayload(platform, parsed)) {
      const dlRef = extractDownloadAttachmentRefFromJson(parsed, filePath)
      if (dlRef && dlRef.uidHint) {
        const siblingLookup = await loadSiblingIndexLookup(filePath, indexLookupCache)
        const lookupMatch = siblingLookup?.get(dlRef.uidHint)
        const resolvedUid = lookupMatch?.uid ?? dlRef.uidHint
        const resolvedJobId = dlRef.jobId ?? lookupMatch?.jobId ?? null
        const resolvedJobTitle =
          asNonEmptyString(explicitJobTitle) ?? dlRef.jobTitle ?? lookupMatch?.jobTitle ?? null
        const capturedAt = dlRef.capturedAt ?? stat.mtime.toISOString()

        const archivedAtt = await talentPoolStore
          .archiveVerifiedOriginalAttachment({
            platform,
            uid: resolvedUid,
            localPath: dlRef.localPath,
            name: dlRef.nameHint ?? lookupMatch?.name ?? null,
            jobKey: resolvedJobId,
            jobTitle: resolvedJobTitle,
            filename: dlRef.filename,
            capturedAt,
            roundId: asNonEmptyString(roundId)
          })
          .catch(() => null)
        if (archivedAtt) {
          const batch = await captureBatchStore.recordAttachmentCapture({
            platform,
            uid: archivedAtt.uid,
            capturedAt,
            roundId: asNonEmptyString(roundId),
            jobKey: resolvedJobId,
            jobTitle: resolvedJobTitle,
            attachmentVerified: true,
            ...computeImportTurnMeta(filePath)
          })
          if (autoZhiyuPushService) {
            await autoZhiyuPushService
              .maybeAutoPushCandidate({
                platform,
                uid: archivedAtt.uid,
                jobKey: resolvedJobId ?? archivedAtt.jobKey ?? null,
                jobTitle: resolvedJobTitle ?? archivedAtt.jobTitle ?? null,
                roundId: asNonEmptyString(roundId),
                trigger: 'attachment_archived',
                isNewAttachment: archivedAtt.isNewAttachment,
                sessionId: sessionId ?? null
              })
              .catch(() => undefined)
          }
          alreadyIngestedKeys?.add(dedupeKey)
          lastBatchId = batch.batchId
          importedCount += 1
          if (!seenUids.has(archivedAtt.uid)) {
            seenUids.add(archivedAtt.uid)
            uids.push(archivedAtt.uid)
          }
          continue
        }
      }
      alreadyIngestedKeys?.add(dedupeKey)
      skippedCount += 1
      continue
    }

    const parsedObj = parsed as Record<string, unknown>
    const hints = extractPayloadHints(platform, parsedObj, filePath)
    const siblingLookup = await loadSiblingIndexLookup(filePath, indexLookupCache)
    const lookupMatch =
      (hints.uidHint ? siblingLookup?.get(hints.uidHint) : undefined) ??
      (hints.candidateRef ? siblingLookup?.get(hints.candidateRef) : undefined) ??
      undefined

    const resolvedJobId = hints.jobId ?? lookupMatch?.jobId ?? null
    const resolvedJobTitle =
      asNonEmptyString(explicitJobTitle) ??
      hints.jobTitle ??
      lookupMatch?.jobTitle ??
      null
    const capturedAt = hints.capturedAt ?? stat.mtime.toISOString()

    const archived = await talentPoolStore
      .archiveOriginalResumeFromPayload(parsedObj, {
        platform,
        uid: hints.uidHint,
        candidateRef: hints.candidateRef,
        jobId: resolvedJobId,
        archivedAt: capturedAt
      })
      .catch(() => null)

    if (!archived) {
      skippedCount += 1
      continue
    }

    const batch = await captureBatchStore.recordResumeCapture({
      platform,
      uid: archived.uid,
      capturedAt: archived.archivedAt,
      roundId: asNonEmptyString(roundId),
      jobKey: resolvedJobId ?? archived.jobId,
      jobTitle: resolvedJobTitle,
      hasArchivedOriginalResume: true,
      ...computeImportTurnMeta(filePath)
    })

    alreadyIngestedKeys?.add(dedupeKey)
    lastBatchId = batch.batchId
    importedCount += 1
    if (!seenUids.has(archived.uid)) {
      seenUids.add(archived.uid)
      uids.push(archived.uid)
    }
  }

  return {
    platform,
    batchId: lastBatchId,
    importedCount,
    skippedCount,
    uids
  }
}

function inferPlatformFromDirName(dirName: string): PlatformId | null {
  const lower = dirName.toLowerCase()
  if (lower.includes('zhilian')) return 'zhilian'
  if (lower.includes('liepin')) return 'liepin'
  if (lower.includes('boss')) return 'boss'
  if (lower.includes('51job')) return '51job'
  return null
}

/**
 * Discovers workspace capture directories (e.g. `~/.local/share/zhiyu-workbench/agent-workdir/*-capture* /resume`)
 * and idempotently ingests any raw CLI resume JSONs so `POST /api/recruiting/talent-pool/sync` catches up
 * on resumes captured before a restart.
 */
export async function ingestDiscoveredWorkspaceCaptureDirs(options: {
  talentPoolStore: TalentPoolStore
  captureBatchStore: CaptureBatchStore
  roots?: readonly string[]
}): Promise<{ dirsScanned: number; totalImported: number }> {
  const roots = options.roots?.length ? options.roots : [(await inspectStartup()).directory]

  let dirsScanned = 0
  let totalImported = 0

  for (const root of roots) {
    const resolvedRoot = path.resolve(expandHome(root))
    let entries: fsSync.Dirent[]
    try {
      if (options.roots?.length) await inspectStartup({ directory: resolvedRoot })
      entries = await fs.readdir(resolvedRoot, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!/capture/i.test(entry.name)) continue
      const platform = inferPlatformFromDirName(entry.name)
      if (!platform) continue

      const captureDir = path.join(resolvedRoot, entry.name)
      const resumeTargets: string[] = []
      for (const sub of ['resume', 'resumes', 'attachments', '附件简历']) {
        const subPath = path.join(captureDir, sub)
        if (fsSync.existsSync(subPath)) {
          resumeTargets.push(subPath)
        }
      }
      if (resumeTargets.length === 0) continue

      dirsScanned += 1
      const res = await ingestResumeJsonFiles({
        platform,
        paths: resumeTargets,
        talentPoolStore: options.talentPoolStore,
        captureBatchStore: options.captureBatchStore,
        deterministicDirBatch: true
      }).catch(() => null)
      if (res) {
        totalImported += res.importedCount
      }
    }
  }

  return { dirsScanned, totalImported }
}
