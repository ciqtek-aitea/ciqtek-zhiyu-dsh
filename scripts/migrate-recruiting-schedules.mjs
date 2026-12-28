#!/usr/bin/env node
/**
 * Non-destructive idempotent migration helper for DSH `~/.dsh/storages/schedule.json` (SOP V3).
 *
 * Upgrades recruiting scheduled tasks cleanly to SOP V3 (Items #404 + #430 + #433):
 *   - Sourcing tasks: cleanly replaces any leading V2 SOP block in-place (zero double header!)
 *     or prepends `RECRUIT_ROUND_SOP_V3_BLOCK` to unmigrated active/paused BOSS/Zhilian sourcing tasks.
 *   - Hourly recruiting progress report tasks (e.g. `每小时向HR反馈推荐简历进展` / `recruit_local_ledger_summary`):
 *     prepends concise `RECRUIT_HOURLY_REPORT_SOP_V3_BLOCK` so `crossJobBacklogNotices`, unasked offline
 *     jobs, and real BOSS search-card remaining count + chat-approval cues are surfaced in 1–2 lines.
 *
 * Strictly preserves:
 *   - task IDs, record.id, record.kind, record.title, record.scheduledAt, cron/interval fields
 *   - target, status (including paused/disabled flags — NEVER unpauses a paused task),
 *     involvedSessionIds, lastDelivery, deliveryHistory
 *   - account bindings and 100% of custom HR / Chuangan redlines below the SOP header
 *   - Liepin-dedicated tasks (skipped by default via `skipLiepin = true`, zero-byte diff!)
 *   - non-recruiting tasks (`科技早报`, `@xs`, `销售提成`, `commission`, `引力波`, etc.)
 *   - `ended` / `completed` / `cancelled` historical tasks
 *
 * Safety:
 *   - Default mode is DRY-RUN (zero disk writes). Pass `--apply` to commit.
 *   - Creates a `0600` timestamped backup before atomic `tmp + fsync + rename`.
 *   - Refuses symlinks on target file or backup path.
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const RECRUIT_ROUND_SOP_V2_MARKER = '<!-- RECRUIT_ROUND_SOP_V2:INBOX_FIRST -->'
export const RECRUIT_ROUND_SOP_V3_MARKER = '<!-- RECRUIT_ROUND_SOP_V3:INBOX_FIRST_PROACTIVE_COMM -->'
export const RECRUIT_HOURLY_REPORT_SOP_V3_MARKER = '<!-- RECRUIT_HOURLY_REPORT_SOP_V3 -->'

/** Backward-compatible authoritative marker alias pointing to current SOP V3. */
export const RECRUIT_ROUND_SOP_MARKER = RECRUIT_ROUND_SOP_V3_MARKER

export const RECRUIT_ROUND_SOP_V2_BLOCK = `${RECRUIT_ROUND_SOP_V2_MARKER}
【本轮固定执行顺序（先清回件与附件，再推进新寻源；系统硬约束）】
1. Step 1（必做首步）：先调用 recruit_channel_inbox({ platform, mode: "reconcile" }) 清点全账号待收附件（含 otherJobPendingAttachments 跨岗附件与 72h 兜底名单）及候选人回复。
2. Step 2（清空待办）：优先下载全部待收附件入校准台（BOSS 遇待接受邀请先 accept_attachment 再 download；非目标岗附件仅下载入台并 1 行告知 HR，严禁自动推知遇），回复有明确口径的岗位提问，缺口径问题与换微信请求汇总上报 @zp。
3. Step 3（受控扩量）：在平台外发预留水位线内继续下方既有寻源与打招呼任务（遇 OUTBOUND_RESERVE_BUDGET_REACHED 非风控，直接落盘优雅收尾）；只读 history 绝不提前清红点。

`

