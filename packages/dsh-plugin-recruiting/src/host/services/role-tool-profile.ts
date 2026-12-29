import { createHash } from 'node:crypto'
import type { PlatformId, RedactedRoleToolDiagnostic } from '../../shared/types.js'
import { ALL_RECRUITING_TOOL_NAMES } from './commission-isolation.js'

export type RecruitingToolRole =
  | 'zp'
  | 'boss'
  | 'zhilian'
  | 'liepin'
  | '51job'
  | 'beisen'
  | 'commission'
  | 'unknown'

const SHARED_SPECIALIST_CHANNEL_TOOLS: readonly string[] = [
  'recruit_channel_accounts',
  'recruit_channel_whoami',
  'recruit_channel_jobs',
  'recruit_channel_quota',
  'recruit_channel_recommend',
  'recruit_channel_search',
  'recruit_channel_inbox',
  'recruit_channel_conversations',
  'recruit_channel_history',
  'recruit_channel_resume',
  'recruit_channel_attachments',
  'recruit_channel_download',
  'recruit_channel_cursors',
  'recruit_channel_request_attachment',
  'recruit_channel_send',
  'recruit_channel_greet',
  'recruit_job_prompt_get',
  'recruit_round_save_review',
  'recruit_workbench_import_resumes',
  'recruit_calibration_list',
  'recruit_calibration_get'
]

const LEGACY_LIEPIN_COMPAT_TOOLS: readonly string[] = [
  'recruit_liepin_whoami',
  'recruit_liepin_jobs',
  'recruit_liepin_quota',
  'recruit_liepin_recommend',
  'recruit_liepin_search',
  'recruit_liepin_resume',
  'recruit_liepin_attachments',
  'recruit_liepin_cursors'
]

const BEISEN_SPECIALIST_TOOLS: readonly string[] = [
  'recruit_beisen_list_actions',
  'recruit_beisen_describe',
  'recruit_beisen_call',
  'recruit_beisen_web_status',
  'recruit_beisen_web_search_screener',
  'recruit_beisen_web_screen_candidate',
  'recruit_beisen_offer_meta',
  'recruit_beisen_offer_list',
  'recruit_beisen_offer_draft',
  'recruit_beisen_offer_preview',
  'recruit_beisen_offer_action',
  'recruit_beisen_interview_summary',
  'recruit_beisen_phone_status',
  'recruit_beisen_phone_readback',
  'recruit_beisen_phone_call',
  'recruit_job_prompt_get',
  'recruit_calibration_list',
  'recruit_calibration_get'
]

/**
 * Optional coding/IDE write tools that recruiting platform specialists never need.
 * Never applied to `@xs` (commission bot) or `@zp` (dispatcher) so scripts & orchestration remain unaffected.
 */
export const NON_RECRUITING_DEV_WRITE_TOOLS: readonly string[] = [
  'edit',
  'write',
  'apply_patch',
  'notebook_edit'
]

const ZP_DISPATCHER_PRUNED_LOW_LEVEL_TOOLS: ReadonlySet<string> = new Set([
  'recruit_channel_recommend',
  'recruit_channel_search',
  'recruit_channel_resume',
  'recruit_channel_attachments',
  'recruit_channel_download',
  'recruit_channel_cursors',
  'recruit_channel_inbox',
  'recruit_channel_conversations',
  'recruit_channel_history',
  'recruit_channel_request_attachment',
  'recruit_channel_accept_attachment',
  'recruit_channel_send',
  'recruit_channel_greet',
  'recruit_channel_mark_read',
  'recruit_round_save_review',
  'recruit_workbench_import_resumes'
])

const ALL_SET = new Set<string>(ALL_RECRUITING_TOOL_NAMES)
const LEGACY_LIEPIN_SET = new Set<string>(LEGACY_LIEPIN_COMPAT_TOOLS)
const BEISEN_TOOL_NAME_PREFIX = 'recruit_beisen_' as const
const ALL_BEISEN_TOOL_NAMES: readonly string[] = ALL_RECRUITING_TOOL_NAMES.filter((name) =>
  name.startsWith(BEISEN_TOOL_NAME_PREFIX)
)

