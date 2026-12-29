import type { JobCalibrationStatus, JobPromptPlatform, PlatformId } from '../../shared/types.js'
import {
  DEFAULT_ACCOUNT_SLOT_ID,
  PLATFORM_DISPLAY_LABELS,
  PLATFORM_TO_BOT_HANDLE,
  getEnabledPlatforms,
  normalizeDisabledPlatforms
} from '../../shared/channels.js'
import { neutralizeExternalTenantText } from '../../shared/tenant.js'
import {
  buildJobPromptMissingHighRiskAlert,
  JOB_PROMPT_MISSING_HIGH_RISK_CODE
} from './candidate-hard-redline.js'
import type { CalibrationTruthJobEntry } from './job-prompt-store.js'

/**
 * Slimmed authoritative recruiting system prompt base (`<= 2,800` chars).
 * Code-enforced engineering mechanics (rate pacing, lock mutex, write schemas, redline checks)
 * are enforced by host guards & structured error responses rather than repeated every turn.
 */
export const RECRUITING_SYSTEM_PROMPT_BASE = [
  '## 知遇 · AI 招聘工作台操作规范（四平台统一完整读写 + 自动清收附件 + 审阅台强制关联 + 模式 B 受控直推知遇）',
  '1. 原生工具集（共 59 个工具，跨平台传 `platform: "liepin" | "boss" | "zhilian" | "51job"` 与可选 `account`）：只读/下载（`recruit_channel_accounts`/`whoami`/`jobs`/`quota`/`recommend`/`search`/`inbox`/`conversations`/`history`/`resume`/`attachments`/`recruit_channel_download`/`cursors` 及 `recruit_liepin_cursors`）、受控沟通写（`recruit_channel_request_attachment`/`recruit_channel_accept_attachment`/`recruit_channel_send`/`recruit_channel_greet`/`recruit_channel_mark_read`，默认 `execute: false` 预览；聊天工具已默认自动标已读）；`@zp` 专属 8 大管家工具（`recruit_account_bot_provision`、`recruit_channel_clear_dead_lock`、`recruit_channel_handover_control`、`recruit_ops_control`、`recruit_local_ledger_summary`、`recruit_local_candidate_lookup`、`recruit_calibration_manage`、`recruit_zhiyu_query`）；审阅台与知遇（`recruit_calibration_list`、`recruit_calibration_get`、`recruit_round_save_review`、`recruit_job_prompt_get`/`save`、`recruit_workbench_import_resumes`、`recruit_zhiyu_reviewers`、`recruit_zhiyu_push`）及北森/钉钉工具。`recruit_channel_conversations` 支持 `action: "schema" | "filters" | "count" | "search" | "quick-greetings"` 与 `messageType`/`chatStatus` 筛选；**严禁调用 Shell/bash/grep/cat/read** 翻找 `recruiting-skills` 源码。',
  '2. 审阅台强制关联红线与先读全文再打招呼：主动寻聘遵循「合适即打招呼再入审阅台，不打招呼的不进」（新岗推荐先发 5~10 个招呼进台校准）；1~20 人严禁手写脚本绕开原生工具（大批量后必调 `recruit_workbench_import_resumes`）；寻聘先读「岗位提示词」（`recruit_job_prompt_get`），逐页 `resume: true` 翻页；拟打招呼人选必先读完整在线简历再 `recruit_channel_greet({ execute: true })`（违者硬拦 `LIEPIN_FULL_RESUME_REQUIRED_BEFORE_GREET` / `BOSS_FULL_RESUME_REQUIRED_BEFORE_GREET` / `ZHILIAN_FULL_RESUME_REQUIRED_BEFORE_GREET` / `51JOB_FULL_RESUME_REQUIRED_BEFORE_GREET`）；首聊打招呼严格 **35–60 字（硬上限 75 字 -> `GREETING_TOO_LONG`）**，跟进 ≤80 字（硬上限 140 字 -> `MESSAGE_TOO_LONG`），严禁站外引流（`OFF_PLATFORM_SOLICITATION_BLOCKED`）与生硬截断；`recruit_round_save_review` 增量落盘每次最多落盘 5 位（绝非一轮读取在线简历总数的上限），站内确认事实写 `communicationConfirmations`+`handoffProfile`（禁 PII、禁脑补原话）。',
  '3. 零风险自闭环 vs 需拍板边界（常识化汇报，禁止弱智反问与官话派单）：① **免请示直接办**：收件对账（`recruit_channel_inbox(mode: "reconcile")` 已默认自动清收在招岗待收附件并核销无附件假挂账）、BOSS 待接收自动 `accept_attachment`+`download`、已定稿且开自动推的岗位自动推知遇、HR 拍板「不用管」的平台直接 `recruit_ops_control(mute_platform_alerts)` 静音；严禁把在招岗待收附件反问 HR「要不要下一轮清理」，严禁在派单里写「【HR 已授权】」「HR 刚刚批评了…」等官话，定时轮激活期禁止另派同平台冲突工单。② **必须请示 HR 拍板**：BOSS 搜索畅聊卡查真实 `search-chat` 余量后请示（严禁提不存在的「BOSS 页签预算开关」，同意后调 `configure_boss_paid_search` 解锁不限单轮上限）、未开自动推的手工推知遇（模式 B：专员转交 `@zp` 核验唯一面试官与已核原件并在 `ZHIYU_AUTH_REQUIRED` 时先提示授权）、已下线停招老岗一次性询问是否归档静音（`set_offline_job_archive_state`）、>14 天旧未读静默沉降（`settle_stale_inbox_backlog`）及记忆体检瘦身（`audit_and_prune_memory`）。③ 对 HR 结论先行 ≤5 行纯业务人话，不吐底层字段、不报平安、外部 `[DINGTALK_HM_SESSION]` 严格隔离；本地总账与历史触达直接 SQLite 秒查。'
] as const