export const RECRUIT_ROUND_SOP_V3_BLOCK = `${RECRUIT_ROUND_SOP_V3_MARKER}
【本轮固定执行规范（SOP V3 · 先清存量、补证留痕、BOSS 畅聊卡零空转、跨岗积压主动回报）】
1. Step 1（先清回件与跨岗附件）：首步必先调 recruit_channel_inbox({ platform, mode: "reconcile" }) 清点全账号待收附件（含 otherJobPendingAttachments 跨岗附件与 72h 兜底名单）及候选人回复，优先下载全部附件原件入校准台（BOSS 遇待接受邀请先 accept_attachment 再 download；非目标岗附件仅入台并 1 行告知 HR，严禁自动推知遇），只读 history 绝不提前清红点。
2. Step 2（站内沟通补证必带原话落盘）：在站内沟通或读取聊天记录中确认到简历未体现的关键实操经历、核心技能/设备工艺、资格证书（如叉车证）、期望薪资、到岗时间、意向城市或在职状态时，调 recruit_round_save_review 同步写入 communicationConfirmations（必填 topic/label/conclusion/candidateQuote 候选人原话摘录，严禁脑补、严禁写手机号/邮箱/微信/身份证）与 handoffProfile，推知遇时自动随 profile + reason 呈现给面试官。
3. Step 3（BOSS 搜索畅聊卡真实查余量 + 零空转请示）：BOSS 搜索池未授权时绝不空翻，调 recruit_channel_quota({ platform: "boss" }) 查真实 search-chat 余量——0 张直接走免费推荐池，>0 张一次性报出真实余量请示 HR 对话同意（严禁提不存在的「BOSS 页签预算开关」），由 @zp 获批后一键解锁不限单轮上限；在外发预留水位线内继续下方既有寻源与打招呼任务（遇 OUTBOUND_RESERVE_BUDGET_REACHED 非风控，优雅落盘收尾）。
4. Step 4（跨岗积压主动诉说 & 停招老岗一次性归档）：收到 crossJobBacklogNotice 时，在汇报末尾用 1–2 行业务人话主动告知其他在招岗真实积压，并对未询问过的已下线停招老岗一次性问 HR 是否归档静音。

`

/** Backward-compatible authoritative block alias pointing to current SOP V3. */
export const RECRUIT_INBOX_FIRST_SOP_BLOCK = RECRUIT_ROUND_SOP_V3_BLOCK

export const RECRUIT_HOURLY_REPORT_SOP_V3_BLOCK = `${RECRUIT_HOURLY_REPORT_SOP_V3_MARKER}
【定时进展汇报规范（SOP V3 · 兼顾跨岗积压与 BOSS 搜索畅聊卡提醒）】
1. 调用 recruit_local_ledger_summary 汇报推荐简历与校准台进展时，若存在 crossJobBacklogNotices（其他在招岗待收附件/待回复或未询问过的已下线停招老岗），须在汇报末尾用 1–2 行业务人话主动告知 HR 并询问是否顺手清理或归档静音。
2. 若涉及 BOSS 寻聘且搜索池尚未解锁，如实同步真实 search-chat 畅聊卡余量（0 张说明走免费推荐池，>0 张一次性请示 HR 对话同意解锁不限单轮上限，严禁提不存在的「BOSS 页签预算开关」）。

`

const RECRUITING_TASK_SIGNAL_RE =
  /(@zhilian(?:-[a-z0-9_-]+)?|@boss(?:-[a-z0-9_-]+)?|@liepin(?:-[a-z0-9_-]+)?|@job51(?:-[a-z0-9_-]+)?|智联招聘|智联|BOSS直聘|\bBOSS\b|猎聘|前程无忧|51job|寻聘|寻源|打招呼|收件箱|recruit_channel_|recruit_liepin_)/i

const NON_RECRUITING_EXCLUSION_RE =
  /(@xs\b|销售提成|提成核算|佣金|\bcommission\b|引力波|gravity\s*wave|科技早报|早报生成|早报存档|新闻早报|行业早报|资讯早报|巡检日报提醒|仅日报)/i

const NEGATED_LIEPIN_RE =
  /(?:(?:猎聘|@liepin(?:-[a-z0-9_-]+)?|\bliepin\b)\s*(?:不碰|不动|暂不|跳过|禁用|停用|不管|排除|除外|未开放|不操作|勿动|冻结)|(?:不碰|不动|暂不|跳过|禁用|停用|不管|排除|勿动|严禁(?:操作|触碰|派单)?)\s*(?:猎聘|@liepin(?:-[a-z0-9_-]+)?|\bliepin\b))/gi

