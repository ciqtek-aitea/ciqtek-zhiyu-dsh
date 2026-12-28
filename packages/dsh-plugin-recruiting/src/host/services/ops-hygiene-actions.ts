import os from 'node:os'
import path from 'node:path'
import type { PlatformId } from '../../shared/types.js'
import { PLATFORM_DISPLAY_LABELS } from '../../shared/channels.js'
import {
  auditAndPruneBotMemory,
  MEMORY_DEFAULT_MAX_NOTES_PER_BOT
} from './memory-hygiene-guard.js'
import type { PlatformMuteMode, PlatformMuteStore } from './platform-mute-store.js'

export interface ExecuteMutePlatformActionParams {
  action: 'mute_platform_alerts' | 'unmute_platform_alerts'
  platform?: string | null
  account?: string | null
  muteMode?: PlatformMuteMode
  muteUntilHours?: number
  reason?: string
  platformMuteStore: PlatformMuteStore
  recordAudit?: (entry: {
    action: string
    targetId: string
    platform?: PlatformId
    reason: string
    ok: boolean
  }) => Promise<void>
}

function isRecruitingPlatformId(p?: string | null): p is PlatformId {
  return p === 'boss' || p === 'zhilian' || p === 'liepin' || p === '51job'
}

export async function executeMutePlatformOpsAction(
  params: ExecuteMutePlatformActionParams
): Promise<Record<string, unknown>> {
  const { action, platform, account, platformMuteStore } = params
  if (!isRecruitingPlatformId(platform)) {
    return {
      ok: false,
      action,
      code: 'INVALID_ARGUMENT',
      message: `${action} 必须指定招聘平台（boss / zhilian / liepin / 51job）。`
    }
  }
  const cleanAccount = account?.trim() || 'default'
  const platName = PLATFORM_DISPLAY_LABELS[platform]

  if (action === 'mute_platform_alerts') {
    const mode: PlatformMuteMode =
      params.muteMode === 'until_ts' || typeof params.muteUntilHours === 'number'
        ? 'until_ts'
        : 'until_user_resumes'
    const untilMs =
      mode === 'until_ts'
        ? Date.now() + Math.max(1, Math.min(24 * 30, params.muteUntilHours ?? 24)) * 3_600_000
        : null
    const rec = await platformMuteStore.mutePlatform({
      platform,
      accountId: cleanAccount,
      mode,
      untilMs,
      reason: params.reason?.trim() || `HR 指令静音 ${platName} 告警`
    })
    await params.recordAudit?.({
      action: 'platform_alerts_muted',
      targetId: rec.slotKey,
      platform,
      reason: rec.reason,
      ok: true
    })
    return {
      ok: true,
      action,
      mode: 'executed',
      accountId: rec.accountId,
      accountLabel: `${platName} (${rec.accountId})`,
      muteRecord: rec,
      message:
        mode === 'until_ts' && rec.mutedUntilMs
          ? `已静音 ${platName}（${rec.accountId}）的告警与定时唤醒至 ${new Date(rec.mutedUntilMs).toISOString()}，期间不再重复打扰。`
          : `已持久化静音 ${platName}（${rec.accountId}）的告警与定时唤醒（跨重启生效），直至您主动解除或重新登录核验恢复。`
    }
  }

  const unmuted = await platformMuteStore.unmutePlatform(platform, cleanAccount)
  await params.recordAudit?.({
    action: 'platform_alerts_unmuted',
    targetId: unmuted.slotKey,
    platform,
    reason: params.reason?.trim() || `HR 解除 ${platName} 告警静音`,
    ok: true
  })
  return {
    ok: true,
    action,
    mode: 'executed',
    accountId: cleanAccount,
    accountLabel: `${platName} (${cleanAccount})`,
    existed: unmuted.existed,
    message: unmuted.existed
      ? `已解除 ${platName}（${cleanAccount}）的静音状态，恢复正常告警与定时巡检。`
      : `${platName}（${cleanAccount}）当前未处于静音状态。`
  }
}

export async function executeAuditAndPruneMemoryOpsAction(params: {
  workbenchDir: string
  botsCacheDir?: string
  execute?: boolean
  maxNotesPerBot?: number
  recordAudit?: (entry: { action: string; targetId: string; reason: string; ok: boolean }) => Promise<void>
}): Promise<Record<string, unknown>> {
  const botsCacheDir =
    params.botsCacheDir?.trim() || path.join(os.homedir(), '.dsh', 'cache', 'bots')
  const backupsDir = path.join(params.workbenchDir, 'backups')
  const res = await auditAndPruneBotMemory({
    botsCacheDir,
    backupsDir,
    execute: params.execute === true,
    maxNotesPerBot: params.maxNotesPerBot ?? MEMORY_DEFAULT_MAX_NOTES_PER_BOT
  })
  if (res.ok && res.mode === 'executed' && res.prunedCount > 0) {
    await params.recordAudit?.({
      action: 'bot_memory_pruned',
      targetId: 'notes.json',
      reason: `pruned=${res.prunedCount} kept=${res.keptCount} backup=${res.backupPath ?? 'none'}`,
      ok: true
    })
  }
  return {
    ...res,
    action: 'audit_and_prune_memory'
  }
}