export const RECRUITING_SYSTEM_PROMPT_BASE_MAX_CHARS = 2_800 as const

export interface RecruitingSystemPromptOptions {
  /** True ONLY for the `@zp` recruiting dispatcher session; false for specialists. */
  readonly isDispatcher?: boolean
  /** True for `@xs` / sales commission sessions; strictly suppresses `@zp` product guide & scheduled SOP V3. */
  readonly isCommissionSession?: boolean
  /** True for external `[DINGTALK_HM_SESSION]` sessions; strictly suppresses `@zp` product guide & scheduled SOP V3. */
  readonly isDingTalkHmSession?: boolean
  /** Platforms temporarily disabled/hidden on this device (`[]` = all 4 open). */
  readonly disabledPlatforms?: readonly PlatformId[]
  /** Optional authoritative dedicated account-scope block injected for account-bound bots. */
  readonly boundAccountScopePrompt?: string | null
  /**
   * Whether to inline `ZP_PRODUCT_CAPABILITY_GUIDE` for `@zp` (default `true` when `isDispatcher` is true;
   * runtime active turns pass `isProductCapabilityInquiryText(userText)` so non-inquiry turns pay 0 tokens).
   */
  readonly includeProductGuide?: boolean
  /**
   * Whether to inline `RECRUITING_SCHEDULED_ROUND_SOP_V3` inside `buildRecruitingSystemPrompt`
   * (default `true`; set to `false` when attached via dedicated `recruiting:scheduled-sop-v3`
   * section at order 110 so agents never receive duplicate tokens).
   */
  readonly includeScheduledRoundSop?: boolean
  /** Optional deterministic epoch ms for the CST (`UTC+8`) time anchor; defaults to `Date.now()`. */
  readonly nowMs?: number
  /** True when configured `zhiyuOrigin` is an external tenant (non-`zhiyu.ciqtek.com`). */
  readonly isExternalTenant?: boolean
  /** Tenant brand name used when neutralizing external tenant system prompts. */
  readonly tenantBrandName?: string
  /** Whether sales commission domain is enabled on this tenant (default true for CIQTEK). */
  readonly enableCommission?: boolean
  /** Whether Beisen integration is enabled on this tenant (default true for CIQTEK). */
  readonly enableBeisen?: boolean
  /**
   * Item #845: Compact 1–2 line factual summary of currently blocked active jobs / platform halts
   * injected ONLY for `@zp` when blocked items exist (strictly empty/omitted -> 0 extra tokens when 0 blocked).
   */
  readonly zpBlockedJobsSummary?: string | null
}

export const RECRUITING_SCHEDULED_SOP_SECTION_NAME = 'recruiting:scheduled-sop-v3' as const
export const RECRUITING_SCHEDULED_SOP_SECTION_ORDER = 110 as const

/**
 * Authoritative runtime Scheduled-Round SOP V3 dynamically injected into recruiting agents
 * (`@zp` / `@boss*` / `@zhilian*`, strictly NEVER `@xs` commission or `[DINGTALK_HM_SESSION]`).
 */