const NEGATED_BOSS_ZHILIAN_RE =
  /(?:(?:BOSS直聘|\bBOSS\b|@boss(?:-[a-z0-9_-]+)?|智联招聘|智联|@zhilian(?:-[a-z0-9_-]+)?)\s*(?:不碰|不动|暂不|跳过|禁用|停用|不管|排除|除外|不操作|勿动)|(?:不碰|不动|暂不|跳过|禁用|停用|不管|排除|勿动|严禁(?:操作|触碰|派单)?)\s*(?:BOSS直聘|\bBOSS\b|@boss(?:-[a-z0-9_-]+)?|智联招聘|智联|@zhilian(?:-[a-z0-9_-]+)?))/gi

const POSITIVE_BOSS_OR_ZHILIAN_RE =
  /(@boss(?:-[a-z0-9_-]+)?|@zhilian(?:-[a-z0-9_-]+)?|BOSS直聘|\bBOSS\b|智联招聘|智联|recruit_channel_[^\n]*(?:boss|zhilian))/i

const POSITIVE_LIEPIN_RE = /(@liepin(?:-[a-z0-9_-]+)?|猎聘|recruit_liepin_|\bliepin\b)/i

const HOURLY_REPORT_SIGNAL_RE =
  /(?:recruit_local_ledger_summary|(?:每小时|定时|整点|每日|阶段性|收班)[^\n]{0,20}(?:反馈|汇报|汇总|同步|播报|通报)[^\n]{0,24}(?:推荐简历|简历进展|招聘进展|寻聘进展|推进进展|投递进展|校准台)|(?:向\s*HR\s*(?:反馈|汇报|同步)|(?:反馈|汇报|同步)给\s*HR)[^\n]{0,24}(?:推荐简历|简历进展|招聘进展|寻聘进展|校准台)|(?:推荐简历进展|招聘进展汇报|寻聘进展汇报))/i

const ACTIVE_SOURCING_EXECUTION_RE =
  /(?:recruit_channel_(?:recommend|search|greet|inbox|resume)|执行[^\n]{0,10}寻聘|开始寻聘|自动寻聘|定时寻聘|每轮寻聘|一轮寻聘|新寻源|推进寻源|打招呼\s*\d+|目标[^\n]{0,10}打招呼|翻页续翻)/i

/**
 * Strips a leading V2 SOP header block cleanly (preserving 100% of original HR prompt text below it).
 */
export function stripLeadingV2SopBlock(prompt) {
  if (typeof prompt !== 'string' || !prompt.includes(RECRUIT_ROUND_SOP_V2_MARKER)) {
    return { stripped: false, body: typeof prompt === 'string' ? prompt : '' }
  }
  if (prompt.startsWith(RECRUIT_ROUND_SOP_V2_BLOCK)) {
    return { stripped: true, body: prompt.slice(RECRUIT_ROUND_SOP_V2_BLOCK.length) }
  }
  const blockWithBlankLineRe =
    /^\s*<!-- RECRUIT_ROUND_SOP_V2:INBOX_FIRST -->[\s\S]*?\r?\n\r?\n/
  if (blockWithBlankLineRe.test(prompt)) {
    return { stripped: true, body: prompt.replace(blockWithBlankLineRe, '') }
  }
  const blockThroughStep3Re =
    /^\s*<!-- RECRUIT_ROUND_SOP_V2:INBOX_FIRST -->[\s\S]*?只读 history 绝不提前清红点。[^\r\n]*(?:\r?\n)*/
  if (blockThroughStep3Re.test(prompt)) {
    return { stripped: true, body: prompt.replace(blockThroughStep3Re, '') }
  }
  return { stripped: false, body: prompt }
}

function stripLeadingAnySopHeaderForClassification(prompt) {
  if (typeof prompt !== 'string') return ''
  const v2 = stripLeadingV2SopBlock(prompt)
  if (v2.stripped) return v2.body
  const v3Re =
    /^\s*<!-- (?:RECRUIT_ROUND_SOP_V3:INBOX_FIRST_PROACTIVE_COMM|RECRUIT_HOURLY_REPORT_SOP_V3) -->[\s\S]*?\r?\n\r?\n/
  if (v3Re.test(prompt)) {
    return prompt.replace(v3Re, '')
  }
  return prompt
}

/**
 * Classifies a schedule task entry into `'sourcing'`, `'hourly_report'`, or `'skip'`.
 */
