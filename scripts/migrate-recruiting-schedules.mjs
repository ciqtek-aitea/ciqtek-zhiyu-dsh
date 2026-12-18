#!/usr/bin/env node
/**
 * Non-destructive idempotent migration helper for DSH `~/.dsh/storages/schedule.json`.
 *
 * Prepends the standardized 3-step inbox-first round SOP block to recruiting sourcing tasks
 * while strictly preserving:
 *   - task IDs, record.id, record.kind, record.title, record.scheduledAt, cron/interval fields
 *   - target, status (including paused/disabled flags), involvedSessionIds, lastDelivery, deliveryHistory
 *   - account bindings and all custom HR / Chuangan redlines
 *   - non-recruiting / commission / pure reminder tasks (untouched)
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

export const RECRUIT_ROUND_SOP_MARKER = '<!-- RECRUIT_ROUND_SOP_V2:INBOX_FIRST -->'

export const RECRUIT_INBOX_FIRST_SOP_BLOCK = `${RECRUIT_ROUND_SOP_MARKER}
【本轮固定执行顺序（先清回件与附件，再推进新寻源；系统硬约束）】
1. Step 1（必做首步）：先调用 recruit_channel_inbox({ platform, mode: "reconcile" }) 清点全账号待收附件（含 otherJobPendingAttachments 跨岗附件与 72h 兜底名单）及候选人回复。
2. Step 2（清空待办）：优先下载全部待收附件入校准台（BOSS 遇待接受邀请先 accept_attachment 再 download；非目标岗附件仅下载入台并 1 行告知 HR，严禁自动推知遇），回复有明确口径的岗位提问，缺口径问题与换微信请求汇总上报 @zp。
3. Step 3（受控扩量）：在平台外发预留水位线内继续下方既有寻源与打招呼任务（遇 OUTBOUND_RESERVE_BUDGET_REACHED 非风控，直接落盘优雅收尾）；只读 history 绝不提前清红点。

`

const RECRUITING_TASK_SIGNAL_RE =
  /(@zhilian|@boss|@liepin|@job51|智联|BOSS直聘|BOSS|猎聘|前程无忧|51job|寻聘|寻源|打招呼|收件箱|recruit_channel_)/i

const NON_RECRUITING_EXCLUSION_RE =
  /(@xs|销售提成|提成核算|佣金|commission|引力波|巡检日报提醒|仅日报)/i

export function isRecruitingSourcingTask(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false
  const status = typeof entry.status === 'string' ? entry.status.trim().toLowerCase() : ''
  if (status === 'ended' || status === 'completed' || status === 'cancelled') return false
  const record = entry.record
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false
  const prompt = typeof record.prompt === 'string' ? record.prompt : ''
  const title = typeof record.title === 'string' ? record.title : ''
  if (!prompt.trim()) return false
  const combined = `${title}\n${prompt}`
  if (NON_RECRUITING_EXCLUSION_RE.test(combined)) return false
  return RECRUITING_TASK_SIGNAL_RE.test(combined)
}

/**
 * Pure, non-destructive transformer over a parsed `schedule.json` document.
 * Returns a cloned document + itemized plan so callers can preview dry-run diffs or apply safely.
 */
export function migrateScheduleDocument(doc, { nowIso = new Date().toISOString() } = {}) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('INVALID_SCHEDULE_DOCUMENT: 根对象无效')
  }
  const cloned = structuredClone(doc)
  const tasks = cloned?.tables?.tasks
  if (!tasks || typeof tasks !== 'object' || Array.isArray(tasks)) {
    return {
      document: cloned,
      changed: false,
      migratedTaskIds: [],
      alreadyMigratedTaskIds: [],
      skippedTaskIds: [],
      previews: []
    }
  }

  const migratedTaskIds = []
  const alreadyMigratedTaskIds = []
  const skippedTaskIds = []
  const previews = []

  for (const [taskId, entry] of Object.entries(tasks)) {
    if (!isRecruitingSourcingTask(entry)) {
      skippedTaskIds.push(taskId)
      continue
    }
    const existingPrompt = entry.record.prompt
    if (existingPrompt.includes(RECRUIT_ROUND_SOP_MARKER)) {
      alreadyMigratedTaskIds.push(taskId)
      continue
    }
    const nextPrompt = `${RECRUIT_INBOX_FIRST_SOP_BLOCK}${existingPrompt}`
    entry.record.prompt = nextPrompt
    if (typeof entry.updatedAt === 'string') {
      entry.updatedAt = nowIso
    }
    migratedTaskIds.push(taskId)
    previews.push({
      taskId,
      title: typeof entry.record.title === 'string' ? entry.record.title : '',
      status: entry.status ?? null,
      addedChars: RECRUIT_INBOX_FIRST_SOP_BLOCK.length
    })
  }

  return {
    document: cloned,
    changed: migratedTaskIds.length > 0,
    migratedTaskIds,
    alreadyMigratedTaskIds,
    skippedTaskIds,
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
  now = () => new Date()
} = {}) {
  const resolvedPath = path.resolve(
    scheduleFile || path.join(os.homedir(), '.dsh', 'storages', 'schedule.json')
  )
  await assertNotSymlink(resolvedPath)
  const raw = await fs.readFile(resolvedPath, 'utf8')
  const parsed = JSON.parse(raw)
  const ts = now()
  const result = migrateScheduleDocument(parsed, { nowIso: ts.toISOString() })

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
    changed: result.changed,
    backupPath,
    migratedTaskIds: result.migratedTaskIds,
    alreadyMigratedTaskIds: result.alreadyMigratedTaskIds,
    skippedTaskIds: result.skippedTaskIds,
    previews: result.previews
  }
}

function parseCliArgs(argv) {
  let apply = false
  let scheduleFile = null
  let json = false
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--apply') apply = true
    else if (arg === '--dry-run') apply = false
    else if (arg === '--json') json = true
    else if (arg === '--schedule-file' && argv[i + 1]) {
      scheduleFile = argv[i + 1]
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/migrate-recruiting-schedules.mjs [--schedule-file <path>] [--dry-run|--apply] [--json]'
      )
      process.exit(0)
    }
  }
  return { apply, scheduleFile, json }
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
        `[migrate-schedules:${modeLabel}] migrated=${summary.migratedTaskIds.length} already=${summary.alreadyMigratedTaskIds.length} skipped=${summary.skippedTaskIds.length}`
      )
      for (const p of summary.previews) {
        console.log(`  + ${p.taskId} (${p.status ?? 'unknown'}) ${p.title} [+${p.addedChars} chars]`)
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