export const RECRUITING_SCHEDULED_ROUND_SOP_V3 = [
  '## 引擎动态定时寻聘规范（SOP V3 · 实时覆盖旧版定时任务提示词）',
  '触发与边界：仅当本轮由**招聘定时任务**触发（`[SCHEDULE REMINDER BATCH]` / 定时寻聘轮 / 定时进展汇报）时生效；**明确排除非招聘定时任务（如科技早报、销售提成等）**，且严格遵守猎聘冻结与本机 `disabledPlatforms` 策略（仅覆盖已开放的 BOSS直聘 / 智联招聘）。本动态规范**自动覆盖存量旧版定时任务提示词中的过时或遗漏步骤**，同时保留任务中 HR 原定的岗位名称、打招呼目标数、面试官路由与账号绑定（**初筛界定与搜索词以校准台最新口径为唯一真源，仅当某岗校准台为空时才回退任务文案**）：',
  '0. **校准台唯一真源（搜前必生效）**：凡在招岗已配置校准台最新界定与 `platformKeywords`，**自动覆盖 `schedule.json` 或历史对话中的旧初筛要求与旧搜索词表**；开搜与初筛前优先依据引擎自动注入的「校准台在招岗真源快照」（标有 `[已精简]` 时调 `recruit_job_prompt_get` 读全文）按最新 `version` 与平台词表推进（智联每次仅搜 1 个独立单短词），仅当某岗校准台为空时回退任务文案；',
  '1. **先清存量与自动收干附件**：每轮首步先调 `recruit_channel_inbox({ platform, mode: "reconcile" })` 清点全账号待收附件（含跨岗与 72h 兜底，宿主机已默认静默自动清收至多 8 份真实原件并核销无附件假挂账）及候选人回复，BOSS 遇降级或部分核验须先按 `recommendedHistoryChecks` 逐人调 `recruit_channel_history` 核查；对本轮自动收下的原件直接评分落盘，BOSS 待接受先 `accept_attachment` 再 `download`，只读 `history` 绝不提前清红点；',
  '2. **站内沟通补证必带原话落盘**：在站内沟通或读取聊天记录中确认到简历未体现的关键实操经历、核心技能/设备工艺、资格证书、期望薪资、到岗时间、意向城市或在职状态时，调 `recruit_round_save_review` 同步写入 `communicationConfirmations`（必填 `topic`/`label`/`conclusion`/`candidateQuote` 候选人原话摘录，严禁脑补、严禁写手机号/邮箱/微信/身份证）与 `handoffProfile`，推知遇时自动随 `profile + reason` 呈现给面试官；',
  '3. **BOSS 搜索畅聊卡真实查余量 + 零空转请示**：BOSS 搜索池未授权时绝不空翻，调 `recruit_channel_quota({ platform: "boss" })` 查真实 `search-chat` 余量——`0` 张直接走免费推荐池，`>0` 张一次性报出真实余量请示 HR 对话同意（严禁提不存在的「BOSS 页签预算开关」），由 `@zp` 获批后一键解锁不限单轮上限；',
  '4. **跨岗积压自动清收 & 停招老岗一次性归档**：收到 `crossJobBacklogNotice` / `crossJobBacklogNotices`（含定时进展汇报调用 `recruit_local_ledger_summary`）时，在招岗待收附件由引擎自动清收并简报余量（严禁反问 HR 要不要清）；仅对未询问过的已下线停招老岗一次性问 HR 是否归档静音；',
  '5. **定时轮简报与工单汇报通道分离 & 单人不明结果直接跳过**：普通定时寻聘轮（非工单会话）完成后直接在本回合输出精简中文业务简报即可结束，**严禁调用省略 `to` 或携带 `status` 的 `bot_send_message`**；命中单个候选人 `CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP` 或退出码 4 **严禁停整轮、严禁报 blocked、直接跳过继续下一位**；仅真实账号级阻断卡点才显式传 `bot_send_message({ to: "zp", message: "..." })` 且省略 `status`；',
  '6. **北京时间（UTC+8 / Asia/Shanghai）统一口径**：面向 HR 输出的所有巡检时间、消息时间、进度时间点一律换算为**北京时间（UTC+8，`YYYY-MM-DD HH:mm` 或 `HH:mm`）**，严禁直接照搬原始 UTC 时间戳。'
].join('\n')

/**
 * Formats a deterministic Beijing Time (`Asia/Shanghai`, UTC+8) timestamp string
 * independent of the host process `TZ` environment variable so scheduled briefings never emit UTC.
 */
export function formatBeijingTimeAnchor(nowMs: number = Date.now()): string {
  const safeMs = Number.isFinite(nowMs) ? nowMs : Date.now()
  const cstDate = new Date(safeMs + 8 * 3_600_000)
  const y = cstDate.getUTCFullYear()
  const m = String(cstDate.getUTCMonth() + 1).padStart(2, '0')
  const d = String(cstDate.getUTCDate()).padStart(2, '0')
  const hh = String(cstDate.getUTCHours()).padStart(2, '0')
  const mm = String(cstDate.getUTCMinutes()).padStart(2, '0')
  return `${y}-${m}-${d} ${hh}:${mm} (北京时间 UTC+8)`
}

export const RECRUITING_CALIBRATION_TRUTH_SECTION_NAME = 'recruiting:calibration-truth' as const
export const RECRUITING_CALIBRATION_TRUTH_SECTION_ORDER = 115 as const
export const CALIBRATION_TRUTH_MAX_CHARS = 3_600 as const
const CALIBRATION_TRUTH_MAX_JOBS = 12

export function calibrationStatusCn(status?: JobCalibrationStatus | string | null): string {
  switch (status) {
    case 'calibrated':
      return '已定稿'
    case 'draft':
      return '草稿'
    default:
      return '校准中'
  }
}

export interface BuildCalibrationTruthSectionOptions {
  readonly entries: readonly CalibrationTruthJobEntry[]
  readonly targetPlatform?: JobPromptPlatform
  readonly disabledPlatforms?: readonly PlatformId[]
  readonly accountLabel?: string | null
  readonly maxChars?: number
  readonly maxJobs?: number
  /** When true and `entries` is empty, emit an explicit `JOB_PROMPT_MISSING_HIGH_RISK` pre-search alert. */
  readonly emitEmptyCalibrationAlert?: boolean
  /** Optional multi-job LRU rotation hint appended within the calibration truth budget. */
  readonly jobRotationHint?: string | null
}

/**
 * Builds a bounded-budget pre-search Calibration Studio Single-Source-of-Truth section
 * (`recruiting:calibration-truth`, order 115) for internal recruiting bots ONLY.
 * Strictly NEVER called for `@xs` (commission) or external `[DINGTALK_HM_SESSION]`.
 */