export function classifyRecruitingScheduleTask(entry, { skipLiepin = true } = {}) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return { kind: 'skip', reason: 'invalid_entry' }
  }
  const status = typeof entry.status === 'string' ? entry.status.trim().toLowerCase() : ''
  if (status === 'ended' || status === 'completed' || status === 'cancelled') {
    return { kind: 'skip', reason: 'ended_status' }
  }
  const record = entry.record
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { kind: 'skip', reason: 'invalid_record' }
  }
  const prompt = typeof record.prompt === 'string' ? record.prompt : ''
  const title = typeof record.title === 'string' ? record.title : ''
  if (!prompt.trim()) {
    return { kind: 'skip', reason: 'empty_prompt' }
  }

  const promptBody = stripLeadingAnySopHeaderForClassification(prompt)
  const combined = `${title}\n${promptBody}`

  if (NON_RECRUITING_EXCLUSION_RE.test(combined)) {
    return { kind: 'skip', reason: 'non_recruiting' }
  }

  const cleanedForPlatform = combined
    .replace(NEGATED_LIEPIN_RE, ' ')
    .replace(NEGATED_BOSS_ZHILIAN_RE, ' ')

  const targetsBossOrZhilian = POSITIVE_BOSS_OR_ZHILIAN_RE.test(cleanedForPlatform)
  const targetsLiepin = POSITIVE_LIEPIN_RE.test(cleanedForPlatform)

  if (skipLiepin && targetsLiepin && !targetsBossOrZhilian) {
    return { kind: 'skip', reason: 'liepin_dedicated' }
  }

  const callsLedgerSummary = /\brecruit_local_ledger_summary\b/i.test(combined)
  const callsActiveSourcingTool = /\brecruit_channel_(?:recommend|search|greet|inbox|resume)\b/i.test(
    combined
  )
  const isHourlyReport =
    (callsLedgerSummary && !callsActiveSourcingTool) ||
    (HOURLY_REPORT_SIGNAL_RE.test(combined) && !ACTIVE_SOURCING_EXECUTION_RE.test(combined))
  if (isHourlyReport) {
    return { kind: 'hourly_report', reason: 'recruiting_hourly_report' }
  }

  if (RECRUITING_TASK_SIGNAL_RE.test(cleanedForPlatform)) {
    return { kind: 'sourcing', reason: 'recruiting_sourcing' }
  }

  return { kind: 'skip', reason: 'no_recruiting_signal' }
}

export function isRecruitingSourcingTask(entry, options = {}) {
  return classifyRecruitingScheduleTask(entry, options).kind === 'sourcing'
}

export function isRecruitingHourlyReportTask(entry, options = {}) {
  return classifyRecruitingScheduleTask(entry, options).kind === 'hourly_report'
}

/**
 * Pure, non-destructive transformer over a parsed `schedule.json` document.
 * Returns a cloned document + itemized plan so callers can preview dry-run diffs or apply safely.
 */
