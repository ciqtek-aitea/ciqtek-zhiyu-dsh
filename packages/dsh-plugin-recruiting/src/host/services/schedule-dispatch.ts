import fs from 'node:fs/promises'
import { inspectStartup } from '../../../bin/desktop-startup.mjs'
import { detectDshProfileContention } from './process-contention-guard.js'

export class ScheduleBlocked extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
  }
}

export async function assertSingleWriter(listProcesses?: () => Promise<string>): Promise<void> {
  const report = await detectDshProfileContention({ listProcesses })
  if (report.hasContention || report.code) {
    throw new ScheduleBlocked(report.code ?? 'DSH_PROFILE_CONTENTION_DETECTED', '无法确认唯一写入实例，已暂停本次操作。')
  }
}

// A cooperating plugin can only dispatch under a single exclusive lease per schedule store.
// Never remove existing leases or stop another writer. An abandoned lease needs human review.
export async function withScheduleWriter<T>(
  store: string, listProcesses: (() => Promise<string>) | undefined, handle: string | null, task: () => Promise<T>
): Promise<T> {
  try {
    await inspectStartup({ handle: handle ?? undefined })
  } catch {
    throw new ScheduleBlocked('WORKSPACE_START_BLOCKED', '请先核对工作目录与系统授权，任务未下发。')
  }
  const file = store + '.recruiting-dispatch'
  const lease = await fs.open(file, 'wx', 0o600).catch(() => null)
  if (!lease) throw new ScheduleBlocked('SCHEDULE_WRITER_BUSY', '调度存储被占用或不可写，任务未下发。')
  try {
    await assertSingleWriter(listProcesses)
    return await task()
  } finally {
    await lease.close()
    await fs.unlink(file)
  }
}

export function checkBotsReply(status: number, body: string): Record<string, unknown> {
  if (/active write handle|write handle|SESSION_WRITE_HANDLE_LOCKED/i.test(body) && (status >= 400 || /"ok"\s*:\s*false/.test(body))) {
    throw new ScheduleBlocked('SESSION_WRITE_HANDLE_LOCKED', '会话被其他写入实例占用，请核对旧实例。')
  }
  if (status < 200 || status >= 300) throw new Error(`DSH Bots HTTP ${status}`)
  const result = JSON.parse(body)
  if (result?.ok === false) throw new Error('DSH Bots rejected action')
  return result
}