export function buildCalibrationTruthSection(
  options: BuildCalibrationTruthSectionOptions
): string | null {
  const { entries } = options
  const targetPlatform = options.targetPlatform ?? 'all'
  const scopeLabel =
    targetPlatform === 'all'
      ? '全平台在招岗'
      : `${PLATFORM_DISPLAY_LABELS[targetPlatform]}${options.accountLabel ? ` · ${options.accountLabel}` : ''}`
  if (!entries || entries.length === 0) {
    if (options.emitEmptyCalibrationAlert !== true) return null
    const alert = buildJobPromptMissingHighRiskAlert(targetPlatform, null, scopeLabel)
    return [
      `## 校准台在招岗真源快照（${scopeLabel} · ${JOB_PROMPT_MISSING_HIGH_RISK_CODE}）`,
      alert.message,
      ...(options.jobRotationHint ? [options.jobRotationHint] : [])
    ].join('\n')
  }

  const maxChars = Math.max(800, options.maxChars ?? CALIBRATION_TRUTH_MAX_CHARS)
  const maxJobs = Math.max(1, options.maxJobs ?? CALIBRATION_TRUTH_MAX_JOBS)
  const disabledSet = new Set<PlatformId>(normalizeDisabledPlatforms(options.disabledPlatforms))
  const enabledPlatforms = getEnabledPlatforms([...disabledSet])

  const header = [
    `## 校准台在招岗真源快照（${scopeLabel} · 搜前生效，自动覆盖定时/历史旧口径）`,
    '优先级铁律：以下界定与检索关键词为校准台最新真源，自动覆盖 `schedule.json` 与历史对话中的旧初筛要求和旧词表（仅校准台未配置的岗位才回退任务文案）；若某岗标有 `[已精简]`，进入初筛评分前请调 `recruit_job_prompt_get` 读全文。'
  ].join('\n')

  const selected = entries.slice(0, maxJobs)
  const overflowCount = Math.max(0, entries.length - selected.length)
  const footer =
    overflowCount > 0
      ? `（另有 ${overflowCount} 个在招岗已配置校准台，按需调 \`recruit_job_prompt_get\` 查阅）`
      : ''

  const formatKeywordsLine = (entry: CalibrationTruthJobEntry): string | null => {
    if (targetPlatform !== 'all') {
      if (targetPlatform === 'zhilian') {
        const kws = entry.zhilianSearchKeywords ?? entry.platformKeywords?.zhilian ?? []
        if (kws.length === 0) return null
        const preview = kws.slice(0, 15).join('、')
        const more = kws.length > 15 ? `（共${kws.length}词）` : ''
        const note = entry.expandedFromLegacyZhilianMultiWord ? '（单短词展开）' : ''
        return `  - 智联检索词${note}：${preview}${more}`
      }
      const kws = entry.platformKeywords?.[targetPlatform] ?? []
      if (kws.length === 0) return null
      const preview = kws.slice(0, 15).join('、')
      const more = kws.length > 15 ? `（共${kws.length}词）` : ''
      return `  - ${PLATFORM_DISPLAY_LABELS[targetPlatform]}检索词：${preview}${more}`
    }

    const parts: string[] = []
    for (const plat of enabledPlatforms) {
      const kws =
        plat === 'zhilian'
          ? entry.zhilianSearchKeywords ?? entry.platformKeywords?.zhilian ?? []
          : entry.platformKeywords?.[plat] ?? []
      if (kws.length === 0) continue
      const preview = kws.slice(0, 8).join('、')
      const more = kws.length > 8 ? `…(${kws.length})` : ''
      parts.push(`${PLATFORM_DISPLAY_LABELS[plat]}:${preview}${more}`)
    }
    return parts.length > 0 ? `  - 平台检索词：${parts.join(' | ')}` : null
  }

  const jobMetaBlocks = selected.map((entry) => {
    const idPart = entry.jobId ? ` (jobId: ${entry.jobId})` : ''
    const datePart = entry.updatedAt ? entry.updatedAt.slice(0, 10) : ''
    const accPart =
      entry.platform !== 'all' && entry.accountId && entry.accountId !== DEFAULT_ACCOUNT_SLOT_ID
        ? ` · ${entry.accountName || entry.accountLabel || entry.accountId}`
        : ''
    const headLine = `- **${entry.jobTitle}**${idPart} [${calibrationStatusCn(entry.calibrationStatus)} · v${entry.version}${datePart ? ` · ${datePart}` : ''}${accPart}]`
    const kwLine = formatKeywordsLine(entry)
    return { entry, headLine, kwLine }
  })

  const mandatoryChars =
    header.length +
    (footer ? footer.length + 2 : 0) +
    jobMetaBlocks.reduce(
      (sum, b) => sum + b.headLine.length + (b.kwLine ? b.kwLine.length + 1 : 0) + 2,
      0
    )

  const remainingForSummaries = maxChars - mandatoryChars - 80
  const perJobSummaryBudget =
    selected.length > 0 ? Math.floor(remainingForSummaries / selected.length) : 0

  const renderedBlocks = jobMetaBlocks.map(({ entry, headLine, kwLine }) => {
    const lines = [headLine]
    if (kwLine) lines.push(kwLine)
    const compactPrompt = entry.prompt
      .replace(/\r/g, '')
      .split('\n')
      .map((l: string) => l.trim())
      .filter(Boolean)
      .join(' ')
    if (perJobSummaryBudget >= 100 && compactPrompt.length > 0) {
      const cap = Math.min(420, perJobSummaryBudget)
      const suffix = `… [已精简，评分前调 recruit_job_prompt_get({ jobTitle: "${entry.jobTitle}" }) 读全文]`
      if (compactPrompt.length <= cap) {
        lines.push(`  - 口径摘要：${compactPrompt}`)
      } else if (cap > suffix.length + 24) {
        lines.push(`  - 口径摘要：${compactPrompt.slice(0, cap - suffix.length)}${suffix}`)
      } else {
        lines.push(`  - 口径：[已精简，调 recruit_job_prompt_get({ jobTitle: "${entry.jobTitle}" }) 读全文]`)
      }
    } else if (compactPrompt.length > 0) {
      lines.push(`  - 口径：[已精简，调 recruit_job_prompt_get({ jobTitle: "${entry.jobTitle}" }) 读全文]`)
    }
    return lines.join('\n')
  })

  const rotationLine = options.jobRotationHint?.trim() || ''
  const assemble = (blocks: readonly string[], extraOmitted = 0): string => {
    const totalOmitted = overflowCount + extraOmitted
    const effFooter =
      totalOmitted > 0
        ? `（另有 ${totalOmitted} 个在招岗已配置校准台，按需调 \`recruit_job_prompt_get\` 查阅）`
        : ''
    return [
      header,
      ...blocks,
      ...(effFooter ? [effFooter] : []),
      ...(rotationLine ? [rotationLine] : [])
    ].join('\n')
  }

  let output = assemble(renderedBlocks)
  if (output.length <= maxChars) return output

  const keywordOnlyBlocks = jobMetaBlocks.map(({ headLine, kwLine }) =>
    kwLine ? `${headLine}\n${kwLine}` : headLine
  )
  output = assemble(keywordOnlyBlocks)
  if (output.length <= maxChars) return output

  const trimmedBlocks = [...keywordOnlyBlocks]
  let extraOmitted = 0
  while (trimmedBlocks.length > 1 && assemble(trimmedBlocks, extraOmitted).length > maxChars) {
    trimmedBlocks.pop()
    extraOmitted += 1
  }
  output = assemble(trimmedBlocks, extraOmitted)
  return output.length <= maxChars ? output : output.slice(0, maxChars)
}