export function migrateScheduleDocument(
  doc,
  { nowIso = new Date().toISOString(), skipLiepin = true } = {}
) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('INVALID_SCHEDULE_DOCUMENT: 根对象无效')
  }
  const cloned = structuredClone(doc)
  const tasks = cloned?.tables?.tasks
  if (!tasks || typeof tasks !== 'object' || Array.isArray(tasks)) {
    return {
      document: cloned,
      changed: false,
      skipLiepin,
      migratedTaskIds: [],
      upgradedFromV2TaskIds: [],
      hourlyReportMigratedTaskIds: [],
      alreadyMigratedTaskIds: [],
      skippedTaskIds: [],
      skippedLiepinTaskIds: [],
      previews: []
    }
  }

  const migratedTaskIds = []
  const upgradedFromV2TaskIds = []
  const hourlyReportMigratedTaskIds = []
  const alreadyMigratedTaskIds = []
  const skippedTaskIds = []
  const skippedLiepinTaskIds = []
  const previews = []

  for (const [taskId, entry] of Object.entries(tasks)) {
    const classification = classifyRecruitingScheduleTask(entry, { skipLiepin })
    if (classification.kind === 'skip') {
      skippedTaskIds.push(taskId)
      if (classification.reason === 'liepin_dedicated') {
        skippedLiepinTaskIds.push(taskId)
      }
      continue
    }

    const existingPrompt = entry.record.prompt

    if (
      existingPrompt.includes(RECRUIT_ROUND_SOP_V3_MARKER) ||
      existingPrompt.includes(RECRUIT_HOURLY_REPORT_SOP_V3_MARKER)
    ) {
      alreadyMigratedTaskIds.push(taskId)
      continue
    }

    let nextPrompt = existingPrompt
    let upgradeKind = 'prepend_v3'
    let addedChars = 0

    if (classification.kind === 'hourly_report') {
      const strippedV2 = stripLeadingV2SopBlock(existingPrompt)
      const baseBody = strippedV2.stripped ? strippedV2.body : existingPrompt
      nextPrompt = `${RECRUIT_HOURLY_REPORT_SOP_V3_BLOCK}${baseBody}`
      upgradeKind = strippedV2.stripped ? 'v2_to_hourly_report_v3' : 'prepend_hourly_report_v3'
      addedChars = RECRUIT_HOURLY_REPORT_SOP_V3_BLOCK.length
      hourlyReportMigratedTaskIds.push(taskId)
      if (strippedV2.stripped) {
        upgradedFromV2TaskIds.push(taskId)
      }
    } else {
      const strippedV2 = stripLeadingV2SopBlock(existingPrompt)
      if (strippedV2.stripped) {
        nextPrompt = `${RECRUIT_ROUND_SOP_V3_BLOCK}${strippedV2.body}`
        upgradeKind = 'v2_to_v3'
        addedChars = RECRUIT_ROUND_SOP_V3_BLOCK.length
        upgradedFromV2TaskIds.push(taskId)
      } else {
        nextPrompt = `${RECRUIT_ROUND_SOP_V3_BLOCK}${existingPrompt}`
        upgradeKind = 'prepend_v3'
        addedChars = RECRUIT_ROUND_SOP_V3_BLOCK.length
      }
    }

    entry.record.prompt = nextPrompt
    if (typeof entry.updatedAt === 'string') {
      entry.updatedAt = nowIso
    }
    migratedTaskIds.push(taskId)
    previews.push({
      taskId,
      title: typeof entry.record.title === 'string' ? entry.record.title : '',
      status: entry.status ?? null,
      taskKind: classification.kind,
      upgradeKind,
      addedChars,
      deltaChars: nextPrompt.length - existingPrompt.length
    })
  }

  return {
    document: cloned,
    changed: migratedTaskIds.length > 0,
    skipLiepin,
    migratedTaskIds,
    upgradedFromV2TaskIds,
    hourlyReportMigratedTaskIds,
    alreadyMigratedTaskIds,
    skippedTaskIds,
    skippedLiepinTaskIds,
    previews
  }
}