export function resolveRecruitingToolRole(params: {
  botHandle?: string | null
  boundPlatform?: PlatformId | null
  isDispatcher?: boolean
  isCommission?: boolean
}): RecruitingToolRole {
  if (params.isCommission) return 'commission'
  if (params.isDispatcher) return 'zp'
  const clean = (params.botHandle ?? '').trim().replace(/^@+/, '').toLowerCase()
  if (clean === 'xs' || clean === 'commission') return 'commission'
  if (clean === 'zp') return 'zp'
  if (clean === 'beisen') return 'beisen'
  if (params.boundPlatform) return params.boundPlatform
  if (clean === 'boss' || clean.startsWith('boss-')) return 'boss'
  if (clean === 'zhilian' || clean.startsWith('zhilian-')) return 'zhilian'
  if (clean === 'liepin' || clean.startsWith('liepin-')) return 'liepin'
  if (
    clean === 'job51' ||
    clean === '51job' ||
    clean.startsWith('job51-') ||
    clean.startsWith('51job-')
  ) {
    return '51job'
  }
  return 'unknown'
}

export interface RoleToolApplicationDiagnostic {
  readonly sessionId: string
  readonly role: RecruitingToolRole
  readonly restrictSupported: boolean
  readonly applied: boolean
  readonly denyCount: number
  readonly mergedExistingDenyCount: number
  readonly reason: string
  readonly updatedAt: string
}

const ALLOWED_ROLE_TOOL_DIAGNOSTIC_REASONS: ReadonlySet<string> = new Set([
  'applied',
  'role_pruned',
  'tools.restrict_unavailable',
  'unknown_role_unrestricted',
  'empty_deny_list',
  'restrict_error',
  'unscoped_session'
])

/**
 * Item #558 P2-6: Redacts `RoleToolApplicationDiagnostic` for authenticated health endpoints.
 * Replaces raw `sessionId` with a non-reversible short hash (`sess_<8hex>`), enforces a strict
 * static enum whitelist on `reason` (never leaking `err.message` or raw identifiers), and drops all PII/paths.
 */
export function redactRoleToolDiagnostics(
  entries: readonly RoleToolApplicationDiagnostic[]
): RedactedRoleToolDiagnostic[] {
  return entries.map((e) => {
    const cleanSid = typeof e.sessionId === 'string' ? e.sessionId.trim() : ''
    const sessionHash = cleanSid
      ? `sess_${createHash('sha256').update(cleanSid).digest('hex').slice(0, 8)}`
      : 'sess_empty'
    const rawReason = typeof e.reason === 'string' ? e.reason.trim() : ''
    const safeReason = ALLOWED_ROLE_TOOL_DIAGNOSTIC_REASONS.has(rawReason)
      ? rawReason
      : rawReason.startsWith('restrict_error')
        ? 'restrict_error'
        : 'other'
    return {
      sessionHash,
      role: e.role,
      restrictSupported: Boolean(e.restrictSupported),
      applied: Boolean(e.applied),
      denyCount: Number.isFinite(e.denyCount) ? Math.max(0, Math.trunc(e.denyCount)) : 0,
      mergedExistingDenyCount: Number.isFinite(e.mergedExistingDenyCount)
        ? Math.max(0, Math.trunc(e.mergedExistingDenyCount))
        : 0,
      reason: safeReason,
      updatedAt: String(e.updatedAt ?? '')
    }
  })
}

export interface RoleToolProfileResult {
  readonly role: RecruitingToolRole
  readonly allowedRecruitingTools: readonly string[]
  readonly deniedRecruitingTools: readonly string[]
  readonly deniedNativeDevTools: readonly string[]
  readonly denyList: readonly string[]
}

/**
 * Computes the minimal necessary `recruit_*` allowlist & complementary `deny` list for each recruiting role.
 *
 * Security invariants:
 * - `commission` (`@xs`): ALWAYS denies 59/59 `ALL_RECRUITING_TOOL_NAMES` (strictly equivalent to `commission-isolation.ts`).
 * - `liepin` (`@liepin*`): retains all 8 legacy `recruit_liepin_*` compatibility tools so existing Liepin schedules keep 100% parity.
 * - `unknown`: returns empty `denyList` (never over-restricts user custom bots).
 */