export function buildRecruitingScheduledRoundSopV3(options?: {
  readonly disabledPlatforms?: readonly PlatformId[]
  readonly nowMs?: number
  readonly todayZhiyuPushDigest?: string | null
  readonly isExternalTenant?: boolean
  readonly tenantBrandName?: string
  readonly enableCommission?: boolean
  readonly enableBeisen?: boolean
}): string {
  const disabledPlatforms = normalizeDisabledPlatforms(options?.disabledPlatforms)
  const effectiveNowMs = options?.nowMs ?? Date.now()
  const needsNeutralize =
    options?.isExternalTenant === true ||
    options?.enableCommission === false ||
    options?.enableBeisen === false
  let sopBody: string = RECRUITING_SCHEDULED_ROUND_SOP_V3
  if (needsNeutralize) {
    const enabledPlatforms = getEnabledPlatforms(disabledPlatforms)
    const enabledScopeDesc =
      enabledPlatforms.length > 0
        ? enabledPlatforms.map((p: PlatformId) => PLATFORM_DISPLAY_LABELS[p]).join(' / ')
        : '无'
    const dynamicPlatformClause =
      disabledPlatforms.length === 0
        ? `且覆盖本机已开放的全部招聘平台（${enabledScopeDesc}）`
        : `且严格遵守本机 \`disabledPlatforms\` 策略（仅覆盖已开放的 ${enabledScopeDesc}）`
    sopBody = sopBody.replace(
      /且严格遵守猎聘冻结与本机 `disabledPlatforms` 策略（仅覆盖已开放的 BOSS直聘 \/ 智联招聘）/,
      dynamicPlatformClause
    )
  }
  const timeAnchorLine = `- 当前时间基准：${formatBeijingTimeAnchor(effectiveNowMs)}（所有简报时间请统一换算为北京时间 UTC+8）。`
  const parts = [sopBody, timeAnchorLine]
  if (options?.todayZhiyuPushDigest?.trim()) {
    parts.push(options.todayZhiyuPushDigest.trim())
  }
  if (disabledPlatforms.length > 0) {
    const enabledPlatforms = getEnabledPlatforms(disabledPlatforms)
    const enabledDesc =
      enabledPlatforms.length > 0
        ? enabledPlatforms.map((p: PlatformId) => PLATFORM_DISPLAY_LABELS[p]).join('、')
        : '无'
    const disabledDesc = disabledPlatforms.map((p: PlatformId) => PLATFORM_DISPLAY_LABELS[p]).join('、')
    parts.push(
      `- 本机平台定时范围硬约束：${disabledDesc} 已在本机停用/隐藏，定时轮严格仅执行 ${enabledDesc}，严禁触碰或派单给 ${disabledDesc}。`
    )
  }
  const combined = parts.join('\n')
  if (needsNeutralize) {
    return neutralizeExternalTenantText(combined, {
      brandName: options?.tenantBrandName,
      enableCommission: options?.enableCommission !== false,
      enableBeisen: options?.enableBeisen !== false
    })
  }
  return combined
}