async function assertNotSymlink(targetPath) {
  try {
    const st = await fs.lstat(targetPath)
    if (st.isSymbolicLink()) {
      throw new Error(`UNSAFE_SYMLINK_PATH: 拒绝读写符号链接 ${path.basename(targetPath)}`)
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
}

export async function migrateScheduleFile({
  scheduleFile,
  apply = false,
  skipLiepin = true,
  consolidateToZp = false,
  zpSessionId = null,
  now = () => new Date()
} = {}) {
  const resolvedPath = path.resolve(
    scheduleFile || path.join(os.homedir(), '.dsh', 'storages', 'schedule.json')
  )
  await assertNotSymlink(resolvedPath)
  const raw = await fs.readFile(resolvedPath, 'utf8')
  const parsed = JSON.parse(raw)
  const ts = now()
  const result = migrateScheduleDocument(parsed, { nowIso: ts.toISOString(), skipLiepin })
  const consolidatedToZpTaskIds = []
  if (consolidateToZp && typeof zpSessionId === 'string' && zpSessionId.trim()) {
    const cleanZpSid = zpSessionId.trim()
    const tasks = result.document?.tables?.tasks
    if (tasks && typeof tasks === 'object') {
      for (const [taskId, entry] of Object.entries(tasks)) {
        if (!entry || entry.status !== 'active' || !entry.record || !entry.target) continue
        const kind = classifyRecruitingScheduleTask(entry, { skipLiepin }).kind
        if (kind === 'skip') continue
        if (typeof entry.target.sessionId === 'string' && entry.target.sessionId !== cleanZpSid) {
          entry.target.sessionId = cleanZpSid
          entry.updatedAt = ts.toISOString()
          consolidatedToZpTaskIds.push(taskId)
        }
      }
    }
    if (consolidatedToZpTaskIds.length > 0) {
      result.changed = true
    }
  }

  let backupPath = null
  if (apply && result.changed) {
    const stamp = ts.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
    backupPath = `${resolvedPath}.bak.${stamp}`
    await assertNotSymlink(backupPath)
    const bakHandle = await fs.open(backupPath, 'wx', 0o600)
    try {
      await bakHandle.writeFile(raw, 'utf8')
      await bakHandle.sync()
    } finally {
      await bakHandle.close()
    }

    const tmpPath = path.join(
      path.dirname(resolvedPath),
      `.schedule-migrate-${randomUUID()}.tmp`
    )
    const tmpHandle = await fs.open(tmpPath, 'wx', 0o600)
    try {
      await tmpHandle.writeFile(`${JSON.stringify(result.document, null, 2)}\n`, 'utf8')
      await tmpHandle.sync()
    } finally {
      await tmpHandle.close()
    }
    try {
      await assertNotSymlink(resolvedPath)
      await fs.rename(tmpPath, resolvedPath)
      await fs.chmod(resolvedPath, 0o600).catch(() => undefined)
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => undefined)
      throw err
    }
  }

  return {
    scheduleFile: resolvedPath,
    apply,
    skipLiepin: result.skipLiepin,
    changed: result.changed,
    backupPath,
    migratedTaskIds: result.migratedTaskIds,
    consolidatedToZpTaskIds,
    upgradedFromV2TaskIds: result.upgradedFromV2TaskIds,
    hourlyReportMigratedTaskIds: result.hourlyReportMigratedTaskIds,
    alreadyMigratedTaskIds: result.alreadyMigratedTaskIds,
    skippedTaskIds: result.skippedTaskIds,
    skippedLiepinTaskIds: result.skippedLiepinTaskIds,
    previews: result.previews
  }
}

function parseCliArgs(argv) {
  let apply = false
  let scheduleFile = null
  let json = false
  let skipLiepin = true
  let consolidateToZp = false
  let zpSessionId = null
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--apply') apply = true
    else if (arg === '--dry-run') apply = false
    else if (arg === '--json') json = true
    else if (arg === '--skip-liepin') skipLiepin = true
    else if (arg === '--include-liepin') skipLiepin = false
    else if (arg === '--consolidate-to-zp') consolidateToZp = true
    else if (arg === '--zp-session-id' && argv[i + 1]) {
      zpSessionId = argv[i + 1]
      i += 1
    } else if (arg === '--schedule-file' && argv[i + 1]) {
      scheduleFile = argv[i + 1]
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/migrate-recruiting-schedules.mjs [--schedule-file <path>] [--dry-run|--apply] [--skip-liepin|--include-liepin] [--consolidate-to-zp --zp-session-id <sid>] [--json]'
      )
      process.exit(0)
    }
  }
  return { apply, scheduleFile, json, skipLiepin, consolidateToZp, zpSessionId }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isEntrypoint) {
  const opts = parseCliArgs(process.argv.slice(2))
  migrateScheduleFile(opts)
    .then((summary) => {
      if (opts.json) {
        console.log(JSON.stringify(summary, null, 2))
        return
      }
      const modeLabel = summary.apply ? 'APPLY' : 'DRY-RUN'
      console.log(
        `[migrate-schedules:${modeLabel}] migrated=${summary.migratedTaskIds.length} (v2->v3=${summary.upgradedFromV2TaskIds.length}, hourly=${summary.hourlyReportMigratedTaskIds.length}) already=${summary.alreadyMigratedTaskIds.length} skipped=${summary.skippedTaskIds.length} (liepin=${summary.skippedLiepinTaskIds.length})`
      )
      for (const p of summary.previews) {
        const sign = p.deltaChars >= 0 ? `+${p.deltaChars}` : `${p.deltaChars}`
        console.log(
          `  + ${p.taskId} (${p.status ?? 'unknown'} | ${p.upgradeKind}) ${p.title} [${sign} chars]`
        )
      }
      if (summary.backupPath) {
        console.log(`  backup: ${summary.backupPath}`)
      }
      if (!summary.apply && summary.changed) {
        console.log('Re-run with --apply to write changes atomically with a 0600 backup.')
      }
    })
    .catch((err) => {
      console.error(`[migrate-schedules] ERROR: ${err instanceof Error ? err.message : String(err)}`)
      process.exit(1)
    })
}