export function resolveRoleToolProfile(params: {
  botHandle?: string | null
  boundPlatform?: PlatformId | null
  isDispatcher?: boolean
  isCommission?: boolean
  disabledPlatforms?: readonly PlatformId[]
  pruneNonRecruitingDevTools?: boolean
  enableBeisen?: boolean
}): RoleToolProfileResult {
  const role = resolveRecruitingToolRole(params)
  const disableBeisenTools = params.enableBeisen === false
  if (role === 'commission') {
    return {
      role,
      allowedRecruitingTools: [],
      deniedRecruitingTools: [...ALL_RECRUITING_TOOL_NAMES],
      deniedNativeDevTools: [],
      denyList: [...ALL_RECRUITING_TOOL_NAMES]
    }
  }
  if (role === 'unknown') {
    if (disableBeisenTools) {
      const deniedBeisen = [...ALL_BEISEN_TOOL_NAMES]
      const allowedNonBeisen = ALL_RECRUITING_TOOL_NAMES.filter(
        (n) => !n.startsWith(BEISEN_TOOL_NAME_PREFIX)
      )
      return {
        role,
        allowedRecruitingTools: allowedNonBeisen,
        deniedRecruitingTools: deniedBeisen,
        deniedNativeDevTools: [],
        denyList: deniedBeisen
      }
    }
    return {
      role,
      allowedRecruitingTools: [...ALL_RECRUITING_TOOL_NAMES],
      deniedRecruitingTools: [],
      deniedNativeDevTools: [],
      denyList: []
    }
  }

  let allowedSet: Set<string>
  const disabled = new Set(params.disabledPlatforms ?? [])
  if (role === 'boss') {
    allowedSet = new Set<string>([
      ...SHARED_SPECIALIST_CHANNEL_TOOLS,
      'recruit_channel_accept_attachment',
      'recruit_channel_mark_read',
      ...(!disabled.has('boss') ? ['recruit_channel_handover_control'] : [])
    ])
  } else if (role === 'zhilian') {
    allowedSet = new Set<string>([
      ...SHARED_SPECIALIST_CHANNEL_TOOLS,
      'recruit_channel_mark_read',
      ...(!disabled.has('zhilian') ? ['recruit_channel_handover_control'] : [])
    ])
  } else if (role === '51job') {
    allowedSet = new Set<string>(SHARED_SPECIALIST_CHANNEL_TOOLS)
  } else if (role === 'liepin') {
    allowedSet = new Set<string>([
      ...SHARED_SPECIALIST_CHANNEL_TOOLS,
      'recruit_channel_mark_read',
      ...LEGACY_LIEPIN_COMPAT_TOOLS
    ])
  } else if (role === 'beisen') {
    allowedSet = new Set<string>(BEISEN_SPECIALIST_TOOLS)
  } else {
    // `@zp` dispatcher (Knife 1): prunes 8 legacy `recruit_liepin_*` wrappers + 16 specialist-only
    // low-level platform sourcing/chat-write tools to cut schema token tax while keeping all 8 Chief-of-Staff
    // governance/ledger/Zhiyu tools, account/job/quota read tools, calibration, Zhiyu, Beisen, and DingTalk tools.
    allowedSet = new Set<string>(
      ALL_RECRUITING_TOOL_NAMES.filter(
        (name) => !LEGACY_LIEPIN_SET.has(name) && !ZP_DISPATCHER_PRUNED_LOW_LEVEL_TOOLS.has(name)
      )
    )
    if (disabled.has('boss')) {
      allowedSet.delete('recruit_channel_accept_attachment')
    }
  }

  if (disableBeisenTools) {
    for (const toolName of ALL_BEISEN_TOOL_NAMES) {
      allowedSet.delete(toolName)
    }
  }

  const allowedRecruitingTools = ALL_RECRUITING_TOOL_NAMES.filter((n) => allowedSet.has(n))
  const deniedRecruitingTools = ALL_RECRUITING_TOOL_NAMES.filter((n) => !allowedSet.has(n))
  const isSpecialist =
    role === 'boss' || role === 'zhilian' || role === 'liepin' || role === '51job' || role === 'beisen'
  const deniedNativeDevTools =
    isSpecialist && params.pruneNonRecruitingDevTools === true
      ? [...NON_RECRUITING_DEV_WRITE_TOOLS]
      : []

  // Sanity guard: every allowed tool belongs to ALL_RECRUITING_TOOL_NAMES
  for (const t of allowedRecruitingTools) {
    if (!ALL_SET.has(t)) {
      throw new Error(`Unknown recruiting tool in role profile: ${t}`)
    }
  }

  return {
    role,
    allowedRecruitingTools,
    deniedRecruitingTools,
    deniedNativeDevTools,
    denyList: [...deniedRecruitingTools, ...deniedNativeDevTools]
  }
}