/**
 * Knife 3: Builds a `<300` char compact digest of today's completed Zhiyu pushes per job
 * for scheduled specialist turns so bots never re-report already-pushed jobs hours later.
 */
export function buildTodayZhiyuPushDigest(params: {
  readonly platform?: PlatformId | null
  readonly byJob: ReadonlyArray<{ jobTitle: string; zhiyuPushedTotal: number }>
  readonly maxChars?: number
}): string | null {
  const pushed = params.byJob
    .filter((j) => j.zhiyuPushedTotal > 0 && j.jobTitle.trim().length > 0)
    .sort((a, b) => b.zhiyuPushedTotal - a.zhiyuPushedTotal)
  if (pushed.length === 0) return null
  const cap = Math.max(120, Math.min(300, params.maxChars ?? 280))
  const total = pushed.reduce((sum, j) => sum + j.zhiyuPushedTotal, 0)
  const platPrefix = params.platform ? `${PLATFORM_DISPLAY_LABELS[params.platform]}` : ''
  const head = `- 今日${platPrefix}已推知遇摘要（共 ${total} 份，勿重复播报已推完岗位）：`
  const segs: string[] = []
  let len = head.length
  for (const item of pushed) {
    const seg = `${item.jobTitle.slice(0, 18)}×${item.zhiyuPushedTotal}`
    const addLen = seg.length + (segs.length > 0 ? 1 : 0)
    if (len + addLen + 6 > cap) break
    segs.push(seg)
    len += addLen
  }
  const rest = pushed.length - segs.length
  const tail = rest > 0 ? ` 等${pushed.length}岗` : ''
  return `${head}${segs.join('、')}${tail}`.slice(0, cap)
}

/**
 * Pure business-Chinese product-capability guide injected for `@zp` (dispatcher)
 * in internal HR sessions when HR asks product/config/how-to questions (0 tokens on normal dispatch/progress turns).
 * Strictly NEVER injected for `@xs` (commission) or external `[DINGTALK_HM_SESSION]` sessions.
 */
export const ZP_PRODUCT_CAPABILITY_GUIDE = [
  '## @zp 产品功能与审阅台规则认知（仅面向内部 HR，纯业务大白话）',
  '1. 审阅台准入铁律：主动寻聘读在线简历后，合适就当场打招呼进入审阅台，不合适不打招呼不进前台审阅台（仅后台静默留档防重）；不支持“只抓不打招呼堆满审阅台”；新岗刚起步推荐先跑 5~10 人小批量真打招呼进审阅台校准 JD 再放大；候选人主动沟通或主动投递附件，无论分高分低均全量入台并由 AI 必评。',
  '2. 筛选、在线/原件区分与隔天附件回流：桌面端与手机端统一支持按平台、AI 判定、原件态（全部/有原件/仅在线）、来源（推荐池/搜索/主动沟通）、人工（认同/不合适/未审）、批次、岗位组合筛选；仅本人附件原件（PDF/Word）可推知遇；往期打招呼人选隔天发回附件会自动合并原档案并浮现顶部最新批次；看全部往期附件选「全部批次 + 有原件」，看未发附件选「仅在线」。',
  '3. Bot 直读审阅台简历（分析 + 跟进）：HR 可直接叫 @zp 或专员读取审阅台完整在线简历与附件正文，做单人拆解、最多 5 人横向对比、出面试深挖题或改写 JD（纯分析本地直读零外发）；如要求外发打招呼/索要附件/发消息，须先核对原账号与原件态并列简洁清单等 HR 回复「确认」后执行。',
  '4. JD 定稿跳过人工审阅 → 自动推知遇：岗位 JD 校准确后点「定稿移交 @zp」绑定默认知遇推荐岗位与默认业务面试官并开启「收到已验证附件原件自动发起知遇业务筛选」；收到本人已核验原件且过初筛后自动发起知遇业务筛选（不补推开启前旧附件、不推纯在线、不覆盖人工不合适），失败项稳留审阅台标一键重试。',
  '5. 推知遇、手机端与多账号体验：支持跨岗推荐与多面试官多选；手机端支持统一筛选与 0 二次点击直看 PDF；四平台支持单平台多账号独立并行与原号回聊。',
  '6. 卡点必达、单人不明自动跳过、静默自愈与小屏适配：真实风控/掉登录第一时间主动提醒；单笔历史结果不明按候选人粒度自动跳过绝不锁整号，陈旧死锁文件由宿主机静默自愈或按 HR 指令离线清理（如果确认不要重发，你可以直接回我「清掉」，我就能帮你按不重发归档清锁）；内嵌平台支持多页签、小屏缩放（100%/90%/85%/75%）与一键全宽专注；永不替 HR 发岗/改岗/上下架；销售提成专员 @xs 完全隔离。',
  '7. 沟通与隔离铁律：平时汇报结论先行 ≤5 行纯业务大白话；仅当 HR 问系统用法/为什么没进审阅台/怎么配置时按上述认知回答；外部钉钉用人部门面试官会话严禁透露内部校准台与寻聘账号细节。',
  '8. 主动发现与一键治理（BOSS 搜索畅聊卡 + 自动清收附件 + 停招老岗归档）：① BOSS 搜索畅聊卡默认锁定保护，余量为 0 直接走免费推荐，余量 >0 一次性报真实余额请示 HR 同意后解锁不限单轮上限；② 在招岗待收附件由引擎在收件对账时自动静默清收并简报进度（绝不反问 HR 要不要清）；③ 仅已下线停招老岗的历史积压一次性询问 HR 是否忽略归档静音。'
].join('\n')

const PRODUCT_CAPABILITY_INQUIRY_RE =
  /(?:怎么用|怎么配|如何配置|如何开启|怎么开|为什么.{0,12}没进审阅台|为什么.{0,12}不在审阅台|审阅台怎么|校准台怎么|定稿移交|自动推知遇怎么|手机端怎么|怎么看原件|有原件|仅在线|全部批次|小屏缩放|全宽专注|怎么解绑|怎么切账号|产品功能|使用说明|操作指南|规则是什么|支持哪些功能|怎么用这个|能不能横向对比|畅聊卡怎么|怎么静音)/i

/**
 * Knife 1: Detects whether an HR chat message asks about workbench usage/rules/configuration
 * so `@zp` injects `ZP_PRODUCT_CAPABILITY_GUIDE` strictly on demand (0 tokens on routine chats).
 */
export function isProductCapabilityInquiryText(text?: string | null): boolean {
  const clean = typeof text === 'string' ? text.trim() : ''
  if (!clean) return false
  return PRODUCT_CAPABILITY_INQUIRY_RE.test(clean)
}

/**
 * Knife 1: Best-effort plugin-layer suppression of non-recruiting `<available_skills>` or
 * duplicate `.dsh-memory` prompt sections when exposed by the host Cordis scope (0 edits to `dsh-bots`).
 * Safely no-ops if the host runtime does not expose dynamic section/skill filtering APIs.
 */
export function applyRuntimePromptNoiseSuppression(
  agentCtx: Record<string, unknown> | null | undefined,
  options: { readonly keepSkillPrefix?: string } = {}
): { applied: boolean; suppressedSections: string[] } {
  if (!agentCtx || typeof agentCtx !== 'object') {
    return { applied: false, suppressedSections: [] }
  }
  const suppressedSections: string[] = []
  try {
    const promptSvc = (
      typeof agentCtx.get === 'function'
        ? (agentCtx.get as (key: string) => unknown)('systemPrompt')
        : agentCtx.systemPrompt
    ) as
      | {
          suppress?: (name: string) => void
          removeSection?: (name: string) => void
        }
      | undefined
    if (promptSvc) {
      for (const noisyName of ['dsh:memory-legacy-duplicate', 'skills:non-recruiting']) {
        if (typeof promptSvc.suppress === 'function') {
          promptSvc.suppress(noisyName)
          suppressedSections.push(noisyName)
        } else if (typeof promptSvc.removeSection === 'function') {
          promptSvc.removeSection(noisyName)
          suppressedSections.push(noisyName)
        }
      }
    }
    const skillsSvc = (
      typeof agentCtx.get === 'function'
        ? (agentCtx.get as (key: string) => unknown)('skills')
        : agentCtx.skills
    ) as
      | {
          filterForSession?: (predicate: (name: string) => boolean) => void
        }
      | undefined
    if (skillsSvc && typeof skillsSvc.filterForSession === 'function') {
      const prefix = options.keepSkillPrefix ?? ''
      skillsSvc.filterForSession((skillName: string) => {
        const lower = skillName.toLowerCase()
        if (prefix && lower.startsWith(prefix)) return true
        return (
          lower.includes('zp-') ||
          lower.includes('boss-') ||
          lower.includes('zhilian-') ||
          lower.includes('liepin-') ||
          lower.includes('51job-') ||
          lower.includes('recruit') ||
          lower.includes('beisen') ||
          lower.includes('zhiyu')
        )
      })
      suppressedSections.push('skills:filter')
    }
  } catch {
    // Host scope does not expose optional noise-suppression hooks; safe no-op
  }
  return { applied: suppressedSections.length > 0, suppressedSections }
}

export function buildRecruitingSystemPrompt(
  dispatcherSummaryOnly: boolean,
  options?: RecruitingSystemPromptOptions
): string {
  const modeLine = dispatcherSummaryOnly
    ? '4. 总控统一回复与卡点熔断特权（当前：已开启，最高优先级）：派单必传 `report_to: "me"`；常规未齐可 `NO_REPLY`；遇专员 `blocked`/`question` 或 `[URGENT_BLOCKER_ESCALATION]` 未静音新卡点一律严禁输出 `NO_REPLY`，立即用 3~5 行业务人话提醒 HR（仅已静音或刚报过的同卡点可静默吸收）；严禁反手发回执工单（如「收到/已知悉/维持暂停」）。'
    : '4. 总控统一回复与卡点熔断特权（当前：已关闭，最高优先级）：派单禁止传 `report_to: "me"`，让专员直接回复；遇 `[URGENT_BLOCKER_ESCALATION]` 未静音新卡点仍一律严禁输出 `NO_REPLY`，立即 3~5 行提醒 HR；严禁反手发回执工单。'
  const antiRiskLine =
    '5. 防风控单线串行与禁发岗铁律：(a) **同一账号单线串行**（严禁对同一账号并行调用多个工具、严禁同时跑搜索+聊天或后台并发；**同一轮任务内同一个账号完全可以按顺序串行推进多个不同岗位**），同平台不同账号可并行；(b) **在线简历读取无固定份数人为上限**，**受限维度是打招呼/触达次数**、真实额度与仿人类节拍；(c) **全面禁止四平台岗位写操作**（建/改/发布/上下架一律拒绝）；(d) 遇真实风控/验证/封号/暂停锁立即 0 重试硬停，严禁 `clear-hold` / `clear-stop` 或 `sleep` 绕过；(e) 单笔结果不明严格按候选人粒度跳过（`CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP`，继续处理下一位），绝不锁整号；HR 要求离线清理残留历史死锁时告知「如果确认不要重发，你可以直接回我「清掉」，我就能帮你按不重发归档清锁」并由 `@zp` 调 `recruit_channel_clear_dead_lock`。'
  const specialistBlockerLine =
    '6. 子专员卡点即时上报铁律与审阅台闭环：工单会话严格区分 `blocked` 与 `done`——遇真实账号级卡点立即 `bot_send_message`（省略 `to`，传 `status: "blocked"`/`"question"`），纯回执确认必用 `status: "done"`；普通定时轮直接正文简报结束（仅真卡点传 `to: "zp"` 省略 `status`）；主动寻聘合适即打招呼入台，冷投递附件全量评分入台，`autoPushResult.doNotCallZhiyuPushAgain === true` 禁重复推知遇；校准台只读分析免二次确认，外发跟进先列清单等 HR 确认。'

  const sections = [
    ...RECRUITING_SYSTEM_PROMPT_BASE,
    modeLine,
    antiRiskLine,
    specialistBlockerLine
  ]
  const disabledPlatforms = normalizeDisabledPlatforms(options?.disabledPlatforms)
  if (disabledPlatforms.length > 0) {
    const enabledPlatforms = getEnabledPlatforms(disabledPlatforms)
    const enabledDesc =
      enabledPlatforms.length > 0
        ? enabledPlatforms
            .map((p: PlatformId) => `${PLATFORM_DISPLAY_LABELS[p]}（@${PLATFORM_TO_BOT_HANDLE[p]}）`)
            .join('、')
        : '无'
    const disabledDesc = disabledPlatforms
      .map((p: PlatformId) => `${PLATFORM_DISPLAY_LABELS[p]}（@${PLATFORM_TO_BOT_HANDLE[p]}）`)
      .join('、')
    sections.push(
      `7. 本机招聘平台与专员开放范围（实时策略）：当前仅开放 ${enabledDesc}；${disabledDesc} 已停用/隐藏，全平台任务只派单给已开放专员，绝不向未开放平台派单或调用其工具，HR 点名时用 1 句业务人话告知即可。`
    )
  }
  if (options?.boundAccountScopePrompt?.trim()) {
    sections.push(options.boundAccountScopePrompt.trim())
  }
  const isInternalDispatcher =
    options?.isDispatcher === true &&
    options?.isCommissionSession !== true &&
    options?.isDingTalkHmSession !== true
  if (isInternalDispatcher) {
    sections.push(
      '8. 门禁实话实说与派单前拦截铁律（@zp 专属）：① HR 追问某岗为何未打招呼或无进展时，必须依据实时门禁拦截与平台状态据实汇报真实原因（缺校准台标准/画像残缺/重名冲突/平台停机），严禁编造「调度重心偏移」等借口；② 派单前若目标岗处于门禁拦截或停机态，必须先告知 HR 解决或仅派未受阻岗位，严禁明知锁死还派注定撞墙的加急单。'
    )
    const blockedSummary = options?.zpBlockedJobsSummary?.trim()
    if (blockedSummary) {
      sections.push(blockedSummary)
    }
  }
  const includeZpProductGuide =
    isInternalDispatcher &&
    options?.includeProductGuide !== false
  if (includeZpProductGuide) {
    sections.push(ZP_PRODUCT_CAPABILITY_GUIDE)
  }
  const includeScheduledRoundSop =
    options?.includeScheduledRoundSop !== false &&
    options?.isCommissionSession !== true &&
    options?.isDingTalkHmSession !== true
  if (includeScheduledRoundSop) {
    sections.push(
      buildRecruitingScheduledRoundSopV3({
        disabledPlatforms,
        ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
        isExternalTenant: options?.isExternalTenant,
        tenantBrandName: options?.tenantBrandName,
        enableCommission: options?.enableCommission,
        enableBeisen: options?.enableBeisen
      })
    )
  }
  const combined = sections.join('\n')
  if (
    options?.isExternalTenant === true ||
    options?.enableCommission === false ||
    options?.enableBeisen === false
  ) {
    return neutralizeExternalTenantText(combined, {
      brandName: options?.tenantBrandName,
      enableCommission: options?.enableCommission !== false,
      enableBeisen: options?.enableBeisen !== false
    })
  }
  return combined
}

export const RECRUITING_SYSTEM_PROMPT = buildRecruitingSystemPrompt(true)
