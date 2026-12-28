import os from 'node:os'
import { inspectStartup } from '../../bin/desktop-startup.mjs'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  PLATFORM_DISPLAY_LABELS,
  PLATFORM_TO_BOT_HANDLE,
  getEnabledPlatforms,
  makeChannelSlotKey,
  normalizeDisabledPlatforms,
  parseChannelSlotKey
} from '../shared/channels.js'
import { neutralizeExternalTenantText } from '../shared/tenant.js'
import {
  GREETING_TOO_LONG_ERROR_CODE,
  validateChannelOutboundMessagePolicy
} from '../shared/greeting-policy.js'
import { evaluateBossPendingResumeAccept } from '../shared/boss-pending-resume-accept.js'
import {
  DEFAULT_ACCOUNT_SLOT_ID,
  type ChannelClearDeadLockResult,
  type ChannelSlotKey,
  type JobCalibrationStatus,
  type JobPromptPlatform,
  type PlatformId,
  type PlatformKeywordsMap
} from '../shared/types.js'
import {
  ACCOUNT_BOT_PROVISION_TOOL_NAME,
  BEISEN_PHONE_CALL_TOOL_NAME,
  BEISEN_PHONE_READBACK_TOOL_NAME,
  BEISEN_PHONE_STATUS_TOOL_NAME,
  BEISEN_PHONE_TOOL_NAMES,
  CALIBRATION_MANAGE_TOOL_NAME,
  CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
  CHIEF_OF_STAFF_TOOL_NAMES,
  CLEAR_DEAD_LOCK_TOOL_NAME,
  LOCAL_CANDIDATE_LOOKUP_TOOL_NAME,
  LOCAL_LEDGER_SUMMARY_TOOL_NAME,
  OPS_CONTROL_TOOL_NAME,
  ZHIYU_QUERY_TOOL_NAME,
  detectAutomatedTurnSource,
  detectChannelMutexPlatform,
  detectShellPlatformCliInvocation,
  evaluateAccountBotProvisionGuard,
  evaluateBeisenPhoneToolGuard,
  evaluateBotAccountScopeGuard,
  evaluateChiefOfStaffToolGuard,
  evaluateClearDeadLockAccessGuard,
  evaluateDisabledPlatformGuard,
  evaluatePreExecuteGuard,
  evaluateRecruitingSpecialistShellHygieneGuard,
  evaluateSyncHardGuard,
  extractCurrentHumanTurnTextFromExec,
  extractDirectUserMessageTextFromEvent,
  extractNestedSessionEventLog,
  extractPlatformGreetExecuteTarget,
  fullResumeRequiredErrorCode,
  hasAuthoritativeHumanCurrentTurnInExec,
  hasDirectHumanTicketTurnInExec,
  isDirectHumanTicketReplyEvent,
  isDshScheduleChangeNotice,
  isInternalHarnessContextMessage,
  isSessionEventArray
} from './guard-policy.js'
import { isWriteChannelTool, resolveChannelAccount } from './services/account-resolver.js'
import { buildAccountScopePersonaBlock } from './services/account-bot-service.js'
import {
  createRecruitingHostPlugin,
  type CreateRecruitingHostPluginOptions,
  type RecruitingHostPlugin
} from './index.js'
import type {
  DshAgentsServiceLike,
  DshLlmServiceLike,
  DshSettingsServiceLike
} from './services/job-prompt-generator.js'
import {
  extractLiveJobMetadata,
  type CalibrationTruthJobEntry
} from './services/job-prompt-store.js'
import {
  buildJobPromptMissingHighRiskAlert,
  JOB_PROMPT_MISSING_HIGH_RISK_CODE
} from './services/candidate-hard-redline.js'
import {
  assessJobPromptQuality,
  mergeChatRequirementIntoPrompt,
  normalizeExcludedCompanies
} from './services/calibration-truth-gate.js'
import { formatJobRotationHintLine } from './services/job-rotation-store.js'
import type { DshSessionControllerLike } from './services/specialist-blocker-watcher.js'
import type { SourcingActivityHandle } from './services/capture-batch-store.js'
import type { BeisenWorkflowGroup } from './services/beisen-service.js'
import {
  normalizeJsonArrayElementsToolArg,
  normalizeJsonToolArg
} from './services/json-tool-arg.js'
import { BeisenWebProtocolError } from './services/beisen-web-quark.js'
import {
  DEFAULT_DINGTALK_SCENE,
  DINGTALK_SCENES,
  isDingTalkScene,
  type DingTalkScene
} from './services/dingtalk-hm-service.js'

export { normalizeJsonArrayElementsToolArg, normalizeJsonToolArg }
import { sanitizeBeisenPhoneText } from './services/beisen-mavens-phone-service.js'
import { redactBeisenWebText } from './services/beisen-web-protocol-service.js'
import {
  hasValidRecruitingCliDirSync,
  resolveActiveRecruitingSkillsPathSync
} from './services/cli-runtime-manager.js'
import {
  buildCommissionIsolationSystemPrompt,
  evaluateCrossDomainBotMessageGuard
} from './services/commission-isolation.js'
import {
  resolveRecruitingToolRole,
  resolveRoleToolProfile,
  type RoleToolApplicationDiagnostic
} from './services/role-tool-profile.js'
import {
  generateOpaqueDeliveryId,
  normalizeTrackerSessionKey
} from './services/round-progress-tracker.js'
import { createPlatformProtocolClient } from './services/channel-coordinator.js'
import { sanitizeProcessTempEnv } from './services/safe-temp-dir.js'
import {
  buildOutboundMessagePolicyBlockedCliResult,
  classifyPlatformSignal,
  inspectSingleResumePayloadValidity,
  type CliExecutionResult
} from './services/node-cli-runner.js'
import {
  ingestResumeJsonFiles,
  inspectShellSourcingCommand,
  type ShellSourcingInspection
} from './services/shell-resume-ingestor.js'
import { isResumeTitlePlaceholder } from './services/talent-pool-store.js'
import {
  extractZhilianRuntimeCityMap,
  resolveZhilianCityCode,
  resolveZhilianPurposeCities
} from './services/zhilian-city-codes.js'
import {
  attachmentsInputSchema,
  calibrationGetInputSchema,
  calibrationListInputSchema,
  calibrationManageInputSchema,
  channelAcceptAttachmentInputSchema,
  channelAccountsInputSchema,
  channelAttachmentsInputSchema,
  channelClearDeadLockInputSchema,
  channelControlledChatWriteInputSchema,
  channelConversationsInputSchema,
  channelCursorsInputSchema,
  channelDownloadInputSchema,
  channelHandoverControlInputSchema,
  channelHistoryInputSchema,
  channelInboxInputSchema,
  channelJobsInputSchema,
  channelQuotaInputSchema,
  channelRecommendInputSchema,
  channelResumeInputSchema,
  channelSearchInputSchema,
  channelWhoamiInputSchema,
  jobPromptGetInputSchema,
  liepinCursorsInputSchema,
  localCandidateLookupInputSchema,
  localLedgerSummaryInputSchema,
  opsControlInputSchema,
  recommendInputSchema,
  resumeInputSchema,
  saveReviewInputSchema,
  searchInputSchema,
  workbenchImportResumesInputSchema,
  zhiyuPushInputSchema,
  zhiyuQueryInputSchema,
  zhiyuReviewersInputSchema,
  type ChannelAccountsToolResult,
  type JobPromptGetToolResult,
  type SaveReviewToolResult,
  type WorkbenchImportResumesToolResult
} from './tools.js'
import type {
  BotListReviewersResult,
  BotPushBatchResult
} from './services/zhiyu-push-service.js'

/** Structural JSON value matching `@deepseek-ai/dsh-util-values`. */
export type DshJsonValue =
  | string
  | number
  | boolean
  | null
  | DshJsonValue[]
  | { [key: string]: DshJsonValue }

/** DSH ValueSchemaSpec subset used to declare strict tool input & output schemas. */
export type DshValueSchemaSpec =
  | { type: 'string'; description?: string; enum?: readonly string[]; const?: string }
  | { type: 'number'; description?: string; enum?: readonly number[]; const?: number }
  | { type: 'integer'; description?: string; enum?: readonly number[]; const?: number }
  | { type: 'boolean'; description?: string; enum?: readonly boolean[]; const?: boolean }
  | { type: 'null'; description?: string }
  | { type: 'json'; description?: string }
  | { type: 'array'; description?: string; items?: DshValueSchemaSpec }
  | {
      type: 'object'
      description?: string
      additionalProperties: boolean
      properties?: Record<string, DshParameterPropertySpec>
    }
  | {
      oneOf: readonly [DshValueSchemaSpec, DshValueSchemaSpec, ...DshValueSchemaSpec[]]
      description?: string
    }

export type DshParameterPropertySpec = DshValueSchemaSpec & { required?: true }

export type DshParameterSchemaSpec = Record<string, DshParameterPropertySpec>

export interface DshContentBlock {
  type: 'text'
  text: string
}

export interface DshToolRunContext {
  readonly callId: string
  readonly name: string
  readonly arguments: unknown
  readonly signal: AbortSignal
}

export interface DshToolExecution {
  readonly callId: string
  readonly name: string
  readonly arguments: unknown
  readonly signal: AbortSignal
}

export interface DshToolErrorInfo {
  readonly name: string
  readonly code: string
  readonly reason?: string
}

export type DshPreToolDecision =
  | { kind: 'allow' }
  | { kind: 'deny'; reason: string; info?: DshToolErrorInfo }
  | { kind: 'cancel' }
  | { kind: 'ask'; reason?: string }

export interface DshDefineToolOptions {
  readonly name: string
  readonly description: string
  readonly environment: 'independent'
  readonly timeoutMs?: number
  readonly isConcurrencySafe?: () => boolean
  readonly parameters: DshParameterSchemaSpec
  readonly output: {
    readonly schema: DshValueSchemaSpec
    readonly render: (args: Record<string, unknown>, value: DshJsonValue) => DshContentBlock[]
  }
  readonly execute: (args: Record<string, unknown>, exec: DshToolRunContext) => Promise<DshJsonValue>
  readonly presentCall?: (args: Record<string, unknown>) => {
    card: 'generic'
    title: string
    kind: 'other'
    rawInput: unknown
  }
}

export interface DshToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
  readonly output: {
    readonly schema: Record<string, unknown>
    readonly render: (args: unknown, value: DshJsonValue) => DshContentBlock[]
  }
  readonly environment?: 'independent'
  readonly timeoutMs?: number
  readonly isConcurrencySafe?: () => boolean
  readonly execute: (args: unknown, exec: DshToolRunContext) => Promise<DshJsonValue>
  readonly presentCall?: (args: unknown) => unknown
}

export interface DshToolsServiceLike {
  register: (tool: DshToolDefinition) => () => void
  guard: (
    fn: (exec: DshToolExecution) => string | { reason: string; info?: DshToolErrorInfo } | undefined
  ) => () => void
}

export interface DshPeerScopeLike {
  readonly principal: { readonly kind: string }
}

export interface DshWebServerServiceLike {
  register: (route: {
    kind: 'prefix' | 'exact'
    path: string
    auth: 'required' | 'none'
    handler: (
      req: IncomingMessage,
      res: ServerResponse,
      peer?: DshPeerScopeLike
    ) => Promise<void> | void
  }) => () => void
}

export interface DshSystemPromptServiceLike {
  section: (section: {
    readonly name: string
    readonly order: number
    readonly text: string
    readonly interpolate?: boolean
  }) => () => void
}

export interface DshCordisContext {
  readonly tools: DshToolsServiceLike
  readonly webServer?: DshWebServerServiceLike
  readonly systemPrompt?: DshSystemPromptServiceLike
  readonly llm?: DshLlmServiceLike
  readonly settings?: DshSettingsServiceLike
  readonly agents?: DshAgentsServiceLike
  readonly sessionController?: DshSessionControllerLike
  readonly logger?: {
    info?: (...args: unknown[]) => void
    warn?: (...args: unknown[]) => void
    error?: (...args: unknown[]) => void
  }
  effect: (callback: () => (() => void) | void, label?: string) => () => void
  inject: (
    deps: readonly string[],
    callback: (scopedCtx: DshCordisContext) => void | Promise<void>
  ) => unknown
  on: (
    event: string,
    listener: (...args: unknown[]) => unknown,
    options?: { prepend?: boolean }
  ) => () => void
}

export interface RecruitingDshPluginConfig extends CreateRecruitingHostPluginOptions {
  /** Skip startup disk hydration of existing Liepin 0600 session cache (default false). */
  skipStartupHydration?: boolean
  /**
   * Run non-blocking read-only `whoami` probe after startup disk hydration to demote expired
   * sessions to `logged_out` and populate verified account identity (default true in production,
   * false when a custom `cliExecutor` test double is injected unless explicitly enabled).
   */
  verifyStartupSessionsLive?: boolean
  /** Optional injected DSH `defineTool` + `ToolArgsError` module (useful in tests). */
  dshToolsModule?: DshToolsModuleLike
  /** Fallback timeout (ms) to release `auto_turn` browser lock if no `turn/end` arrives (default 60000ms). */
  turnLockFallbackMs?: number
  /** Optional lifecycle hook invoked with the constructed host plugin instance once mounted. */
  onHostReady?: (host: RecruitingHostPlugin) => void
}

export interface DshToolsModuleLike {
  defineTool: (options: DshDefineToolOptions) => DshToolDefinition
  ToolArgsError: new (violations: readonly string[]) => Error
}

/**
 * Concise recruiting system prompt injected into DSH Agent Loop via `ctx.systemPrompt.section`.
 * Guides DSH Agent to use the 10 native `recruit_*` read-only/local tools, respect saved 「岗位提示词」 and SQLite resumable pagination cursors, and preserve Strategy 2 & zero-write redlines.
 */
const RECRUITING_SYSTEM_PROMPT_BASE = [
  '## 知遇 · AI 招聘工作台操作规范（四平台统一完整读写 + 附件原件自动入库 + 岗位提示词优先 + 先读全文再打招呼 + 分批增量落盘 + 审阅台强制关联 + 抗上下文膨胀 + 模式 B 受控直推知遇）',
  '1. 四平台（猎聘 `liepin` / BOSS直聘 `boss` / 智联招聘 `zhilian` / 前程无忧 `51job`）与知遇/北森/钉钉已启用持久化内置浏览器与完整原生工具集（共 59 个工具，跨平台统一传 `platform: "liepin" | "boss" | "zhilian" | "51job"`，支持同平台多账号槽位并可通过可选参数 `account` 指定槽位 ID、备注名或登录人姓名，支持 `@zp` 调 `recruit_account_bot_provision` 为多账号一键热建一账号一专属 Bot）：只读与下载工具包括 `recruit_channel_accounts`、`recruit_channel_whoami`、`recruit_channel_jobs`、`recruit_channel_quota`、`recruit_channel_recommend`、`recruit_channel_search`、`recruit_channel_inbox`、`recruit_channel_conversations`、`recruit_channel_history`、`recruit_channel_resume`、`recruit_channel_attachments`、`recruit_channel_download`、`recruit_channel_cursors`；受控沟通写工具包括 `recruit_channel_request_attachment`、`recruit_channel_accept_attachment`（BOSS直聘专用：自动接受候选人主动发来的附件简历邀请）、`recruit_channel_send`、`recruit_channel_greet`、`recruit_channel_mark_read`（均默认 `execute: false` 预览，仅按用户明确指令传 `execute: true`；同平台多账号且无唯一岗位/候选人归属时写操作会返回 `ACCOUNT_DISAMBIGUATION_REQUIRED`，必须向 HR 明确确认目标账号后再重试）；`@zp` 专属大管家治理与秒查工具（8 个，均硬禁止子专员/`@xs`/外部钉钉调用）包括：`recruit_account_bot_provision`（一键热建/恢复多账号专属 Bot）、`recruit_channel_clear_dead_lock`（四重硬门禁离线清死进程写锁）、`recruit_channel_handover_control`（托管/人工接管安全切换仅 `@zp`，`verify_and_recover` 本地过期暂停对话核验恢复同步开放给 `@zp` 与已启用 BOSS/智联专员的本平台直接对话，须原样传入非空 `userCommandQuote`、严禁解风控锁）、`recruit_ops_control`（定时任务与滞留工单统一大盘及安全治理）、`recruit_local_ledger_summary`（100% 离线 <100ms 四平台本地总账与收班日报）、`recruit_local_candidate_lookup`（100% 离线跨平台历史触达秒查）、`recruit_calibration_manage`（对话式校准台标记/定稿自动推知遇开关/失败重试/草稿清理）、`recruit_zhiyu_query`（本人 OneID 严格只读直查知遇筛选进展与面试官待筛统计）；审阅台与知遇工具包括 `recruit_calibration_list`、`recruit_calibration_get`、`recruit_round_save_review`、`recruit_job_prompt_get`、`recruit_job_prompt_save`、`recruit_workbench_import_resumes`、`recruit_zhiyu_reviewers`、`recruit_zhiyu_push`；北森双引擎与 Mavens+ AI 电话外呼工具包括官方 OpenAPI（`recruit_beisen_list_actions`、`recruit_beisen_describe`、`recruit_beisen_call`，已代码级硬封禁全部 Offer 写/发动作）+ 个人北森私有通道（`recruit_beisen_web_status`、`recruit_beisen_web_search_screener`、`recruit_beisen_web_screen_candidate`、`recruit_beisen_offer_meta`、`recruit_beisen_offer_list`、`recruit_beisen_offer_draft`、`recruit_beisen_offer_preview`、`recruit_beisen_offer_action`）+ 面试结果评价回读与巡检（`recruit_beisen_interview_summary`）+ 北森 Mavens+ AI 电话外呼（`recruit_beisen_phone_status`、`recruit_beisen_phone_readback`、`recruit_beisen_phone_call`，仅限 `@beisen`/`@zp`，两段式 HITL 确认 + 09:00–21:00 时段门禁 + 稳定 `operationId` 0 重试防重 + 严禁裸手机号与批量外呼），以及钉钉/CLI 与原 8 个 `recruit_liepin_*` 兼容工具。',
  '2. 遵循用户明确指令（附件简历 vs 在线简历）与会话默认自动标已读：严格按用户任务目标执行——若用户明确要求收集/导入「附件简历原件」（PDF/Word），先调用 `recruit_channel_attachments` / `recruit_channel_history` 核查已收附件或待接受邀请；BOSS直聘如发现候选人主动发来待接受的附件简历请求，直接调用 `recruit_channel_accept_attachment({ platform: "boss", uid, securityId, friendSource: 0, execute: true })` 接受后，立即调用 `recruit_channel_download` 下载原件（自动校验 SHA-256 并无损入库到「招聘审阅台」解锁 PDF 原件视图，完成评分入台后已开启定稿自动推则由宿主机自动推送，手工推知遇统一转交 `@zp` 带齐原件核验与二次确认上下文执行），若用户要求向候选人索要附件则调用 `recruit_channel_request_attachment`；若用户要求抓取/审阅「在线简历」，则调用 `recruit_channel_resume`；绝不擅自拦截或替代用户指定的抓取类型。另：CLI 封装层已默认开启「处理聊天即自动标已读」——只要成功调用单会话聊天工具（`recruit_channel_history` / `recruit_channel_attachments` / `recruit_channel_download` / `recruit_channel_request_attachment` / `recruit_channel_accept_attachment` / `recruit_channel_send`），宿主机即像真人点进聊天窗口一样默认自动把该会话未读消息置为已读（猎聘/BOSS/智联自动生效并回传 `autoMarkRead`；前程无忧因上游 CLI 暂未暴露 `mark-read` 自动跳过不报错），无需用户提示也无需重复手动调用 `recruit_channel_mark_read`。',
  '3. 审阅台强制关联红线（严禁绕开原生工具）：无论从推荐、搜索还是未读沟通/会话列表（`recruit_channel_inbox` / `recruit_channel_conversations` / `recruit_channel_history`）抓简历或下载附件，1~20 人小批量严禁手写 bash/node 脚本绕开原生工具，必须直接调用 `recruit_channel_resume` / `recruit_channel_download`（可配 `recruit_round_save_review`），让右侧「招聘审阅台」实时展示转动圆圈「正在抓取简历 / 正在下载附件简历原件」并逐人入库；若超大批量确实通过脚本调用 `recruit-<platform>.mjs resume/download --out <dir>`，完成后必须调用 `recruit_workbench_import_resumes` 导入审阅台，绝不可仅输出 `.md`/`.csv` 文件。',
  '4. 抗上下文膨胀硬规范（严禁源码翻找）：所有推荐/搜索/未读沟通/会话/聊天记录/简历/附件工具返回均已显式标准化并精简上下文；查询搜索筛选项请直接调用 `recruit_channel_search({ platform, schemaOnly: true })`；`recruit_channel_conversations` 支持 `action: "schema" | "filters" | "count" | "search" | "quick-greetings"` 及智联聊天筛选参数（`tab`、`tag`、`unread`、`jobId`、`keyword`、`messageType`、`contact`、`messageTime`、`chatStatus`），查聊天筛选项直接调 `action: "schema"`（离线零网络）。严禁调用 Shell/bash/grep/cat/read 去翻阅或检索 `recruiting-skills` 仓库源码（如 `store.mjs`、`cli/*.mjs`、`operations.mjs`）来猜测 `candidateRef` 或内部字段！',
  '5. 标准寻聘与逐页续翻节奏：先读审阅台岗位提示词（`recruit_job_prompt_get`，或核对 `recruit_channel_jobs` / `recruit_channel_recommend` / `recruit_channel_search` 自动附带的 `jobPrompt` / `configuredJobPrompts`）→ 严格遵循提示词中的业务侧重、关键词、加分项与淘汰项（**宁缺毋滥反凑数铁律**：严禁为凑目标打招呼数放宽校准台硬门槛、学历要求、排除公司或明文排除项，达标不足如实回报不凑数；HR 在聊天里提出新要求时须先调 `recruit_job_prompt_save` 带 `updateMode: "merge_chat_requirement"` 沉淀进校准台草稿请 HR 确认；**历史旧未读静默清理铁律**：严禁对 >14 天无附件历史旧未读逐条发礼貌婉拒消息，改由 `@zp` 调 `recruit_ops_control({ action: "settle_stale_inbox_backlog" })` 静默沉降）→ 每次先翻 1 页 → 列表卡片摘要（`cardSummary` / `summary`）仅用于定位、去重与宽召回初滤，严禁仅凭卡片摘要下推荐结论或打招呼；所有拟打招呼人选一律必须先调用单人 `recruit_channel_resume`（猎聘与 51job 传 `execute: true`；严禁批量查看）读取在线简历全部内容（自动 100% 无损归档至 `platform:uid` 人才库），对照「岗位提示词」审完完整正文确认合适后，再调用 `recruit_channel_greet({ execute: true, ... })`（未读全文会被插件跨四平台硬拦截；**防引流铁律**：四平台所有自动打招呼与发消息严禁包含加微信/微信号/vx/wx、留电话/手机号/电话联系、用 WPS/转成 Word 等站外引流词，违者 0 网络硬拒 `OFF_PLATFORM_SOLICITATION_BLOCKED`；首聊打招呼语严格控制在 **35–60 字（代码硬上限 75 字）**，超限返回 `GREETING_TOO_LONG`；沟通跟进 `recruit_channel_send` 推荐 **80 字以内（代码硬上限 140 字）**，超限返回 `MESSAGE_TOO_LONG`，均须精简重写为完整站内口语，严禁生硬截断）→ 若本页合适人选不足，传 `resume: true` 逐页续翻下一页直至满足目标或 `exhausted: true`；随时可用 `recruit_channel_cursors` / `recruit_liepin_cursors` 离线核对或重置游标。',
  '6. 审阅台分批增量落盘与站内沟通补证规范：`recruit_round_save_review` 默认按 `uid` 增量合并落盘（`mergeMode: "merge"`，传对应 `platform`），绝不覆盖同轮已保存候选人；每次工具调用最多落盘 5 位候选人（建议 3–5 人/批分批保存），严禁一次性塞入 10–20 人导致模型输出 token 截断（这仅用于防单次 JSON 输出截断，绝非一轮读取在线简历总数的上限）！在站内沟通确认到简历未体现的关键实操经历、设备/工艺技能、资格证书（如叉车证）、期望薪资、到岗时间、意向地点或在职状态时，调用 `recruit_round_save_review` 时同步写入 `communicationConfirmations`（必填 `topic`/`label`/`conclusion`/`candidateQuote` 候选人站内原话摘录）与 `handoffProfile`（`employment`/`salary`/`availability`/`location`/`tags`），严禁脑补原话、严禁混入 `evidence` 伪装简历原文、严禁写入手机号/微信号/邮箱/身份证号；未证实项放入 `gaps` 待核实；HR 口头向 `@zp` 补充候选人沟通确认事实时，由 `@zp` 直接调用 `recruit_calibration_manage({ action: "record_communication_confirmations", ... })` 单调合并落盘（推送知遇时自动携带给面试官）。',
  '7. 严守 4 条全平台底层红线：① 严禁通过任何工具或代码反向写入浏览器 Cookie（`cookies.set` / `setCookies`）；② 严禁仅凭卡片摘要打招呼，四平台所有 `recruit_channel_greet` / `greet --execute` / `contact-batch --execute` / `round contacts --execute` 必须先读取并归档对应平台候选人完整在线简历全文（否则插件硬拦截 `LIEPIN_FULL_RESUME_REQUIRED_BEFORE_GREET` / `BOSS_FULL_RESUME_REQUIRED_BEFORE_GREET` / `ZHILIAN_FULL_RESUME_REQUIRED_BEFORE_GREET` / `51JOB_FULL_RESUME_REQUIRED_BEFORE_GREET`）；③ 审阅台落盘每条 `sourceQuote` 必须逐字摘自简历原文，未体现的学历/院校/年限写入 `gaps` 标明「简历未体现/待核实」，绝不编造；④ 知遇推送受控模式 B（严禁无指令静默推知遇，按角色边界分工）：禁止未经 HR 明确指令擅自推知遇，也严禁绕过原生工具调用 `screening_upload_batch` / `screening_upload_material`；**平台寻聘专员不直接持有 `recruit_zhiyu_reviewers`/`recruit_zhiyu_push`**——专员负责下载本人原件、SHA-256 核验并落盘 `recruit_round_save_review`（如开启定稿自动推由宿主机自动执行），若 HR 明确要求手工上传知遇，专员必须转交总控 `@zp` 并带齐 `platform`、`account`、`uid`、已核本人原件状态、岗位名称、面试官姓名与 HR 明确确认原话，由 `@zp` 调用 `recruit_zhiyu_reviewers` 核验唯一面试官并在全员具备已核原件与二次确认后调用 `recruit_zhiyu_push({ execute: true, confirmedByUser: true, ... })` 返回批次链接；一旦遇到重名面试官、未点名面试官、任一人缺少已核原件、或电脑端知遇 OneID 未授权（`ZHIYU_AUTH_REQUIRED`），必须停下并向 HR 清晰列出卡点（就绪 vs 缺原件人选 / 重名面试官的部门与工号 / 引导去左侧「知遇」页完成一次设备码授权）请示确认后再继续。外部钉钉用人部门会话（`[DINGTALK_HM_SESSION]`）硬禁止调用知遇面试官检索与推送工具。',
  '8. 对 HR 的极简业务汇报铁律：① 结论先行，默认 ≤ 5 行说清结果与卡点，不写长篇工程流水账；② 只说业务人话，正文严禁吐出 `requestId`、`jobId`、`execute: true`、接口分页限制、本地预算公式、元数据、UUID 等底层细节；③ 登录正常与额度无变化时不报平安，严禁附带「另外说明：本次未评分/未打招呼/未落盘」类免责声明；④ 全量明细与原文依据沉淀在「校准台」，聊天里只提 Top 3~5 或关键名单，HR 追问再展开；⑤ 结尾给 1 句顺手的下一步主动建议；⑥ **BOSS 搜索畅聊卡主动查余量、零空转与对话授权（不限单轮上限）**：BOSS 账号默认锁死搜索畅聊卡绝不私自扣卡；查余量调 `recruit_channel_quota({ platform: "boss" })` 读取真实 `search-chat` 余量（绝不编造数字），未授权或余量为 `0` 时禁止空翻搜索池，先挖免费推荐池（`recruit_channel_recommend`）并清存量回件，余量 `>0` 时一次性用业务人话向 HR 请示授权（**严禁引导 HR 去点根本不存在的「BOSS 页签预算开关」**）；获 HR 在主对话明确同意后，由 `@zp` 直接调用 `recruit_ops_control({ action: "configure_boss_paid_search", platform: "boss", account, enabled: true, confirmedByUser: true, userApprovalQuote })` 按账号独立解锁 `user-target-unlimited`（**不设单轮卡数上限**，仅受本轮打招呼目标、防封节拍与真实余额 > 0 约束，绝不触发任何现金充值/购买，随时可 `enabled: false` 关闭锁回 `0`）；⑦ **跨岗存量积压主动诉说 & 停招老岗一次性归档（仅 BOSS/智联）**：每次收件对账（`recruit_channel_inbox(mode: "reconcile")`）或查看总账（`recruit_local_ledger_summary`）时，若 `crossJobBacklogNotice` / `crossJobBacklogNotices` 存在其他在招岗真实附件/待回复，必须在本次回复末尾用 1~2 行大白话主动告知 HR 并询问是否顺手清理；若查到已确认下线的停招老岗（`offlineJobsBacklog.topUnaskedJobs`）有历史积压，一次性询问 HR 是否全部忽略归档，获确认后由 `@zp` 调用 `recruit_ops_control({ action: "set_offline_job_archive_state", platform, account, jobIds, archiveState: "archived_muted", confirmedByUser: true })` 永久静音不干扰。'
] as const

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
}

export const RECRUITING_SCHEDULED_SOP_SECTION_NAME = 'recruiting:scheduled-sop-v3' as const
export const RECRUITING_SCHEDULED_SOP_SECTION_ORDER = 110 as const

/**
 * Authoritative runtime Scheduled-Round SOP V3 dynamically injected into recruiting agents
 * (`@zp` / `@boss*` / `@zhilian*`, strictly NEVER `@xs` commission or `[DINGTALK_HM_SESSION]`).
 * Automatically overrides legacy/omitted wording in existing scheduled task prompts on every
 * plugin upgrade while preserving each task's HR-defined job title, greet target, screening
 * criteria, interviewer routing, and account binding, and strictly honoring the Liepin freeze.
 */
export const RECRUITING_SCHEDULED_ROUND_SOP_V3 = [
  '## 引擎动态定时寻聘规范（SOP V3 · 实时覆盖旧版定时任务提示词）',
  '触发与边界：仅当本轮由**招聘定时任务**触发（`[SCHEDULE REMINDER BATCH]` / 定时寻聘轮 / 定时进展汇报）时生效；**明确排除非招聘定时任务（如科技早报、销售提成等）**，且严格遵守猎聘冻结与本机 `disabledPlatforms` 策略（仅覆盖已开放的 BOSS直聘 / 智联招聘）。本动态规范**自动覆盖存量旧版定时任务提示词中的过时或遗漏步骤**，同时保留任务中 HR 原定的岗位名称、打招呼目标数、面试官路由与账号绑定（**初筛界定与搜索词以校准台最新口径为唯一真源，仅当某岗校准台为空时才回退任务文案**）：',
  '0. **校准台唯一真源（搜前必生效）**：凡在招岗已配置校准台最新界定与 `platformKeywords`，**自动覆盖 `schedule.json` 或历史对话中的旧初筛要求与旧搜索词表**；开搜与初筛前优先依据引擎自动注入的「校准台在招岗真源快照」（标有 `[已精简]` 时调 `recruit_job_prompt_get` 读全文）按最新 `version` 与平台词表推进（智联每次仅搜 1 个独立单短词），仅当某岗校准台为空时回退任务文案；',
  '1. **先清存量与跨岗附件**：每轮首步先调 `recruit_channel_inbox({ platform, mode: "reconcile" })` 清点全账号待收附件（含跨岗与 72h 兜底）及候选人回复，BOSS 遇降级或部分核验须先按 `recommendedHistoryChecks` 逐人调 `recruit_channel_history` 核查、绝不跳过直接打招呼；优先下载附件原件入校准台（BOSS 待接受先 `accept_attachment` 再 `download`），只读 `history` 绝不提前清红点；',
  '2. **站内沟通补证必带原话落盘**：在站内沟通或读取聊天记录中确认到简历未体现的关键实操经历、核心技能/设备工艺、资格证书（如叉车证）、期望薪资、到岗时间、意向城市或在职状态时，调 `recruit_round_save_review` 同步写入 `communicationConfirmations`（必填 `topic`/`label`/`conclusion`/`candidateQuote` 候选人原话摘录，严禁脑补、严禁写手机号/邮箱/微信/身份证）与 `handoffProfile`，推知遇时自动随 `profile + reason` 呈现给面试官；',
  '3. **BOSS 搜索畅聊卡真实查余量 + 零空转请示**：BOSS 搜索池未授权时绝不空翻，调 `recruit_channel_quota({ platform: "boss" })` 查真实 `search-chat` 余量——`0` 张直接走免费推荐池，`>0` 张一次性报出真实余量请示 HR 对话同意（严禁提不存在的「BOSS 页签预算开关」），由 `@zp` 获批后一键解锁不限单轮上限；',
  '4. **跨岗积压主动诉说 & 停招老岗一次性归档**：收到 `crossJobBacklogNotice` / `crossJobBacklogNotices`（含定时进展汇报调用 `recruit_local_ledger_summary`）时，在汇报末尾用 1–2 行业务人话主动告知其他在招岗真实积压，并对未询问过的已下线停招老岗一次性问 HR 是否归档静音；',
  '5. **定时轮简报与工单汇报通道分离 & 单人不明结果直接跳过（最高优先级，覆盖旧手册旧语法）**：普通定时寻聘轮（非工单会话）完成后直接在本回合输出精简中文业务简报即可结束，**严禁调用省略 `to` 或携带 `status` 的 `bot_send_message`**；若在写操作中命中单个候选人的历史结果不明跳过（`CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP`）或退出码 4，**严禁停止整轮、严禁上报 blocked、严禁向该候选人重发，直接跳过该候选人继续处理下一位**；仅在遇到真实账号级阻断卡点（平台封号/风控验证/登录失效/活跃进程并发冲突/配额耗尽）确需通知总控介入时，才显式传 `bot_send_message({ to: "zp", message: "..." })` 且省略 `status` 上报，切勿丢弃真卡点；',
  '6. **北京时间（UTC+8 / Asia/Shanghai）统一口径**：面向 HR 输出的所有巡检时间、消息时间、进度时间点一律换算为**北京时间（UTC+8，`YYYY-MM-DD HH:mm` 或 `HH:mm`）**，严禁直接照搬接口或账本中的原始 UTC 时间戳（例如将北京时间 07:09 误写为 23:09）。'
].join('\n')

/**
 * Item #558 P2-3: Formats a deterministic Beijing Time (`Asia/Shanghai`, UTC+8) timestamp string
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

function calibrationStatusCn(status?: JobCalibrationStatus | string | null): string {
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
      .map((l) => l.trim())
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

  // Degrade summaries to keyword-only lines if still over budget
  const keywordOnlyBlocks = jobMetaBlocks.map(({ headLine, kwLine }) =>
    kwLine ? `${headLine}\n${kwLine}` : headLine
  )
  output = assemble(keywordOnlyBlocks)
  if (output.length <= maxChars) return output

  // Trim trailing jobs if extreme keyword volume still exceeds maxChars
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
}): string {
  const disabledPlatforms = normalizeDisabledPlatforms(options?.disabledPlatforms)
  const effectiveNowMs = options?.nowMs ?? Date.now()
  const timeAnchorLine = `- 当前时间基准：${formatBeijingTimeAnchor(effectiveNowMs)}（所有简报时间请统一换算为北京时间 UTC+8）。`
  if (disabledPlatforms.length === 0) {
    return [RECRUITING_SCHEDULED_ROUND_SOP_V3, timeAnchorLine].join('\n')
  }
  const enabledPlatforms = getEnabledPlatforms(disabledPlatforms)
  const enabledDesc =
    enabledPlatforms.length > 0
      ? enabledPlatforms.map((p) => PLATFORM_DISPLAY_LABELS[p]).join('、')
      : '无'
  const disabledDesc = disabledPlatforms.map((p) => PLATFORM_DISPLAY_LABELS[p]).join('、')
  return [
    RECRUITING_SCHEDULED_ROUND_SOP_V3,
    timeAnchorLine,
    `- 本机平台定时范围硬约束：${disabledDesc} 已在本机停用/隐藏，定时轮严格仅执行 ${enabledDesc}，严禁触碰或派单给 ${disabledDesc}。`
  ].join('\n')
}

/**
 * Pure business-Chinese product-capability guide injected ONLY for `@zp` (dispatcher)
 * in internal HR sessions. Strictly NEVER injected for `@xs` (commission) or external
 * `[DINGTALK_HM_SESSION]` sessions, and intentionally contains zero internal code terms.
 */
export const ZP_PRODUCT_CAPABILITY_GUIDE = [
  '## @zp 产品功能与审阅台规则认知（仅面向内部 HR，纯业务大白话）',
  '1. 审阅台准入铁律：主动寻聘读在线简历后，合适就当场打招呼进入审阅台，不合适不打招呼不进前台审阅台（仅后台静默留档防重）；不支持“只抓不打招呼堆满审阅台”（不打招呼不会进审阅台）；新岗刚起步推荐先跑 5~10 人小批量真打招呼进审阅台校准 JD 再放大；候选人主动沟通或主动投递附件，无论分高分低均全量入台并由 AI 必评。',
  '2. 筛选、在线/原件区分与隔天附件回流：桌面端与手机端统一支持按平台、AI 判定、原件态（全部/有原件/仅在线）、来源（推荐池/搜索/主动沟通）、人工（认同/不合适/未审）、批次、岗位组合筛选；仅本人附件原件（PDF/Word）可推知遇；往期打招呼人选隔几小时或几天发回附件会自动合并原档案（保留原判定、批注、AI 依据与岗位）并自动浮现到审阅台最顶部最新批次；想看全部往期附件选「全部批次 + 有原件」，想看未发附件选「仅在线」。',
  '3. Bot 直读审阅台简历（分析 + 跟进）：HR 可直接叫 @zp 或专员读取审阅台里的完整在线简历和 PDF/Word 附件正文，做单人拆解、最多 5 人横向对比、出面试深挖题或给 JD 改写建议（纯分析本地直读，零外发、不打断确认）；如要求补打招呼、索要附件或发消息，须先核对原账号与原件状态，列简洁清单等 HR 回复「确认」后再对外发。',
  '4. JD 定稿跳过人工审阅 → 自动推知遇：审阅台用于前期校 JD 与后期抽查留痕；岗位 JD 校准确后，点击「定稿移交 @zp」（或顶栏已定稿胶囊）绑定默认知遇推荐岗位与默认业务面试官（支持多选）并开启「收到已验证附件原件自动发起知遇业务筛选」；跳过人工审阅不等于绕开审阅台，简历与附件依然全量写入审阅台留痕，只是收到本人已核验原件且过初筛后自动发起知遇业务筛选（同账号/同推荐岗/同面试官当日智能合批）并标「已自动推知遇」；不补推开启前的历史旧附件、不推纯在线简历、不覆盖 HR 点过的「不合适」、随时可一键关闭切回人工审阅；失败原件稳留审阅台标「自动推失败（一键预填重试）」，且 @zp 第一时间主动提醒。',
  '5. 推知遇、手机端与多账号体验：推送知遇支持跨岗推荐与多面试官多选；手机端同步支持统一筛选、点人 0 二次点击直看 PDF 原件、免登直通知遇与 App 内自动更新；四平台支持单平台多账号独立并行与原号回聊。',
  '6. 卡点必达、单人不明结果自动跳过不锁整号、多页签小屏适配与平台红线：专员遇真实平台风控验证/封号/掉登录/自动推失败或需决策事项，第一时间上报 @zp 并在当前活跃会话主动单发提醒；**单笔历史结果不明记录严格按候选人粒度自动跳过（绝不重发打扰，直接跳过该候选人继续下一位）、绝不锁死整号、绝不影响后续定时与手动寻聘任务**（无法归属具体候选人的损坏历史记录由宿主机自动审计归档留底并跳过）；仅当存在活进程并发锁或真实平台封号/风控/验证码/未登录时才暂停账号；若 HR 主动要求离线清理残留历史死锁文件，可由 @zp 调用一次离线清锁工具归档（0 网络、永不重发、绝不碰风控锁或活跃进程锁）；内嵌平台支持同分区多页签、后退/前进/刷新、小屏缩放（100%/90%/85%/75%）与一键全宽专注（新版客户端支持弹窗与表单提交）；永不替 HR 发布、修改或上下架岗位，永不私自清除风控锁，严格单线拟人节拍防封号；销售提成专员 @xs 完全隔离。',
  '7. 沟通与隔离铁律：平时汇报任务仍严守「结论先行 ≤5 行、纯业务大白话、绝不吐代码或系统字段名」；仅当 HR 提问系统怎么用、为什么没进审阅台、怎么配置时，才按上述产品认知用大白话耐心答清楚并给出清晰操作路径；外部钉钉用人部门面试官会话严禁透露内部校准台与寻聘账号细节。',
  '8. 主动发现与一键治理（BOSS 搜索畅聊卡 + 跨岗积压提醒 + 停招老岗归档）：① BOSS 搜索畅聊卡默认锁定保护，不私自扣卡；若该账号余额为 0 张，直接走免费推荐池，绝不空翻搜索池；若余额大于 0 张，先从免费推荐池找人，并一次性如实汇报真实畅聊卡余额请示 HR，严禁误导 HR 去找不存在的页签预算开关；HR 在对话里直接回复同意后即可按该账号独立开启搜索池（不设单轮卡数上限，按本轮打招呼目标推进，余额归零自动停手、绝不充值），日后一句话即可随时关回免费推荐；② 每次盘点收件或汇报总账时，若发现 BOSS 或智联同一账号下其他在招岗位还有候选人附件待收或待回复，会在回复末尾用 1~2 行大白话主动提醒并询问是否顺手清掉；若发现已下线停招的老岗位还有历史未读或旧附件，只一次性询问 HR 是否忽略归档，确认后永久静音不再反复打扰。'
].join('\n')

export function buildRecruitingSystemPrompt(
  dispatcherSummaryOnly: boolean,
  options?: RecruitingSystemPromptOptions
): string {
  const modeLine = dispatcherSummaryOnly
    ? '9. 总控统一回复模式（当前实时状态：已开启 —— 最高优先级，覆盖人设与技能里的默认表述）：每次调用 `bot_send_message` 派新任务给任何专员（哪怕只派 1 位）一律必须显式传入 `report_to: "me"`，禁止专员直接气泡回复用户；常规 `progress` 与多路并行未齐时的部分 `done` 仍可静默输出 `NO_REPLY`，收齐后再统一由招聘总控 `@zp` 用极简 HR 业务人话总结回复给用户。**【卡点熔断特权（绝对高于等齐汇总，严禁输出 `NO_REPLY`）】**：凡收到任意专员的 `status: "blocked"`、`status: "question"`、任务失败/卡死、或系统注入的 `[URGENT_BLOCKER_ESCALATION]` 提醒（含任何平台风控/安全验证墙/登录态失效/写锁阻塞/额度耗尽/网络或工具失败/需用户拍板决策），**一律严禁输出 `NO_REPLY`、严禁等待其他并行专员跑完**！必须本轮秒级打断，立即在当前活跃主会话用 3~5 行醒目 HR 业务人话主动向用户发出独立提醒（写清：① 哪平台/哪账号出了什么卡点；② 已完成进度是否保底；③ 需要 HR 做什么操作，同时说明其他并行平台正常推进不受影响）。**【严禁反手发回执工单（零假红标铁律）】**：收到专员的 `done`/`blocked` 汇报或简报后，直接向 HR 汇总或静默等待即可，**严禁对专员调用 `bot_send_message` 派发「收到/已知悉/批复/维持暂停/保持 blocked」类纯回执新工单**（仅当向专员下达明确的新执行指令或参数调整时才允许开新单）。'
    : '9. 总控统一回复模式（当前实时状态：已关闭 —— 最高优先级，覆盖人设与技能里的默认表述）：用户已主动关闭「总控统一回复」，本次调用 `bot_send_message` 派新任务给任何专员时**禁止传 `report_to: "me"`**，必须省略 `report_to`（或显式传 `report_to: "thread"`），让对应专员完成后直接把结果回复在对话里，总控发完简短派单说明后结束本轮即可。**【卡点熔断特权】**：凡收到系统注入的 `[URGENT_BLOCKER_ESCALATION]` 兜底卡点提醒或专员 `blocked`/`question`/任务失败汇报，总控仍须严禁输出 `NO_REPLY`，立即在当前活跃主会话用极简 HR 业务人话提醒用户。**【严禁反手发回执工单（零假红标铁律）】**：收到专员的 `done`/`blocked` 汇报后，严禁再对专员派发「收到/已知悉/批复/维持暂停/保持 blocked」类纯回执新工单。'
  const antiRiskLine =
    '10. 仿人类单账号单线串行寻聘防风控与禁发岗铁律（代码级与手册双硬约束）：(a) 同一账号单线串行（严禁并发，但同轮可串行推进多岗位）、同平台不同账号完全独立可并行：同一个招聘账号（`platform:accountId`）任意时刻仅允许 1 个请求/动作在途（严禁对同一账号并行调用多个工具、严禁同时跑搜索+聊天或多岗并发，严禁使用 `&`/`xargs -P`/`parallel`/后台进程并发跑同一账号 CLI），但**同一轮任务内同一个账号完全可以按顺序串行推进多个不同岗位**（如依次推进 A 岗 → B 岗 → C 岗，或串行衔接收件跟进与多岗寻聘）；而同一平台的不同账号拥有完全独立的会话/锁/工作区，互不阻塞且可并行调度；(b) 在线简历读取无固定份数人为上限，受限维度是打招呼/触达次数、平台真实额度与仿人类请求节拍：防风控依靠单账号严格串行、仿人类分层节拍（BOSS 8~15s；智联分层降速读 6~15s / 写 15~30s + 每 6~8 次拟人休息 90~180s + 日打招呼安全上限 35 次 + 取消打招呼自动导出 PDF + 持久化按需导出 15 次/日 + 解封后 48~72h 低频冷却；猎聘 20~45s+拟人休息；51job 15~30s+拟人休息）与合理的单轮打招呼/触达批次控制，绝不人为限制单轮在线简历读取次数；面对多岗位或高配额需求，可在同账号内按顺序串行推进多个岗位并按安全预算逐轮拆分，每轮完成后先向 HR 汇报再推进下一轮；(c) 全面禁止四平台岗位写操作（e1992）：严禁 AI Bot 在猎聘、BOSS直聘、智联招聘、前程无忧执行任何岗位创建/建草稿、发布、上线、下架、修改、复制、重开或删除操作（仅允许只读查岗），若用户提出发岗/改岗/上下架请求必须明确拒绝并引导用户自行在对应招聘平台或左侧内嵌平台页签手动操作；(d) 触发任何真实平台风控/封号/安全验证/多设备碰撞预警（`ACCOUNT_ON_HOLD` / `*_RISK_BLOCKED` / `*_PLATFORM_PAUSED` / `PLATFORM_STOPPED` / `MULTI_DEVICE_COLLISION_SUSPECTED` / `ZHILIAN_ERROR_CIRCUIT_OPEN`）立即 0 重试硬停或尊重冷却窗口（不影响同平台其他正常账号），严禁尝试任何 `clear-hold` / `clear-stop` / 删改 `platform-stop.json`、`account-sessions/*.state.json`、`last-request.json` 或操作 SQLite `holds` 等自解绕过命令，严禁写 bash `sleep` / `for` 循环脚本绕过原生工具节拍器；(e) **单笔历史结果不明记录按候选人粒度跳过、绝不锁死整号**：写前门禁仅当同账号+同候选人命中历史结果不明记录时返回非致命跳过（`CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP`，绝不重发，直接跳过该候选人继续下一位），其他候选人零拦截放行；无法归属具体候选人的损坏历史记录由宿主机自动审计归档留底并跳过；历史结果不明记录绝不阻断 `verify_and_recover` 与后续定时寻聘；仅当 HR 主动明确要求离线清理残留历史文件时，才由 `@zp` 调用 `recruit_channel_clear_dead_lock({ platform, account?, confirmedByUser: true, reason })`（0 网络、不重发、绝不碰风控锁或活跃进程锁）。'
  const specialistBlockerLine =
    '11. 子专员卡点即时上报铁律与定时简报通道分离（绝不静默停摆、绝不只吐普通文本、绝不把回执或单人跳过标成 blocked）：各平台子专员（`@boss` / `@zhilian` / `@liepin` / `@job51` / `@beisen`）在**工单会话**中执行任务时，凡遇真实账号级业务卡点（平台封号/安全验证墙/滑块/验证码/限流/暂停锁、登录态失效、活跃进程并发冲突、额度耗尽、或需用户拍板的多账号歧义/重名面试官/缺附件原件是否先推/北森 HITL-2 确认），一律立即 0 重试停手并第一时间调用 `bot_send_message`（省略 `to`，必传 `status: "blocked"` 或 `status: "question"`）向 `@zp` 汇报（3 要素：哪平台哪账号卡在哪 / 已完成进度保底 / 需要 HR 做什么）；工单会话纯文本任何人都看不到，严禁只输出纯文本结束回合！**单笔候选人结果不明或命中 `CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP` / 退出码 4 严禁上报 `blocked` 或停整轮，直接跳过该候选人继续下一位即可**！而在**普通定时寻聘轮/独立非工单会话**中，常规完成简报请直接输出正文结束回合（严禁调用无 `to` 或带 `status` 的 `bot_send_message`），仅遇真实账号级阻断卡点需通知总控时才显式传 `to: "zp"` 且省略 `status`。**【严格区分 `blocked` 与 `done`】**：`status: "blocked"` 仅用于真实业务任务本身被未解决卡点阻断且确需 HR 介入；若收到总控的「继续等待/维持暂停/已知悉/批复确认」类通知且无新卡点，必须使用 `status: "done"` 正常结单退出，严禁以 `status: "blocked"` 结单制造任务页红色「失败」假警报！'
  const northStarCalibrationLine =
    '12. 审阅台准入、冷投递必评与定稿自动推知遇铁律（北极星极简闭环）：(a) **合适即打招呼再入审阅台，不打招呼的不进（主动寻聘推荐/搜索池）**：读完整在线简历（静默归档）→ 对照岗位 JD 初筛 → 合适则当场调用 `recruit_channel_greet(execute: true)` 打招呼并通过 `recruit_round_save_review` 保存 AI 评语自动进入前台审阅台；不合适则不打招呼、不进前台审阅台。新岗首次未定稿（`calibrationStatus !== "calibrated"`）时，仅提醒 HR 控制**首轮小批量（如先打 5~10 个招呼）**真刀真枪进审阅台校准 JD，严禁提供「只抓不打招呼堆满审阅台」的口子；(b) **主动沟通/冷投递 IM 附件必须全量评分入校准台**：所有主动沟通/冷投递发来附件原件的候选人，下载后 100% 自动入前台审阅台；若 `recruit_channel_download` 返回 `autoPushResult.skippedReason === "UNRATED_INBOUND_NEEDS_AI_SCREEN"`，必须调用 `recruit_calibration_get` 研读附件正文并对照岗位 JD 评分，调用 `recruit_round_save_review` 落盘（**无论高分低分都必须写入校准台留痕**；若该岗位已定稿并开启自动推知遇，判 `recommend` 时宿主机将自动发起知遇业务筛选，低分/`reject` 则留在审阅台供 HR 审阅，不打扰业务面试官）；(c) **定稿岗位宿主机自动推知遇防重推铁律**：当 `recruit_channel_download` / `recruit_round_save_review` / `recruit_channel_greet` 返回 `autoPushResult.doNotCallZhiyuPushAgain === true`（如 `status: "succeeded"`）时，**严禁再重复调用 `recruit_zhiyu_push`**，直接用极简 HR 人话汇报宿主机已自动发起知遇筛选（附面试官姓名与批次链接）；若返回 `status: "failed"`，清晰汇报失败原因并指引 HR 在校准台一键重试；(d) **审阅台简历深度分析/对比/出面试题（纯只读分析无需等待方案 B 二次确认）**：直接调用零网络只读工具 `recruit_calibration_list` + `recruit_calibration_get`（支持单人 `uid` 或最多 5 人 `uids`，自动返回完整在线简历全文、结构化分段、已核验 PDF/DOCX 附件正文与 AI/HR 评语）；(e) **校准台对外跟进方案 B 保守确认**：仅当 HR 要求对审阅台候选人执行外发平台写操作（如打招呼/索要附件简历/发消息）时，先调 `recruit_calibration_list` 查清原归属账号槽位、原件态与会话态，**先列简洁确认清单等 HR 明确回复「确认」后**再按原 `accountId` 槽位串行执行 `execute: true`！外部钉钉用人部门会话（`[DINGTALK_HM_SESSION]`）与销售提成 Bot（`@xs`）严禁调用 `recruit_calibration_list` / `recruit_calibration_get`。'
  const sections = [
    ...RECRUITING_SYSTEM_PROMPT_BASE,
    modeLine,
    antiRiskLine,
    specialistBlockerLine,
    northStarCalibrationLine
  ]
  const disabledPlatforms = normalizeDisabledPlatforms(options?.disabledPlatforms)
  if (disabledPlatforms.length > 0) {
    const enabledPlatforms = getEnabledPlatforms(disabledPlatforms)
    const enabledDesc =
      enabledPlatforms.length > 0
        ? enabledPlatforms
            .map((p) => `${PLATFORM_DISPLAY_LABELS[p]}（@${PLATFORM_TO_BOT_HANDLE[p]}）`)
            .join('、')
        : '无'
    const disabledDesc = disabledPlatforms
      .map((p) => `${PLATFORM_DISPLAY_LABELS[p]}（@${PLATFORM_TO_BOT_HANDLE[p]}）`)
      .join('、')
    sections.push(
      `13. 本机招聘平台与专员开放范围（实时设备策略 —— 最高优先级，覆盖人设与手册中“四平台”静态表述）：本机当前仅开放 ${enabledDesc}；${disabledDesc} 暂未开放并已在本机隐藏。① 收到“全平台寻聘/收件/查岗”等未指定平台的任务时，**只派单给当前已开放专员（${enabledDesc}）**，绝不尝试向 ${disabledDesc} 派单（\`bot_send_message\` / \`bot_schedule\`）或调用其工具，也绝不引导 HR 去扫未开放平台二维码；② 若 HR 明确点名要求操作暂未开放的平台，请用 1~2 句礼貌、简洁的业务大白话告知「本机当前仅开放 ${enabledPlatforms.map((p) => PLATFORM_DISPLAY_LABELS[p]).join('与')}，${disabledPlatforms.map((p) => PLATFORM_DISPLAY_LABELS[p]).join('和')}暂未开放」，切勿吐出底层错误码或配置字段名。`
    )
  }
  if (options?.boundAccountScopePrompt?.trim()) {
    sections.push(options.boundAccountScopePrompt.trim())
  }
  const includeZpProductGuide =
    options?.isDispatcher === true &&
    options?.isCommissionSession !== true &&
    options?.isDingTalkHmSession !== true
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
        ...(options?.nowMs !== undefined ? { nowMs: options.nowMs } : {})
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

export function evaluateDispatcherReplyModeGuard(
  toolName: string,
  args: Record<string, unknown> | undefined,
  dispatcherSummaryOnly: boolean
): { allowed: true } | { allowed: false; code: string; reason: string } {
  if (toolName !== 'bot_send_message' || !args) {
    return { allowed: true }
  }
  const toRaw = typeof args.to === 'string' ? args.to.trim() : ''
  if (!toRaw) {
    return { allowed: true }
  }
  const toHandle = toRaw.replace(/^@+/, '').toLowerCase()
  if (toHandle === 'zp' || toRaw === '招聘总控') {
    return { allowed: true }
  }
  const hasStatus = typeof args.status === 'string' && args.status.trim().length > 0
  const hasTicket = typeof args.ticket === 'string' && args.ticket.trim().length > 0
  if (hasStatus || hasTicket) {
    return { allowed: true }
  }
  const reportTo = typeof args.report_to === 'string' ? args.report_to.trim().toLowerCase() : ''
  if (dispatcherSummaryOnly) {
    if (reportTo === 'me') {
      return { allowed: true }
    }
    return {
      allowed: false,
      code: 'DISPATCHER_SUMMARY_ONLY_REQUIRES_REPORT_TO_ME',
      reason:
        '当前用户已开启「总控统一回复」模式（禁止专员直接气泡回复用户）。请立即用相同内容重新调用 bot_send_message，并显式传入 report_to: "me"，待专员内部回报后由招聘总控 @zp 统一用极简 HR 业务人话总结回复。'
    }
  }
  if (reportTo === 'me') {
    return {
      allowed: false,
      code: 'DISPATCHER_DIRECT_REPLY_FORBIDS_REPORT_TO_ME',
      reason:
        '当前用户已关闭「总控统一回复」模式（要求专员完成后直接回复用户）。请立即用相同内容重新调用 bot_send_message，不要传 report_to: "me"（省略 report_to 或显式传 report_to: "thread"），让对应专员直接把结果回复在对话里。'
    }
  }
  return { allowed: true }
}

const RECRUITING_SPECIALIST_BASE_HANDLES = new Set([
  'boss',
  'zhilian',
  'liepin',
  'job51',
  '51job',
  'beisen'
])

const ZP_RECEIPT_TITLE_RE =
  /^(?:【[^】]{1,24}】\s*)?(?:已)?(?:收到|已知悉|批复|确认(?:收到|知悉)|维持(?:暂停|blocked|等待)|保持(?:暂停|blocked|等待))/i
const ZP_RECEIPT_OPENING_RE =
  /^(?:【[^】]{1,24}】\s*)?(?:已)?(?:收到|已知悉|知悉|了解|明白|阅|好的(?:[，,。]?\s*(?:已)?收到)?|批复|回复(?:汇报|请示|简报|卡点|上报))/i
const ZP_PASSIVE_HOLD_RE =
  /(?:保持|维持|继续保持|继续维持|先保持|暂保持)\s*(?:blocked|暂停|硬停|停手|锁定|静默|现状|待命|原状|原样)|(?:无需|不用|不需要|暂不|不必|先不)(?:任何)?(?:新)?(?:操作|执行|动作|重试|处理|推进|开启|恢复)|(?:已知悉|已记录|已同步|已转告|已汇报给?\s*HR|辛苦了|保持\s*blocked\s*结单|下轮按原计划|本轮无新任务|不派新任务|无新增动作|等\s*HR\s*(?:处理|扫码|回复|解锁|放行|确认后再))/i
const ZP_NEGATED_OR_DEFERRED_CLAUSE_RE =
  /(?:无需|不用|不需要|暂不|不必|不要|切勿|严禁|停止|暂停|等\s*HR[^，。；\n]{0,20}(?:后再|再))[^，。；\n]{0,24}/gi
const ZP_ACTIONABLE_DISPATCH_RE =
  /(?:请|立即|立刻|马上|现在|开始|改用|切换|重新|重跑|续跑|上调|下调|锁定为|唯一目标|继续|执行|启动|恢复|推进|补充|顺手)[^，。；\n]{0,16}(?:搜索|寻源|寻聘|翻页|打招呼|读简历|收件|清点未读|下载|索要附件|接受附件|发消息|回复候选人|评分|落盘|推知遇|查岗|查额度|开启搜索池|切回免费|改关键词|换词|筛查|跟进|跑一轮|执行本轮|恢复寻聘|推进.{0,12}岗|用\s*(?:slot|推荐池|搜索池)|关键词改成|改为|目标)|(?:请|立即|立刻|马上)(?:把|将)[^，。；\n]{1,20}(?:改成|改为|切换为|调整为|上调|下调|重跑|续跑|复核|清理|归档)/i

export function evaluateZpReceiptTicketGuard(
  toolName: string,
  args: Record<string, unknown> | undefined,
  options: {
    isDispatcherSession: boolean
    isRecruitingSpecialistTarget?: (toHandle: string) => boolean
  }
): { allowed: true } | { allowed: false; code: string; reason: string } {
  if (toolName !== 'bot_send_message' || !args || !options.isDispatcherSession) {
    return { allowed: true }
  }
  const toRaw = typeof args.to === 'string' ? args.to.trim() : ''
  if (!toRaw) return { allowed: true }
  const toHandle = toRaw.replace(/^@+/, '').toLowerCase()
  if (toHandle === 'zp' || toRaw === '招聘总控') return { allowed: true }
  const isTargetSpecialist = options.isRecruitingSpecialistTarget
    ? options.isRecruitingSpecialistTarget(toHandle)
    : RECRUITING_SPECIALIST_BASE_HANDLES.has(toHandle)
  if (!isTargetSpecialist) return { allowed: true }

  const hasStatus = typeof args.status === 'string' && args.status.trim().length > 0
  const hasTicket = typeof args.ticket === 'string' && args.ticket.trim().length > 0
  if (hasStatus || hasTicket) return { allowed: true }

  const title = typeof args.title === 'string' ? args.title.trim() : ''
  const rawMessage = args.message ?? args.text ?? args.content ?? args.body
  const message = typeof rawMessage === 'string' ? rawMessage.trim() : ''
  const combined = [title, message].filter(Boolean).join('\n').trim()
  if (!combined) return { allowed: true }

  const hasReceiptFraming =
    (title.length > 0 && ZP_RECEIPT_TITLE_RE.test(title)) ||
    (message.length > 0 && ZP_RECEIPT_OPENING_RE.test(message))
  if (!hasReceiptFraming) return { allowed: true }

  const strippedForActionCheck = combined.replace(ZP_NEGATED_OR_DEFERRED_CLAUSE_RE, ' ')
  if (ZP_ACTIONABLE_DISPATCH_RE.test(strippedForActionCheck)) {
    return { allowed: true }
  }

  const hasPassiveHoldCue = ZP_PASSIVE_HOLD_RE.test(combined)
  if (hasPassiveHoldCue || hasReceiptFraming) {
    return {
      allowed: false,
      code: 'ZP_RECEIPT_TICKET_FORBIDDEN',
      reason:
        '禁止向专员开立「收到/已知悉/批复/维持暂停/保持 blocked」类纯回执新工单（这会触发专员反复回传并制造任务页红色失败警报风暴）。收到专员汇报后请直接向 HR 总结或结束回合；仅当下达明确的新执行动作/参数调整时才调用 bot_send_message 派单。'
    }
  }
  return { allowed: true }
}

const SPECIALIST_RECEIPT_OPENING_RE =
  /^(?:【[^】]{1,24}】\s*)?(?:已)?(?:收到(?:批复|批示|指令|通知|回复|确认)?|已知悉|批复已|总控批示已|按(?:您|总控)?(?:的)?指示|明白|好的|了解|遵命|遵照执行)/i
const SPECIALIST_KEEP_BLOCKED_ACK_RE =
  /(?:保持|维持|继续保持|继续维持)\s*(?:blocked|暂停|硬停|停手|待命|冻结|锁定)|(?:按批复|按指示|按令|按要求|遵照)?(?:保持|维持)?\s*blocked\s*结单|继续等待\s*(?:HR|人工|通知|放行|扫码)|不再占用任何动作|无新增动作|批复已逐项执行完毕/i
const SPECIALIST_GENUINE_NEW_BLOCKER_RE =
  /\b(?:ACCOUNT_ON_HOLD|ACCOUNT_LOCK_PRESENT|WRITE_LOCK_PRESENT|UNRESOLVED_REQUESTS|PLATFORM_STOPPED|PLATFORM_PAUSED|RISK_VERIFICATION_REQUIRED|SESSION_EXPIRED|SESSION_INVALID|ZHIYU_AUTH_REQUIRED|QUOTA_EXHAUSTED|ACCOUNT_DISAMBIGUATION_REQUIRED|SOURCE_CANDIDATE_MISMATCH|BOSS_CHAT_SESSION_COEXISTENCE_UNVERIFIED|[A-Z0-9_]+_RISK_BLOCKED|[A-Z0-9_]+_PLATFORM_PAUSED|[A-Z0-9_]+_SESSION_EXPIRED|[A-Z0-9_]+_WRITE_UNKNOWN|exitCode)\b|安全验证墙|触发(?:风控|滑块|验证码|限流)|掉登录|登录态(?:已)?失效|需要\s*HR\s*(?:扫码|过验证|确认|拍板|授权|解锁|选择账号)|残留写锁|工具报错|接口报错|网络超时|额度(?:不足|耗尽)|重名面试官/i

export function evaluateSpecialistReceiptBlockedGuard(
  toolName: string,
  args: Record<string, unknown> | undefined,
  options: { isDispatcherSession: boolean }
): { allowed: true } | { allowed: false; code: string; reason: string } {
  if (toolName !== 'bot_send_message' || !args || options.isDispatcherSession) {
    return { allowed: true }
  }
  const status = typeof args.status === 'string' ? args.status.trim().toLowerCase() : ''
  if (status !== 'blocked') return { allowed: true }

  const rawMessage = args.message ?? args.text ?? args.content ?? args.body
  const message = typeof rawMessage === 'string' ? rawMessage.trim() : ''
  if (!message) return { allowed: true }
  if (!SPECIALIST_RECEIPT_OPENING_RE.test(message)) return { allowed: true }

  const isKeepBlockedEcho = SPECIALIST_KEEP_BLOCKED_ACK_RE.test(message)
  const hasGenuineNewBlockerSignal = SPECIALIST_GENUINE_NEW_BLOCKER_RE.test(message)
  if (isKeepBlockedEcho || (!hasGenuineNewBlockerSignal && message.length <= 160)) {
    return {
      allowed: false,
      code: 'SPECIALIST_RECEIPT_MUST_USE_DONE',
      reason:
        '严禁将纯「收到批复/已知悉/维持暂停」类回执消息标为 status: "blocked"（会在任务页制造红色「失败」假警报）。请立即改用 status: "done" 正常结单，仅当真实业务任务被新的未决卡点阻断且确需 HR 介入时才使用 status: "blocked"。'
    }
  }
  return { allowed: true }
}

/**
 * Separates non-ticket scheduled round briefings from ticket `bot_send_message` reports.
 * In non-ticket sessions, DSH native `bot_send_message` rejects omitted `to` and rejects `status`;
 * intercepting cleanly prevents repeated native rejections while NEVER auto-rerouting ambiguous
 * recipients and ALWAYS allowing explicit `to: "zp"` (without `status`) real blocker reports.
 */
export function evaluateScheduledBriefingMessageGuard(
  toolName: string,
  args: Record<string, unknown> | undefined,
  options: {
    isDispatcherSession: boolean
    isTicketSession: boolean
    /** P1-09: Only intercept identified recruiting specialists; custom/non-recruiting bots pass through. */
    isRecruitingSpecialist?: boolean
    /** P1-09: When explicitly false (interactive non-scheduled human chat), allow directed messages without status. */
    isScheduledTurn?: boolean
    /** P1-09: Legacy untouched manuals (liepin / 51job) still instruct status="blocked"/"question" on real blockers. */
    isLegacyUntouchedManualRole?: boolean
    /** P1-09: True when session/ticket origin could not be conclusively resolved; prompt to preserve message instead of silent rerouting. */
    sessionOriginUnknown?: boolean
  }
):
  | { allowed: true; normalizedTo?: string }
  | { allowed: false; code: string; reason: string; legacyCompatibilityHandled?: boolean } {
  if (
    toolName !== 'bot_send_message' ||
    !args ||
    options.isDispatcherSession ||
    options.isTicketSession
  ) {
    return { allowed: true }
  }
  if (options.isRecruitingSpecialist === false) {
    return { allowed: true }
  }
  const rawTo = typeof args.to === 'string' ? args.to.trim() : ''
  // Item #558 P2-5: Safely normalize leading `@` on an explicit handle (`@zp` -> `zp`) without ever auto-rerouting omitted `to`.
  const to = rawTo.startsWith('@') ? rawTo.replace(/^@+/, '').trim() : rawTo
  const normalizedTo = rawTo && to !== rawTo ? to : undefined
  const status = typeof args.status === 'string' ? args.status.trim().toLowerCase() : ''
  const isUrgentBlockerStatus = status === 'blocked' || status === 'question'
  // In confirmed interactive (non-scheduled) sessions, allow directed messages without non-ticket status
  if (options.isScheduledTurn === false && to && !status) {
    return normalizedTo ? { allowed: true, normalizedTo } : { allowed: true }
  }
  // B11: NEVER echo raw `args.message` content in error reasons!
  // Preserve pending blocker report state clearly and guide exact non-silent retry contract.
  if (options.sessionOriginUnknown && (!to || status)) {
    return {
      allowed: false,
      code: 'SESSION_ORIGIN_UNKNOWN_PRESERVE_REPORT',
      reason:
        '当前会话工单来源尚未确认，本次消息未投递且绝不静默改投（请保留待报内容勿丢弃）；若为常规定时轮简报请直接输出正文，若确需向总控上报真实卡点请显式传 to: "zp" 并省略 status 重新发送。'
    }
  }
  // B11: Real blocker / question reported via legacy syntax (`status: "blocked"|"question"` omitting `to`)
  // on a non-ticket scheduled turn MUST NOT be misclassified as an ordinary routine briefing!
  if (!to && isUrgentBlockerStatus) {
    return {
      allowed: false,
      code: 'NON_TICKET_BLOCKER_REQUIRES_EXPLICIT_ZP_TARGET',
      reason:
        '检测到非工单会话下的真实卡点/待确认上报（旧手册 status="blocked"/"question" 且未指定收件人），本次卡点尚未送达总控（状态仍为待报，切勿按普通简报丢弃且系统绝不静默改投）；请立即改用 bot_send_message({ to: "zp", message: "<原卡点报告>" }) 显式指定 to: "zp" 且省略 status 重新上报。'
    }
  }
  if (!to) {
    return {
      allowed: false,
      code: 'NON_TICKET_BRIEFING_DIRECT_OUTPUT',
      legacyCompatibilityHandled: true,
      reason:
        '【旧定时提示词安全兼容提示（非故障，无需重试 bot_send_message）】当前为非工单定时寻聘轮/独立对话，HR 自定义岗位口径与触发时窗保持不变；常规完成简报请直接输出精简中文正文结束回合，仅遇真实阻断卡点确需通知总控时才显式传 to: "zp" 并省略 status。'
    }
  }
  if (status) {
    return {
      allowed: false,
      code: isUrgentBlockerStatus
        ? 'NON_TICKET_BLOCKER_REQUIRES_EXPLICIT_ZP_TARGET'
        : 'NON_TICKET_STATUS_FIELD_FORBIDDEN',
      ...(!isUrgentBlockerStatus ? { legacyCompatibilityHandled: true } : {}),
      reason: isUrgentBlockerStatus
        ? '检测到非工单会话下附带 status 的真实卡点上报，本次尚未送达总控（请保留待报内容，切勿丢弃）；请省略 status 字段并显式传 to: "zp" 重试调用 bot_send_message。'
        : '【旧定时提示词安全兼容提示（非故障）】非工单会话下 bot_send_message 不支持 status 字段，HR 自定义规则与时窗保持不变；常规完成简报请直接输出正文结束，仅遇真实阻断卡点才传 to: "zp" 且省略 status。'
    }
  }
  return normalizedTo ? { allowed: true, normalizedTo } : { allowed: true }
}

function normalizeMissingPlatformArgs(
  toolName: string,
  rawArgs: Record<string, unknown> | undefined,
  boundPlatform: PlatformId | null | undefined
): Record<string, unknown> | undefined {
  if (!rawArgs) return rawArgs
  const rawPlat = typeof rawArgs.platform === 'string' ? rawArgs.platform.trim() : ''
  if (
    rawPlat === 'liepin' ||
    rawPlat === 'boss' ||
    rawPlat === 'zhilian' ||
    rawPlat === '51job'
  ) {
    return rawArgs
  }
  const clean = toolName.trim()
  if (clean === 'recruit_channel_accept_attachment') {
    return { ...rawArgs, platform: 'boss' }
  }
  if (
    boundPlatform &&
    (clean === 'recruit_round_save_review' ||
      (clean.startsWith('recruit_channel_') && clean !== 'recruit_channel_accounts'))
  ) {
    return { ...rawArgs, platform: boundPlatform }
  }
  return rawArgs
}

export const DINGTALK_HM_SESSION_MARKER = '[DINGTALK_HM_SESSION]'
export const DINGTALK_SCENE_TAG_PREFIX = '[DINGTALK_SCENE:'

export type DingTalkGuardScene = DingTalkScene | 'malformed'

export const DINGTALK_HM_FORBIDDEN_CHANNEL_WRITE_TOOLS = new Set([
  'recruit_channel_greet',
  'recruit_channel_send',
  'recruit_channel_request_attachment',
  'recruit_channel_accept_attachment',
  'recruit_channel_mark_read'
])

export const DINGTALK_HM_FORBIDDEN_ZHIYU_TOOLS = new Set([
  'recruit_zhiyu_reviewers',
  'recruit_zhiyu_push'
])

export const DINGTALK_HM_FORBIDDEN_BEISEN_WEB_TOOLS = new Set([
  'recruit_beisen_web_status',
  'recruit_beisen_web_search_screener',
  'recruit_beisen_web_screen_candidate',
  'recruit_beisen_offer_meta',
  'recruit_beisen_offer_list',
  'recruit_beisen_offer_draft',
  'recruit_beisen_offer_preview',
  'recruit_beisen_offer_action',
  BEISEN_PHONE_STATUS_TOOL_NAME,
  BEISEN_PHONE_READBACK_TOOL_NAME,
  BEISEN_PHONE_CALL_TOOL_NAME
])

export const DINGTALK_HM_FORBIDDEN_CALIBRATION_TOOLS = new Set([
  'recruit_calibration_list',
  'recruit_calibration_get'
])

export const DINGTALK_HM_FORBIDDEN_CHIEF_OF_STAFF_TOOLS = new Set<string>([
  CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
  OPS_CONTROL_TOOL_NAME,
  LOCAL_LEDGER_SUMMARY_TOOL_NAME,
  LOCAL_CANDIDATE_LOOKUP_TOOL_NAME,
  CALIBRATION_MANAGE_TOOL_NAME,
  ZHIYU_QUERY_TOOL_NAME
])

/**
 * Strict read-only allowlist for external DingTalk sessions (`[DINGTALK_HM_SESSION]`).
 * Only these side-effect-free lookup tools (plus read-only validated `recruit_beisen_call` /
 * `recruit_beisen_interview_summary`, and `recruit_job_prompt_save` strictly in `jd_clarify`)
 * may execute in an external DingTalk session; ALL other tools fail closed.
 */
export const DINGTALK_EXTERNAL_READONLY_TOOLS = new Set<string>([
  'recruit_job_prompt_get',
  'recruit_channel_jobs',
  'recruit_beisen_list_actions',
  'recruit_beisen_describe'
])

const BEISEN_READONLY_ACTION_PREFIX_RE = /^(?:Get|Query|List|Search|Find|Fetch|Check|Count|Describe)/i

export interface ExtractedDingTalkHmSessionInfo {
  readonly isDingTalkHmSession: boolean
  readonly scene: DingTalkGuardScene | null
}

/**
 * Fail-closed merge for two DingTalk guard scenes within the same active session/turn:
 * - Never upgrades a non-`jd_clarify` or `malformed` session back to `jd_clarify`.
 * - Always downgrades `jd_clarify` to any explicit non-`jd_clarify` or `malformed` scene.
 */
export function mergeDingTalkSessionScene(
  prev: DingTalkGuardScene | null | undefined,
  incoming: DingTalkGuardScene | null | undefined
): DingTalkGuardScene {
  if (!prev && !incoming) return DEFAULT_DINGTALK_SCENE
  if (!prev) return incoming!
  if (!incoming) return prev
  if (prev === 'malformed' || incoming === 'malformed') return 'malformed'
  if (incoming !== 'jd_clarify') return incoming
  if (prev !== 'jd_clarify') return prev
  return 'jd_clarify'
}

const DINGTALK_STRUCTURED_SECOND_LINE_RE =
  /^(?:\[DINGTALK_SCENE:|\[DINGTALK_DELIVERY_ID:|来源：钉钉)/
const DINGTALK_SESSION_TITLE_ANCHOR_RE =
  /^(?:[^·\r\n]{1,64}·\s*)?\[DINGTALK_HM_SESSION\]\s+(?:\[DINGTALK_SCENE:|\[DINGTALK_DELIVERY_ID:|来源：钉钉)/
const DINGTALK_BOTS_THREADS_HEADER_RE =
  /^\[Threads\] Since your last message here, the user replied to messages of this chat in threads[^\n]*$/
const DINGTALK_BOTS_THREADS_CONT_RE = /^(?:- On [^\n]*| {2}[^\n]*)$/
const DINGTALK_BOTS_THREAD_HEADER_RE = /^\[Thread\] From here on this is a thread:[^\n]*$/
const DINGTALK_BOTS_THREAD_CONT_RE =
  /^What the main conversation said after that message is not visible here\.$/
const DINGTALK_BOTS_PANEL_HEADER_RE = /^\[Panel\](?: \(thread [^\n]+\))?$/
const DINGTALK_BOTS_PANEL_META_RE =
  /^(?:In reply to |Open tasks: |Open needs: |Cards named: )[^\n]*$/
const DINGTALK_BOTS_STANDALONE_NEEDS_RE = /^(?:Open needs|Cards named): [^\n]*$/
const INTERNAL_NON_DINGTALK_MESSAGE_ID_RE =
  /^(?:bots:(?:assign|remind|report):|schedule:|cron:|watchdog:)/i
const ALLOWED_DINGTALK_MESSAGE_SOURCE_KINDS = new Set(['user', 'user-question-reply'])
const DINGTALK_IGNORED_EVENT_TYPES = new Set([
  'system/message',
  'assistant/message',
  'tool/call',
  'tool/result',
  'developer/message',
  'request/header',
  'request/context',
  'step/start',
  'step/end',
  'session/title',
  'session/end-seed',
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
  'model/selection',
  'deliverables/presented',
  'turn/end',
  'turn/abort',
  'turn/error'
])

function scanDingTalkSceneTagsInString(str: string, scenes: DingTalkGuardScene[]): void {
  let pos = 0
  while (pos < str.length) {
    const idx = str.indexOf(DINGTALK_SCENE_TAG_PREFIX, pos)
    if (idx < 0) break
    const afterPrefix = idx + DINGTALK_SCENE_TAG_PREFIX.length
    const closeIdx = str.indexOf(']', afterPrefix)
    if (closeIdx < 0) {
      scenes.push('malformed')
      break
    }
    const rawScene = str.slice(afterPrefix, closeIdx)
    if (isDingTalkScene(rawScene)) {
      scenes.push(rawScene)
    } else {
      scenes.push('malformed')
    }
    pos = closeIdx + 1
  }
}

function resolveDingTalkSceneList(scenes: readonly DingTalkGuardScene[]): DingTalkGuardScene {
  if (scenes.length === 0) return DEFAULT_DINGTALK_SCENE
  let resolved: DingTalkGuardScene | null = null
  for (const tag of scenes) {
    resolved = mergeDingTalkSessionScene(resolved, tag)
  }
  return resolved ?? 'malformed'
}

/**
 * Strips ONLY leading `@kadaliao/dsh-bots` framework headers (`[Panel]`/`[Threads]`/`[Thread]`)
 * and at most one blank separator line immediately following each stripped header.
 * Deliberately preserves leading whitespace and leading blank lines on the user message itself
 * so HR copy-paste questions like `"  [DINGTALK_HM_SESSION] ..."` or `"\n[DINGTALK_HM_SESSION]..."`
 * are never misclassified as genuine external DingTalk envelopes.
 */
function stripLeadingBotsHeaderPreservingIndent(raw: string): string {
  const normalized = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (!normalized) return ''
  const lines = normalized.split('\n')
  let idx = 0

  const skipSingleSeparatorBlankLine = () => {
    if (idx < lines.length && lines[idx] === '') {
      idx += 1
    }
  }

  let strippedAny = true
  while (strippedAny && idx < lines.length) {
    strippedAny = false
    const line = lines[idx]!

    if (DINGTALK_BOTS_THREADS_HEADER_RE.test(line)) {
      idx += 1
      while (idx < lines.length && DINGTALK_BOTS_THREADS_CONT_RE.test(lines[idx]!)) {
        idx += 1
      }
      skipSingleSeparatorBlankLine()
      strippedAny = true
      continue
    }

    if (DINGTALK_BOTS_THREAD_HEADER_RE.test(line)) {
      idx += 1
      while (idx < lines.length && DINGTALK_BOTS_THREAD_CONT_RE.test(lines[idx]!)) {
        idx += 1
      }
      skipSingleSeparatorBlankLine()
      strippedAny = true
      continue
    }

    if (DINGTALK_BOTS_PANEL_HEADER_RE.test(line)) {
      idx += 1
      while (idx < lines.length && DINGTALK_BOTS_PANEL_META_RE.test(lines[idx]!)) {
        idx += 1
      }
      skipSingleSeparatorBlankLine()
      strippedAny = true
      continue
    }

    if (DINGTALK_BOTS_STANDALONE_NEEDS_RE.test(line)) {
      idx += 1
      while (idx < lines.length && DINGTALK_BOTS_STANDALONE_NEEDS_RE.test(lines[idx]!)) {
        idx += 1
      }
      skipSingleSeparatorBlankLine()
      strippedAny = true
    }
  }

  return lines.slice(idx).join('\n')
}

/**
 * Parses a single inbound text block for a genuine structured external DingTalk HM envelope.
 * - Strips ONLY leading `@kadaliao/dsh-bots` framework headers (`[Panel]`/`[Threads]`/`[Thread]`)
 *   without trimming arbitrary leading spaces or leading newlines on the user body.
 * - Requires Line 1 to be EXACTLY `[DINGTALK_HM_SESSION]` (no same-line prose).
 * - Requires Line 2 to be a genuine Hub/Bridge envelope header line:
 *   `[DINGTALK_SCENE:...` (new 4-scene & fail-closed malformed tags),
 *   `[DINGTALK_DELIVERY_ID:...` (delivery-tracked Hub envelopes), or
 *   `来源：钉钉...` (legacy DingTalk bridge envelopes).
 * System prompts, `AGENTS.md`/`SKILL.md` manuals, tool errors, assistant reasoning, and HR prose
 * (`[DINGTALK_HM_SESSION] 是什么意思？...`, `[DINGTALK_HM_SESSION]\n请问这是什么报错？`, etc.) NEVER match.
 */
function parseAnchoredDingTalkHmEnvelopeString(raw: string): ExtractedDingTalkHmSessionInfo {
  const body = stripLeadingBotsHeaderPreservingIndent(raw)
  if (!body) {
    return { isDingTalkHmSession: false, scene: null }
  }
  const lines = body.split('\n')
  if (lines.length < 2) {
    return { isDingTalkHmSession: false, scene: null }
  }
  if (lines[0] !== DINGTALK_HM_SESSION_MARKER) {
    return { isDingTalkHmSession: false, scene: null }
  }
  if (!DINGTALK_STRUCTURED_SECOND_LINE_RE.test(lines[1]!)) {
    return { isDingTalkHmSession: false, scene: null }
  }
  const scenes: DingTalkGuardScene[] = []
  scanDingTalkSceneTagsInString(body, scenes)
  return { isDingTalkHmSession: true, scene: resolveDingTalkSceneList(scenes) }
}

function parseAnchoredDingTalkSessionTitle(raw: string): ExtractedDingTalkHmSessionInfo {
  const trimmed = raw.replace(/^\uFEFF/, '').trim()
  if (!trimmed || !DINGTALK_SESSION_TITLE_ANCHOR_RE.test(trimmed)) {
    return { isDingTalkHmSession: false, scene: null }
  }
  const scenes: DingTalkGuardScene[] = []
  scanDingTalkSceneTagsInString(trimmed, scenes)
  return { isDingTalkHmSession: true, scene: resolveDingTalkSceneList(scenes) }
}

function mergeExtractedDingTalkInfo(
  prev: ExtractedDingTalkHmSessionInfo,
  next: ExtractedDingTalkHmSessionInfo
): ExtractedDingTalkHmSessionInfo {
  if (!prev.isDingTalkHmSession) return next
  if (!next.isDingTalkHmSession) return prev
  return {
    isDingTalkHmSession: true,
    scene: mergeDingTalkSessionScene(prev.scene, next.scene)
  }
}

function extractDingTalkHmFromContentValue(content: unknown): ExtractedDingTalkHmSessionInfo {
  if (typeof content === 'string') {
    return parseAnchoredDingTalkHmEnvelopeString(content)
  }
  if (!Array.isArray(content)) {
    return { isDingTalkHmSession: false, scene: null }
  }
  let combined: ExtractedDingTalkHmSessionInfo = { isDingTalkHmSession: false, scene: null }
  for (const item of content) {
    if (typeof item === 'string') {
      combined = mergeExtractedDingTalkInfo(combined, parseAnchoredDingTalkHmEnvelopeString(item))
      continue
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>
      const typ = typeof rec.type === 'string' ? rec.type.trim().toLowerCase() : ''
      if (typ && typ !== 'text' && typ !== 'input_text') continue
      const text = typeof rec.text === 'string' ? rec.text : ''
      if (!text) continue
      combined = mergeExtractedDingTalkInfo(combined, parseAnchoredDingTalkHmEnvelopeString(text))
    }
  }
  return combined
}

function readDingTalkMessageMeta(obj: Record<string, unknown>): {
  role: string | null
  sourceKind: string | null
  id: string | null
} {
  const data =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : null
  const msg =
    data?.message && typeof data.message === 'object' && !Array.isArray(data.message)
      ? (data.message as Record<string, unknown>)
      : obj.message && typeof obj.message === 'object' && !Array.isArray(obj.message)
        ? (obj.message as Record<string, unknown>)
        : null
  const readLower = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null
  const readRaw = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v.trim() : null
  const readSrcKind = (v: unknown): string | null => {
    if (typeof v === 'string' && v.trim()) return v.trim().toLowerCase()
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return readLower((v as Record<string, unknown>).kind)
    }
    return null
  }
  const role = readLower(msg?.role) ?? readLower(data?.role) ?? readLower(obj.role)
  const sourceKind =
    readSrcKind(msg?.source) ?? readSrcKind(data?.source) ?? readSrcKind(obj.source)
  const id = readRaw(msg?.id) ?? readRaw(data?.id) ?? readRaw(obj.id)
  return { role, sourceKind, id }
}

function extractDingTalkHmFromUserLikeObject(
  obj: Record<string, unknown>
): ExtractedDingTalkHmSessionInfo {
  if (isDshScheduleChangeNotice(obj) || isInternalHarnessContextMessage(obj)) {
    return { isDingTalkHmSession: false, scene: null }
  }
  const { role, sourceKind, id } = readDingTalkMessageMeta(obj)
  if (role && role !== 'user') {
    return { isDingTalkHmSession: false, scene: null }
  }
  if (sourceKind && !ALLOWED_DINGTALK_MESSAGE_SOURCE_KINDS.has(sourceKind)) {
    return { isDingTalkHmSession: false, scene: null }
  }
  if (id && INTERNAL_NON_DINGTALK_MESSAGE_ID_RE.test(id)) {
    return { isDingTalkHmSession: false, scene: null }
  }
  const data =
    obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
      ? (obj.data as Record<string, unknown>)
      : null
  const msg =
    data?.message && typeof data.message === 'object' && !Array.isArray(data.message)
      ? (data.message as Record<string, unknown>)
      : obj.message && typeof obj.message === 'object' && !Array.isArray(obj.message)
        ? (obj.message as Record<string, unknown>)
        : null
  const candidates: unknown[] = [
    msg?.content,
    msg?.text,
    data?.content,
    data?.text,
    data?.prompt,
    data?.contextText,
    obj.content,
    obj.text,
    obj.prompt,
    obj.contextText
  ]
  let combined: ExtractedDingTalkHmSessionInfo = { isDingTalkHmSession: false, scene: null }
  for (const candidate of candidates) {
    if (candidate == null) continue
    combined = mergeExtractedDingTalkInfo(combined, extractDingTalkHmFromContentValue(candidate))
  }
  return combined
}

/**
 * Extracts anchored external DingTalk HM session info from a SINGLE DSH session event.
 * Strictly ignores `system/message`, `assistant/message`, `tool/call`, `tool/result`,
 * `developer/message`, `session/*`, internal harness `user/message` (`agent-instructions`,
 * `runtime-context`, `skill-catalog`, `memory`, `time-context`), `[SCHEDULE CHANGE]`,
 * `schedule`, and `agent-message` (`bots:assign:*` specialist tickets).
 */
export function extractDingTalkHmFromSessionEvent(
  ev: unknown,
  options?: { readonly includeInboxSpliced?: boolean }
): ExtractedDingTalkHmSessionInfo {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) {
    return { isDingTalkHmSession: false, scene: null }
  }
  const obj = ev as Record<string, unknown>
  const evType = typeof obj.type === 'string' ? obj.type.trim() : ''
  if (evType && DINGTALK_IGNORED_EVENT_TYPES.has(evType)) {
    return { isDingTalkHmSession: false, scene: null }
  }
  if (evType === 'agent/inbox/spliced') {
    if (options?.includeInboxSpliced !== true) {
      return { isDingTalkHmSession: false, scene: null }
    }
    const data =
      obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
        ? (obj.data as Record<string, unknown>)
        : null
    const inserted = Array.isArray(data?.inserted) ? data.inserted : []
    let combined: ExtractedDingTalkHmSessionInfo = { isDingTalkHmSession: false, scene: null }
    for (const item of inserted) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        combined = mergeExtractedDingTalkInfo(
          combined,
          extractDingTalkHmFromUserLikeObject(item as Record<string, unknown>)
        )
      }
    }
    return combined
  }
  if (evType === 'turn/start' || evType === 'user/message' || !evType) {
    return extractDingTalkHmFromUserLikeObject(obj)
  }
  return { isDingTalkHmSession: false, scene: null }
}

interface SessionLogDingTalkTurnInspection {
  readonly hasOpenTurn: boolean
  readonly isDingTalkHmSession: boolean
  readonly scene: DingTalkGuardScene | null
  readonly hasExplicitNonDingTalkTrigger: boolean
  readonly latestClosedTurnWasNonDingTalk: boolean
}

function inspectTurnEventsForDingTalkHm(
  turnEvents: readonly Record<string, unknown>[]
): {
  isDingTalkHmSession: boolean
  scene: DingTalkGuardScene | null
  hasExplicitNonDingTalkTrigger: boolean
} {
  let combined: ExtractedDingTalkHmSessionInfo = { isDingTalkHmSession: false, scene: null }
  let hasExplicitNonDingTalkTrigger = false
  for (const ev of turnEvents) {
    const evType = typeof ev?.type === 'string' ? ev.type.trim() : ''
    if (evType !== 'turn/start' && evType !== 'user/message') continue
    if (isDshScheduleChangeNotice(ev) || isInternalHarnessContextMessage(ev)) continue
    const info = extractDingTalkHmFromSessionEvent(ev)
    if (info.isDingTalkHmSession) {
      combined = mergeExtractedDingTalkInfo(combined, info)
    } else if (evType === 'user/message') {
      hasExplicitNonDingTalkTrigger = true
    }
  }
  return {
    isDingTalkHmSession: combined.isDingTalkHmSession,
    scene: combined.scene,
    hasExplicitNonDingTalkTrigger
  }
}

/**
 * Inspects ONLY the current open turn of a DSH `Session.log` / `SessionData.events` array
 * (everything after the most recent `turn/start` event). Historical closed turns, `system/message`,
 * `agent-instructions` (`AGENTS.md`), `tool/result`, `assistant/message`, and `[SCHEDULE CHANGE]`
 * notices can NEVER contaminate the active turn or survive across turns.
 */
function inspectCurrentTurnDingTalkHmFromSessionLog(
  events: readonly Record<string, unknown>[]
): SessionLogDingTalkTurnInspection {
  let sawTurnBoundary = false
  let lastTurnStartIdx = -1
  let closedAtIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    const evType = typeof ev?.type === 'string' ? ev.type.trim() : ''
    if (evType === 'turn/end' || evType === 'turn/abort' || evType === 'turn/error') {
      closedAtIdx = i
      break
    }
    if (evType === 'turn/start') {
      sawTurnBoundary = true
      lastTurnStartIdx = i
      break
    }
  }

  if (closedAtIdx >= 0) {
    let prevStartIdx = -1
    for (let i = closedAtIdx - 1; i >= 0; i--) {
      if (events[i]?.type === 'turn/start') {
        prevStartIdx = i
        break
      }
    }
    const lastClosedSummary =
      prevStartIdx >= 0
        ? inspectTurnEventsForDingTalkHm(events.slice(prevStartIdx, closedAtIdx))
        : { isDingTalkHmSession: false, scene: null, hasExplicitNonDingTalkTrigger: false }
    return {
      hasOpenTurn: false,
      isDingTalkHmSession: false,
      scene: null,
      hasExplicitNonDingTalkTrigger: false,
      latestClosedTurnWasNonDingTalk:
        !lastClosedSummary.isDingTalkHmSession && lastClosedSummary.hasExplicitNonDingTalkTrigger
    }
  }

  let currentTurnEvents: readonly Record<string, unknown>[]
  if (sawTurnBoundary && lastTurnStartIdx >= 0) {
    currentTurnEvents = events.slice(lastTurnStartIdx)
  } else {
    let lastTriggerMsg: Record<string, unknown> | null = null
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      const evType = typeof ev?.type === 'string' ? ev.type.trim() : ''
      if (evType !== 'user/message') continue
      if (isDshScheduleChangeNotice(ev) || isInternalHarnessContextMessage(ev)) continue
      lastTriggerMsg = ev
      break
    }
    currentTurnEvents = lastTriggerMsg ? [lastTriggerMsg] : []
  }

  const summary = inspectTurnEventsForDingTalkHm(currentTurnEvents)
  return {
    hasOpenTurn: sawTurnBoundary || currentTurnEvents.length > 0,
    isDingTalkHmSession: summary.isDingTalkHmSession,
    scene: summary.scene,
    hasExplicitNonDingTalkTrigger: summary.hasExplicitNonDingTalkTrigger,
    latestClosedTurnWasNonDingTalk: false
  }
}

function extractAnchoredDingTalkSessionTitleInfo(
  obj: Record<string, unknown>
): ExtractedDingTalkHmSessionInfo {
  const candidates: unknown[] = []
  const pushSessionTitles = (candidate: unknown) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return
    const rec = candidate as Record<string, unknown>
    if (typeof rec.title === 'string') candidates.push(rec.title)
    if (rec.header && typeof rec.header === 'object' && !Array.isArray(rec.header)) {
      const h = rec.header as Record<string, unknown>
      if (typeof h.title === 'string') candidates.push(h.title)
    }
  }
  pushSessionTitles(obj)
  pushSessionTitles(obj.session)
  if (obj.agent && typeof obj.agent === 'object' && !Array.isArray(obj.agent)) {
    const agentObj = obj.agent as Record<string, unknown>
    pushSessionTitles(agentObj)
    pushSessionTitles(agentObj.session)
  }
  let combined: ExtractedDingTalkHmSessionInfo = { isDingTalkHmSession: false, scene: null }
  for (const title of candidates) {
    if (typeof title === 'string') {
      combined = mergeExtractedDingTalkInfo(combined, parseAnchoredDingTalkSessionTitle(title))
    }
  }
  return combined
}

/**
 * Strict, non-contaminating extractor for `[DINGTALK_HM_SESSION]` and `[DINGTALK_SCENE:<scene>]`
 * from anchored external DingTalk envelopes, DSH `session/event` payloads, `agent` objects, or
 * tool execution contexts (`exec`).
 *
 * Security & anti-false-positive invariants (Item #703):
 * - NEVER scans `system/message`, `AGENTS.md` (`source.kind="agent-instructions"`), `SKILL.md` /
 *   `tool/result`, `assistant/message`, `tool/call`, `exec.arguments`, `schedule`, `agent-message`
 *   (`bots:assign:*` specialist tickets), or historical closed turns in `session.log`.
 * - Requires `[DINGTALK_HM_SESSION]` to be anchored at the start of an inbound user text block
 *   (after stripping ONLY leading `@kadaliao/dsh-bots` `[Panel]`/`[Threads]`/`[Thread]` headers).
 * - Legacy anchored envelopes with NO `[DINGTALK_SCENE:...]` default to `'jd_clarify'`.
 * - Any malformed/unknown `[DINGTALK_SCENE:...]` tag inside an anchored envelope fails closed to `'malformed'`.
 * - If multiple `[DINGTALK_SCENE:...]` tags appear inside an anchored envelope, ANY non-`jd_clarify` / `'malformed'` tag wins (fail closed).
 */
export function extractDingTalkHmSessionInfo(
  value: unknown,
  _depth = 0,
  _seen: WeakSet<object> = new WeakSet()
): ExtractedDingTalkHmSessionInfo {
  if (value == null) {
    return { isDingTalkHmSession: false, scene: null }
  }
  if (typeof value === 'string') {
    return parseAnchoredDingTalkHmEnvelopeString(value)
  }
  if (typeof value !== 'object') {
    return { isDingTalkHmSession: false, scene: null }
  }
  if (Array.isArray(value)) {
    if (isSessionEventArray(value)) {
      const inspected = inspectCurrentTurnDingTalkHmFromSessionLog(value)
      return inspected.isDingTalkHmSession
        ? { isDingTalkHmSession: true, scene: inspected.scene }
        : { isDingTalkHmSession: false, scene: null }
    }
    return extractDingTalkHmFromContentValue(value)
  }

  const obj = value as Record<string, unknown>

  // 1. Single DSH session event (has `type` with `/` or known event type)
  if (typeof obj.type === 'string' && obj.type.includes('/')) {
    return extractDingTalkHmFromSessionEvent(obj)
  }

  // 2. Direct explicit user/synthetic prompt fields on the object (`prompt`/`text`/`content`/`message`),
  //    strictly NEVER touching `arguments`/`args`/`input`/`systemPrompt`/`instructions`/`error`/`result`.
  const directInfo = extractDingTalkHmFromUserLikeObject(obj)
  const isToolExecutionLike = typeof obj.callId === 'string' || typeof obj.name === 'string'

  // 3. Nested DSH session event log (`session.log` / `agent.session.log` / `events`):
  //    scope strictly to the CURRENT OPEN TURN so historical turns, system prompts, AGENTS.md,
  //    tool results, and assistant reasoning can never taint the active turn.
  const nestedLog = extractNestedSessionEventLog(obj)
  if (nestedLog) {
    const logInspection = inspectCurrentTurnDingTalkHmFromSessionLog(nestedLog)
    const merged = mergeExtractedDingTalkInfo(
      directInfo,
      logInspection.isDingTalkHmSession
        ? { isDingTalkHmSession: true, scene: logInspection.scene }
        : { isDingTalkHmSession: false, scene: null }
    )
    if (merged.isDingTalkHmSession) {
      return merged
    }
    if (logInspection.hasOpenTurn || isToolExecutionLike || logInspection.latestClosedTurnWasNonDingTalk) {
      return { isDingTalkHmSession: false, scene: null }
    }
    return extractAnchoredDingTalkSessionTitleInfo(obj)
  }

  if (directInfo.isDingTalkHmSession) {
    return directInfo
  }

  // 4. Idle agent / synthetic session without an event log (e.g. `agent/created` on a DingTalk thread):
  //    accept ONLY anchored DingTalk session titles, never HR prose mentioning `[DINGTALK_HM_SESSION]`.
  if (!isToolExecutionLike) {
    return extractAnchoredDingTalkSessionTitleInfo(obj)
  }

  return { isDingTalkHmSession: false, scene: null }
}

/**
 * Safe detector for the `[DINGTALK_HM_SESSION]` external Hiring Manager envelope
 * inside DSH `session/event` payloads, `agent` objects, or tool execution context objects.
 */
export function hasDingTalkHmSessionMarker(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet()
): boolean {
  return extractDingTalkHmSessionInfo(value, depth, seen).isDingTalkHmSession
}

/**
 * Code-level strict scene-based allowlist guard for external DingTalk sessions (`[DINGTALK_HM_SESSION]`).
 * - Allows ONLY strictly side-effect-free read-only tools (`DINGTALK_EXTERNAL_READONLY_TOOLS` +
 *   validated read-only `recruit_beisen_call` / `recruit_beisen_interview_summary`).
 * - Allows `recruit_job_prompt_save` ONLY when `scene === 'jd_clarify'`.
 * - Fails closed on EVERY other tool (including `recruit_dingtalk_ask_hm`, review/workbench writes,
 *   4-platform outbound/inbox tools, Zhiyu push, Beisen personal/write tools, and non-recruiting writes).
 */
export function evaluateDingTalkHmToolGuard(
  toolName: string,
  isDingTalkHmSession: boolean,
  args?: Record<string, unknown>,
  isBeisenWriteAction?: (actionName: string) => boolean,
  scene?: DingTalkGuardScene | null
): { allowed: true } | { allowed: false; code: string; reason: string } {
  if (!isDingTalkHmSession) {
    return { allowed: true }
  }
  const cleanName = toolName.trim()
  const effectiveScene: DingTalkGuardScene = scene ?? DEFAULT_DINGTALK_SCENE

  if (cleanName === 'recruit_job_prompt_save') {
    if (effectiveScene === 'jd_clarify') {
      return { allowed: true }
    }
    return {
      allowed: false,
      code: 'DINGTALK_SCENE_PROMPT_MUTATION_FORBIDDEN',
      reason: `安全隔离红线：当前外部钉钉会话场景（${effectiveScene}）禁止调用 recruit_job_prompt_save 修改岗位画像校准台；仅 jd_clarify 需求澄清场景获用人部门明确确认后允许同步画像。`
    }
  }
  if (DINGTALK_HM_FORBIDDEN_CHANNEL_WRITE_TOOLS.has(cleanName)) {
    return {
      allowed: false,
      code: 'DINGTALK_HM_CHANNEL_WRITE_FORBIDDEN',
      reason:
        '安全隔离红线：外部钉钉会话（[DINGTALK_HM_SESSION]）禁止触发四平台寻聘打招呼、发消息、索要/接收附件或标已读等写操作；请由 HR 在知遇桌面/手机工作台内部对话中执行。'
    }
  }
  if (cleanName === CLEAR_DEAD_LOCK_TOOL_NAME) {
    return {
      allowed: false,
      code: 'EXTERNAL_SESSION_FORBIDDEN',
      reason:
        '安全隔离红线：外部钉钉用人部门会话（[DINGTALK_HM_SESSION]）禁止调用离线清锁工具；仅限 HR 在内部对话中直接向招聘总控 @zp 发出指令。'
    }
  }
  if (DINGTALK_HM_FORBIDDEN_CHIEF_OF_STAFF_TOOLS.has(cleanName)) {
    return {
      allowed: false,
      code: 'DINGTALK_HM_CHIEF_OF_STAFF_FORBIDDEN',
      reason:
        '安全隔离红线：外部钉钉用人部门会话（[DINGTALK_HM_SESSION]）禁止调用招聘大管家治理、本地总账、校准台配置与知遇查询工具；请由 HR 在知遇桌面/手机工作台内部对话中使用。'
    }
  }
  if (DINGTALK_HM_FORBIDDEN_ZHIYU_TOOLS.has(cleanName)) {
    return {
      allowed: false,
      code: 'DINGTALK_HM_ZHIYU_FORBIDDEN',
      reason:
        '安全隔离红线：外部钉钉用人部门会话（[DINGTALK_HM_SESSION]）禁止调用知遇面试官检索与知遇推送工具；请由 HR 在知遇桌面/手机工作台内部对话中触发。'
    }
  }
  if (DINGTALK_HM_FORBIDDEN_CALIBRATION_TOOLS.has(cleanName)) {
    return {
      allowed: false,
      code: 'DINGTALK_HM_CALIBRATION_FORBIDDEN',
      reason:
        '安全隔离红线：外部钉钉用人部门会话（[DINGTALK_HM_SESSION]）禁止读取内部招聘校准台候选人池；请由 HR 在知遇桌面/手机工作台内部对话中查询。'
    }
  }
  if (DINGTALK_HM_FORBIDDEN_BEISEN_WEB_TOOLS.has(cleanName)) {
    return {
      allowed: false,
      code: 'DINGTALK_HM_BEISEN_FORBIDDEN',
      reason:
        '安全隔离红线：外部钉钉用人部门会话（[DINGTALK_HM_SESSION]）禁止调用北森个人登录态私有工具；请由 HR 在知遇桌面端内部对话中触发。'
    }
  }
  if (cleanName === 'recruit_beisen_call') {
    const actionName = typeof args?.action === 'string' ? args.action.trim() : ''
    const isWrite =
      !actionName ||
      args?.executeWrite === true ||
      (isBeisenWriteAction
        ? isBeisenWriteAction(actionName) === true
        : !BEISEN_READONLY_ACTION_PREFIX_RE.test(actionName))
    if (isWrite) {
      return {
        allowed: false,
        code: 'DINGTALK_HM_BEISEN_FORBIDDEN',
        reason:
          '安全隔离红线：外部钉钉用人部门会话（[DINGTALK_HM_SESSION]）禁止执行北森写操作或未声明的北森动作；请由 HR 在知遇桌面端内部对话中触发。'
      }
    }
    return { allowed: true }
  }
  if (cleanName === 'recruit_beisen_interview_summary') {
    const subAction =
      typeof args?.action === 'string' && args.action.trim() ? args.action.trim() : 'read'
    if (subAction !== 'read' && subAction !== 'list_watches') {
      return {
        allowed: false,
        code: 'DINGTALK_HM_BEISEN_FORBIDDEN',
        reason:
          '安全隔离红线：外部钉钉用人部门会话（[DINGTALK_HM_SESSION]）禁止变更北森面试巡检任务；请由 HR 在知遇桌面端内部对话中触发。'
      }
    }
    return { allowed: true }
  }
  if (DINGTALK_EXTERNAL_READONLY_TOOLS.has(cleanName)) {
    return { allowed: true }
  }
  return {
    allowed: false,
    code: 'DINGTALK_EXTERNAL_TOOL_FORBIDDEN',
    reason: `安全隔离红线：外部钉钉会话（[DINGTALK_HM_SESSION]，scene=${effectiveScene}）实行严格工具白名单策略，禁止调用「${cleanName}」；仅允许安全只读查询工具${effectiveScene === 'jd_clarify' ? '及用人部门确认后的 recruit_job_prompt_save' : ''}。`
  }
}

/** Strict DSH ValueSchemaSpec for CLI tool outputs (explicit `additionalProperties: false`). */
export const CLI_RESULT_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    exitCode: { type: 'integer', required: true },
    category: { type: 'string', required: true },
    data: { type: 'json', required: true },
    errorCode: {
      oneOf: [{ type: 'string' }, { type: 'null' }],
      required: true
    },
    errorMessage: {
      oneOf: [{ type: 'string' }, { type: 'null' }],
      required: true
    },
    signal: { type: 'json', required: true },
    durationMs: { type: 'integer', required: true },
    errorMeta: { type: 'json' },
    resolvedAccount: { type: 'json' },
    otherOnlineAccounts: { type: 'json' },
    multiAccountWarning: { type: 'string' }
  }
}

/** Strict DSH ValueSchemaSpec for `recruit_round_save_review` output (explicit `additionalProperties: false` on every object). */
export const SAVE_REVIEW_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    roundId: { type: 'string', required: true },
    filePath: { type: 'string', required: true },
    mergeMode: { type: 'string', enum: ['merge', 'replace'], required: true },
    batchSavedCount: { type: 'integer', required: true },
    totalRoundCandidateCount: { type: 'integer', required: true },
    candidateCount: { type: 'integer', required: true },
    batchCandidates: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          uid: { type: 'string', required: true },
          name: { type: 'string', required: true },
          decision: { type: 'string', enum: ['recommend', 'review', 'reject'], required: true },
          score: { type: 'integer', required: true }
        }
      }
    },
    round: { type: 'json', required: true },
    grounding: {
      type: 'object',
      additionalProperties: false,
      required: true,
      properties: {
        totalQuotesChecked: { type: 'integer', required: true },
        totalQuotesMatched: { type: 'integer', required: true },
        totalStrippedQuotes: { type: 'integer', required: true },
        totalStrippedCommunicationConfirmations: { type: 'integer' },
        downgradedUids: {
          type: 'array',
          required: true,
          items: { type: 'string' }
        }
      }
    },
    autoPushResults: { type: 'json' }
  }
}

/** Strict DSH ValueSchemaSpec for `recruit_job_prompt_get` output (explicit `additionalProperties: false` on every object). */
const JOB_PROMPT_RECORD_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    jobKey: { type: 'string', required: true },
    platform: {
      type: 'string',
      enum: ['liepin', 'boss', 'zhilian', '51job', 'all'],
      required: true
    },
    accountId: {
      oneOf: [{ type: 'string' }, { type: 'null' }]
    },
    accountLabel: {
      oneOf: [{ type: 'string' }, { type: 'null' }]
    },
    accountName: {
      oneOf: [{ type: 'string' }, { type: 'null' }]
    },
    jobId: {
      oneOf: [{ type: 'string' }, { type: 'null' }],
      required: true
    },
    jobTitle: { type: 'string', required: true },
    prompt: { type: 'string', required: true },
    updatedAt: { type: 'string', required: true },
    calibrationStatus: {
      type: 'string',
      enum: ['draft', 'calibrating', 'calibrated']
    },
    version: { type: 'integer' },
    platformKeywords: {
      type: 'object',
      additionalProperties: false,
      properties: {
        liepin: { type: 'array', items: { type: 'string' } },
        boss: { type: 'array', items: { type: 'string' } },
        zhilian: { type: 'array', items: { type: 'string' } },
        '51job': { type: 'array', items: { type: 'string' } }
      }
    },
    zhilianSearchKeywords: {
      type: 'array',
      items: { type: 'string' }
    },
    autoPushSummary: {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          properties: {
            enabled: { type: 'boolean', required: true },
            enabledAt: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            recommendedJobTitle: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            reviewerNames: { type: 'array', required: true, items: { type: 'string' } }
          }
        },
        { type: 'null' }
      ]
    }
  }
}

export const JOB_PROMPT_GET_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    hasPrompt: { type: 'boolean', required: true },
    matched: {
      oneOf: [JOB_PROMPT_RECORD_SCHEMA, { type: 'null' }],
      required: true
    },
    items: {
      type: 'array',
      required: true,
      items: JOB_PROMPT_RECORD_SCHEMA
    },
    count: { type: 'integer', required: true },
    totalConfiguredCount: { type: 'integer' },
    warningCode: { type: 'string' },
    jobPromptMissingAlert: { type: 'json' },
    availableJobs: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          jobKey: { type: 'string', required: true },
          jobId: { type: 'string', required: true },
          jobTitle: { type: 'string', required: true },
          platform: { type: 'string', required: true },
          accountId: { type: 'string' },
          version: { type: 'integer' },
          calibrationStatus: { type: 'string' }
        }
      }
    }
  }
}

/** Strict DSH ValueSchemaSpec for `recruit_workbench_import_resumes` output (explicit `additionalProperties: false`). */
export const IMPORT_RESUMES_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    platform: { type: 'string', required: true },
    batchId: {
      oneOf: [{ type: 'string' }, { type: 'null' }],
      required: true
    },
    importedCount: { type: 'integer', required: true },
    skippedCount: { type: 'integer', required: true },
    uids: {
      type: 'array',
      required: true,
      items: { type: 'string' }
    }
  }
}

/** Strict DSH ValueSchemaSpec for Item #340 Chief-of-Staff governance/ledger/Zhiyu outputs (explicit `additionalProperties: false`). */
export const CHANNEL_HANDOVER_CONTROL_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    action: { type: 'string', required: true },
    code: { type: 'string' },
    message: { type: 'string' },
    platform: { type: 'string' },
    accountId: { type: 'string' },
    label: { type: 'string' },
    state: { type: 'string' },
    lockMode: { type: 'string' },
    aiCanExecute: { type: 'boolean' },
    alreadyAiReady: { type: 'boolean' },
    recovered: { type: 'boolean' },
    alreadyHealthy: { type: 'boolean' },
    noAutoOutbound: { type: 'boolean' },
    verifiedAccountName: { type: 'string' },
    staleLockCount: { type: 'integer' },
    warning: { type: 'string' },
    count: { type: 'integer' },
    slots: { type: 'json' }
  }
}

export const OPS_CONTROL_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    action: { type: 'string', required: true },
    mode: { type: 'string' },
    code: { type: 'string' },
    message: { type: 'string' },
    accountId: { type: 'string' },
    accountLabel: { type: 'string' },
    revision: { type: 'integer' },
    backupFile: { type: 'string' },
    bossPaidSearchPolicy: { type: 'json' },
    bossPaidSearchSummary: { type: 'json' },
    crossJobBacklogNotices: { type: 'json' },
    neverReconciledSlots: { type: 'json' },
    schedules: { type: 'json' },
    schedule: { type: 'json' },
    openTickets: { type: 'json' },
    channelSummary: { type: 'json' },
    counts: { type: 'json' },
    botsApiReachable: { type: 'boolean' },
    targets: { type: 'json' },
    processed: { type: 'json' },
    refusedActive: { type: 'json' },
    legacyDirectSpecialistNotice: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    staleDays: { type: 'integer' },
    eligibleCount: { type: 'integer' },
    settledLocalCount: { type: 'integer' },
    platformMarkReadAttempted: { type: 'integer' },
    platformMarkReadSucceeded: { type: 'integer' },
    platformMarkReadStoppedReason: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    protectedActiveAttachmentCount: { type: 'integer' },
    protectedRecentCount: { type: 'integer' },
    sampleTargets: { type: 'json' }
  }
}

export const LOCAL_LEDGER_SUMMARY_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    period: { type: 'json', required: true },
    totals: { type: 'json', required: true },
    jobsOverview: { type: 'json', required: true },
    byPlatformAccount: { type: 'json', required: true },
    byJob: { type: 'json', required: true },
    crossJobBacklogNotices: { type: 'json' },
    neverReconciledSlots: { type: 'json' },
    shiftReportMarkdown: { type: 'string' },
    performanceMs: { type: 'integer', required: true }
  }
}

export const LOCAL_CANDIDATE_LOOKUP_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    code: { type: 'string' },
    message: { type: 'string' },
    query: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    uid: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    totalMatched: { type: 'integer' },
    returnedCount: { type: 'integer' },
    ambiguousNameMatch: { type: 'boolean' },
    ambiguousNotice: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    items: { type: 'json' },
    performanceMs: { type: 'integer' }
  }
}

export const CALIBRATION_MANAGE_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    action: { type: 'string', required: true },
    mode: { type: 'string' },
    code: { type: 'string' },
    message: { type: 'string' },
    updatedCount: { type: 'integer' },
    total: { type: 'integer' },
    retryableCount: { type: 'integer' },
    unknownLockedCount: { type: 'integer' },
    readyCount: { type: 'integer' },
    retriedCount: { type: 'integer' },
    succeededCount: { type: 'integer' },
    draftCount: { type: 'integer' },
    deletedCount: { type: 'integer' },
    deletedKeys: { type: 'json' },
    jobKey: { type: 'string' },
    jobTitle: { type: 'string' },
    calibrationStatus: { type: 'string' },
    targetCalibrationStatus: { type: 'string' },
    autoPushEnabled: { type: 'boolean' },
    enabledAt: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    recommendedJobTitle: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    reviewerIds: { type: 'json' },
    reviewerNames: { type: 'json' },
    resolvedReviewers: { type: 'json' },
    watermarkPolicy: { type: 'string' },
    query: { type: 'string' },
    reviewers: { type: 'json' },
    candidates: { type: 'json' },
    jobs: { type: 'json' },
    ready: { type: 'json' },
    blocked: { type: 'json' },
    results: { type: 'json' },
    items: { type: 'json' }
  }
}

export const ZHIYU_QUERY_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    mode: { type: 'string', required: true },
    code: { type: 'string' },
    message: { type: 'string' },
    scope: { type: 'string' },
    degradedFromAdmin: { type: 'boolean' },
    truncatedForContextBudget: { type: 'boolean' },
    identity: { type: 'json' },
    identityMatch: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    reviewer: { type: 'json' },
    summary: { type: 'json' },
    byRole: { type: 'json' },
    pendingSamples: { type: 'json' },
    totalVisibleBatches: { type: 'integer' },
    myOpenTaskCount: { type: 'integer' },
    recentBatches: { type: 'json' },
    executionTotals: { type: 'json' },
    period: { type: 'json' },
    totals: { type: 'json' },
    departments: { type: 'json' },
    rows: { type: 'json' },
    total: { type: 'integer' },
    totalReal: { type: 'integer' },
    totalRealMatched: { type: 'integer' },
    totalActive: { type: 'integer' },
    page: { type: 'integer' },
    pages: { type: 'integer' },
    batch: { type: 'json' },
    candidateCount: { type: 'integer' },
    candidates: { type: 'json' },
    hasFeedback: { type: 'boolean' },
    feedback: { type: 'json' },
    guidance: { type: 'json' },
    items: { type: 'json' },
    note: { type: 'string' }
  }
}

/** Strict DSH ValueSchemaSpec for `recruit_channel_clear_dead_lock` output (explicit `additionalProperties: false`). */
export const CLEAR_DEAD_LOCK_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    action: {
      type: 'string',
      enum: ['settled_offline', 'no_dead_lock', 'settle_failed', 'disambiguation_required'],
      required: true
    },
    cleared: { type: 'boolean', required: true },
    networkCalls: { type: 'integer', required: true },
    platform: { type: 'string', required: true },
    accountId: { type: 'string', required: true },
    slotKey: { type: 'string', required: true },
    accountLabel: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    accountName: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    requestId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    operation: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    requestedDisposition: { type: 'string', required: true },
    resolvedDisposition: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    settlementMethod: {
      type: 'string',
      enum: ['cli_offline', 'host_offline_atomic', 'none'],
      required: true
    },
    noRetryConfirmed: { type: 'boolean', required: true },
    reasonCode: { type: 'string', required: true },
    message: { type: 'string', required: true },
    backupDir: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    backedUpFiles: {
      type: 'array',
      required: true,
      items: { type: 'string' }
    },
    archivedLockPath: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    auditRecordPath: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    auditProof: { type: 'json', required: true },
    riskHoldPresent: { type: 'boolean', required: true },
    riskHoldUntouched: { type: 'boolean', required: true },
    riskHoldDetails: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    clearedLocks: { type: 'integer', required: true },
    clearedIntents: { type: 'integer', required: true },
    clearedSqliteActions: { type: 'integer', required: true },
    remainingUnresolved: { type: 'integer', required: true },
    remainingUnresolvedCount: { type: 'integer', required: true },
    readyToWork: { type: 'boolean', required: true },
    sqliteIntegrityOk: { type: 'boolean', required: true },
    candidates: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accountId: { type: 'string', required: true },
          slotKey: { type: 'string', required: true },
          label: { type: 'string', required: true },
          accountName: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          requestId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          operation: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          hasSubmission: { type: 'boolean', required: true }
        }
      }
    }
  }
}

/** Strict DSH ValueSchemaSpec for `recruit_zhiyu_reviewers` output (explicit `additionalProperties: false`). */
export const ZHIYU_REVIEWERS_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    code: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    message: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    query: { type: 'string', required: true },
    total: { type: 'integer', required: true },
    uniqueMatch: { type: 'boolean', required: true },
    ambiguous: { type: 'boolean', required: true },
    reviewers: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          name: { type: 'string', required: true },
          department: { type: 'string', required: true },
          title: { type: 'string', required: true },
          employeeNo: { type: 'string', required: true }
        }
      }
    }
  }
}

/** Strict DSH ValueSchemaSpec for `recruit_zhiyu_push` output (explicit `additionalProperties: false`). */
export const ZHIYU_PUSH_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    mode: {
      type: 'string',
      enum: ['preview', 'pushed', 'idempotent_replay', 'blocked', 'unknown'],
      required: true
    },
    code: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    message: { type: 'string', required: true },
    exitCode: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
    idempotent: { type: 'boolean', required: true },
    platform: { type: 'string', required: true },
    roundId: { type: 'string', required: true },
    jobTitle: { type: 'string', required: true },
    title: { type: 'string', required: true },
    account: { type: 'string', required: true },
    requestId: { type: 'string', required: true },
    reviewerIds: {
      type: 'array',
      required: true,
      items: { type: 'string' }
    },
    zhiyuAuthenticated: { type: 'boolean', required: true },
    canExecute: { type: 'boolean', required: true },
    batchId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    batchUrl: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    readyCandidates: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          uid: { type: 'string', required: true },
          requestedUid: { type: 'string', required: true },
          name: { type: 'string', required: true },
          filename: { type: 'string', required: true },
          sha256: { type: 'string', required: true },
          sizeBytes: { type: 'integer', required: true },
          pushStatus: { type: 'string', required: true },
          fileSourceKind: {
            type: 'string',
            enum: ['original_attachment', 'platform_online_export'],
            required: true
          }
        }
      }
    },
    missingOriginalCandidates: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          uid: { type: 'string', required: true },
          requestedUid: { type: 'string', required: true },
          name: { type: 'string', required: true },
          reason: { type: 'string', required: true },
          detailCode: { type: 'string', required: true }
        }
      }
    },
    lockedUnknownCandidates: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          uid: { type: 'string', required: true },
          requestedUid: { type: 'string', required: true },
          name: { type: 'string', required: true },
          requestId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          reason: { type: 'string', required: true }
        }
      }
    },
    inProgressCandidates: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          uid: { type: 'string', required: true },
          requestedUid: { type: 'string', required: true },
          name: { type: 'string', required: true },
          requestId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true }
        }
      }
    },
    alreadyPushedCandidates: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          uid: { type: 'string', required: true },
          requestedUid: { type: 'string', required: true },
          name: { type: 'string', required: true },
          batchId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          batchUrl: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          requestId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true }
        }
      }
    },
    crossPlatformDuplicateWarnings: { type: 'json' },
    nextStep: { type: 'string', required: true }
  }
}

/** Strict DSH ValueSchemaSpec for `recruit_calibration_list` output (explicit `additionalProperties: false`). */
export const CALIBRATION_LIST_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    totalMatched: { type: 'integer', required: true },
    returnedCount: { type: 'integer', required: true },
    offset: { type: 'integer' },
    limit: { type: 'integer' },
    hasMore: { type: 'boolean' },
    nextOffset: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    items: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          uid: { type: 'string', required: true },
          name: { type: 'string', required: true },
          company: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          jobTitle: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          platform: { type: 'string', required: true },
          accountId: { type: 'string', required: true },
          accountLabel: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          batchLabel: { type: 'string', required: true },
          humanJudgment: {
            type: 'string',
            enum: ['suitable', 'unsuitable', 'unreviewed'],
            required: true
          },
          calibrationNote: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          hasVerifiedAttachment: { type: 'boolean', required: true },
          resumeKind: {
            type: 'string',
            enum: ['attachment', 'online_only'],
            required: true
          },
          attachmentArchivedAt: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          pushStatus: { type: 'string', required: true },
          pushMode: { oneOf: [{ type: 'string', enum: ['manual', 'auto'] }, { type: 'null' }], required: true },
          autoPushedAt: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          autoPushError: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          sourcingChannel: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          greetedAt: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
          followUpHandle: { type: 'json', required: true }
        }
      }
    }
  }
}

/** Strict DSH ValueSchemaSpec for `recruit_calibration_get` output (explicit `additionalProperties: false`). */
export const CALIBRATION_GET_OUTPUT_SCHEMA: DshValueSchemaSpec = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    code: { type: 'string' },
    message: { type: 'string' },
    returnedCount: { type: 'integer' },
    missingUids: { type: 'array', items: { type: 'string' } },
    items: { type: 'json' },
    uid: { type: 'string' },
    platform: { type: 'string' },
    candidateName: { type: 'string' },
    candidate: { type: 'json' },
    resumeText: { type: 'string' },
    resumeTruncated: { type: 'boolean' },
    resumeTotalChars: { type: 'integer' },
    structuredSections: { type: 'json' },
    attachmentText: { oneOf: [{ type: 'string' }, { type: 'null' }] },
    attachmentTextTruncated: { type: 'boolean' },
    attachmentTextTotalChars: { type: 'integer' },
    attachmentTextStatus: {
      type: 'string',
      enum: ['extracted', 'binary_or_scanned', 'image_only', 'none']
    }
  }
}

function toLosslessJson(value: unknown): DshJsonValue {
  if (value === undefined) return null
  return JSON.parse(JSON.stringify(value)) as DshJsonValue
}

function formatLosslessCliResult(res: CliExecutionResult<unknown>): DshJsonValue {
  const ok = Boolean(res.ok)
  const exitCode =
    typeof res.exitCode === 'number' && Number.isFinite(res.exitCode)
      ? Math.trunc(res.exitCode)
      : ok
        ? 0
        : 1
  const durationMs =
    typeof res.durationMs === 'number' && Number.isFinite(res.durationMs)
      ? Math.max(0, Math.round(res.durationMs))
      : 0
  const resObj = res as unknown as Record<string, unknown>
  return {
    ok,
    exitCode,
    category: String(res.category),
    data: toLosslessJson(res.data ?? null),
    errorCode: res.errorCode ?? null,
    errorMessage: res.errorMessage ?? null,
    signal: toLosslessJson(res.signal ?? null),
    durationMs,
    ...(!ok && res.errorMeta ? { errorMeta: toLosslessJson(res.errorMeta) } : {}),
    ...(resObj.resolvedAccount !== undefined
      ? { resolvedAccount: toLosslessJson(resObj.resolvedAccount) }
      : {}),
    ...(Array.isArray(resObj.otherOnlineAccounts) && resObj.otherOnlineAccounts.length > 0
      ? { otherOnlineAccounts: toLosslessJson(resObj.otherOnlineAccounts) }
      : {}),
    ...(typeof resObj.multiAccountWarning === 'string' && resObj.multiAccountWarning.trim()
      ? { multiAccountWarning: resObj.multiAccountWarning }
      : {})
  }
}

function formatLosslessSaveReviewResult(res: SaveReviewToolResult): DshJsonValue {
  return {
    ok: true,
    roundId: res.roundId,
    filePath: res.filePath,
    mergeMode: res.mergeMode,
    batchSavedCount: Math.trunc(res.batchSavedCount),
    totalRoundCandidateCount: Math.trunc(res.totalRoundCandidateCount),
    candidateCount: res.round.candidates.length,
    batchCandidates: res.batchCandidates.map((c) => ({
      uid: c.uid,
      name: c.name,
      decision: c.decision,
      score: Math.trunc(c.score)
    })),
    round: toLosslessJson(res.round),
    grounding: {
      totalQuotesChecked: Math.trunc(res.grounding.totalQuotesChecked),
      totalQuotesMatched: Math.trunc(res.grounding.totalQuotesMatched),
      totalStrippedQuotes: Math.trunc(res.grounding.totalStrippedQuotes),
      ...(res.grounding.totalStrippedCommunicationConfirmations !== undefined
        ? {
            totalStrippedCommunicationConfirmations: Math.trunc(
              res.grounding.totalStrippedCommunicationConfirmations
            )
          }
        : {}),
      downgradedUids: [...res.grounding.downgradedUids]
    },
    ...(res.autoPushResults && res.autoPushResults.length > 0
      ? { autoPushResults: toLosslessJson(res.autoPushResults) }
      : {})
  }
}

function projectPlatformKeywordsForOutput(
  raw: PlatformKeywordsMap | undefined,
  targetPlatform?: JobPromptPlatform
): DshJsonValue | undefined {
  if (!raw) return undefined
  const platforms: readonly PlatformId[] =
    targetPlatform && targetPlatform !== 'all'
      ? [targetPlatform]
      : ['liepin', 'boss', 'zhilian', '51job']
  const out: Record<string, DshJsonValue> = {}
  let hasAny = false
  for (const plat of platforms) {
    const list = raw[plat]
    if (Array.isArray(list) && list.length > 0) {
      out[plat] = list.map((k) => String(k))
      hasAny = true
    }
  }
  return hasAny ? out : undefined
}

function formatLosslessJobPromptGetResult(res: JobPromptGetToolResult): DshJsonValue {
  const effectivePlatform = res.effectivePlatform
  const mapRecord = (r: NonNullable<JobPromptGetToolResult['matched']>): DshJsonValue => {
    const cfg = r.autoPushConfig
    const autoPushSummary: DshJsonValue | undefined = cfg
      ? {
          enabled: Boolean(cfg.enabled),
          enabledAt: cfg.enabledAt ?? null,
          recommendedJobTitle: cfg.recommendedJobTitle ?? null,
          reviewerNames: (cfg.reviewerIds ?? []).map(
            (id) => (cfg.reviewerProfiles ?? []).find((p) => p.userId === id)?.name?.trim() || id
          )
        }
      : undefined
    const projectedKeywords = projectPlatformKeywordsForOutput(r.platformKeywords, effectivePlatform)
    const zhilianSearchKeywords =
      Array.isArray(r.zhilianSearchKeywords) && r.zhilianSearchKeywords.length > 0
        ? r.zhilianSearchKeywords.map((k) => String(k))
        : undefined
    return {
      jobKey: r.jobKey,
      platform: r.platform,
      ...(r.accountId !== undefined ? { accountId: r.accountId ?? null } : {}),
      ...(r.accountLabel !== undefined ? { accountLabel: r.accountLabel ?? null } : {}),
      ...(r.accountName !== undefined ? { accountName: r.accountName ?? null } : {}),
      jobId: r.jobId ?? null,
      jobTitle: r.jobTitle,
      prompt: r.prompt,
      updatedAt: r.updatedAt,
      ...(r.calibrationStatus ? { calibrationStatus: r.calibrationStatus } : {}),
      ...(typeof r.version === 'number' && Number.isFinite(r.version)
        ? { version: Math.trunc(r.version) }
        : {}),
      ...(projectedKeywords !== undefined ? { platformKeywords: projectedKeywords } : {}),
      ...(zhilianSearchKeywords !== undefined ? { zhilianSearchKeywords } : {}),
      ...(autoPushSummary !== undefined ? { autoPushSummary } : {})
    }
  }
  return {
    ok: true,
    hasPrompt: Boolean(res.hasPrompt),
    matched: res.matched ? mapRecord(res.matched) : null,
    items: res.items.map(mapRecord),
    count: Math.trunc(res.count),
    ...(typeof res.totalConfiguredCount === 'number' && Number.isFinite(res.totalConfiguredCount)
      ? { totalConfiguredCount: Math.trunc(res.totalConfiguredCount) }
      : {}),
    ...(res.warningCode ? { warningCode: res.warningCode } : {}),
    ...(res.jobPromptMissingAlert
      ? { jobPromptMissingAlert: toLosslessJson(res.jobPromptMissingAlert) }
      : {}),
    ...(Array.isArray(res.availableJobs)
      ? {
          availableJobs: res.availableJobs.map((j) => ({
            jobKey: String(j.jobKey ?? j.jobId ?? j.jobTitle ?? ''),
            jobId: String(j.jobId ?? ''),
            jobTitle: String(j.jobTitle ?? ''),
            platform: String(j.platform ?? 'all'),
            ...(j.accountId ? { accountId: String(j.accountId) } : {}),
            ...(typeof j.version === 'number' && Number.isFinite(j.version)
              ? { version: Math.trunc(j.version) }
              : {}),
            ...(j.calibrationStatus ? { calibrationStatus: String(j.calibrationStatus) } : {})
          }))
        }
      : {})
  }
}

function formatLosslessImportResumesResult(res: WorkbenchImportResumesToolResult): DshJsonValue {
  return {
    ok: true,
    platform: res.platform,
    batchId: res.batchId ?? null,
    importedCount: Math.trunc(res.importedCount),
    skippedCount: Math.trunc(res.skippedCount),
    uids: [...res.uids]
  }
}

/**
 * Compact LLM output projection for `recruit_channel_inbox`:
 * preserves key unread conversation identifiers (`uid`, `candidateRef`, `name`, `jobTitle`, `jobNumber`,
 * `resumeNumber`, `unreadCount`, `origin`, `lastSendTime`) while stripping bloated nested payloads
 * so 500+ unread inbox threads never explode agent context.
 */
export function projectRecruitingInboxOutput(
  value: DshJsonValue,
  args?: Record<string, unknown>
): DshJsonValue {
  const root = value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, DshJsonValue>)
    : null
  if (!root || root.ok === false) return value
  const dataObj =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, DshJsonValue>)
      : null
  if (!dataObj) return value

  const readStr = (obj: Record<string, unknown> | null | undefined, keys: readonly string[]): string | null => {
    if (!obj) return null
    for (const k of keys) {
      const v = obj[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
      if (typeof v === 'number' && Number.isFinite(v)) return String(v)
    }
    return null
  }
  const readNum = (obj: Record<string, unknown> | null | undefined, keys: readonly string[]): number | null => {
    if (!obj) return null
    for (const k of keys) {
      const v = obj[k]
      if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v)
      if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Math.trunc(Number(v))
    }
    return null
  }

  const respData =
    dataObj.response && typeof dataObj.response === 'object' && !Array.isArray(dataObj.response)
      ? ((dataObj.response as Record<string, unknown>).data as Record<string, unknown> | undefined)
      : undefined
  const rawList =
    (Array.isArray(dataObj.items) && dataObj.items) ||
    (Array.isArray(dataObj.conversations) && dataObj.conversations) ||
    (Array.isArray(dataObj.list) && dataObj.list) ||
    (Array.isArray(respData?.items) && respData.items) ||
    (Array.isArray(respData?.list) && respData.list) ||
    (Array.isArray(respData?.sessionList) && respData.sessionList) ||
    null

  if (!rawList) return value

  const platform =
    readStr(dataObj, ['platform']) ??
    readStr(args, ['platform']) ??
    'liepin'

  const compactItems: DshJsonValue[] = []
  for (const rawEntry of rawList) {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
    const rec = rawEntry as Record<string, unknown>
    const userObj =
      rec.user && typeof rec.user === 'object' && !Array.isArray(rec.user)
        ? (rec.user as Record<string, unknown>)
        : rec.candidate && typeof rec.candidate === 'object' && !Array.isArray(rec.candidate)
          ? (rec.candidate as Record<string, unknown>)
          : null
    const jobObj =
      rec.job && typeof rec.job === 'object' && !Array.isArray(rec.job)
        ? (rec.job as Record<string, unknown>)
        : null

    const uid =
      readStr(rec, ['uid', 'userId', 'geekId', 'candidateId', 'id']) ??
      readStr(userObj, ['uid', 'userId', 'id'])
    const resumeNumber =
      readStr(rec, ['resumeNumber', 'resumeId', 'resId']) ??
      readStr(userObj, ['resumeNumber', 'resumeId'])
    const candidateRef =
      readStr(rec, ['candidateRef', 'securityId', 'resumeNumber']) ??
      resumeNumber ??
      uid
    const name =
      readStr(rec, ['name', 'candidateName', 'userName', 'geekName']) ??
      readStr(userObj, ['name', 'userName'])
    const jobTitle =
      readStr(rec, ['jobTitle', 'jobName', 'positionName']) ??
      readStr(jobObj, ['jobTitle', 'title', 'name'])
    const jobNumber =
      readStr(rec, ['jobNumber', 'jobId']) ??
      readStr(jobObj, ['jobNumber', 'jobId', 'id'])
    const unreadCount = readNum(rec, ['unreadCount', 'unread', 'unreadNum', 'unReadCount'])
    const origin = readStr(rec, ['origin', 'source', 'channel', 'fromType'])
    const lastSendTime = readStr(rec, [
      'lastSendTime',
      'lastMsgTime',
      'lastMessageTime',
      'lastChatTime',
      'updatedAt',
      'sendTime'
    ])
    const conversationId = readStr(rec, ['conversationId', 'sessionId', 'chatId'])
    const ledgerStatus = readStr(rec, ['ledgerStatus'])
    const skipReason = readStr(rec, ['skipReason'])
    const hasAttachmentHint = typeof rec.hasAttachmentHint === 'boolean' ? rec.hasAttachmentHint : null
    const pendingResumeAccept = rec.pendingResumeAccept === true ? true : null
    const lastMessage = readStr(rec, ['lastMessage', 'latestMsgText', 'lastText'])
    const lastSenderType = readStr(rec, ['lastSenderType'])
    const isNewOrChanged = typeof rec.isNewOrChanged === 'boolean' ? rec.isNewOrChanged : null
    const tsChanged = typeof rec.tsChanged === 'boolean' ? rec.tsChanged : null
    const inTargetJobScope = typeof rec.inTargetJobScope === 'boolean' ? rec.inTargetJobScope : null
    const attachmentState = readStr(rec, ['attachmentState'])
    const replyTriageState = readStr(rec, ['replyTriageState'])
    const friendSource = readNum(rec, ['friendSource'])
    const encryptJobId = readStr(rec, ['encryptJobId'])
    const jobId = readStr(rec, ['jobId'])
    const oppositeImId = readStr(rec, ['oppositeImId'])
    const resumeLanguage = readStr(rec, ['resumeLanguage'])
    const candidateState = readStr(rec, ['candidateState'])
    const latestMessageId = readStr(rec, ['latestMessageId'])
    const reviewAction = readStr(rec, ['reviewAction'])
    const sessionConflict = rec.sessionConflict === true ? true : null
    const verifyAttachment = rec.verifyAttachment === true ? true : null
    const attachmentVerificationRequired =
      rec.attachmentVerificationRequired === true ? true : null
    const originalRequestId = readStr(rec, ['originalRequestId'])
    const itemPendingEvidence = Array.isArray(rec.pendingEvidence)
      ? (rec.pendingEvidence as DshJsonValue[])
      : null

    const item: Record<string, DshJsonValue> = { platform }
    if (uid) item.uid = uid
    if (candidateRef) item.candidateRef = candidateRef
    if (name) item.name = name
    if (jobTitle) item.jobTitle = jobTitle
    if (jobNumber) item.jobNumber = jobNumber
    if (jobId) item.jobId = jobId
    if (encryptJobId) item.encryptJobId = encryptJobId
    if (resumeNumber) item.resumeNumber = resumeNumber
    if (resumeLanguage) item.resumeLanguage = resumeLanguage
    if (friendSource !== null) item.friendSource = friendSource
    if (oppositeImId) item.oppositeImId = oppositeImId
    if (unreadCount !== null) item.unreadCount = unreadCount
    else if (rec.unreadCount === null) item.unreadCount = null
    if (origin) item.origin = origin
    if (lastSendTime) item.lastSendTime = lastSendTime
    if (lastMessage) item.lastMessage = lastMessage.slice(0, 120)
    if (lastSenderType) item.lastSenderType = lastSenderType
    if (conversationId) item.conversationId = conversationId
    if (candidateState) item.candidateState = candidateState
    if (latestMessageId) item.latestMessageId = latestMessageId
    if (hasAttachmentHint !== null) item.hasAttachmentHint = hasAttachmentHint
    if (pendingResumeAccept !== null) item.pendingResumeAccept = pendingResumeAccept
    if (isNewOrChanged !== null) item.isNewOrChanged = isNewOrChanged
    if (tsChanged !== null) item.tsChanged = tsChanged
    if (inTargetJobScope !== null) item.inTargetJobScope = inTargetJobScope
    if (attachmentState) item.attachmentState = attachmentState
    if (replyTriageState) item.replyTriageState = replyTriageState
    if (reviewAction) item.reviewAction = reviewAction
    if (sessionConflict !== null) item.sessionConflict = sessionConflict
    if (verifyAttachment !== null) item.verifyAttachment = verifyAttachment
    if (attachmentVerificationRequired !== null) {
      item.attachmentVerificationRequired = attachmentVerificationRequired
    }
    if (originalRequestId) item.originalRequestId = originalRequestId
    if (itemPendingEvidence && itemPendingEvidence.length > 0) {
      item.pendingEvidence = itemPendingEvidence.slice(0, 10)
    }
    if (ledgerStatus) item.ledgerStatus = ledgerStatus
    if (skipReason) item.skipReason = skipReason
    compactItems.push(item)
  }

  const compactData: Record<string, DshJsonValue> = {
    platform,
    count: readNum(dataObj, ['totalReturned', 'count']) ?? compactItems.length,
    items: compactItems
  }
  for (const metaKey of [
    'mode',
    'total',
    'totalCount',
    'totalReturned',
    'inlineTruncatedCount',
    'unreadTotal',
    'unreadState',
    'partialUnread',
    'observedUnreadSessions',
    'unknownUnreadSessions',
    'unreadWarningZh',
    'byOriginCounts',
    'omittedByOrigin',
    'otherJobPendingAttachments',
    'crossJobBacklogNotice',
    'ledgerBackstopCandidates',
    'reconcileSummary',
    'nativeUnreadFallbackReason',
    'roundProgress',
    'progressBanner',
    'hasMore',
    'nextPageByOrigin',
    'newOrChangedSessionIds',
    'continuation',
    'exhausted',
    'cursor',
    'complete',
    'partial',
    'partialInbox',
    'reviewCode',
    'code',
    'reportPath',
    'report',
    'verifySessionUids',
    'verifyAttachmentUids',
    'requiresOriginalRequestReview',
    'verifyOriginalRequestUids',
    'pendingEvidenceCount',
    'pendingEvidence',
    'resolvedFilters',
    'artifactPath',
    'incremental',
    'watermarkUsed',
    'pagesFetched',
    'newOrChangedCount',
    'stoppedAtWatermark',
    'hydratedCount',
    'skippedUnchangedCount',
    'totalIndexContacts',
    'baselineRefreshed',
    'fallbackReason',
    'incrementalMode',
    'compactProjected'
  ]) {
    if (dataObj[metaKey] !== undefined) {
      compactData[metaKey] = dataObj[metaKey]!
    }
  }

  return {
    ...root,
    data: compactData
  }
}

export function formatInboxDegradedWarningBanner(
  dataObj: Record<string, unknown> | null | undefined
): string | null {
  if (!dataObj) return null
  const unreadState = typeof dataObj.unreadState === 'string' ? dataObj.unreadState : null
  if (unreadState !== 'unverified_fallback' && unreadState !== 'partial_unread') {
    return null
  }
  const warningZh =
    typeof dataObj.unreadWarningZh === 'string' && dataObj.unreadWarningZh.trim().length > 0
      ? dataObj.unreadWarningZh.trim()
      : unreadState === 'partial_unread'
        ? '本次收件仅部分会话核验了未读红点，严禁把未核验会话当作 0 未读。'
        : '本次收件处于降级回退态，未读红点未核验，严禁当作 0 未读。'
  const fallbackReason =
    typeof dataObj.nativeUnreadFallbackReason === 'string' &&
    dataObj.nativeUnreadFallbackReason.trim().length > 0
      ? dataObj.nativeUnreadFallbackReason.trim()
      : null
  const reconcileObj =
    dataObj.reconcileSummary &&
    typeof dataObj.reconcileSummary === 'object' &&
    !Array.isArray(dataObj.reconcileSummary)
      ? (dataObj.reconcileSummary as Record<string, DshJsonValue>)
      : null
  const recommendedChecks = Array.isArray(reconcileObj?.recommendedHistoryChecks)
    ? (reconcileObj.recommendedHistoryChecks as unknown[])
        .map((entry) => {
          if (typeof entry === 'string') return entry.trim()
          if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            const rec = entry as Record<string, unknown>
            const uid = typeof rec.uid === 'string' ? rec.uid.trim() : ''
            const origin = typeof rec.origin === 'string' ? rec.origin.trim() : ''
            const reason = typeof rec.reason === 'string' ? rec.reason.trim() : ''
            if (!uid) return ''
            const tag = [origin, reason].filter(Boolean).join('/')
            return tag ? `${uid}(${tag})` : uid
          }
          return ''
        })
        .filter((s) => s.length > 0)
    : []
  const parts: string[] = [`【收件降级警示】${warningZh}`]
  if (fallbackReason && !warningZh.includes(fallbackReason)) {
    parts.push(`降级原因：${fallbackReason}`)
  }
  if (recommendedChecks.length > 0) {
    parts.push(
      `请先逐个调 recruit_channel_history 核查以下 recommendedHistoryChecks（${recommendedChecks.length} 人）：${recommendedChecks.join('、')}；核查前严禁跳过直接打招呼。`
    )
  } else {
    parts.push('请先核查置顶的候选人发起与时间变动会话，核查前严禁当作「收件已清」直接跳过。')
  }
  return parts.join(' ')
}

/**
 * Compact LLM output projection for `recruit_channel_conversations`:
 * - For `schema` / `filters` / `count` / `search` / `quick-greetings` companion outputs:
 *   preserves essential schema, account custom filter labels, counts, search groups, and
 *   `uid`/`candidateRef` fields cleanly without stripping required metadata.
 * - For conversation lists: preserves `uid`, `candidateRef`, `sessionId`, `name`, `jobTitle`,
 *   `jobNumber`, `resumeNumber`, `unreadCount`, `lastMessage`, `lastSendTime`, `origin`, `tags`
 *   while stripping bloated raw fields.
 */
export function projectRecruitingConversationsOutput(
  value: DshJsonValue,
  args?: Record<string, unknown>
): DshJsonValue {
  const root =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, DshJsonValue>)
      : null
  if (!root || root.ok === false) return value
  const dataObj =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, DshJsonValue>)
      : null
  if (!dataObj) return value

  const readStr = (obj: Record<string, unknown> | null | undefined, keys: readonly string[]): string | null => {
    if (!obj) return null
    for (const k of keys) {
      const v = obj[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
      if (typeof v === 'number' && Number.isFinite(v)) return String(v)
    }
    return null
  }
  const readNum = (obj: Record<string, unknown> | null | undefined, keys: readonly string[]): number | null => {
    if (!obj) return null
    for (const k of keys) {
      const v = obj[k]
      if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v)
      if (typeof v === 'string' && v.trim() && Number.isFinite(Number(v))) return Math.trunc(Number(v))
    }
    return null
  }

  const action = typeof args?.action === 'string' ? args.action.trim() : ''
  const platform = readStr(dataObj, ['platform']) ?? readStr(args, ['platform']) ?? 'liepin'

  // 1. Offline `conversations schema`: preserve full verified filter dictionary cleanly
  if (
    action === 'schema' ||
    (dataObj.network === false &&
      (dataObj.topTabs !== undefined ||
        dataObj.moreFilters !== undefined ||
        dataObj.queryParameters !== undefined))
  ) {
    return {
      ...root,
      data: stripRecruitingNoiseAndCompact(dataObj, {
        maxDepth: 7,
        maxStringChars: 300,
        maxArrayItems: 100,
        maxObjectKeys: 80
      })
    }
  }

  const respObj =
    dataObj.response && typeof dataObj.response === 'object' && !Array.isArray(dataObj.response)
      ? (dataObj.response as Record<string, unknown>)
      : null
  const respData =
    respObj?.data && typeof respObj.data === 'object' && !Array.isArray(respObj.data)
      ? (respObj.data as Record<string, unknown>)
      : undefined
  const respDataArray = Array.isArray(respObj?.data) ? respObj.data : null

  // 2. Live `conversations filters` (`im/filter/list`): preserve topTabs, customLabels (`LABEL_<id>`), moreFilters
  if (
    action === 'filters' ||
    dataObj.api === 'conversation-filters' ||
    dataObj.filterSummary !== undefined
  ) {
    const compactFilters: Record<string, DshJsonValue> = {
      platform,
      api: 'conversation-filters'
    }
    if (dataObj.count !== undefined) compactFilters.count = dataObj.count
    if (dataObj.complete !== undefined) compactFilters.complete = dataObj.complete
    if (dataObj.filterSummary !== undefined) {
      compactFilters.filterSummary = stripRecruitingNoiseAndCompact(dataObj.filterSummary, {
        maxDepth: 6,
        maxStringChars: 200,
        maxArrayItems: 100,
        maxObjectKeys: 50
      })
    }
    for (const key of ['topTabs', 'customLabels', 'moreFilters', 'filters'] as const) {
      if (dataObj[key] !== undefined) {
        compactFilters[key] = stripRecruitingNoiseAndCompact(dataObj[key], {
          maxDepth: 6,
          maxStringChars: 200,
          maxArrayItems: 100,
          maxObjectKeys: 50
        })
      }
    }
    if (
      compactFilters.filterSummary === undefined &&
      compactFilters.topTabs === undefined &&
      compactFilters.customLabels === undefined &&
      compactFilters.moreFilters === undefined &&
      compactFilters.filters === undefined &&
      respDataArray
    ) {
      compactFilters.filters = stripRecruitingNoiseAndCompact(respDataArray, {
        maxDepth: 6,
        maxStringChars: 200,
        maxArrayItems: 100,
        maxObjectKeys: 50
      })
    }
    return { ...root, data: compactFilters }
  }

  // 3. Live `conversations count` (`im/session/count`): preserve server-side count & resolvedFilters
  if (
    action === 'count' ||
    dataObj.api === 'conversation-count' ||
    (typeof dataObj.count === 'number' && typeof respObj?.data === 'number')
  ) {
    const countVal =
      typeof dataObj.count === 'number'
        ? dataObj.count
        : typeof respObj?.data === 'number'
          ? (respObj.data as number)
          : readNum(dataObj, ['total', 'sessionCount'])
    const compactCount: Record<string, DshJsonValue> = {
      platform,
      api: 'conversation-count'
    }
    if (countVal !== null) compactCount.count = countVal
    if (dataObj.complete !== undefined) compactCount.complete = dataObj.complete
    if (dataObj.total !== undefined) compactCount.total = dataObj.total
    if (dataObj.unreadCount !== undefined) compactCount.unreadCount = dataObj.unreadCount
    if (dataObj.resolvedFilters !== undefined) {
      compactCount.resolvedFilters = stripRecruitingNoiseAndCompact(dataObj.resolvedFilters, {
        maxDepth: 5,
        maxStringChars: 200,
        maxArrayItems: 50,
        maxObjectKeys: 40
      })
    }
    const reqObj =
      dataObj.request && typeof dataObj.request === 'object' && !Array.isArray(dataObj.request)
        ? (dataObj.request as Record<string, unknown>)
        : null
    if (reqObj?.scope !== undefined) {
      compactCount.scope = toLosslessJson(reqObj.scope)
    }
    return { ...root, data: compactCount }
  }

  const projectConversationItem = (rawEntry: unknown): Record<string, DshJsonValue> | null => {
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return null
    const rec = rawEntry as Record<string, unknown>
    const userObj =
      rec.user && typeof rec.user === 'object' && !Array.isArray(rec.user)
        ? (rec.user as Record<string, unknown>)
        : rec.candidate && typeof rec.candidate === 'object' && !Array.isArray(rec.candidate)
          ? (rec.candidate as Record<string, unknown>)
          : null
    const jobObj =
      rec.job && typeof rec.job === 'object' && !Array.isArray(rec.job)
        ? (rec.job as Record<string, unknown>)
        : null
    const convSummary =
      rec.conversationSummary &&
      typeof rec.conversationSummary === 'object' &&
      !Array.isArray(rec.conversationSummary)
        ? (rec.conversationSummary as Record<string, unknown>)
        : null

    const uid =
      readStr(rec, ['uid', 'userId', 'userMasterId', 'geekId', 'candidateId', 'id']) ??
      readStr(userObj, ['uid', 'userId', 'userMasterId', 'id'])
    const resumeNumber =
      readStr(rec, ['resumeNumber', 'resumeId', 'resId']) ??
      readStr(userObj, ['resumeNumber', 'resumeId'])
    const candidateRef =
      readStr(rec, ['candidateRef', 'securityId', 'resumeNumber']) ?? resumeNumber ?? uid
    const sessionId =
      readStr(rec, ['sessionId', 'conversationId', 'chatId']) ??
      readStr(convSummary, ['sessionId', 'conversationId'])
    const name =
      readStr(rec, ['name', 'candidateName', 'userName', 'geekName']) ??
      readStr(userObj, ['name', 'userName'])
    const jobTitle =
      readStr(rec, ['jobTitle', 'jobName', 'positionName']) ??
      readStr(convSummary, ['jobTitle', 'jobName']) ??
      readStr(jobObj, ['jobTitle', 'title', 'name'])
    const jobNumber =
      readStr(rec, ['jobNumber', 'jobId']) ??
      readStr(jobObj, ['jobNumber', 'jobId', 'id'])
    const numUnread =
      readNum(rec, ['unreadCount', 'unread', 'unreadNum', 'unReadCount']) ??
      readNum(convSummary, ['unreadCount', 'unread', 'unreadNum'])
    const boolUnread =
      typeof rec.unread === 'boolean'
        ? rec.unread
        : typeof convSummary?.unread === 'boolean'
          ? convSummary.unread
          : null
    const unreadCount = numUnread ?? (boolUnread !== null ? (boolUnread ? 1 : 0) : null)
    const lastMessage =
      readStr(rec, [
        'lastMessage',
        'latestMsgText',
        'lastMsgText',
        'lastText',
        'lastContent',
        'greetingText',
        'matchedText',
        'highlight',
        'content',
        'message',
        'summary'
      ]) ?? readStr(convSummary, ['latestMsgText', 'lastMessage', 'lastMsgText'])
    const lastSendTime =
      readStr(rec, [
        'lastSendTime',
        'lastMessageTime',
        'lastChatTime',
        'updatedAt',
        'sendTime',
        'createTime'
      ]) ?? readStr(convSummary, ['latestMsgTime', 'lastSendTime', 'lastMsgTime'])
    const origin = readStr(rec, ['origin', 'source', 'sourceType', 'channel', 'fromType'])
    const lastDirection = readStr(rec, ['lastDirection']) ?? readStr(convSummary, ['lastDirection'])
    const latestMsgId = readStr(rec, ['latestMsgId']) ?? readStr(convSummary, ['latestMsgId'])
    const oppositeRead =
      typeof rec.oppositeRead === 'boolean'
        ? rec.oppositeRead
        : typeof convSummary?.oppositeRead === 'boolean'
          ? convSummary.oppositeRead
          : null
    const hasAttachmentCard =
      rec.hasAttachmentCard === true || convSummary?.hasAttachmentCard === true
    const candidateState = readStr(rec, ['candidateState', 'state'])
    const company =
      readStr(rec, ['company', 'companyName', 'curCompany', 'resumeCompany']) ??
      readStr(userObj, ['company', 'companyName', 'curCompany'])
    const rawTagSource = Array.isArray(rec.tags)
      ? rec.tags
      : Array.isArray(rec.sessionLabels)
        ? rec.sessionLabels
        : []
    const rawTags = rawTagSource
      .map((t) =>
        typeof t === 'string'
          ? t.trim()
          : t && typeof t === 'object'
            ? String(
                (t as Record<string, unknown>).labelName ??
                  (t as Record<string, unknown>).name ??
                  (t as Record<string, unknown>).key ??
                  ''
              ).trim()
            : ''
      )
      .filter(Boolean)

    const item: Record<string, DshJsonValue> = { platform }
    if (uid) item.uid = uid
    if (candidateRef) item.candidateRef = candidateRef
    if (sessionId) item.sessionId = sessionId
    if (name) item.name = name
    if (company) item.company = company
    if (jobTitle) item.jobTitle = jobTitle
    if (jobNumber) item.jobNumber = jobNumber
    if (resumeNumber) item.resumeNumber = resumeNumber
    if (candidateState) item.candidateState = candidateState
    if (unreadCount !== null) item.unreadCount = unreadCount
    if (lastMessage) item.lastMessage = lastMessage.slice(0, 200)
    if (lastSendTime) item.lastSendTime = lastSendTime
    if (origin) item.origin = origin
    if (lastDirection) item.lastDirection = lastDirection
    if (latestMsgId) item.latestMsgId = latestMsgId
    if (oppositeRead !== null) item.oppositeRead = oppositeRead
    if (hasAttachmentCard) item.hasAttachmentCard = true
    if (rawTags.length > 0) item.tags = rawTags
    if (typeof rec.attachmentState === 'string' && rec.attachmentState.trim()) {
      item.attachmentState = rec.attachmentState.trim()
    }
    if (rec.attachmentAlreadyArchived === true) {
      item.attachmentAlreadyArchived = true
    }
    if (typeof rec.attachmentArchivedAt === 'string' && rec.attachmentArchivedAt.trim()) {
      item.attachmentArchivedAt = rec.attachmentArchivedAt.trim()
    }
    if (Array.isArray(rec.downloadedAttachmentIds) && rec.downloadedAttachmentIds.length > 0) {
      item.downloadedAttachmentIds = rec.downloadedAttachmentIds
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .slice(0, 10)
    }
    return item
  }

  // 4. Live `conversations search` (`im/search/list`): handle grouped `aggregateItems` cleanly
  const rawSearchGroups =
    action === 'search' || dataObj.api === 'conversation-search'
      ? (Array.isArray(dataObj.groups) && dataObj.groups) ||
        (Array.isArray(respData?.items) && respData.items) ||
        (Array.isArray(dataObj.items) && dataObj.items) ||
        null
      : null
  if (
    rawSearchGroups &&
    rawSearchGroups.some(
      (g) =>
        g &&
        typeof g === 'object' &&
        !Array.isArray(g) &&
        Array.isArray((g as Record<string, unknown>).aggregateItems)
    )
  ) {
    const compactGroups: DshJsonValue[] = []
    let totalItems = 0
    for (const rawGroup of rawSearchGroups) {
      if (!rawGroup || typeof rawGroup !== 'object' || Array.isArray(rawGroup)) continue
      const g = rawGroup as Record<string, unknown>
      const rawAgg = Array.isArray(g.aggregateItems) ? g.aggregateItems : []
      const projectedAgg: DshJsonValue[] = []
      for (const entry of rawAgg) {
        const projected = projectConversationItem(entry)
        if (projected) projectedAgg.push(projected)
      }
      totalItems += projectedAgg.length
      const groupOut: Record<string, DshJsonValue> = {
        count: projectedAgg.length,
        items: projectedAgg
      }
      const dimVal = readStr(g, ['dimension', 'type', 'searchDimension', 'groupCode'])
      const titleVal = readStr(g, ['title', 'groupName', 'labelName', 'name'])
      const totalVal = readNum(g, ['totalCount', 'total'])
      if (dimVal) groupOut.dimension = dimVal
      if (titleVal) groupOut.title = titleVal
      if (totalVal !== null) groupOut.totalCount = totalVal
      if (typeof g.hasMore === 'boolean') groupOut.hasMore = g.hasMore
      compactGroups.push(groupOut)
    }
    const reqBody =
      dataObj.request &&
      typeof dataObj.request === 'object' &&
      !Array.isArray(dataObj.request) &&
      (dataObj.request as Record<string, unknown>).body &&
      typeof (dataObj.request as Record<string, unknown>).body === 'object'
        ? ((dataObj.request as Record<string, unknown>).body as Record<string, unknown>)
        : null
    const keywordVal = readStr(dataObj, ['keyword']) ?? readStr(reqBody, ['keyword']) ?? readStr(args, ['keyword'])
    const dimensionVal =
      readStr(dataObj, ['dimension']) ?? readStr(reqBody, ['dimension']) ?? readStr(args, ['dimension'])
    const compactSearch: Record<string, DshJsonValue> = {
      platform,
      api: 'conversation-search',
      count: typeof dataObj.count === 'number' ? dataObj.count : totalItems,
      groups: compactGroups
    }
    if (keywordVal) compactSearch.keyword = keywordVal
    if (dimensionVal) compactSearch.dimension = dimensionVal
    if (dataObj.complete !== undefined) compactSearch.complete = dataObj.complete
    return { ...root, data: compactSearch }
  }

  // 5. Standard `conversations` list & `quick-greetings` (`candidate/list`)
  const rawList =
    (Array.isArray(dataObj.items) && dataObj.items) ||
    (Array.isArray(dataObj.conversationSummaries) && dataObj.conversationSummaries) ||
    (Array.isArray(dataObj.conversations) && dataObj.conversations) ||
    (Array.isArray(dataObj.list) && dataObj.list) ||
    (Array.isArray(respData?.items) && respData.items) ||
    (Array.isArray(respData?.list) && respData.list) ||
    (Array.isArray(respData?.sessionList) && respData.sessionList) ||
    respDataArray ||
    null

  if (!rawList) return value

  const compactItems: DshJsonValue[] = []
  for (const rawEntry of rawList) {
    const item = projectConversationItem(rawEntry)
    if (item) compactItems.push(item)
  }

  const compactData: Record<string, DshJsonValue> = {
    platform,
    count: compactItems.length,
    items: compactItems
  }
  for (const metaKey of [
    'api',
    'total',
    'totalCount',
    'unreadTotal',
    'unreadConversationCount',
    'hasMore',
    'continuation',
    'exhausted',
    'cursor',
    'complete',
    'scopeMatched',
    'keyword',
    'dimension'
  ]) {
    if (dataObj[metaKey] !== undefined) {
      compactData[metaKey] = dataObj[metaKey]!
    }
  }
  if (dataObj.resolvedFilters !== undefined) {
    compactData.resolvedFilters = stripRecruitingNoiseAndCompact(dataObj.resolvedFilters, {
      maxDepth: 5,
      maxStringChars: 200,
      maxArrayItems: 50,
      maxObjectKeys: 40
    })
  }
  return { ...root, data: compactData }
}

/**
 * Compact LLM output projection for `recruit_channel_history`:
 * preserves message `time`, `sender`/`from`, `type`, `text`, `cardSummary`, and attachment hints.
 */
export function projectRecruitingHistoryOutput(
  value: DshJsonValue,
  args?: Record<string, unknown>
): DshJsonValue {
  const root =
    value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, DshJsonValue>)
      : null
  if (!root || root.ok === false) return value
  const dataObj =
    root.data && typeof root.data === 'object' && !Array.isArray(root.data)
      ? (root.data as Record<string, DshJsonValue>)
      : null
  if (!dataObj) return value

  const readStr = (obj: Record<string, unknown> | null | undefined, keys: readonly string[]): string | null => {
    if (!obj) return null
    for (const k of keys) {
      const v = obj[k]
      if (typeof v === 'string' && v.trim()) return v.trim()
      if (typeof v === 'number' && Number.isFinite(v)) return String(v)
    }
    return null
  }

  const respData =
    dataObj.response && typeof dataObj.response === 'object' && !Array.isArray(dataObj.response)
      ? ((dataObj.response as Record<string, unknown>).data as Record<string, unknown> | undefined)
      : undefined
  const rawMessages =
    (Array.isArray(dataObj.messages) && dataObj.messages) ||
    (Array.isArray(dataObj.items) && dataObj.items) ||
    (Array.isArray(dataObj.list) && dataObj.list) ||
    (Array.isArray(respData?.messages) && respData.messages) ||
    (Array.isArray(respData?.list) && respData.list) ||
    null

  if (!rawMessages) return value

  const platform = readStr(dataObj, ['platform']) ?? readStr(args, ['platform']) ?? 'liepin'
  const bossPendingEval =
    platform === 'boss'
      ? evaluateBossPendingResumeAccept(rawMessages, {
          candidateUid: readStr(dataObj, ['uid']) ?? readStr(args, ['uid']),
          historyComplete:
            dataObj.complete === false ||
            dataObj.historyComplete === false ||
            dataObj.partial === true ||
            dataObj.truncated === true
              ? false
              : dataObj.complete === true || dataObj.historyComplete === true
                ? true
                : undefined,
          rawPayload: dataObj
        })
      : null
  const compactMessages: DshJsonValue[] = []

  for (let msgIdx = 0; msgIdx < rawMessages.length; msgIdx += 1) {
    const rawMsg = rawMessages[msgIdx]
    if (!rawMsg || typeof rawMsg !== 'object' || Array.isArray(rawMsg)) continue
    const rec = rawMsg as Record<string, unknown>
    const time = readStr(rec, ['time', 'sendTime', 'createTime', 'timestamp', 'sentAt'])
    const fromObj =
      rec.from && typeof rec.from === 'object' && !Array.isArray(rec.from)
        ? (rec.from as Record<string, unknown>)
        : null
    const sender =
      readStr(rec, ['sender', 'from', 'senderRole', 'senderName', 'direction']) ??
      readStr(fromObj, ['name', 'uid'])
    const fromUid = readStr(fromObj, ['uid'])
    const type = readStr(rec, ['type', 'msgType', 'messageType', 'contentType'])
    const bodyObj =
      rec.body && typeof rec.body === 'object' && !Array.isArray(rec.body)
        ? (rec.body as Record<string, unknown>)
        : null
    const dialogObj =
      bodyObj?.dialog && typeof bodyObj.dialog === 'object' && !Array.isArray(bodyObj.dialog)
        ? (bodyObj.dialog as Record<string, unknown>)
        : null
    const hyperLinkObj =
      bodyObj?.hyperLink &&
      typeof bodyObj.hyperLink === 'object' &&
      !Array.isArray(bodyObj.hyperLink)
        ? (bodyObj.hyperLink as Record<string, unknown>)
        : null
    const bodyFileObj =
      bodyObj?.file && typeof bodyObj.file === 'object' && !Array.isArray(bodyObj.file)
        ? (bodyObj.file as Record<string, unknown>)
        : null
    const dialogText = readStr(dialogObj, ['text', 'title', 'desc'])
    const text =
      readStr(rec, ['text', 'content', 'body', 'message', 'msgText']) ??
      readStr(bodyObj, ['text']) ??
      dialogText ??
      readStr(hyperLinkObj, ['text', 'title']) ??
      readStr(bodyFileObj, ['name', 'fileName', 'filename'])
    const cardSummary =
      readStr(rec, ['cardSummary', 'cardTitle', 'title']) ??
      dialogText ??
      readStr(hyperLinkObj, ['title', 'text'])
    const pendingResumeAccept =
      platform === 'boss'
        ? Boolean(
            bossPendingEval?.status === 'valid' &&
              bossPendingEval.matchedMessageIndex !== null &&
              bossPendingEval.matchedMessageIndex === msgIdx
          )
        : rec.pendingResumeAccept === true
    const attObj =
      rec.attachment && typeof rec.attachment === 'object' && !Array.isArray(rec.attachment)
        ? (rec.attachment as Record<string, unknown>)
        : bodyFileObj
    const attachmentName =
      readStr(attObj, ['filename', 'fileName', 'name', 'title']) ??
      readStr(hyperLinkObj, ['fileName', 'filename', 'title']) ??
      readStr(rec, ['attachmentName', 'fileName', 'filename'])
    const attachmentId =
      readStr(attObj, ['id', 'attachmentMessageId', 'fileId', 'messageId', 'key']) ??
      readStr(hyperLinkObj, ['attachmentId', 'fileId', 'id']) ??
      readStr(rec, ['attachmentMessageId', 'fileId'])

    const msg: Record<string, DshJsonValue> = {}
    if (time) msg.time = time
    if (sender) msg.sender = sender
    if (fromUid) msg.fromUid = fromUid
    if (type) msg.type = type
    if (text) msg.text = text.slice(0, 600)
    if (cardSummary) msg.cardSummary = cardSummary.slice(0, 240)
    if (pendingResumeAccept) msg.pendingResumeAccept = true
    if (attachmentName || attachmentId) {
      msg.attachment = {
        ...(attachmentName ? { filename: attachmentName } : {}),
        ...(attachmentId ? { attachmentId } : {})
      }
    }
    compactMessages.push(msg)
  }

  const compactData: Record<string, DshJsonValue> = {
    platform,
    count: compactMessages.length,
    messages: compactMessages,
    ...(bossPendingEval
      ? {
          pendingResumeAcceptState: {
            status: bossPendingEval.status,
            reason: bossPendingEval.reason,
            ...(bossPendingEval.nonResumeExchangeKind
              ? { nonResumeExchangeKind: bossPendingEval.nonResumeExchangeKind }
              : {}),
            ...(bossPendingEval.offer
              ? {
                  resumeId: bossPendingEval.offer.resumeId,
                  aid: bossPendingEval.offer.aid
                }
              : {})
          }
        }
      : {})
  }
  for (const metaKey of [
    'uid',
    'candidateRef',
    'sessionId',
    'hasMore',
    'nextEndTime',
    'autoMarkRead',
    'attachmentState',
    'alreadyArchivedAttachmentIds',
    'unarchivedAttachmentIds',
    'attachmentAlreadyArchived',
    'attachmentArchivedAt'
  ]) {
    if (dataObj[metaKey] !== undefined) {
      compactData[metaKey] = dataObj[metaKey]!
    }
  }
  return { ...root, data: compactData }
}

/**
 * Validates that every `type: 'object'` node inside a DSH ValueSchemaSpec explicitly declares
 * `additionalProperties: boolean` (enforcing DSH `defineTool` compile-time contract).
 */
export function assertExplicitAdditionalProperties(
  spec: DshValueSchemaSpec,
  pointer = '$'
): void {
  if ('oneOf' in spec) {
    spec.oneOf.forEach((branch, index) =>
      assertExplicitAdditionalProperties(branch, `${pointer}.oneOf[${index}]`)
    )
    return
  }
  if (spec.type === 'array' && spec.items) {
    assertExplicitAdditionalProperties(spec.items, `${pointer}.items`)
    return
  }
  if (spec.type === 'object') {
    if (typeof spec.additionalProperties !== 'boolean') {
      throw new Error(
        `DSH schema violation at ${pointer}: additionalProperties must be explicitly true or false`
      )
    }
    if (spec.properties) {
      for (const [key, prop] of Object.entries(spec.properties)) {
        assertExplicitAdditionalProperties(prop, `${pointer}.properties.${key}`)
      }
    }
  }
}

export function compileValueSpecToJsonSchema(spec: DshValueSchemaSpec): Record<string, unknown> {
  assertExplicitAdditionalProperties(spec)
  if ('oneOf' in spec) {
    return {
      oneOf: spec.oneOf.map((branch) => compileValueSpecToJsonSchema(branch)),
      ...(spec.description ? { description: spec.description } : {})
    }
  }
  if (spec.type === 'json') {
    return spec.description ? { description: spec.description } : {}
  }
  if (spec.type === 'array') {
    return {
      type: 'array',
      ...(spec.items ? { items: compileValueSpecToJsonSchema(spec.items) } : {}),
      ...(spec.description ? { description: spec.description } : {})
    }
  }
  if (spec.type === 'object') {
    const properties: Record<string, unknown> = {}
    const required: string[] = []
    for (const [key, prop] of Object.entries(spec.properties ?? {})) {
      properties[key] = compileValueSpecToJsonSchema(prop)
      if (prop.required) required.push(key)
    }
    return {
      type: 'object',
      properties,
      additionalProperties: spec.additionalProperties,
      ...(required.length > 0 ? { required } : {}),
      ...(spec.description ? { description: spec.description } : {})
    }
  }
  return {
    type: spec.type,
    ...('enum' in spec && spec.enum ? { enum: [...spec.enum] } : {}),
    ...('const' in spec && spec.const !== undefined ? { const: spec.const } : {}),
    ...(spec.description ? { description: spec.description } : {})
  }
}

function compileParameterSpecToJsonSchema(
  parameters: DshParameterSchemaSpec
): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [key, prop] of Object.entries(parameters)) {
    properties[key] = compileValueSpecToJsonSchema(prop)
    if (prop.required) required.push(key)
  }
  return {
    type: 'object',
    properties,
    additionalProperties: true,
    ...(required.length > 0 ? { required } : {})
  }
}

class FallbackToolArgsError extends Error {
  readonly violations: readonly string[]
  constructor(violations: readonly string[]) {
    super(`Invalid tool arguments: ${violations.join('; ')}`)
    this.name = 'ToolArgsError'
    this.violations = violations
  }
}

/**
 * Fallback DSH tool compiler used ONLY in standalone unit tests outside a DSH Host runtime
 * where `@deepseek-ai/dsh-tools` is not installed. Enforces identical schema checks.
 */
export function createFallbackDshToolsModule(): DshToolsModuleLike {
  return {
    ToolArgsError: FallbackToolArgsError,
    defineTool(options: DshDefineToolOptions): DshToolDefinition {
      const parameters = compileParameterSpecToJsonSchema(options.parameters)
      const outputSchema = compileValueSpecToJsonSchema(options.output.schema)
      return {
        name: options.name,
        description: options.description,
        parameters,
        output: {
          schema: outputSchema,
          render: (args, value) =>
            options.output.render((args ?? {}) as Record<string, unknown>, value)
        },
        environment: options.environment,
        timeoutMs: options.timeoutMs,
        isConcurrencySafe: options.isConcurrencySafe,
        execute: (args, exec) =>
          options.execute((args ?? {}) as Record<string, unknown>, exec),
        presentCall: options.presentCall
          ? (args) => options.presentCall?.((args ?? {}) as Record<string, unknown>)
          : undefined
      }
    }
  }
}

/**
 * Resolves the real `@deepseek-ai/dsh-tools` module inside a running DSH Host process,
 * checking standard ESM resolution as well as Host profile/CWD resolution roots (important when
 * this plugin is mounted via symlink / `file:` dependency). Falls back only when running outside DSH.
 */
export async function resolveDshToolsModule(): Promise<{
  module: DshToolsModuleLike
  source: 'dsh-tools' | 'fallback'
}> {
  const isDshToolsModule = (candidate: unknown): candidate is DshToolsModuleLike =>
    Boolean(
      candidate &&
        typeof candidate === 'object' &&
        typeof (candidate as Record<string, unknown>).defineTool === 'function' &&
        typeof (candidate as Record<string, unknown>).ToolArgsError === 'function'
    )

  // 1. Standard ESM resolution from package location
  try {
    const mod = (await import('@deepseek-ai/dsh-tools' as string)) as unknown
    if (isDshToolsModule(mod)) {
      return { module: mod, source: 'dsh-tools' }
    }
  } catch {
    // Try Host resolution roots below
  }

  // 2. Resolve from running DSH Host roots (cwd, entry script dir, DSH_PROFILE_DIR)
  const candidateAnchors = [
    path.join(process.cwd(), 'package.json'),
    ...(process.argv[1] ? [path.resolve(process.argv[1])] : []),
    ...(process.env.DSH_PROFILE_DIR
      ? [path.join(process.env.DSH_PROFILE_DIR, 'package.json')]
      : []),
    ...(process.env.DSH_REPO_ROOT
      ? [path.join(process.env.DSH_REPO_ROOT, 'package.json')]
      : [])
  ]

  for (const anchor of candidateAnchors) {
    try {
      const req = createRequire(anchor)
      const resolvedPath = req.resolve('@deepseek-ai/dsh-tools')
      const mod = (await import(pathToFileURL(resolvedPath).href)) as unknown
      if (isDshToolsModule(mod)) {
        return { module: mod, source: 'dsh-tools' }
      }
    } catch {
      // Continue trying next anchor
    }
  }

  return {
    module: createFallbackDshToolsModule(),
    source: 'fallback'
  }
}

/* ======================== Compact LLM Output Projection ======================== */

const PROTECTED_ID_KEYS = new Set([
  'uid',
  'rawUid',
  'candidateRef',
  'resumeNumber',
  'resumeLanguage',
  'resumeK',
  'resumeT',
  'encryptUserId',
  'encryptExpectId',
  'securityId',
  'encryptJobId',
  'encryptGeekId',
  'lid',
  'geekId',
  't',
  'k',
  'id',
  'platform',
  'jobId',
  'jobNumber',
  'ejobId',
  'jobKey',
  'positionId',
  'userId',
  'accountId',
  'companyId',
  'orgId',
  'resumeId',
  'resIdEncode',
  'encodeResId',
  'requestId',
  'continuation',
  'nextCursor',
  'resumeFrom'
])

const LONG_TEXT_ALLOWED_KEYS = new Set([
  'prompt',
  'jobPrompt',
  'reviewJobPrompt',
  'errorMessage',
  'chineseReason',
  'remediation',
  'notice',
  'message'
])

const NOISE_KEYS_LOWER = new Set([
  'burieddata',
  'buried',
  'buriedpoint',
  'buriedpoints',
  'knowledgegraph',
  'kgdata',
  'knowledgegraphinfo',
  'extendtrackdata',
  'trackdata',
  'trackinfo',
  'tracking',
  'trackingdata',
  'tracedata',
  'bidata',
  'loginfo',
  'logdata',
  'monitordata',
  'exposeinfo',
  'clickinfo',
  'spm',
  'abtest',
  'abinfo',
  'abresult',
  'algoinfo',
  'algorithminfo',
  'recallinfo',
  'featuremap',
  'features',
  'cvdisplayextendinfo',
  'displayextendinfo',
  'displaytags',
  'resumeanalyses',
  'resumeanalysis',
  'aianalysisdetail',
  'highlighthtml',
  'rawhtml',
  'html',
  'htmlcontent',
  'jobdescriptionhtml',
  'descriptionhtml',
  'avatar',
  'avatarurl',
  'headimg',
  'headimage',
  'headimgurl',
  'portrait',
  'portraiturl',
  'photo',
  'photourl',
  'iconurl',
  'logourl',
  'tinyavatar',
  'largeavatar',
  'imgurl',
  'picurl',
  'rawresponse',
  'httpresponse',
  'rawheaders',
  'headers',
  'cookies',
  'cookie',
  'cookieheader'
])

const NOISE_KEY_PATTERN =
  /buried|knowledgegraph|extendtrack|cvdisplayextend|resumeanalys|displaytag|avatar|headimg|portrait|rawhtml|htmlcontent|trackdata|trackinfo/i

const MEDIA_URL_KEY_PATTERN = /(?:avatar|photo|portrait|image|img|icon|logo|pic|head)/i

const DATA_URI_PATTERN = /^data:(?:image|application\/octet-stream|font|audio|video)\//i

const COMPACT_DEGREE_CODE_MAP: Readonly<Record<string, string>> = {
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

function asObj(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function isNoiseKey(key: string): boolean {
  if (PROTECTED_ID_KEYS.has(key)) return false
  const lower = key.toLowerCase()
  return NOISE_KEYS_LOWER.has(lower) || NOISE_KEY_PATTERN.test(lower)
}

function stripHtmlTags(text: string): string {
  if (!/<[a-z/!][^>]*>/i.test(text)) return text
  return text
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<\/(?:p|div|li|h[1-6]|tr)>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function trimConciseText(text: string, maxChars: number): string {
  const cleaned = normalizeWhitespace(stripHtmlTags(text))
  if (cleaned.length <= maxChars) return cleaned
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`
}

function readScalar(value: unknown): string | number | boolean | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'boolean') return value
  return null
}

function readNonEmptyStringValue(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function pickFirstScalar(
  sources: ReadonlyArray<Record<string, unknown> | null | undefined>,
  keys: readonly string[]
): string | number | null {
  for (const src of sources) {
    if (!src) continue
    for (const key of keys) {
      const val = src[key]
      if (typeof val === 'string' && val.trim().length > 0) return val.trim()
      if (typeof val === 'number' && Number.isFinite(val)) return val
    }
  }
  return null
}

function pickFirstString(
  sources: ReadonlyArray<Record<string, unknown> | null | undefined>,
  keys: readonly string[]
): string | null {
  for (const src of sources) {
    if (!src) continue
    for (const key of keys) {
      const val = src[key]
      if (typeof val === 'string' && val.trim().length > 0) return val.trim()
      if (typeof val === 'number' && Number.isFinite(val)) return String(val)
      const obj = asObj(val)
      if (obj) {
        const nested =
          readNonEmptyStringValue(obj.name) ??
          readNonEmptyStringValue(obj.label) ??
          readNonEmptyStringValue(obj.title) ??
          readNonEmptyStringValue(obj.text) ??
          readNonEmptyStringValue(obj.value) ??
          readNonEmptyStringValue(obj.desc)
        if (nested) return nested
      }
    }
  }
  return null
}

function formatCompactEpochPoint(raw: unknown, isEnd: boolean): string | null {
  if (raw === null || raw === undefined) return null
  if (raw === 0 || raw === '0' || raw === -1 || raw === '-1') return isEnd ? '至今' : null
  const str = readNonEmptyStringValue(raw)
  if (!str) return null
  if (/^\d{12,14}$/.test(str)) {
    const ms = Number(str)
    if (Number.isFinite(ms) && ms > 0) {
      const cst = new Date(ms + 8 * 3600 * 1000)
      return `${cst.getUTCFullYear()}.${String(cst.getUTCMonth() + 1).padStart(2, '0')}`
    }
  }
  if (/^\d{9,10}$/.test(str)) {
    const sec = Number(str)
    if (Number.isFinite(sec) && sec > 0) {
      const cst = new Date(sec * 1000 + 8 * 3600 * 1000)
      return `${cst.getUTCFullYear()}.${String(cst.getUTCMonth() + 1).padStart(2, '0')}`
    }
  }
  return str
}

function normalizeCompactGender(raw: unknown): string | null {
  if (raw === 1 || raw === '1') return '男'
  if (raw === 2 || raw === '2') return '女'
  const str = readNonEmptyStringValue(raw)
  if (!str) return null
  if (str.toLowerCase() === 'male' || str.toLowerCase() === 'm') return '男'
  if (str.toLowerCase() === 'female' || str.toLowerCase() === 'f') return '女'
  return str
}

function normalizeCompactEducation(raw: unknown): string | null {
  const str = readNonEmptyStringValue(raw)
  if (!str) return null
  return COMPACT_DEGREE_CODE_MAP[str] ?? str
}

function normalizeCompactExperience(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw <= 0 ? '应届/暂无经验' : `${raw}年`
  }
  const str = readNonEmptyStringValue(raw)
  if (!str) return null
  if (/^\d+$/.test(str)) {
    const n = Number(str)
    return n <= 0 ? '应届/暂无经验' : `${n}年`
  }
  return trimConciseText(str, 32)
}

export interface CompactFallbackOptions {
  maxDepth?: number
  maxStringChars?: number
  maxArrayItems?: number
  maxObjectKeys?: number
}

/**
 * Recursive noise-key stripper + bounded string/array/object compactor.
 * Always preserves protected downstream ID keys untruncated and strips platform telemetry trees,
 * raw HTML blobs, base64 data URIs, and avatar/image URLs.
 */
export function stripRecruitingNoiseAndCompact(
  value: unknown,
  options: CompactFallbackOptions = {},
  depth = 0,
  keyHint?: string
): DshJsonValue {
  const maxDepth = options.maxDepth ?? 5
  const maxStringChars = options.maxStringChars ?? 240
  const maxArrayItems = options.maxArrayItems ?? 20
  const maxObjectKeys = options.maxObjectKeys ?? 32

  if (value === null || value === undefined) return null
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null

  if (typeof value === 'string') {
    if (DATA_URI_PATTERN.test(value)) return null
    if (
      keyHint &&
      MEDIA_URL_KEY_PATTERN.test(keyHint) &&
      /^https?:\/\//i.test(value)
    ) {
      return null
    }
    if (keyHint && PROTECTED_ID_KEYS.has(keyHint)) {
      return value
    }
    const effectiveLimit =
      keyHint && LONG_TEXT_ALLOWED_KEYS.has(keyHint)
        ? Math.max(maxStringChars, 2000)
        : maxStringChars
    return trimConciseText(value, effectiveLimit)
  }

  if (Array.isArray(value)) {
    if (depth >= maxDepth) {
      return value.length === 0 ? [] : `[array(${value.length})]`
    }
    const out: DshJsonValue[] = []
    const sliceLen = Math.min(value.length, maxArrayItems)
    for (let i = 0; i < sliceLen; i += 1) {
      const compacted = stripRecruitingNoiseAndCompact(value[i], options, depth + 1)
      if (compacted !== null && compacted !== '') {
        out.push(compacted)
      }
    }
    if (value.length > maxArrayItems) {
      out.push(`…(+${value.length - maxArrayItems} more)`)
    }
    return out
  }

  const obj = asObj(value)
  if (!obj) return null

  if (depth >= maxDepth) {
    // Even at maxDepth, salvage any protected ID keys so downstream identifiers are never lost
    const salvaged: Record<string, DshJsonValue> = {}
    for (const [k, v] of Object.entries(obj)) {
      if (PROTECTED_ID_KEYS.has(k)) {
        const s = readScalar(v)
        if (s !== null) salvaged[k] = s
      }
    }
    if (Object.keys(salvaged).length > 0) return salvaged
    const count = Object.keys(obj).length
    return count === 0 ? {} : `[object(${count} keys)]`
  }

  const entries = Object.entries(obj).filter(([k]) => !isNoiseKey(k))
  // Prioritize protected IDs and short scalar fields before nested objects when key budget applies
  entries.sort(([ka, va], [kb, vb]) => {
    const pa = PROTECTED_ID_KEYS.has(ka) ? 0 : typeof va === 'object' && va !== null ? 2 : 1
    const pb = PROTECTED_ID_KEYS.has(kb) ? 0 : typeof vb === 'object' && vb !== null ? 2 : 1
    return pa - pb
  })

  const out: Record<string, DshJsonValue> = {}
  let kept = 0
  for (const [k, v] of entries) {
    if (kept >= maxObjectKeys && !PROTECTED_ID_KEYS.has(k)) break
    if (v === undefined || v === null || v === '') continue
    const compacted = stripRecruitingNoiseAndCompact(v, options, depth + 1, k)
    if (compacted === null || compacted === '') continue
    if (
      typeof compacted === 'object' &&
      !Array.isArray(compacted) &&
      Object.keys(compacted).length === 0
    ) {
      continue
    }
    out[k] = compacted
    kept += 1
  }
  return out
}

const DIAGNOSTIC_AND_META_KEYS = [
  'platform',
  'error',
  'errorCode',
  'errorMessage',
  'risk',
  'warnings',
  'issues',
  'status',
  'message',
  'binding',
  'identity',
  'account',
  'workspace',
  'org',
  'company',
  'recruiter',
  'jobId',
  'jobNumber',
  'encryptJobId',
  'jobTitle',
  'jobName',
  'jobKey',
  'syncedOnlineJobsCount',
  'network',
  'mode',
  'query',
  'querySummary',
  'requestId',
  'traceId'
] as const

const PAGINATION_KEYS = [
  'page',
  'pageNo',
  'pageNum',
  'curPage',
  'pageIndex',
  'pageSize',
  'limit',
  'offset',
  'count',
  'total',
  'totalCount',
  'totalPage',
  'totalPages',
  'pages',
  'hasMore',
  'hasNext',
  'exhausted',
  'continuation',
  'nextCursor',
  'cursor',
  'resumeFrom',
  'resumed',
  'resumedFrom'
] as const

function copyPreservedEnvelopeFields(
  target: Record<string, DshJsonValue>,
  sources: ReadonlyArray<Record<string, unknown> | null | undefined>,
  keys: readonly string[]
): void {
  for (const key of keys) {
    if (target[key] !== undefined) continue
    for (const src of sources) {
      if (!src || src[key] === undefined || src[key] === null) continue
      const compacted = stripRecruitingNoiseAndCompact(
        src[key],
        { maxDepth: 4, maxStringChars: 240, maxArrayItems: 15, maxObjectKeys: 24 },
        0,
        key
      )
      if (compacted !== null && compacted !== '') {
        target[key] = compacted
        break
      }
    }
  }
}

function buildCompactOuterEnvelope(
  obj: Record<string, unknown>,
  projectedData: DshJsonValue
): Record<string, DshJsonValue> {
  const out: Record<string, DshJsonValue> = {
    ok: Boolean(obj.ok),
    exitCode: typeof obj.exitCode === 'number' ? Math.trunc(obj.exitCode) : 0,
    category: typeof obj.category === 'string' ? obj.category : 'success'
  }
  if (obj.errorCode !== undefined && obj.errorCode !== null) {
    out.errorCode = String(obj.errorCode)
  }
  if (obj.errorMessage !== undefined && obj.errorMessage !== null) {
    out.errorMessage = String(obj.errorMessage)
  }
  if (obj.error !== undefined && obj.error !== null) {
    out.error = stripRecruitingNoiseAndCompact(obj.error, { maxDepth: 4, maxStringChars: 500 })
  }
  if (obj.risk !== undefined && obj.risk !== null) {
    out.risk = stripRecruitingNoiseAndCompact(obj.risk, { maxDepth: 4, maxStringChars: 500 })
  }
  if (obj.signal !== undefined && obj.signal !== null) {
    const sigObj = asObj(obj.signal)
    if (sigObj) {
      const isTrivialSuccessSignal =
        out.ok === true &&
        sigObj.isRiskBlocked === false &&
        sigObj.isAuthLost === false &&
        (sigObj.kind === 'none' || sigObj.category === 'success')
      if (!isTrivialSuccessSignal) {
        out.signal = stripRecruitingNoiseAndCompact(sigObj, { maxDepth: 3, maxStringChars: 300 })
      }
    }
  }
  if (typeof obj.durationMs === 'number' && Number.isFinite(obj.durationMs)) {
    out.durationMs = Math.max(0, Math.round(obj.durationMs))
  }
  out.data = projectedData
  return out
}

function findNestedArray(
  dataObj: Record<string, unknown>,
  arrayKeys: readonly string[]
): unknown[] | null {
  const nestedData = asObj(dataObj.data)
  const nestedResponse = asObj(dataObj.response)
  const nestedRespData = asObj(nestedResponse?.data)
  const nestedDataResponse = asObj(nestedData?.response)
  const nestedDataRespData = asObj(nestedDataResponse?.data)

  const containers = [
    dataObj,
    nestedData,
    nestedResponse,
    nestedRespData,
    nestedDataResponse,
    nestedDataRespData
  ]

  // Pass 1: prefer first non-empty array match
  let firstEmpty: unknown[] | null = null
  for (const container of containers) {
    if (!container) continue
    for (const key of arrayKeys) {
      const candidate = container[key]
      if (Array.isArray(candidate)) {
        if (candidate.length > 0) return candidate
        if (!firstEmpty) firstEmpty = candidate
      }
    }
    if (Array.isArray(container.data)) {
      const arr = container.data as unknown[]
      if (arr.length > 0) return arr
      if (!firstEmpty) firstEmpty = arr
    }
  }
  return firstEmpty
}

function pickJobCity(
  sources: ReadonlyArray<Record<string, unknown> | null | undefined>,
  platform?: string | null,
  runtimeCityMap?: ReadonlyMap<string, string> | null
): string | null {
  const direct = pickFirstString(
    sources,
    platform === 'zhilian'
      ? [
          'cityName',
          'jobCityName',
          'workCityName',
          'cityLabel',
          'locationName',
          'dqName',
          'city',
          'workCity',
          'jobCityId',
          'cityId',
          'workArea',
          'workarea',
          'location'
        ]
      : [
          'city',
          'cityName',
          'workCity',
          'workCityName',
          'cityLabel',
          'locationName',
          'dqName',
          'workArea',
          'workarea',
          'location'
        ]
  )
  if (direct) {
    const resolved =
      platform === 'zhilian' ? resolveZhilianCityCode(direct, runtimeCityMap) ?? direct : direct
    return trimConciseText(resolved, 40)
  }

  for (const src of sources) {
    if (!src) continue
    for (const arrKey of ['cityList', 'workLocations', 'workCityList', 'locations']) {
      const arr = src[arrKey]
      if (!Array.isArray(arr) || arr.length === 0) continue
      const names: string[] = []
      for (const entry of arr) {
        const rawName =
          readNonEmptyStringValue(entry) ??
          pickFirstString([asObj(entry)], ['cityName', 'name', 'label', 'city', 'cityId', 'displayName'])
        const name =
          rawName && platform === 'zhilian'
            ? resolveZhilianCityCode(rawName, runtimeCityMap) ?? rawName
            : rawName
        if (name && !names.includes(name)) names.push(name)
        if (names.length >= 3) break
      }
      if (names.length > 0) return trimConciseText(names.join('/'), 48)
    }
  }
  return null
}

function pickJobSalary(sources: ReadonlyArray<Record<string, unknown> | null | undefined>): string | null {
  const direct = pickFirstString(sources, [
    'salary',
    'salaryDesc',
    'salaryRange',
    'salaryLabel',
    'salaryShow',
    'salary60',
    'providesalary',
    'salaryText'
  ])
  if (direct) return trimConciseText(direct, 40)

  for (const src of sources) {
    if (!src) continue
    const min = readNonEmptyStringValue(src.minSalary ?? src.salaryMin ?? src.lowSalary)
    const max = readNonEmptyStringValue(src.maxSalary ?? src.salaryMax ?? src.highSalary)
    const months = readNonEmptyStringValue(src.salaryMonth ?? src.months)
    if (min && max) {
      return months ? `${min}-${max}·${months}薪` : `${min}-${max}`
    }
    if (min || max) return min ?? max
  }
  return null
}

function projectSingleJobItem(
  rawItem: unknown,
  fallbackPlatform: string | null,
  promptLookupById: ReadonlyMap<string, string>,
  promptLookupByTitleOnly: ReadonlyMap<string, string>,
  promptLookupByTitleAny: ReadonlyMap<string, string> = promptLookupByTitleOnly
): DshJsonValue {
  const item = asObj(rawItem)
  if (!item) return stripRecruitingNoiseAndCompact(rawItem, { maxDepth: 2, maxStringChars: 120 })

  const sources = [
    item,
    asObj(item.job),
    asObj(item.position),
    asObj(item.jobInfo),
    asObj(item.raw)
  ]

  const platform = pickFirstString(sources, ['platform']) ?? fallbackPlatform
  const jobNumber = pickFirstString(sources, ['jobNumber', 'positionNumber', 'number'])
  const encryptJobId = pickFirstString(sources, ['encryptJobId', 'encryptPositionId', 'eJobId'])
  const ejobId = pickFirstString(sources, ['ejobId'])
  const rawJobId = pickFirstString(sources, ['jobId', 'job_id', 'positionId', 'jobid'])
  const rawId = pickFirstString(sources, ['id'])
  const jobId = rawJobId ?? ejobId ?? jobNumber ?? encryptJobId ?? rawId

  const title = pickFirstString(sources, [
    'title',
    'jobTitle',
    'jobName',
    'positionName',
    'name',
    'cjobname'
  ])

  let status = pickFirstString(sources, [
    'statusLabel',
    'stateLabel',
    'statusDesc',
    'jobStatusDesc',
    'publishStatusDesc',
    'statusName',
    'stateName',
    'jobStatus',
    'status',
    'state',
    'publishState',
    'jobState'
  ])
  if (!status) {
    for (const src of sources) {
      if (typeof src?.online === 'boolean') {
        status = src.online ? 'online' : 'offline'
        break
      }
    }
  }

  const zhilianJobCityMap = platform === 'zhilian' ? extractZhilianRuntimeCityMap(item) : null
  const city = pickJobCity(sources, platform, zhilianJobCityMap)
  const salary = pickJobSalary(sources)
  const department = pickFirstString(sources, [
    'department',
    'departmentName',
    'deptName',
    'dept',
    'orgDepartment',
    'teamName',
    'orgName'
  ])
  const recruiter =
    pickFirstString(sources, [
      'recruiter',
      'recruiterName',
      'hrName',
      'staffName',
      'bossName',
      'ownerName',
      'publisherName',
      'creatorName',
      'contactName'
    ]) ??
    pickFirstString(
      [
        asObj(item.recruiter),
        asObj(item.staff),
        asObj(item.owner),
        asObj(item.publisher),
        asObj(asObj(item.raw)?.staff)
      ],
      ['name', 'staffName', 'userName', 'nickName']
    )

  const liveMeta = extractLiveJobMetadata(platform, item, title)

  const directPrompt = pickFirstString(sources, ['reviewJobPrompt', 'jobPrompt'])
  const hasAnyJobId = Boolean(jobId || jobNumber || encryptJobId)
  const normalizedTitleKey = title ? title.trim().toLowerCase() : null
  const lookupPrompt =
    (jobId ? promptLookupById.get(jobId) : undefined) ??
    (jobNumber ? promptLookupById.get(jobNumber) : undefined) ??
    (encryptJobId ? promptLookupById.get(encryptJobId) : undefined) ??
    (normalizedTitleKey ? promptLookupByTitleOnly.get(normalizedTitleKey) : undefined) ??
    (!hasAnyJobId && normalizedTitleKey ? promptLookupByTitleAny.get(normalizedTitleKey) : undefined) ??
    null
  const jobPrompt = directPrompt ?? lookupPrompt
  const promptConfigured = Boolean(jobPrompt && jobPrompt.trim().length > 0)

  const out: Record<string, DshJsonValue> = {}
  if (platform) out.platform = platform
  if (jobId) out.jobId = jobId
  if (jobNumber) out.jobNumber = jobNumber
  if (encryptJobId) out.encryptJobId = encryptJobId
  if (ejobId && ejobId !== jobId) out.ejobId = ejobId
  if (rawId && rawId !== jobId && rawId !== jobNumber && rawId !== encryptJobId) out.id = rawId
  if (title) out.title = trimConciseText(title, 100)
  out.recruitmentType = liveMeta.recruitmentType
  out.jobTypeCode = liveMeta.jobTypeCode
  out.roleKey = liveMeta.roleKey
  if (status) out.status = trimConciseText(status, 32)
  if (city) out.city = city
  if (salary) out.salary = salary
  if (department) out.department = trimConciseText(department, 60)
  if (recruiter) out.recruiter = trimConciseText(recruiter, 40)
  out.promptConfigured = promptConfigured
  if (promptConfigured && jobPrompt) {
    out.jobPrompt = jobPrompt
    const ver = item.reviewJobPromptVersion
    if (typeof ver === 'number' && Number.isFinite(ver)) {
      out.jobPromptVersion = Math.trunc(ver)
    }
    const calStatus = readNonEmptyStringValue(item.reviewJobPromptCalibrationStatus)
    if (calStatus) {
      out.jobPromptCalibrationStatus = calStatus
    }
    if (Array.isArray(item.reviewJobPromptKeywords) && item.reviewJobPromptKeywords.length > 0) {
      out.jobPromptKeywords = item.reviewJobPromptKeywords.map((k) => String(k))
    }
    const rawPlatKws = asObj(item.reviewJobPromptPlatformKeywords)
    if (rawPlatKws) {
      const platForFilter =
        platform === 'liepin' || platform === 'boss' || platform === 'zhilian' || platform === '51job'
          ? platform
          : undefined
      const projectedKws = projectPlatformKeywordsForOutput(
        rawPlatKws as PlatformKeywordsMap,
        platForFilter
      )
      if (projectedKws !== undefined) {
        out.platformKeywords = projectedKws
      }
    }
  }
  return out
}

const JOB_ARRAY_KEYS = [
  'jobs',
  'items',
  'activeJobs',
  'onlineJobs',
  'list',
  'records',
  'positions',
  'dataList'
] as const

/**
 * Projects `recruit_channel_jobs` / `recruit_liepin_jobs` CLI result into a compact,
 * LLM-friendly structure preserving all IDs, prompts, pagination, and diagnostics.
 */
export function projectRecruitingJobsOutput(
  value: DshJsonValue,
  args: Record<string, unknown> = {}
): DshJsonValue {
  const obj = asObj(value)
  if (!obj) return value
  if (obj.ok === false) {
    const rawDataStr = JSON.stringify(obj.data ?? null)
    if (rawDataStr.length <= 6000) return value
    return buildCompactOuterEnvelope(
      obj,
      stripRecruitingNoiseAndCompact(obj.data, { maxDepth: 4, maxStringChars: 300 })
    )
  }

  const rawData = obj.data
  const fallbackPlatform =
    typeof args.platform === 'string' && args.platform.trim() ? args.platform.trim() : null

  if (Array.isArray(rawData)) {
    const emptyMap = new Map<string, string>()
    const jobs = rawData.map((entry) =>
      projectSingleJobItem(entry, fallbackPlatform, emptyMap, emptyMap)
    )
    return buildCompactOuterEnvelope(obj, {
      ...(fallbackPlatform ? { platform: fallbackPlatform } : {}),
      count: jobs.length,
      jobs
    })
  }

  const dataObj = asObj(rawData)
  if (!dataObj) return value

  const nestedData = asObj(dataObj.data)
  const nestedResponse = asObj(dataObj.response)
  const nestedRespData = asObj(nestedResponse?.data)
  const metaSources = [
    dataObj,
    nestedData,
    nestedResponse,
    nestedRespData,
    asObj(dataObj.pagination),
    asObj(dataObj.pageInfo)
  ]

  const configuredRaw = Array.isArray(dataObj.configuredJobPrompts)
    ? dataObj.configuredJobPrompts
    : []
  const promptById = new Map<string, string>()
  const promptByTitleOnly = new Map<string, string>()
  const promptByTitleAny = new Map<string, string>()
  const configuredJobPrompts: DshJsonValue[] = []

  for (const entry of configuredRaw) {
    const rec = asObj(entry)
    if (!rec) continue
    const prompt = readNonEmptyStringValue(rec.prompt)
    if (!prompt) continue
    const jId = readNonEmptyStringValue(rec.jobId)
    const jTitle = readNonEmptyStringValue(rec.jobTitle)
    if (jId) promptById.set(jId, prompt)
    if (jTitle) {
      const titleKey = jTitle.trim().toLowerCase()
      if (!jId) promptByTitleOnly.set(titleKey, prompt)
      if (!promptByTitleAny.has(titleKey)) promptByTitleAny.set(titleKey, prompt)
    }
    const recVersion =
      typeof rec.version === 'number' && Number.isFinite(rec.version)
        ? Math.trunc(rec.version)
        : undefined
    const recStatus = readNonEmptyStringValue(rec.calibrationStatus)
    const rawRecPlatformKeywords = asObj(rec.platformKeywords) as PlatformKeywordsMap | null
    const targetPlatForJobs =
      fallbackPlatform === 'liepin' ||
      fallbackPlatform === 'boss' ||
      fallbackPlatform === 'zhilian' ||
      fallbackPlatform === '51job'
        ? fallbackPlatform
        : undefined
    const recProjectedKeywords = rawRecPlatformKeywords
      ? projectPlatformKeywordsForOutput(rawRecPlatformKeywords, targetPlatForJobs)
      : undefined
    configuredJobPrompts.push({
      ...(readNonEmptyStringValue(rec.jobKey) ? { jobKey: readNonEmptyStringValue(rec.jobKey)! } : {}),
      ...(readNonEmptyStringValue(rec.platform)
        ? { platform: readNonEmptyStringValue(rec.platform)! }
        : {}),
      jobId: jId,
      ...(jTitle ? { jobTitle: jTitle } : {}),
      prompt,
      ...(recVersion !== undefined ? { version: recVersion } : {}),
      ...(recStatus ? { calibrationStatus: recStatus } : {}),
      ...(recProjectedKeywords !== undefined ? { platformKeywords: recProjectedKeywords } : {}),
      ...(readNonEmptyStringValue(rec.updatedAt)
        ? { updatedAt: readNonEmptyStringValue(rec.updatedAt)! }
        : {})
    })
  }

  const foundJobs = findNestedArray(dataObj, JOB_ARRAY_KEYS)
  const projectedData: Record<string, DshJsonValue> = {}
  copyPreservedEnvelopeFields(projectedData, metaSources, DIAGNOSTIC_AND_META_KEYS)
  copyPreservedEnvelopeFields(projectedData, metaSources, PAGINATION_KEYS)
  if (!projectedData.platform && fallbackPlatform) {
    projectedData.platform = fallbackPlatform
  }

  if (foundJobs !== null) {
    const effectivePlatform =
      typeof projectedData.platform === 'string' ? projectedData.platform : fallbackPlatform
    const jobs = foundJobs.map((entry) =>
      projectSingleJobItem(
        entry,
        effectivePlatform,
        promptById,
        promptByTitleOnly,
        promptByTitleAny
      )
    )
    projectedData.count = jobs.length
    projectedData.jobs = jobs
    if (Array.isArray(dataObj.configuredJobPrompts)) {
      projectedData.configuredJobPrompts = configuredJobPrompts
    }
    return buildCompactOuterEnvelope(obj, projectedData)
  }

  // Unknown/future payload shape: recursive noise stripper + bounded compaction fallback
  const fallbackData = stripRecruitingNoiseAndCompact(dataObj, {
    maxDepth: 5,
    maxStringChars: 240,
    maxArrayItems: 25,
    maxObjectKeys: 32
  })
  return buildCompactOuterEnvelope(obj, fallbackData)
}

const QUOTA_CONTAINER_KEYS = [
  'channels',
  'quota',
  'quotas',
  'balance',
  'balances',
  'limits',
  'credits',
  'points',
  'rights',
  'rightsList',
  'benefits',
  'entitlements',
  'packages',
  'items',
  'counters'
] as const

const QUOTA_SKIP_WRAPPER_KEYS = new Set([
  'response',
  'raw',
  'rawResponse',
  'httpResponse',
  'data',
  'headers',
  'cookies'
])

function projectQuotaItemEntry(entry: unknown): DshJsonValue {
  const obj = asObj(entry)
  if (!obj) return stripRecruitingNoiseAndCompact(entry, { maxDepth: 2, maxStringChars: 120 })
  const out: Record<string, DshJsonValue> = {}
  const name = pickFirstString([obj], [
    'name',
    'rightName',
    'title',
    'label',
    'quotaName',
    'benefitName',
    'typeName',
    'type',
    'code'
  ])
  if (name) out.name = trimConciseText(name, 60)
  for (const [k, v] of Object.entries(obj)) {
    if (isNoiseKey(k) || QUOTA_SKIP_WRAPPER_KEYS.has(k)) continue
    if (
      k === 'name' ||
      k === 'rightName' ||
      k === 'title' ||
      k === 'label' ||
      k === 'quotaName' ||
      k === 'benefitName'
    ) {
      continue
    }
    if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v
    } else if (typeof v === 'boolean') {
      out[k] = v
    } else if (typeof v === 'string' && v.trim().length > 0) {
      if (
        PROTECTED_ID_KEYS.has(k) ||
        /(?:channel|code|type|unit|status|expire|valid|remain|left|used|total|limit|balance|count|credit|quota|summary)/i.test(
          k
        )
      ) {
        out[k] = PROTECTED_ID_KEYS.has(k) ? v.trim() : trimConciseText(v, 80)
      }
    }
  }
  return Object.keys(out).length > 0
    ? out
    : stripRecruitingNoiseAndCompact(obj, { maxDepth: 2, maxStringChars: 120, maxObjectKeys: 12 })
}

/**
 * Projects `recruit_channel_quota` / `recruit_liepin_quota` CLI result into a compact summary
 * of account identity + quota counters/balances/limits (stripping raw wrapper blobs).
 */
export function projectRecruitingQuotaOutput(
  value: DshJsonValue,
  args: Record<string, unknown> = {}
): DshJsonValue {
  const obj = asObj(value)
  if (!obj) return value
  if (obj.ok === false) {
    const rawDataStr = JSON.stringify(obj.data ?? null)
    if (rawDataStr.length <= 6000) return value
    return buildCompactOuterEnvelope(
      obj,
      stripRecruitingNoiseAndCompact(obj.data, { maxDepth: 4, maxStringChars: 300 })
    )
  }

  const dataObj = asObj(obj.data)
  if (!dataObj) return value

  const fallbackPlatform =
    typeof args.platform === 'string' && args.platform.trim() ? args.platform.trim() : null
  const nestedData = asObj(dataObj.data)
  const nestedResponse = asObj(dataObj.response)
  const nestedRespData = asObj(nestedResponse?.data)
  const sources = [dataObj, nestedData, nestedRespData, nestedResponse]

  const projected: Record<string, DshJsonValue> = {}
  copyPreservedEnvelopeFields(projected, sources, [
    ...DIAGNOSTIC_AND_META_KEYS,
    'candidateRef',
    'summary',
    'updatedAt'
  ])
  if (!projected.platform && fallbackPlatform) {
    projected.platform = fallbackPlatform
  }

  let extractedQuotaFields = 0

  // 1. Copy top-level non-noise scalars from `data`, `data.data`, and `data.response.data`
  for (const src of [dataObj, nestedData, nestedRespData]) {
    if (!src) continue
    for (const [k, v] of Object.entries(src)) {
      if (projected[k] !== undefined) continue
      if (isNoiseKey(k) || QUOTA_SKIP_WRAPPER_KEYS.has(k)) continue
      if (typeof v === 'number' && Number.isFinite(v)) {
        projected[k] = v
        extractedQuotaFields += 1
      } else if (typeof v === 'boolean') {
        projected[k] = v
        extractedQuotaFields += 1
      } else if (typeof v === 'string' && v.trim().length > 0 && !DATA_URI_PATTERN.test(v)) {
        projected[k] = PROTECTED_ID_KEYS.has(k) ? v.trim() : trimConciseText(v, 180)
        extractedQuotaFields += 1
      }
    }
  }

  // 2. Copy structured quota containers (objects & lists of quota items)
  const QUOTA_OBJECT_KEY_PATTERN =
    /(?:quota|balance|limit|credit|point|right|benefit|entitlement|equity|package|counter|remain|usage)/i
  const containerKeysToInspect = new Set<string>(QUOTA_CONTAINER_KEYS)
  for (const src of [dataObj, nestedData, nestedRespData]) {
    if (!src) continue
    for (const k of Object.keys(src)) {
      if (
        !isNoiseKey(k) &&
        !QUOTA_SKIP_WRAPPER_KEYS.has(k) &&
        QUOTA_OBJECT_KEY_PATTERN.test(k) &&
        typeof src[k] === 'object' &&
        src[k] !== null
      ) {
        containerKeysToInspect.add(k)
      }
    }
  }

  for (const containerKey of containerKeysToInspect) {
    if (projected[containerKey] !== undefined) continue
    for (const src of [dataObj, nestedData, nestedRespData]) {
      if (!src || src[containerKey] === undefined || src[containerKey] === null) continue
      const rawContainer = src[containerKey]
      if (Array.isArray(rawContainer)) {
        const items = rawContainer.slice(0, 30).map((entry) => projectQuotaItemEntry(entry))
        if (rawContainer.length > 30) {
          items.push(`…(+${rawContainer.length - 30} more)`)
        }
        projected[containerKey] = items
        extractedQuotaFields += 1
        break
      }
      const containerObj = asObj(rawContainer)
      if (containerObj) {
        const compacted = stripRecruitingNoiseAndCompact(containerObj, {
          maxDepth: 3,
          maxStringChars: 160,
          maxArrayItems: 25,
          maxObjectKeys: 30
        })
        if (
          compacted &&
          typeof compacted === 'object' &&
          !Array.isArray(compacted) &&
          Object.keys(compacted).length > 0
        ) {
          projected[containerKey] = compacted
          extractedQuotaFields += 1
          break
        }
      }
    }
  }

  if (dataObj.bossSearchChatSummary !== undefined && dataObj.bossSearchChatSummary !== null) {
    projected.bossSearchChatSummary = toLosslessJson(dataObj.bossSearchChatSummary)
    extractedQuotaFields += 1
  }

  if (extractedQuotaFields === 0) {
    return buildCompactOuterEnvelope(
      obj,
      stripRecruitingNoiseAndCompact(dataObj, {
        maxDepth: 4,
        maxStringChars: 200,
        maxArrayItems: 20,
        maxObjectKeys: 28
      })
    )
  }

  return buildCompactOuterEnvelope(obj, projected)
}

const CANDIDATE_ARRAY_KEYS = [
  'items',
  'candidates',
  'cards',
  'list',
  'records',
  'resumes',
  'geekList',
  'dataList',
  'resultList'
] as const

function extractCandidateEduInfo(
  sources: ReadonlyArray<Record<string, unknown> | null | undefined>
): { education: string | null; school: string | null; major: string | null } {
  let education = normalizeCompactEducation(
    pickFirstString(sources, [
      'educationLabel',
      'eduLevelName',
      'degreeName',
      'geekDegree',
      'highestEducation',
      'education',
      'eduLevel',
      'degree'
    ])
  )
  let school = pickFirstString(sources, [
    'school',
    'schoolName',
    'college',
    'university',
    'graduationSchool',
    'eduSchool'
  ])
  let major = pickFirstString(sources, ['major', 'majorName', 'specialty', 'eduMajor'])

  // Check nested single-object education (`geekEdu`, `edu`, `educationInfo`) or arrays (`educationExperiences`, `educations`, `eduList`)
  for (const src of sources) {
    if (!src) continue
    const singleEdu =
      asObj(src.geekEdu) ??
      asObj(src.edu) ??
      asObj(src.educationInfo) ??
      asObj(src.highestEdu) ??
      asObj(src.lastEdu)
    if (singleEdu) {
      if (!school) school = pickFirstString([singleEdu], ['schoolName', 'school', 'college', 'name'])
      if (!major) major = pickFirstString([singleEdu], ['major', 'majorName', 'specialty'])
      if (!education) {
        education = normalizeCompactEducation(
          pickFirstString([singleEdu], ['educationLabel', 'degreeName', 'degree', 'education', 'eduLevel'])
        )
      }
    }

    for (const arrKey of ['educationExperiences', 'educations', 'eduList', 'eduExpList', 'geekEduList']) {
      const arr = src[arrKey]
      if (!Array.isArray(arr) || arr.length === 0) continue
      const firstEdu = asObj(arr[0])
      if (!firstEdu) continue
      if (!school) school = pickFirstString([firstEdu], ['schoolName', 'school', 'college', 'name'])
      if (!major) major = pickFirstString([firstEdu], ['major', 'majorName', 'specialty'])
      if (!education) {
        education = normalizeCompactEducation(
          pickFirstString([firstEdu], ['educationLabel', 'degreeName', 'degree', 'education', 'eduLevel'])
        )
      }
      if (school && major && education) break
    }
    if (school && major && education) break
  }

  return {
    education: education ? trimConciseText(education, 24) : null,
    school: school ? trimConciseText(school, 48) : null,
    major: major ? trimConciseText(major, 48) : null
  }
}

function extractCandidateWorkInfo(
  sources: ReadonlyArray<Record<string, unknown> | null | undefined>
): { currentCompany: string | null; currentTitle: string | null; workHighlights: string[] } {
  let currentCompany = pickFirstString(sources, [
    'currentCompany',
    'company',
    'companyName',
    'compName',
    'lastCompany',
    'orgName',
    'simpleOrgName'
  ])
  let currentTitle = pickFirstString(sources, [
    'currentTitle',
    'lastJobTitle',
    'jobTitle',
    'positionName',
    'position',
    'title'
  ])

  const highlights: string[] = []
  const pushHighlight = (text: string) => {
    const clean = trimConciseText(text, 64)
    if (clean && !highlights.includes(clean) && highlights.length < 2) {
      highlights.push(clean)
    }
  }

  // Check explicit `workHighlights` field first
  for (const src of sources) {
    if (!src || !src.workHighlights) continue
    if (typeof src.workHighlights === 'string') {
      pushHighlight(src.workHighlights)
    } else if (Array.isArray(src.workHighlights)) {
      for (const entry of src.workHighlights) {
        if (typeof entry === 'string') pushHighlight(entry)
        else {
          const obj = asObj(entry)
          if (obj) {
            const txt = pickFirstString([obj], ['text', 'summary', 'title', 'company', 'orgName'])
            if (txt) pushHighlight(txt)
          }
        }
      }
    }
    if (highlights.length > 0) break
  }

  // Extract from work experience arrays (`workExperiences`, `geekWorkExp`, `works`, `workExpList`, `workList`)
  for (const src of sources) {
    if (!src) continue
    for (const arrKey of [
      'workExperiences',
      'geekWorkExp',
      'workExpList',
      'works',
      'workList',
      'careerExperiences'
    ]) {
      const arr = src[arrKey]
      if (!Array.isArray(arr) || arr.length === 0) continue
      for (let i = 0; i < Math.min(arr.length, 2); i += 1) {
        const w = asObj(arr[i])
        if (!w) continue
        const comp = pickFirstString([w], ['orgName', 'simpleOrgName', 'company', 'companyName', 'compName'])
        const role = pickFirstString([w], ['jobTitle', 'positionName', 'title', 'position', 'role'])
        if (i === 0) {
          if (!currentCompany && comp) currentCompany = comp
          if (!currentTitle && role) currentTitle = role
        }
        const periodDirect = pickFirstString([w], ['workTimeLabel', 'timeLabel', 'period', 'dateRange'])
        const startPt = formatCompactEpochPoint(w.beginTime ?? w.startTime ?? w.startDate, false)
        const endPt = formatCompactEpochPoint(w.endTime ?? w.stopTime ?? w.endDate, true)
        const period = periodDirect ?? (startPt && endPt ? `${startPt}-${endPt}` : startPt ?? endPt)
        const parts = [period, comp, role].filter(Boolean)
        if (parts.length > 0) {
          pushHighlight(parts.join(' '))
        }
      }
      if (highlights.length > 0 || (currentCompany && currentTitle)) break
    }
    if (highlights.length >= 2) break
  }

  return {
    currentCompany: currentCompany ? trimConciseText(currentCompany, 60) : null,
    currentTitle: currentTitle ? trimConciseText(currentTitle, 60) : null,
    workHighlights: highlights
  }
}

function extractCandidateTags(
  sources: ReadonlyArray<Record<string, unknown> | null | undefined>
): string[] {
  const tags: string[] = []
  const seen = new Set<string>()
  const addTag = (raw: string | null) => {
    if (!raw || tags.length >= 6) return
    const clean = trimConciseText(raw, 20)
    if (!clean) return
    const norm = clean.toLowerCase()
    if (seen.has(norm)) return
    seen.add(norm)
    tags.push(clean)
  }

  // Deliberately exclude `displayTags` telemetry trees; only inspect concise screening tag fields
  const tagKeys = ['tags', 'skillTags', 'skills', 'keywords', 'labels', 'matches', 'schoolLabels'] as const
  for (const src of sources) {
    if (!src) continue
    for (const key of tagKeys) {
      const val = src[key]
      if (!val) continue
      if (typeof val === 'string') {
        for (const piece of val.split(/[,，、|;/]+/)) {
          addTag(piece)
        }
      } else if (Array.isArray(val)) {
        for (const entry of val) {
          if (typeof entry === 'string') {
            addTag(entry)
          } else {
            const obj = asObj(entry)
            if (obj) {
              addTag(
                pickFirstString([obj], ['nameShow', 'name', 'tagName', 'label', 'title', 'text'])
              )
            }
          }
          if (tags.length >= 6) break
        }
      }
      if (tags.length >= 6) break
    }
    if (tags.length >= 6) break
  }
  return tags
}

function projectSingleCandidateItem(
  rawItem: unknown,
  fallbackPlatform: string | null
): DshJsonValue {
  const item = asObj(rawItem)
  if (!item) return stripRecruitingNoiseAndCompact(rawItem, { maxDepth: 2, maxStringChars: 120 })

  const rawSub = asObj(item.raw)
  const sources = [
    item,
    asObj(item.candidate),
    asObj(item.geekCard),
    asObj(item.card),
    asObj(item.resume),
    asObj(item.resumeInfo),
    asObj(item.user),
    asObj(item.baseInfo),
    asObj(item.basicInfo),
    rawSub,
    asObj(rawSub?.user),
    asObj(rawSub?.resume),
    asObj(rawSub?.geekCard)
  ]

  const out: Record<string, DshJsonValue> = {}

  // 1. Preserve ALL downstream call identifiers (never truncated)
  const platform = pickFirstString(sources, ['platform']) ?? fallbackPlatform
  if (platform) out.platform = platform

  const idFields: ReadonlyArray<{ outKey: string; aliases: readonly string[] }> = [
    { outKey: 'uid', aliases: ['uid', 'rawUid', 'userId', 'userMasterId'] },
    { outKey: 'candidateRef', aliases: ['candidateRef', 'ref'] },
    { outKey: 'resumeNumber', aliases: ['resumeNumber', 'number'] },
    { outKey: 'resumeLanguage', aliases: ['resumeLanguage', 'language'] },
    { outKey: 'resumeK', aliases: ['resumeK'] },
    { outKey: 'resumeT', aliases: ['resumeT'] },
    { outKey: 'encryptUserId', aliases: ['encryptUserId'] },
    { outKey: 'encryptExpectId', aliases: ['encryptExpectId'] },
    { outKey: 'expectId', aliases: ['expectId'] },
    { outKey: 'securityId', aliases: ['securityId'] },
    { outKey: 'encryptJobId', aliases: ['encryptJobId'] },
    { outKey: 'lid', aliases: ['lid'] },
    { outKey: 'suid', aliases: ['suid'] },
    { outKey: 'geekId', aliases: ['geekId'] },
    { outKey: 'encryptGeekId', aliases: ['encryptGeekId'] },
    { outKey: 'geekSource', aliases: ['geekSource'] },
    { outKey: 'friendSource', aliases: ['friendSource'] },
    { outKey: 'searchChatCardCostCount', aliases: ['searchChatCardCostCount'] },
    { outKey: 't', aliases: ['t'] },
    { outKey: 'k', aliases: ['k'] },
    { outKey: 'id', aliases: ['id'] },
    { outKey: 'resumeId', aliases: ['resumeId'] },
    { outKey: 'resIdEncode', aliases: ['resIdEncode', 'encodeResId'] },
    { outKey: 'jobId', aliases: ['jobId'] },
    { outKey: 'jobNumber', aliases: ['jobNumber'] }
  ]

  for (const { outKey, aliases } of idFields) {
    const val = pickFirstScalar(sources, aliases)
    if (val !== null) {
      out[outKey] = val
    }
  }

  // 2. Core screening facts
  let name: string | null = null
  for (const src of sources) {
    if (!src) continue
    for (const nk of ['candidateName', 'userName', 'geekName', 'resName', 'name']) {
      const candidate = readNonEmptyStringValue(src[nk])
      if (candidate && !isResumeTitlePlaceholder(candidate)) {
        name = trimConciseText(candidate, 40)
        break
      }
    }
    if (name) break
  }
  if (name) out.name = name

  const age = pickFirstScalar(sources, ['age', 'ageDesc', 'userAge'])
  if (age !== null) {
    out.age = typeof age === 'number' ? age : trimConciseText(age, 16)
  }

  const genderRaw = pickFirstScalar(sources, ['genderLabel', 'gender', 'sex', 'geekGender'])
  const gender = normalizeCompactGender(genderRaw)
  if (gender) out.gender = gender

  const expRaw = pickFirstScalar(sources, [
    'experience',
    'workYearsLabel',
    'geekWorkYear',
    'workYears',
    'workYear',
    'workAge',
    'workLength',
    'workingExp',
    'experienceYears'
  ])
  const experience = normalizeCompactExperience(expRaw)
  if (experience) out.experience = experience

  const edu = extractCandidateEduInfo(sources)
  if (edu.education) out.education = edu.education
  if (edu.school) out.school = edu.school
  if (edu.major) out.major = edu.major

  const work = extractCandidateWorkInfo(sources)
  if (work.currentCompany) out.currentCompany = work.currentCompany
  if (work.currentTitle) out.currentTitle = work.currentTitle

  const zhilianCityMap = platform === 'zhilian' ? extractZhilianRuntimeCityMap(item) : null

  const rawCity = pickFirstString(
    sources,
    platform === 'zhilian'
      ? [
          'cityName',
          'livingCityName',
          'currentCity',
          'liveCity',
          'dqName',
          'city',
          'cityId',
          'livingCityId',
          'location',
          'area',
          'huKouCityId'
        ]
      : ['city', 'cityName', 'currentCity', 'liveCity', 'location', 'dqName', 'area']
  )
  const city =
    rawCity && platform === 'zhilian'
      ? resolveZhilianCityCode(rawCity, zhilianCityMap) ?? rawCity
      : rawCity
  if (city) out.city = trimConciseText(city, 32)

  const rawExpectCity = pickFirstString(
    sources,
    platform === 'zhilian'
      ? [
          'expectCityName',
          'expectLocationName',
          'wantDqName',
          'expectCity',
          'desiredCity',
          'intentCity',
          'preferredCity'
        ]
      : [
          'expectCity',
          'expectLocationName',
          'desiredCity',
          'expectCityName',
          'intentCity',
          'preferredCity',
          'wantDqName'
        ]
  )
  let expectCity =
    rawExpectCity && platform === 'zhilian'
      ? resolveZhilianCityCode(rawExpectCity, zhilianCityMap) ?? rawExpectCity
      : rawExpectCity
  let expectSalary = pickFirstString(sources, [
    'expectSalary',
    'expectSalaryDesc',
    'desiredSalary',
    'salaryLabel',
    'salary',
    'wantSalary'
  ])

  // Check Zhilian `purposes[]` / `intentions[0]` / `expect` for expected city/salary
  if (!expectCity || !expectSalary) {
    for (const src of sources) {
      if (!src) continue
      if (platform === 'zhilian' && Array.isArray(src.purposes) && src.purposes.length > 0) {
        if (!expectCity) {
          const mergedCities: string[] = []
          for (const purposeEntry of src.purposes) {
            const pObj = asObj(purposeEntry)
            if (!pObj) continue
            for (const resolvedCity of resolveZhilianPurposeCities(pObj, zhilianCityMap)) {
              if (!mergedCities.includes(resolvedCity)) mergedCities.push(resolvedCity)
            }
          }
          if (mergedCities.length > 0) {
            expectCity = mergedCities.join('、')
          }
        }
        if (!expectSalary) {
          for (const purposeEntry of src.purposes) {
            const pObj = asObj(purposeEntry)
            if (!pObj) continue
            const sal = pickFirstString([pObj], ['salaryLabel', 'salaryDesc', 'salary'])
            if (sal) {
              expectSalary = sal
              break
            }
          }
        }
        if (expectCity && expectSalary) break
        continue
      }

      const expectObj =
        asObj(src.expect) ??
        (Array.isArray(src.purposes) ? asObj(src.purposes[0]) : null) ??
        (Array.isArray(src.intentions) ? asObj(src.intentions[0]) : null)
      if (!expectObj) continue
      if (!expectCity) {
        const rawFromExpect = pickFirstString(
          [expectObj],
          ['cityLabel', 'cityName', 'city', 'cityId', 'locationName']
        )
        expectCity =
          rawFromExpect && platform === 'zhilian'
            ? resolveZhilianCityCode(rawFromExpect, zhilianCityMap) ?? rawFromExpect
            : rawFromExpect
      }
      if (!expectSalary) {
        expectSalary = pickFirstString([expectObj], ['salaryLabel', 'salaryDesc', 'salary'])
      }
      if (expectCity && expectSalary) break
    }
  }
  if (expectCity) out.expectCity = trimConciseText(expectCity, 32)
  if (expectSalary) out.expectSalary = trimConciseText(expectSalary, 32)

  const activeStatus = pickFirstString(sources, [
    'activeStatus',
    'activeTimeDesc',
    'activeLabel',
    'activeTime',
    'onlineStatus',
    'careerStateLabel',
    'careerStatus',
    'jobStatus',
    'workStatus'
  ])
  if (activeStatus) out.activeStatus = trimConciseText(activeStatus, 36)

  if (work.workHighlights.length > 0) {
    out.workHighlights = work.workHighlights
  }

  const summaryRaw = pickFirstString(sources, [
    'cardSummary',
    'summary',
    'geekDesc',
    'selfEvaluation',
    'profileSummary',
    'highlight',
    'intro'
  ])
  if (summaryRaw) {
    out.summary = trimConciseText(summaryRaw, 120)
  }

  const tags = extractCandidateTags(sources)
  if (tags.length > 0) {
    out.tags = tags
  }

  const matchScore = pickFirstScalar(sources, [
    'matchScore',
    'recommendScore',
    'similarity',
    'matchRate',
    'score'
  ])
  if (matchScore !== null) {
    out.matchScore = matchScore
  }

  return out
}

/**
 * Projects `recruit_channel_recommend`, `recruit_channel_search`, `recruit_liepin_recommend`,
 * and `recruit_liepin_search` CLI results into crisp, dense LLM-friendly structures while
 * preserving 100% of downstream IDs, pagination/cursor fields, `jobPrompt`, and diagnostics.
 */
export function projectRecruitingSourcingOutput(
  value: DshJsonValue,
  args: Record<string, unknown> = {}
): DshJsonValue {
  const obj = asObj(value)
  if (!obj) return value
  if (obj.ok === false) {
    const rawDataStr = JSON.stringify(obj.data ?? null)
    if (rawDataStr.length <= 6000) return value
    return buildCompactOuterEnvelope(
      obj,
      stripRecruitingNoiseAndCompact(obj.data, { maxDepth: 4, maxStringChars: 300 })
    )
  }

  const rawData = obj.data
  const fallbackPlatform =
    typeof args.platform === 'string' && args.platform.trim() ? args.platform.trim() : null

  if (Array.isArray(rawData)) {
    const items = rawData.map((entry) => projectSingleCandidateItem(entry, fallbackPlatform))
    return buildCompactOuterEnvelope(obj, {
      ...(fallbackPlatform ? { platform: fallbackPlatform } : {}),
      count: items.length,
      items
    })
  }

  const dataObj = asObj(rawData)
  if (!dataObj) return value

  // Offline `search schema` mode: preserve filter whitelist & dictionaries cleanly (strip noise only)
  if (
    args.schemaOnly === true ||
    (dataObj.network === false && (dataObj.search !== undefined || dataObj.schema !== undefined))
  ) {
    return buildCompactOuterEnvelope(
      obj,
      stripRecruitingNoiseAndCompact(dataObj, {
        maxDepth: 7,
        maxStringChars: 240,
        maxArrayItems: 100,
        maxObjectKeys: 80
      })
    )
  }

  const nestedData = asObj(dataObj.data)
  const nestedResponse = asObj(dataObj.response)
  const nestedRespData = asObj(nestedResponse?.data)
  const metaSources = [
    dataObj,
    nestedData,
    nestedResponse,
    nestedRespData,
    asObj(dataObj.pagination),
    asObj(dataObj.pageInfo)
  ]

  const foundCandidates = findNestedArray(dataObj, CANDIDATE_ARRAY_KEYS)
  if (foundCandidates !== null) {
    const projectedData: Record<string, DshJsonValue> = {}
    copyPreservedEnvelopeFields(projectedData, metaSources, DIAGNOSTIC_AND_META_KEYS)
    copyPreservedEnvelopeFields(projectedData, metaSources, PAGINATION_KEYS)
    if (!projectedData.platform && fallbackPlatform) {
      projectedData.platform = fallbackPlatform
    }
    if (dataObj.jobPrompt !== undefined && dataObj.jobPrompt !== null) {
      projectedData.jobPrompt = toLosslessJson(dataObj.jobPrompt)
    }
    if (
      dataObj.calibrationKeywordNotice !== undefined &&
      dataObj.calibrationKeywordNotice !== null
    ) {
      projectedData.calibrationKeywordNotice = toLosslessJson(dataObj.calibrationKeywordNotice)
    }
    if (typeof dataObj.searchTip === 'string' && dataObj.searchTip.trim()) {
      projectedData.searchTip = dataObj.searchTip.trim()
    }
    if (dataObj.keywordOptimization !== undefined && dataObj.keywordOptimization !== null) {
      projectedData.keywordOptimization = toLosslessJson(dataObj.keywordOptimization)
    }
    if (dataObj.bossPaidSearchPolicy !== undefined && dataObj.bossPaidSearchPolicy !== null) {
      projectedData.bossPaidSearchPolicy = toLosslessJson(dataObj.bossPaidSearchPolicy)
    }
    if (typeof dataObj.inboxGuardWarning === 'string' && dataObj.inboxGuardWarning.trim()) {
      projectedData.inboxGuardWarning = dataObj.inboxGuardWarning.trim()
    }
    for (const ledgerKey of [
      'compactProjected',
      'totalReturned',
      'freshCount',
      'visibleCount',
      'unshownFreshCount',
      'inlineCount',
      'inlineTruncatedCount',
      'pendingEvaluationSummary',
      'processedSampleItems',
      'localOffset',
      'nextLocalOffset',
      'batchToken',
      'hasMoreLocalUnshown',
      'localBatchContinuation',
      'alreadyHandledCount',
      'alreadyGreetedCount',
      'alreadyArchivedCount',
      'alreadyContactedOrReviewedCount',
      'hardExhausted',
      'roundProgress',
      'progressBanner',
      'sourcingProgress',
      'sortMode',
      'complementarySort',
      'jobPromptMissingAlert',
      'zhilianSearchAuditWarnings',
      'jobRotationQueue',
      'jobRotationHint'
    ] as const) {
      if (dataObj[ledgerKey] !== undefined && projectedData[ledgerKey] === undefined) {
        projectedData[ledgerKey] = toLosslessJson(dataObj[ledgerKey])
      }
    }

    const effectivePlatform =
      typeof projectedData.platform === 'string' ? projectedData.platform : fallbackPlatform
    const items = foundCandidates.map((entry) =>
      projectSingleCandidateItem(entry, effectivePlatform)
    )
    projectedData.count = items.length
    projectedData.items = items
    // P0-08: Never duplicate `freshCards` alongside `items` on LLM wire when compactProjected is active;
    // NEVER inflate freshCount via Math.max(items.length, freshCount)! Keep exact ledger conservation:
    // freshCount reflects fresh cards only (0 when all cards were already processed), processed samples live separately in `processedSampleItems`.
    if (dataObj.compactProjected === true) {
      const preservedFreshCount =
        typeof dataObj.freshCount === 'number' && Number.isFinite(dataObj.freshCount)
          ? Math.max(0, Math.trunc(dataObj.freshCount))
          : items.length
      const preservedVisibleCount =
        typeof dataObj.visibleCount === 'number' && Number.isFinite(dataObj.visibleCount)
          ? Math.max(0, Math.trunc(dataObj.visibleCount))
          : items.length
      const preservedUnshownCount =
        typeof dataObj.unshownFreshCount === 'number' && Number.isFinite(dataObj.unshownFreshCount)
          ? Math.max(0, Math.trunc(dataObj.unshownFreshCount))
          : Math.max(0, preservedFreshCount - preservedVisibleCount)
      projectedData.freshCount = preservedFreshCount
      projectedData.visibleCount = preservedVisibleCount
      projectedData.unshownFreshCount = preservedUnshownCount
      projectedData.inlineCount = preservedVisibleCount
      projectedData.inlineTruncatedCount = preservedUnshownCount
      delete projectedData.freshCards
    }
    return buildCompactOuterEnvelope(obj, projectedData)
  }

  // Unknown/future payload shape: recursive noise stripper + bounded compaction fallback
  const fallbackData = stripRecruitingNoiseAndCompact(dataObj, {
    maxDepth: 5,
    maxStringChars: 240,
    maxArrayItems: 25,
    maxObjectKeys: 32
  })
  if (
    fallbackData &&
    typeof fallbackData === 'object' &&
    !Array.isArray(fallbackData)
  ) {
    if (dataObj.jobPrompt !== undefined && dataObj.jobPrompt !== null) {
      fallbackData.jobPrompt = toLosslessJson(dataObj.jobPrompt)
    }
    if (dataObj.bossPaidSearchPolicy !== undefined && dataObj.bossPaidSearchPolicy !== null) {
      fallbackData.bossPaidSearchPolicy = toLosslessJson(dataObj.bossPaidSearchPolicy)
    }
    if (typeof dataObj.inboxGuardWarning === 'string' && dataObj.inboxGuardWarning.trim()) {
      fallbackData.inboxGuardWarning = dataObj.inboxGuardWarning.trim()
    }
  }
  return buildCompactOuterEnvelope(obj, fallbackData)
}

/**
 * Builds the 18 native DSH `defineTool` definitions backed by `RecruitingHostPlugin`.
 * All network tools and `recruit_round_save_review` are marked `isConcurrencySafe: () => false` (exclusive serial).
 * `recruit_job_prompt_get`, `recruit_liepin_cursors`, and `recruit_channel_cursors` are local zero-network tools and marked `isConcurrencySafe: () => true`.
 * All 18 tools declare strict `output.schema` with explicit `additionalProperties: false`.
 */
export const DEFAULT_MAX_JOB_PROMPT_OMISSIONS_PER_DELIVERY = 12

export function buildRecruitingDshToolSpecs(
  host: RecruitingHostPlugin,
  ToolArgsErrorCtor: DshToolsModuleLike['ToolArgsError'],
  specOptions?: {
    sessionJobPromptDigestCache?: Map<string, string>
    /** B07: Shared last-visible (accountSlotId, jobKey) map keyed by session+epoch+platform (cleared on dispose!). */
    lastRenderedJobKeyByScope?: Map<string, string>
    /** B07: Shared per-key omission counter for bounded fallback refresh when host compaction is silent. */
    jobPromptOmissionCountByKey?: Map<string, number>
    /** B07: Maximum consecutive omissions per delivery before forcing a full prompt refresh fallback (default 12). */
    maxJobPromptOmissionsPerDelivery?: number
    /** Optional resolver returning the current context/compaction epoch for a session (forces full prompt refresh on new delivery/compaction). */
    resolveContextEpoch?: (sessionId: string) => string
    /** Optional resolver returning the current open human turn's verbatim user message text for strict recovery intent validation. */
    resolveCurrentUserTurnText?: (sessionId: string | null, exec: unknown) => string | null
    /** Optional resolver returning authoritative live proof that the current turn is a direct human HR reply (e.g. inside a specialist ticket). */
    resolveHasDirectHumanTicketTurn?: (sessionId: string | null, exec: unknown) => boolean
    /** Optional resolver returning whether the active execution belongs to an external DingTalk HM session. */
    resolveIsDingTalkHmSession?: (sessionId: string | null, exec: unknown) => boolean
  }
): DshDefineToolOptions[] {
  const MAX_JOB_PROMPT_DIGEST_CACHE_ENTRIES = 200
  const maxJobPromptOmissionsPerDelivery =
    typeof specOptions?.maxJobPromptOmissionsPerDelivery === 'number' &&
    Number.isFinite(specOptions.maxJobPromptOmissionsPerDelivery) &&
    specOptions.maxJobPromptOmissionsPerDelivery >= 1
      ? Math.trunc(specOptions.maxJobPromptOmissionsPerDelivery)
      : DEFAULT_MAX_JOB_PROMPT_OMISSIONS_PER_DELIVERY
  const sessionJobPromptDigestCache =
    specOptions?.sessionJobPromptDigestCache ?? new Map<string, string>()
  const lastRenderedJobKeyByScope =
    specOptions?.lastRenderedJobKeyByScope ?? new Map<string, string>()
  const jobPromptOmissionCountByKey =
    specOptions?.jobPromptOmissionCountByKey ?? new Map<string, number>()
  interface PendingJobPromptRenderMark {
    cacheKey: string
    sessionScopeKey: string
    visibleSlotJobMarker: string
    digest: string
  }
  const pendingJobPromptRenderByValue = new WeakMap<object, PendingJobPromptRenderMark>()

  const setBoundedDigestEntry = (cacheKey: string, digest: string): void => {
    if (sessionJobPromptDigestCache.has(cacheKey)) {
      sessionJobPromptDigestCache.delete(cacheKey)
    }
    sessionJobPromptDigestCache.set(cacheKey, digest)
    while (sessionJobPromptDigestCache.size > MAX_JOB_PROMPT_DIGEST_CACHE_ENTRIES) {
      const oldestKey = sessionJobPromptDigestCache.keys().next().value
      if (!oldestKey) break
      sessionJobPromptDigestCache.delete(oldestKey)
    }
  }

  const dedupeSessionJobPromptOnSourcingResult = (
    sessionId: string | null,
    formatted: DshJsonValue,
    deliveryContextEpoch?: string | null,
    explicitAccountSlotId?: string | null
  ): DshJsonValue => {
    if (!sessionId) return formatted
    const rootObj = asObj(formatted)
    if (!rootObj || rootObj.ok === false) return formatted
    const dataObj = asObj(rootObj.data)
    if (!dataObj) return formatted
    const jp = asObj(dataObj.jobPrompt)
    if (!jp || jp.hasPrompt !== true || typeof jp.prompt !== 'string' || !jp.prompt.trim()) {
      return formatted
    }
    const plat = typeof dataObj.platform === 'string' ? dataObj.platform.trim() : 'all'
    // P1-03 & B07: Combine BOTH deliveryId AND live context/compaction epoch, and track the
    // session-wide last visible `(accountSlotId, jobKey)` so:
    //  1. Context compaction inside an active delivery ALWAYS refreshes the full prompt!
    //  2. Switching `default -> slot-2 -> default` on the same job ALWAYS refreshes the full prompt!
    const accountSlotId =
      (typeof explicitAccountSlotId === 'string' && explicitAccountSlotId.trim()) ||
      (typeof dataObj.accountId === 'string' && dataObj.accountId.trim()) ||
      (typeof rootObj.accountId === 'string' && rootObj.accountId.trim()) ||
      (typeof dataObj.accountSlotId === 'string' && dataObj.accountSlotId.trim()) ||
      DEFAULT_ACCOUNT_SLOT_ID
    const liveEpoch = specOptions?.resolveContextEpoch?.(sessionId)?.trim() || ''
    const delEpoch = deliveryContextEpoch?.trim() || ''
    const contextEpoch =
      delEpoch && liveEpoch && !delEpoch.includes(liveEpoch) && !liveEpoch.includes(delEpoch)
        ? `${delEpoch}|${liveEpoch}`
        : delEpoch || liveEpoch || 'ep0'
    const jobKey = String(jp.jobKey ?? jp.jobId ?? dataObj.jobId ?? dataObj.jobNumber ?? '').trim()
    if (!jobKey) return formatted
    const ver =
      typeof jp.version === 'number' && Number.isFinite(jp.version)
        ? String(Math.trunc(jp.version))
        : '0'
    const digest = createHash('sha256')
      .update(
        JSON.stringify([
          ver,
          jp.calibrationStatus ?? '',
          jp.prompt,
          jp.platformKeywords ?? null,
          jp.zhilianSearchKeywords ?? null
        ])
      )
      .digest('hex')
      .slice(0, 12)
    const sessionScopeKey = `${sessionId}::${contextEpoch}::${plat}`
    const cacheKey = `${accountSlotId}::${sessionScopeKey}::${jobKey}`
    const visibleSlotJobMarker = `${accountSlotId}::${jobKey}`
    const prevDigest = sessionJobPromptDigestCache.get(cacheKey)
    const lastVisibleMarker = lastRenderedJobKeyByScope.get(sessionScopeKey)
    const priorOmissions = jobPromptOmissionCountByKey.get(cacheKey) ?? 0
    if (
      prevDigest === digest &&
      lastVisibleMarker === visibleSlotJobMarker &&
      priorOmissions < maxJobPromptOmissionsPerDelivery
    ) {
      jobPromptOmissionCountByKey.set(cacheKey, priorOmissions + 1)
      const compactJobPrompt: Record<string, DshJsonValue> = {
        hasPrompt: true,
        jobKey,
        ...(jp.jobId !== undefined ? { jobId: jp.jobId as DshJsonValue } : {}),
        ...(jp.jobTitle !== undefined ? { jobTitle: jp.jobTitle as DshJsonValue } : {}),
        ...(jp.version !== undefined ? { version: jp.version as DshJsonValue } : {}),
        ...(jp.calibrationStatus !== undefined
          ? { calibrationStatus: jp.calibrationStatus as DshJsonValue }
          : {}),
        promptDigest: digest,
        unchanged: true,
        promptOmittedReason: 'already_sent_in_session'
      }
      return {
        ...rootObj,
        data: {
          ...dataObj,
          jobPrompt: compactJobPrompt
        }
      }
    }
    // P1-03: Defer cache commit until `renderChannelSourcingCompact` actually renders the full prompt frame!
    if (formatted && typeof formatted === 'object') {
      pendingJobPromptRenderByValue.set(formatted as object, {
        cacheKey,
        sessionScopeKey,
        visibleSlotJobMarker,
        digest
      })
    }
    return formatted
  }

  const renderJsonText = (_args: Record<string, unknown>, value: DshJsonValue): DshContentBlock[] => [
    {
      type: 'text',
      text: JSON.stringify(value, null, 2)
    }
  ]

  const renderChannelJobsCompact = (
    args: Record<string, unknown>,
    value: DshJsonValue
  ): DshContentBlock[] => {
    const projected = projectRecruitingJobsOutput(value, args)
    const obj = asObj(projected)
    const dataObj = asObj(obj?.data)
    const configured = Array.isArray(dataObj?.configuredJobPrompts)
      ? (dataObj.configuredJobPrompts as Array<Record<string, unknown>>)
      : []

    const blocks: string[] = []
    if (configured.length > 0) {
      const totalPromptChars = configured.reduce(
        (sum, item) => sum + String(item.prompt ?? '').length,
        0
      )
      const lines = ['【已配置岗位提示词】']
      for (const item of configured) {
        const title = String(item.jobTitle ?? '')
        const idPart = item.jobId ? ` (jobId: ${String(item.jobId)})` : ''
        if (totalPromptChars <= 1500) {
          lines.push(`- ${title}${idPart}：\n${String(item.prompt ?? '')}`)
        } else {
          lines.push(`- ${title}${idPart}（完整提示词见下方 jobs[].jobPrompt）`)
        }
      }
      blocks.push(lines.join('\n'))
    }
    const { value: projectedWithMeta, warningBanner } = attachMultiAccountMeta(value, projected)
    if (warningBanner) {
      blocks.unshift(warningBanner)
    }
    blocks.push(JSON.stringify(projectedWithMeta))
    return [{ type: 'text', text: blocks.join('\n\n') }]
  }

  const attachMultiAccountMeta = (
    rawValue: DshJsonValue,
    projected: DshJsonValue
  ): { value: DshJsonValue; warningBanner: string | null } => {
    const rawObj = asObj(rawValue)
    if (!rawObj) return { value: projected, warningBanner: null }
    const warning =
      typeof rawObj.multiAccountWarning === 'string' && rawObj.multiAccountWarning.trim()
        ? rawObj.multiAccountWarning.trim()
        : null
    const hasMeta =
      rawObj.resolvedAccount !== undefined ||
      Array.isArray(rawObj.otherOnlineAccounts) ||
      Boolean(warning)
    if (!hasMeta) return { value: projected, warningBanner: null }
    const projObj = asObj(projected)
    if (!projObj) return { value: projected, warningBanner: warning }
    const next: Record<string, DshJsonValue> = { ...(projObj as Record<string, DshJsonValue>) }
    if (rawObj.resolvedAccount !== undefined && next.resolvedAccount === undefined) {
      next.resolvedAccount = rawObj.resolvedAccount as DshJsonValue
    }
    if (Array.isArray(rawObj.otherOnlineAccounts) && next.otherOnlineAccounts === undefined) {
      next.otherOnlineAccounts = rawObj.otherOnlineAccounts as DshJsonValue
    }
    if (warning && next.multiAccountWarning === undefined) {
      next.multiAccountWarning = warning
    }
    return { value: next, warningBanner: warning }
  }

  const renderChannelQuotaCompact = (
    args: Record<string, unknown>,
    value: DshJsonValue
  ): DshContentBlock[] => {
    const { value: projected, warningBanner } = attachMultiAccountMeta(
      value,
      projectRecruitingQuotaOutput(value, args)
    )
    const text = warningBanner
      ? `${warningBanner}\n\n${JSON.stringify(projected)}`
      : JSON.stringify(projected)
    return [{ type: 'text', text }]
  }

  const renderChannelInboxCompact = (
    args: Record<string, unknown>,
    value: DshJsonValue
  ): DshContentBlock[] => {
    const { value: projected, warningBanner } = attachMultiAccountMeta(
      value,
      projectRecruitingInboxOutput(value, args)
    )
    const obj = asObj(projected)
    const dataObj = asObj(obj?.data)
    const noticeObj = asObj(dataObj?.crossJobBacklogNotice)
    const proactiveReminder =
      noticeObj?.hasNotice === true &&
      typeof noticeObj.proactiveReminderZh === 'string' &&
      noticeObj.proactiveReminderZh.trim().length > 0
        ? noticeObj.proactiveReminderZh.trim()
        : null
    const degradedBanner = formatInboxDegradedWarningBanner(dataObj)
    const banners: string[] = []
    if (degradedBanner) banners.push(degradedBanner)
    if (warningBanner) banners.push(warningBanner)
    if (proactiveReminder) banners.push(proactiveReminder)
    const text =
      banners.length > 0
        ? `${banners.join('\n\n')}\n\n${JSON.stringify(projected)}`
        : JSON.stringify(projected)
    return [{ type: 'text', text }]
  }

  const renderChannelConversationsCompact = (
    args: Record<string, unknown>,
    value: DshJsonValue
  ): DshContentBlock[] => {
    const { value: projected, warningBanner } = attachMultiAccountMeta(
      value,
      projectRecruitingConversationsOutput(value, args)
    )
    const text = warningBanner
      ? `${warningBanner}\n\n${JSON.stringify(projected)}`
      : JSON.stringify(projected)
    return [{ type: 'text', text }]
  }

  const renderChannelHistoryCompact = (
    args: Record<string, unknown>,
    value: DshJsonValue
  ): DshContentBlock[] => {
    const { value: projected, warningBanner } = attachMultiAccountMeta(
      value,
      projectRecruitingHistoryOutput(value, args)
    )
    const text = warningBanner
      ? `${warningBanner}\n\n${JSON.stringify(projected)}`
      : JSON.stringify(projected)
    return [{ type: 'text', text }]
  }

  const renderChannelSourcingCompact = (
    args: Record<string, unknown>,
    value: DshJsonValue
  ): DshContentBlock[] => {
    const { value: projected, warningBanner } = attachMultiAccountMeta(
      value,
      projectRecruitingSourcingOutput(value, args)
    )
    const obj = asObj(projected)
    const dataObj = asObj(obj?.data)
    const jp = asObj(dataObj?.jobPrompt)
    const cursorObj = asObj(dataObj?.cursor)
    const itemsArr = Array.isArray(dataObj?.items) ? dataObj.items : null

    const blocks: string[] = []
    if (warningBanner) {
      blocks.push(warningBanner)
    }
    const bossPolicyObj = asObj(dataObj?.bossPaidSearchPolicy)
    if (bossPolicyObj && typeof bossPolicyObj.actionCueZh === 'string' && bossPolicyObj.actionCueZh.trim()) {
      blocks.push(`【BOSS 搜索畅聊卡策略】${bossPolicyObj.actionCueZh.trim()}`)
    }
    if (dataObj) {
      const exhausted = Boolean(dataObj.exhausted === true || cursorObj?.exhausted === true)
      const hasContinuation =
        typeof dataObj.continuation === 'string' && dataObj.continuation.trim().length > 0
          ? true
          : typeof cursorObj?.continuation === 'string' && cursorObj.continuation.trim().length > 0
      const hasMore =
        typeof dataObj.hasMore === 'boolean' ? dataObj.hasMore : !exhausted && hasContinuation
      const rawPages = cursorObj?.pagesScannedTotal ?? cursorObj?.pagesScanned
      const pagesScanned =
        typeof rawPages === 'number' && Number.isFinite(rawPages)
          ? Math.max(0, Math.trunc(rawPages))
          : itemsArr && itemsArr.length > 0
            ? 1
            : 0
      const rawSeen = cursorObj?.totalItemsSeen ?? cursorObj?.itemsSeen
      const totalItemsSeen =
        typeof rawSeen === 'number' && Number.isFinite(rawSeen)
          ? Math.max(0, Math.trunc(rawSeen))
          : itemsArr
            ? itemsArr.length
            : 0

      if (exhausted) {
        blocks.push(
          `【翻页游标进度】本条件已翻至末页（累计已翻 ${pagesScanned} 页 / 见 ${totalItemsSeen} 人，exhausted=true），停止继续翻页。`
        )
      } else if (cursorObj || hasMore || hasContinuation) {
        blocks.push(
          `【翻页游标进度】累计已翻 ${pagesScanned} 页（累计见 ${totalItemsSeen} 人），hasMore=${String(hasMore)}；若本页初筛后合适人选不足，可直接传 resume: true 逐页续翻下一页。`
        )
      }
      const unshownFreshCount =
        typeof dataObj.unshownFreshCount === 'number' && Number.isFinite(dataObj.unshownFreshCount)
          ? Math.max(0, Math.trunc(dataObj.unshownFreshCount))
          : 0
      if (unshownFreshCount > 0) {
        const totalRet =
          typeof dataObj.totalReturned === 'number' && Number.isFinite(dataObj.totalReturned)
            ? Math.trunc(dataObj.totalReturned)
            : (itemsArr?.length ?? 0) + unshownFreshCount
        const freshCnt =
          typeof dataObj.freshCount === 'number' && Number.isFinite(dataObj.freshCount)
            ? Math.trunc(dataObj.freshCount)
            : (itemsArr?.length ?? 0) + unshownFreshCount
        const visCnt =
          typeof dataObj.visibleCount === 'number' && Number.isFinite(dataObj.visibleCount)
            ? Math.trunc(dataObj.visibleCount)
            : (itemsArr?.length ?? 0)
        const nextLocalOffset =
          typeof dataObj.nextLocalOffset === 'number' && Number.isFinite(dataObj.nextLocalOffset)
            ? Math.trunc(dataObj.nextLocalOffset)
            : null
        const batchTokenStr =
          typeof dataObj.batchToken === 'string' && dataObj.batchToken.trim()
            ? dataObj.batchToken.trim()
            : null
        const continueHint =
          nextLocalOffset !== null
            ? batchTokenStr
              ? `；可传 localOffset: ${nextLocalOffset}, batchToken: "${batchTokenStr}" 零网络续评剩余未展示新卡`
              : `；可传 localOffset: ${nextLocalOffset} 零网络续评剩余未展示新卡`
            : ''
        blocks.push(
          `【本页三账核对】取回 ${totalRet} 人 / 净新增 ${freshCnt} 人 / 当前展示 ${visCnt} 人 / 待评估未展示新卡 ${unshownFreshCount} 人（摘要见 data.pendingEvaluationSummary${continueHint}，严禁误判本页只有 ${visCnt} 位新候选人）。`
        )
      }
      if (typeof dataObj.searchTip === 'string' && dataObj.searchTip.trim()) {
        blocks.push(`【搜索优化提示】${dataObj.searchTip.trim()}`)
      }
      const kwNoticeObj = asObj(dataObj.calibrationKeywordNotice)
      if (kwNoticeObj && typeof kwNoticeObj.messageZh === 'string' && kwNoticeObj.messageZh.trim()) {
        blocks.push(`【校准台词表提示】${kwNoticeObj.messageZh.trim()}`)
      }
    }

    if (jp) {
      const title = jp.jobTitle ? String(jp.jobTitle) : String(jp.jobId ?? '')
      const verPart =
        typeof jp.version === 'number' && Number.isFinite(jp.version)
          ? ` · v${Math.trunc(jp.version)}`
          : ''
      const statusPart =
        typeof jp.calibrationStatus === 'string' && jp.calibrationStatus.trim()
          ? ` · ${calibrationStatusCn(jp.calibrationStatus)}`
          : ''
      if (jp.unchanged === true) {
        blocks.push(
          `【当前岗位提示词 · ${title}${verPart}${statusPart}】本会话已下发完整岗位要求（unchanged=true），请继续沿用。`
        )
      } else if (jp.hasPrompt && typeof jp.prompt === 'string' && jp.prompt.trim().length > 0) {
        // P1-03: Commit prompt digest to cache ONLY now that the visible frame containing full `jp.prompt` is actually rendered!
        if (value && typeof value === 'object') {
          const pendingMark = pendingJobPromptRenderByValue.get(value as object)
          if (pendingMark) {
            setBoundedDigestEntry(pendingMark.cacheKey, pendingMark.digest)
            lastRenderedJobKeyByScope.set(
              pendingMark.sessionScopeKey,
              pendingMark.visibleSlotJobMarker
            )
            jobPromptOmissionCountByKey.set(pendingMark.cacheKey, 0)
            pendingJobPromptRenderByValue.delete(value as object)
          }
        }
        // Never duplicate full `jp.prompt` in both prose banner and JSON wire payload!
        blocks.push(
          `【当前岗位提示词 · ${title}${verPart}${statusPart}】（完整岗位要求见下方 JSON 的 data.jobPrompt.prompt，请优先遵循并严守不编造证据、不静默推知遇、不反向写 Cookie 红线。）`
        )
      } else {
        blocks.push(
          `【当前岗位提示词】${typeof jp.notice === 'string' ? jp.notice : '尚未配置岗位提示词。'}`
        )
      }
    }
    blocks.push(JSON.stringify(projected))
    return [{ type: 'text', text: blocks.join('\n\n') }]
  }

  const renderChannelResumeCompact = (
    args: Record<string, unknown>,
    value: DshJsonValue
  ): DshContentBlock[] => {
    const obj = value && typeof value === 'object' && !Array.isArray(value) ? value : null
    if (!obj || obj.ok === false) {
      return renderJsonText(args, value)
    }
    const dataObj =
      obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
        ? (obj.data as Record<string, unknown>)
        : null
    if (!dataObj) {
      return renderJsonText(args, value)
    }
    const archivedObj =
      dataObj.archivedOriginalResume &&
      typeof dataObj.archivedOriginalResume === 'object' &&
      !Array.isArray(dataObj.archivedOriginalResume)
        ? (dataObj.archivedOriginalResume as Record<string, unknown>)
        : null
    const completenessObj =
      dataObj.completeness &&
      typeof dataObj.completeness === 'object' &&
      !Array.isArray(dataObj.completeness)
        ? (dataObj.completeness as Record<string, unknown>)
        : null
    const platform = String(dataObj.platform ?? args.platform ?? 'liepin')
    const uid = dataObj.uid ? String(dataObj.uid) : null
    const candidateRef = dataObj.candidateRef ? String(dataObj.candidateRef) : null
    const resumeId = dataObj.resumeId ? String(dataObj.resumeId) : null
    const encryptGeekId = dataObj.encryptGeekId ? String(dataObj.encryptGeekId) : null
    const responseObj =
      dataObj.response && typeof dataObj.response === 'object' && !Array.isArray(dataObj.response)
        ? (dataObj.response as Record<string, unknown>)
        : null
    const responseDataObj =
      responseObj?.data &&
      typeof responseObj.data === 'object' &&
      !Array.isArray(responseObj.data)
        ? (responseObj.data as Record<string, unknown>)
        : null
    const userSub =
      responseDataObj?.user &&
      typeof responseDataObj.user === 'object' &&
      !Array.isArray(responseDataObj.user)
        ? (responseDataObj.user as Record<string, unknown>)
        : dataObj.user && typeof dataObj.user === 'object' && !Array.isArray(dataObj.user)
          ? (dataObj.user as Record<string, unknown>)
          : null
    const rawNameCandidates = [
      dataObj.candidateName,
      userSub?.name,
      userSub?.userName,
      dataObj.userName,
      dataObj.name
    ]
    const candidateName =
      rawNameCandidates
        .map((v) => (typeof v === 'string' ? v.trim() : ''))
        .find((v) => v.length > 0 && !isResumeTitlePlaceholder(v)) ?? null
    const resumeValidity = inspectSingleResumePayloadValidity(platform, dataObj, {
      execute: typeof args.execute === 'boolean' ? args.execute : undefined
    })
    const verifiedArchiveCharCount =
      archivedObj &&
      archivedObj.archived === true &&
      typeof archivedObj.charCount === 'number' &&
      archivedObj.charCount > 0
        ? archivedObj.charCount
        : 0
    const hasVerifiedArchive = verifiedArchiveCharCount > 0
    const fullText =
      (typeof completenessObj?.text === 'string' && completenessObj.text.trim()) ||
      (typeof dataObj.resumeText === 'string' && dataObj.resumeText.trim()) ||
      (typeof dataObj.fullText === 'string' && dataObj.fullText.trim()) ||
      (typeof dataObj.text === 'string' && dataObj.text.trim()) ||
      resumeValidity.formattedText ||
      null

    if (resumeValidity.isPreview && !fullText) {
      const previewLines = [
        `【在线简历预览（尚未读取完整正文） · platform=${platform}${candidateName ? ` · ${candidateName}` : ''}】`,
        `标识：uid=${uid ?? '-'} | candidateRef=${candidateRef ?? '-'}${encryptGeekId ? ` | encryptGeekId=${encryptGeekId}` : ''}${resumeId ? ` | resumeId=${resumeId}` : ''}`,
        '提示：当前为预览模式（execute=false），尚未读取或归档完整在线简历正文；如需正式读取全文请传 execute=true。'
      ]
      return [
        {
          type: 'text',
          text: `${previewLines.join('\n')}\n\n${JSON.stringify({ ok: obj.ok, exitCode: obj.exitCode, category: obj.category, data: { platform, uid, candidateRef, resumeId, mode: 'preview', ...(dataObj.preview ? { preview: dataObj.preview } : {}) } }, null, 2)}`
        }
      ]
    }

    const isEmptyOrIncompleteBody =
      dataObj.ok === false ||
      Boolean(dataObj.decryptError) ||
      (!resumeValidity.valid && !fullText && !hasVerifiedArchive)
    if (isEmptyOrIncompleteBody) {
      const tokenResObj = asObj(dataObj.tokenResolution)
      const diagErrorCode = String(
        obj.errorCode ??
          dataObj.errorCode ??
          (dataObj.decryptError ? 'RESUME_DECRYPT_FAILED' : resumeValidity.reason || 'RESUME_BODY_EMPTY')
      )
      const failLines = [
        `【在线简历读取未获取正文（严禁按成功研判） · platform=${platform}${candidateName ? ` · ${candidateName}` : ''}】`,
        `标识：uid=${uid ?? '-'} | candidateRef=${candidateRef ?? '-'}${encryptGeekId ? ` | encryptGeekId=${encryptGeekId}` : ''}${resumeId ? ` | resumeId=${resumeId}` : ''}`,
        `诊断：errorCode=${diagErrorCode}${dataObj.decryptError ? ` | decryptError=${String(dataObj.decryptError)}` : ''}${tokenResObj ? ` | tokenResolution=${String(tokenResObj.source ?? '')}` : ''}`,
        '硬约束：未取得有效在线简历正文，严禁基于空正文或推测对候选人下结论，更严禁将无证据推测写入经验记忆；请核对候选人最新 uid/securityId/resumeNumber 或重新翻页刷新上下文后重试。'
      ]
      const failData: Record<string, unknown> = {
        platform,
        uid,
        candidateRef,
        resumeId,
        emptyResumeBody: true,
        errorCode: diagErrorCode,
        ...(dataObj.decryptError ? { decryptError: dataObj.decryptError } : {}),
        ...(tokenResObj ? { tokenResolution: tokenResObj } : {}),
        ...(dataObj.status ? { status: dataObj.status } : {})
      }
      return [
        {
          type: 'text',
          text: `${failLines.join('\n')}\n\n${JSON.stringify({ ok: false, exitCode: obj.exitCode, category: 'business_error', errorCode: diagErrorCode, data: failData }, null, 2)}`
        }
      ]
    }

    const headerLines = [
      `【在线简历已读取 · platform=${platform}${candidateName ? ` · ${candidateName}` : ''}】`,
      `标识：uid=${uid ?? '-'} | candidateRef=${candidateRef ?? '-'}${encryptGeekId ? ` | encryptGeekId=${encryptGeekId}` : ''}${resumeId ? ` | resumeId=${resumeId}` : ''}`,
      hasVerifiedArchive
        ? `留痕归档：已无损归档至本地人才库（${String(verifiedArchiveCharCount)} 字，sha256=${String(archivedObj!.sha256 ?? '').slice(0, 12)}…），已满足打招呼前读全文门禁。`
        : '提示：在线简历正文已可读但尚未完成有效本地归档；如需执行打招呼，请确保已传 execute=true 读取并成功归档完整在线简历。'
    ]
    if (fullText) {
      const MAX_RENDER_CHARS = 6000
      const renderedText =
        fullText.length > MAX_RENDER_CHARS
          ? `${fullText.slice(0, MAX_RENDER_CHARS)}\n…（正文共 ${fullText.length} 字，完整原文已 100% 无损归档至本地人才库）`
          : fullText
      return [
        {
          type: 'text',
          text: `${headerLines.join('\n')}\n\n${renderedText}`
        }
      ]
    }
    const compactData: Record<string, unknown> = {
      platform,
      uid,
      candidateRef,
      resumeId,
      ...(archivedObj ? { archivedOriginalResume: archivedObj } : {}),
      ...(dataObj.mode ? { mode: dataObj.mode } : {}),
      ...(dataObj.preview ? { preview: dataObj.preview } : {}),
      ...(dataObj.status ? { status: dataObj.status } : {})
    }
    return [
      {
        type: 'text',
        text: `${headerLines.join('\n')}\n\n${JSON.stringify({ ok: obj.ok, exitCode: obj.exitCode, category: obj.category, data: compactData }, null, 2)}`
      }
    ]
  }

  const platformNameZh = (raw: unknown): string => {
    switch (String(raw ?? '')) {
      case 'boss':
        return 'BOSS直聘'
      case 'zhilian':
        return '智联招聘'
      case '51job':
        return '前程无忧'
      default:
        return '猎聘'
    }
  }

  const invokeCliTool = async (
    toolName: string,
    rawArgs: Record<string, unknown>,
    exec: DshToolRunContext
  ): Promise<DshJsonValue> => {
    exec.signal.throwIfAborted()
    const execSessionId = extractSessionIdFromExec(exec)
    const canonicalSession = normalizeTrackerSessionKey(execSessionId)
    const activeDelivery = host.roundProgressTracker.getActiveDeliveryForSession(canonicalSession)
    const result = (await host.toolRegistry.invokeTool(toolName, rawArgs, {
      ...(execSessionId ? { sessionId: execSessionId } : {}),
      ...(activeDelivery
        ? {
            deliveryId: activeDelivery.deliveryId,
            deliveryStartedAtMs: activeDelivery.startedAtMs
          }
        : {}),
      signal: exec.signal
    })) as CliExecutionResult<unknown>
    const formatted = formatLosslessCliResult(result)
    if (
      toolName === 'recruit_channel_recommend' ||
      toolName === 'recruit_channel_search' ||
      toolName === 'recruit_liepin_recommend' ||
      toolName === 'recruit_liepin_search'
    ) {
      const externalContextEpoch = specOptions?.resolveContextEpoch?.(canonicalSession)?.trim() || ''
      const deliveryEpochTag = activeDelivery
        ? externalContextEpoch && !externalContextEpoch.includes(`del:${activeDelivery.deliveryId}`)
          ? `del:${activeDelivery.deliveryId}|${externalContextEpoch}`
          : externalContextEpoch || `del:${activeDelivery.deliveryId}`
        : externalContextEpoch || 'ep0'
      const rawAccountArg =
        typeof rawArgs.account === 'string' && rawArgs.account.trim() ? rawArgs.account.trim() : null
      const resultAccountId =
        typeof (result as unknown as Record<string, unknown>)?.accountId === 'string' &&
        String((result as unknown as Record<string, unknown>).accountId).trim()
          ? String((result as unknown as Record<string, unknown>).accountId).trim()
          : null
      const resultDataAccount = asObj(result.data)
      const dataAccountId =
        typeof resultDataAccount?.accountId === 'string' && resultDataAccount.accountId.trim()
          ? resultDataAccount.accountId.trim()
          : null
      return dedupeSessionJobPromptOnSourcingResult(
        execSessionId,
        formatted,
        deliveryEpochTag,
        resultAccountId ?? dataAccountId ?? rawAccountArg
      )
    }
    return formatted
  }

  const ACCOUNT_PARAM_SPEC: DshParameterPropertySpec = {
    type: 'string',
    description:
      '可选：指定目标账号槽位 ID（如 default / slot-2）、备注名或登录人实名；单账号可省略，多账号时可按岗位/候选人自动归属，写操作存在歧义时必须显式传入。'
  }

  return [
    {
      name: 'recruit_channel_accounts',
      description:
        '本地零网络列出四平台（猎聘 / BOSS直聘 / 智联招聘 / 前程无忧）全部已配置账号槽位、备注名、登录人实名、在线/锁定/暂停状态、AI 可执行就绪态（aiCanExecute / aiReadyToTakeover / blockedByHuman / blockedReason / stateMeaning）、是否默认槽位与已同步在招岗数；不发网络请求、不占用渠道互斥锁。注意：state: "human_gui" 且 aiCanExecute: true 表示正常空闲就绪（非人工接管阻塞），直接调用寻聘工具会自动切入 AI 托管执行，严禁催 HR 去页面点恢复按钮；仅当 aiCanExecute: false 时按 blockedReason / stateMeaning 汇报真卡点。',
      environment: 'independent',
      timeoutMs: 15_000,
      isConcurrencySafe: () => true,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          description: '可选：仅列出指定平台的账号槽位；省略时返回全部 4 平台。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            count: { type: 'integer', required: true },
            onlineSlots: { type: 'integer', required: true },
            slots: { type: 'json', required: true },
            byPlatform: { type: 'json', required: true },
            activeSchedules: { type: 'json', required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args, exec) => {
        exec.signal.throwIfAborted()
        const parsed = channelAccountsInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(
            parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`)
          )
        }
        const res = (await host.toolRegistry.invokeTool(
          'recruit_channel_accounts',
          parsed.data as Record<string, unknown>
        )) as ChannelAccountsToolResult
        const onlineSlots = res.slots.filter(
          (s) => s.state !== 'logged_out' && s.state !== 'intervention_required'
        ).length
        return {
          ok: true,
          count: Math.trunc(res.count),
          onlineSlots,
          slots: toLosslessJson(res.slots),
          byPlatform: toLosslessJson(res.byPlatform),
          activeSchedules: toLosslessJson(res.activeSchedules ?? [])
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: args.platform
          ? `查询${platformNameZh(args.platform)}已配置账号槽位`
          : '查询四平台全部账号槽位与登录状态',
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: ACCOUNT_BOT_PROVISION_TOOL_NAME,
      description:
        '仅限招聘总控 @zp 直接对话使用：为四平台多账号一键热创建或恢复「一账号一专属 Bot」（自动克隆平台精准技能、继承主 Bot 模型并代码级硬锁唯一槽位；严格幂等防重，严禁 @xs、子专员、外部钉钉与定时自动回合调用）。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          description: '可选：限定指定平台；在 mode="all_unbound" 下省略时覆盖全部已启用平台。'
        },
        account: {
          type: 'string',
          description: '可选：指定单个账号槽位 ID、备注名或实名（传此参数默认单槽位补建）。'
        },
        mode: {
          type: 'string',
          enum: ['single', 'all_unbound'],
          description: '可选：single（单槽位）或 all_unbound（批量补建全部未绑副号）。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            mode: { type: 'string', required: true },
            created: { type: 'json', required: true },
            restored: { type: 'json', required: true },
            existing: { type: 'json', required: true },
            failed: { type: 'json', required: true },
            summary: { type: 'string', required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args, exec) => {
        exec.signal.throwIfAborted()
        const execSessionId = extractSessionIdFromExec(exec)
        const res = (await host.toolRegistry.invokeTool(
          ACCOUNT_BOT_PROVISION_TOOL_NAME,
          args,
          {
            ...(execSessionId ? { sessionId: execSessionId } : {}),
            signal: exec.signal
          }
        )) as Record<string, unknown>
        return {
          ok: Boolean(res.ok),
          mode: String(res.mode ?? 'all_unbound'),
          created: toLosslessJson(res.created ?? []),
          restored: toLosslessJson(res.restored ?? []),
          existing: toLosslessJson(res.existing ?? []),
          failed: toLosslessJson(res.failed ?? []),
          summary: String(res.summary ?? '')
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: args.platform
          ? `一键补建${platformNameZh(args.platform)}账号专属 Bot`
          : '一键补建多账号专属 Bot',
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_liepin_whoami',
      description: '只读查询当前猎聘登录账号与企业身份（自动执行人机互斥锁与单向 Cookie 同步）。',
      environment: 'independent',
      // Keep whoami defineTool timeoutMs at #215's 90_000ms (NEVER bloat to 300_000ms)
      timeoutMs: 90_000,
      isConcurrencySafe: () => false,
      parameters: {
        account: ACCOUNT_PARAM_SPEC
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) =>
        invokeCliTool(
          'recruit_liepin_whoami',
          typeof args.account === 'string' && args.account.trim()
            ? { account: args.account.trim() }
            : {},
          exec
        ),
      presentCall: (args) => ({
        card: 'generic',
        title: '猎聘账号身份核验 (whoami)',
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_liepin_jobs',
      description: '只读拉取猎聘在招职位列表与已核账号/企业上下文（自动附带已配置的岗位提示词）。',
      environment: 'independent',
      timeoutMs: 750_000,
      isConcurrencySafe: () => false,
      parameters: {
        account: ACCOUNT_PARAM_SPEC
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderChannelJobsCompact
      },
      execute: async (args, exec) =>
        invokeCliTool(
          'recruit_liepin_jobs',
          typeof args.account === 'string' && args.account.trim()
            ? { account: args.account.trim() }
            : {},
          exec
        ),
      presentCall: (args) => ({
        card: 'generic',
        title: '猎聘在招职位查询 (jobs)',
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_liepin_quota',
      description: '只读查询猎聘商业权益额度（开聊点、简历查看额度与在招职位数）。',
      environment: 'independent',
      timeoutMs: 750_000,
      isConcurrencySafe: () => false,
      parameters: {
        account: ACCOUNT_PARAM_SPEC
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderChannelQuotaCompact
      },
      execute: async (args, exec) =>
        invokeCliTool(
          'recruit_liepin_quota',
          typeof args.account === 'string' && args.account.trim()
            ? { account: args.account.trim() }
            : {},
          exec
        ),
      presentCall: (args) => ({
        card: 'generic',
        title: '猎聘商业额度查询 (quota)',
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_liepin_recommend',
      description:
        '按职位 ID 只读拉取一批猎聘推荐候选人（单账号串行与 15s 节流保护，自动附带岗位提示词与翻页游标进度）。传 resume: true 时沿 SQLite 已保存游标自动续翻下一页，到达末页自动返回 exhausted: true 且不发网络请求。',
      environment: 'independent',
      timeoutMs: 750_000,
      isConcurrencySafe: () => false,
      parameters: {
        account: ACCOUNT_PARAM_SPEC,
        jobId: {
          type: 'string',
          required: true,
          description: '猎聘在招职位 ID（来自 recruit_liepin_jobs）。'
        },
        continuation: {
          type: 'string',
          description: '翻页游标（可选；推荐优先使用 resume: true 自动续翻）。'
        },
        limit: {
          type: 'integer',
          description: '返回候选人数量上限（1~30，默认 10）。'
        },
        resume: {
          type: 'boolean',
          description: '传 true 时沿 SQLite 已保存游标自动续翻下一页，到达末页自动返回 exhausted: true 且不发网络请求。'
        },
        extraInput: {
          type: 'object',
          additionalProperties: true,
          description: '附加已核平台过滤字段（可选 JSON 对象）。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderChannelSourcingCompact
      },
      execute: async (args, exec) => {
        const parsed = recommendInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool('recruit_liepin_recommend', parsed.data as Record<string, unknown>, exec)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `猎聘推荐寻人 (${String(args.jobId ?? '')}${args.resume ? ' · 续翻' : ''})`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_liepin_search',
      description:
        '使用已核平台搜索载荷在猎聘只读检索候选人（单账号串行与 15s 节流保护，自动附带岗位提示词与翻页游标进度）。首页检索 input 示例：{"keywords":"硬件工程师","curPage":0,"keysRelation":"","eduLevelTzCode":"040"}（注意字段为 keywords 而非 keyword，curPage 固定为 0）；逐页续翻推荐传同一筛选条件（不含 curPage / continuation）并加 resume: true，CLI 自动沿 SQLite 游标续翻下一页，末页返回 exhausted: true 且不发网络请求；若手动续页仅传 {"continuation":"<上一页 continuation>"}，切勿与 keywords 或筛选条件混传。',
      environment: 'independent',
      timeoutMs: 750_000,
      isConcurrencySafe: () => false,
      parameters: {
        account: ACCOUNT_PARAM_SPEC,
        jobId: {
          type: 'string',
          required: true,
          description: '工作区已配置的猎聘在招职位 ID（来自 recruit_liepin_jobs）。'
        },
        input: {
          type: 'object',
          additionalProperties: true,
          required: true,
          description:
            '平台搜索条件 JSON 对象。首页示例：{"keywords":"硬件工程师","curPage":0,"keysRelation":"","eduLevelTzCode":"040"}（字段为 keywords 而非 keyword，curPage 固定为 0，支持 activeStatus、workyears 等平台字段）；传 resume: true 自动续翻时传相同筛选条件（不带 curPage / continuation）。'
        },
        resume: {
          type: 'boolean',
          description:
            '传 true 时沿同一查询条件的 SQLite 已保存游标自动续翻下一页（请勿与 curPage / continuation 同传），到达末页自动返回 exhausted: true 且不发网络请求。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderChannelSourcingCompact
      },
      execute: async (args, exec) => {
        const parsed = searchInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool('recruit_liepin_search', parsed.data as Record<string, unknown>, exec)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `猎聘条件检索 (${String(args.jobId ?? '')}${args.resume ? ' · 续翻' : ''})`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_liepin_resume',
      description:
        '只读查看猎聘候选人在线简历详情（默认 execute=false 零网络预览；传 execute=true 联网读取并受本地 view 预算上限控制）。注意：execute=true 需要工作区 authorization 包含 resume 权限，未授权时返回 ACTION_AUTHORIZATION_REQUIRED，必须如实汇报并严禁擅自绕过或修改授权。',
      environment: 'independent',
      timeoutMs: 750_000,
      isConcurrencySafe: () => false,
      parameters: {
        account: ACCOUNT_PARAM_SPEC,
        input: {
          type: 'object',
          additionalProperties: true,
          required: true,
          description:
            '简历查询载荷 JSON 对象，示例：{"requestId":"req-001","jobId":"<职位ID>","candidateRef":"lp_xxx","roundId":"<可选轮次ID>"}。同轮同岗已核快照直接复用不再联网。'
        },
        execute: {
          type: 'boolean',
          description:
            '是否确认消耗一次本地 view 上限并联网读取（默认 false 仅零网络预览）。传 true 需工作区 authorization 含 resume 权限；若返回 ACTION_AUTHORIZATION_REQUIRED 不得擅自绕过。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = resumeInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool('recruit_liepin_resume', parsed.data as Record<string, unknown>, exec)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `猎聘在线简历查看${args.execute ? ' (execute)' : ' (preview)'}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_liepin_attachments',
      description:
        '只读查看猎聘候选人会话附件元数据快照（底层命令 recruit-liepin attachments，严格只读、绝不扣点索要附件），并可按需下载已收到的本人原件（download）核验 SHA-256。',
      environment: 'independent',
      timeoutMs: 780_000,
      isConcurrencySafe: () => false,
      parameters: {
        account: ACCOUNT_PARAM_SPEC,
        candidateRef: {
          type: 'string',
          description: '可选：本地账本中的候选人引用 ID（lp_ 开头）；缺省时只读查询会话附件元数据列表。'
        },
        attachmentMessageId: {
          type: 'string',
          description: '可选：附件所在的会话消息 ID，仅查该条消息的附件快照。'
        },
        downloadInput: {
          type: 'object',
          additionalProperties: true,
          description: '可选：本人原件下载载荷 JSON 对象（仅下载已收到原件，绝不发起索要）。'
        },
        executeDownload: {
          type: 'boolean',
          description: '是否实际下载已收到的本人原件（默认 false 仅预览）。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = attachmentsInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool(
          'recruit_liepin_attachments',
          parsed.data as Record<string, unknown>,
          exec
        )
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `猎聘本人附件原件查询${args.candidateRef ? ` (${String(args.candidateRef)})` : ''}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_round_save_review',
      description:
        '将结构化 AI 初筛结果经 Zod Schema 校验、原文 sourceQuote 逐字溯源及缺项防幻觉校验后落盘至 .workbench/rounds/<roundId>/review-candidates.json。默认按 uid 增量合并落盘（mergeMode="merge"），绝不覆盖同轮已保存候选人；每次调用最多落盘 5 位候选人（建议 3–5 人/批分批保存），严禁一次性塞入 10–20 人导致模型输出 token 上限截断！优先只落盘已调用 recruit_channel_resume 读取完整在线简历全文或已下载本人附件原件的候选人。attachment 与 pushState 均为可选，宿主机自动从本地留痕人才库挂载已核本人原件与真实推送状态（切勿伪造占位值）；已定稿并开启自动推知遇的岗位判 recommend 且具已核原件时由宿主机自动受控推送，未开启则绝不自动推送。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      parameters: {
        roundId: {
          type: 'string',
          required: true,
          description: '本轮审阅唯一 ID（1~120 字符，仅字母数字下划线连字符点号）。'
        },
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          description: '来源招聘平台（必填；专属平台专员省略时由宿主机自动按绑定平台补齐）。'
        },
        account: ACCOUNT_PARAM_SPEC,
        jobContext: {
          type: 'object',
          additionalProperties: true,
          required: true,
          description:
            '职位上下文对象（必填 title 与 key；若仅传 jobId 将自动回退为 key，可选 requirements、recruitmentType）。',
          properties: {
            key: {
              type: 'string',
              description: '岗位唯一标识 key（推荐使用平台 jobId/jobNumber 或岗位提示词 jobKey；省略时自动回退 jobId 或 title）。'
            },
            jobId: {
              type: 'string',
              description: '可选：平台职位 ID（未传 key 时自动回退为 key）。'
            },
            title: {
              type: 'string',
              required: true,
              description: '目标岗位名称。'
            },
            requirements: {
              type: 'string',
              description: '可选：本轮评审核心岗位要求摘要。'
            },
            recruitmentType: {
              type: 'string',
              enum: ['social', 'campus', 'unknown'],
              description: '可选：社招/校招分类。'
            }
          }
        },
        candidates: {
          type: 'array',
          required: true,
          description:
            '结构化候选人初筛结果数组（建议每批 3–5 人，最多 5 人/批；多次调用同 roundId 按 uid 增量合并）。attachment 与 pushState 均可省略，由宿主机自动从磁盘回填。',
          items: {
            type: 'object',
            additionalProperties: true,
            properties: {
              uid: {
                type: 'string',
                required: true,
                description: '候选人唯一 ID（来自 recruit_channel_resume / recruit_calibration_list 等工具返回）。'
              },
              name: {
                type: 'string',
                required: true,
                description: '候选人姓名。'
              },
              decision: {
                type: 'string',
                required: true,
                enum: ['recommend', 'review', 'reject'],
                description: 'AI 初筛结论：recommend（推荐）、review（待核）、reject（淘汰）。'
              },
              score: {
                type: 'number',
                required: true,
                description: 'AI 综合匹配分（0~100）。'
              },
              summary: {
                type: 'string',
                required: true,
                description: '一句话核心初筛结论摘要。'
              },
              evidence: {
                type: 'array',
                description: '逐字溯源证据列表（每条 sourceQuote 必须是简历原文逐字子串）。',
                items: {
                  type: 'object',
                  additionalProperties: true,
                  properties: {
                    claim: {
                      type: 'string',
                      required: true,
                      description: '命中的岗位要点或能力结论。'
                    },
                    sourceQuote: {
                      type: 'string',
                      required: true,
                      description: '简历原文中的逐字摘录片段。'
                    }
                  }
                }
              },
              gaps: {
                type: 'array',
                description: '缺项、风险点或简历未体现的待核项列表（无缺项可传 []）。',
                items: { type: 'string' }
              },
              draftReason: {
                type: 'string',
                description: '可选：推荐/待核理由草稿（省略时自动沿用 summary）。'
              },
              sourcingChannel: {
                type: 'string',
                enum: ['recommend', 'search', 'im'],
                description: '可选：来源渠道（recommend/search/im）。'
              },
              currentTitle: { type: 'string', description: '可选：当前/最近职位。' },
              company: { type: 'string', description: '可选：当前/最近公司。' },
              salary: { type: 'string', description: '可选：期望薪资。' },
              experienceYears: { type: 'string', description: '可选：工作年限。' },
              education: { type: 'string', description: '可选：学历/毕业院校。' },
              city: { type: 'string', description: '可选：所在城市。' },
              communicationConfirmations: {
                type: 'array',
                description:
                  '可选（最多 12 条）：站内沟通中候选人本人回复且简历未体现的关键补证（实操经历/技能/证书/薪资/到岗/地点/在职状态）。每条必填 topic/label/conclusion/candidateQuote（候选人原话摘录 2–300 字，严禁脑补或留空），严禁包含手机号/微信号/邮箱/身份证号；未证实项放 gaps。',
                items: {
                  type: 'object',
                  additionalProperties: true,
                  properties: {
                    topic: {
                      type: 'string',
                      required: true,
                      enum: [
                        'experience',
                        'skill',
                        'certificate',
                        'salary',
                        'availability',
                        'location',
                        'employment',
                        'other'
                      ],
                      description: '补证主题分类。'
                    },
                    label: {
                      type: 'string',
                      required: true,
                      description: '1–40 字短标签（如「叉车操作证」「五轴立加编程」）。'
                    },
                    conclusion: {
                      type: 'string',
                      required: true,
                      description: '1–200 字客观核实结论（脱敏后不少于 2 字）。'
                    },
                    candidateQuote: {
                      type: 'string',
                      required: true,
                      description: '2–300 字候选人站内聊天原话逐字摘录（必填，严禁编造或留空，禁含联系方式）。'
                    },
                    verifiedAt: {
                      type: 'string',
                      description: '可选：核实时间（ISO-8601 或 YYYY-MM-DD）。'
                    },
                    platform: {
                      type: 'string',
                      enum: ['boss', 'zhilian', 'liepin', '51job', 'hr'],
                      description: '可选：来源平台标识。'
                    }
                  }
                }
              },
              handoffProfile: {
                type: 'object',
                additionalProperties: true,
                description:
                  '可选：结构化交接画像（employment/salary/availability/location/contactStatus/tags），严禁包含明文手机号/邮箱/微信号。',
                properties: {
                  employment: { type: 'string', description: '可选：在职状态（如在职-考虑机会）。' },
                  salary: { type: 'string', description: '可选：期望薪资。' },
                  availability: { type: 'string', description: '可选：最快到岗时间。' },
                  location: { type: 'string', description: '可选：意向工作城市/出差意愿。' },
                  contactStatus: { type: 'string', description: '可选：附件/联系状态说明（禁含明文手机号/邮箱）。' },
                  tags: {
                    type: 'array',
                    items: { type: 'string' },
                    description: '可选：最多 12 个短标签。'
                  }
                }
              },
              attachment: {
                type: 'object',
                additionalProperties: true,
                description: '可选（建议省略）：宿主机自动从留痕人才库挂载已核本人原件，请勿传伪造占位值。'
              },
              pushState: {
                type: 'object',
                additionalProperties: true,
                description: '可选（建议省略）：宿主机自动保留真实知遇推送状态，请勿传伪造占位值。'
              }
            }
          }
        },
        mergeMode: {
          type: 'string',
          enum: ['merge', 'replace'],
          description:
            '默认 merge（按 uid 增量合并进同 roundId，不覆盖已落盘候选人，支持分批 3-5 人落盘避免超输出 token 上限）；传 replace 时整轮覆盖。'
        }
      },
      output: {
        schema: SAVE_REVIEW_OUTPUT_SCHEMA,
        render: (_args, value) => {
          const obj = (value ?? {}) as Record<string, unknown>
          const grounding = (obj.grounding ?? {}) as Record<string, unknown>
          const mode = String(obj.mergeMode ?? 'merge')
          const batchCount = Number(obj.batchSavedCount ?? obj.candidateCount ?? 0)
          const totalCount = Number(obj.totalRoundCandidateCount ?? obj.candidateCount ?? 0)
          const batchList = Array.isArray(obj.batchCandidates)
            ? (obj.batchCandidates as Array<Record<string, unknown>>)
            : []
          const downgraded = Array.isArray(grounding.downgradedUids)
            ? (grounding.downgradedUids as unknown[]).map(String)
            : []

          const lines = [
            `已落盘审阅轮次 ${String(obj.roundId ?? '')}（模式：${mode}｜本批保存 ${batchCount} 人｜本轮累计 ${totalCount} 人）`,
            `文件：${String(obj.filePath ?? '')}`,
            `原文溯源：${String(grounding.totalQuotesMatched ?? 0)}/${String(grounding.totalQuotesChecked ?? 0)} 命中，剔除 ${String(grounding.totalStrippedQuotes ?? 0)} 条未命中引用${downgraded.length > 0 ? `，自动降级待核：${downgraded.join(', ')}` : ''}`
          ]
          if (batchList.length > 0) {
            lines.push('本批落盘明细：')
            for (const c of batchList) {
              lines.push(
                `- ${String(c.uid ?? '')} | ${String(c.name ?? '')} | ${String(c.decision ?? '')} | ${String(c.score ?? 0)}分`
              )
            }
          }
          return [{ type: 'text', text: lines.join('\n') }]
        }
      },
      execute: async (args, exec) => {
        exec.signal.throwIfAborted()
        const parsed = saveReviewInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const execSessionId = extractSessionIdFromExec(exec)
        const activeDelivery = host.roundProgressTracker.getActiveDeliveryForSession(
          normalizeTrackerSessionKey(execSessionId)
        )
        const saved = (await host.toolRegistry.invokeTool(
          'recruit_round_save_review',
          parsed.data as Record<string, unknown>,
          {
            ...(execSessionId ? { sessionId: execSessionId } : {}),
            ...(activeDelivery
              ? {
                  deliveryId: activeDelivery.deliveryId,
                  deliveryStartedAtMs: activeDelivery.startedAtMs
                }
              : {}),
            signal: exec.signal
          }
        )) as SaveReviewToolResult
        return formatLosslessSaveReviewResult(saved)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `保存 AI 初筛审阅轮次 (${String(args.roundId ?? '')})`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_job_prompt_get',
      description:
        '本地零网络读取 HR 在「岗位提示词」中保存的岗位专属筛选指令（不触发平台网络请求、不占用渠道互斥锁）。单岗查询（传 jobId 或 jobTitle）统一从 matched 读取命中岗位（items 默认为空数组、count=1；未命中时在 availableJobs 返回含 jobKey/version/calibrationStatus 的轻量索引）；全量列表查询（均不传或显式传 includeAll: true）统一从 items 读取。',
      environment: 'independent',
      timeoutMs: 10_000,
      isConcurrencySafe: () => true,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job', 'all'],
          description: '可选：招聘平台标识（猎聘试点默认 liepin，传 all 或留空表示匹配全平台）。'
        },
        account: ACCOUNT_PARAM_SPEC,
        jobId: {
          type: 'string',
          description: '可选：平台职位 ID（优先于岗位名称精准匹配）。'
        },
        jobTitle: {
          type: 'string',
          description: '可选：岗位名称（当未命中 jobId 或仅按岗位名配置时回退匹配）。'
        },
        includeAll: {
          type: 'boolean',
          description: '可选：传 jobId/jobTitle 单岗查询时默认仅返回命中岗位（不附带全量列表）；仅显式传 true 时附带全量配置。'
        }
      },
      output: {
        schema: JOB_PROMPT_GET_OUTPUT_SCHEMA,
        render: (_args, value) => {
          const obj = (value ?? {}) as Record<string, unknown>
          const matched =
            obj.matched && typeof obj.matched === 'object' && !Array.isArray(obj.matched)
              ? (obj.matched as Record<string, unknown>)
              : null
          const items = Array.isArray(obj.items)
            ? (obj.items as Array<Record<string, unknown>>)
            : []

          const formatRecordKeywordsLine = (rec: Record<string, unknown>): string | null => {
            const pk = asObj(rec.platformKeywords)
            if (!pk) return null
            const parts: string[] = []
            for (const plat of ['liepin', 'boss', 'zhilian', '51job'] as const) {
              const arr = pk[plat]
              if (Array.isArray(arr) && arr.length > 0) {
                const label = PLATFORM_DISPLAY_LABELS[plat]
                if (plat === 'zhilian' && Array.isArray(rec.zhilianSearchKeywords) && rec.zhilianSearchKeywords.length > 0) {
                  parts.push(`${label}（单短词展开）：${rec.zhilianSearchKeywords.map(String).join('、')}`)
                } else {
                  parts.push(`${label}：${arr.map(String).join('、')}`)
                }
              }
            }
            return parts.length > 0 ? `平台检索关键词：${parts.join(' | ')}` : null
          }

          const formatMetaSuffix = (rec: Record<string, unknown>): string => {
            const ver =
              typeof rec.version === 'number' && Number.isFinite(rec.version)
                ? `v${Math.trunc(rec.version)}`
                : ''
            const st =
              typeof rec.calibrationStatus === 'string' && rec.calibrationStatus
                ? calibrationStatusCn(rec.calibrationStatus)
                : ''
            const parts = [st, ver].filter(Boolean)
            return parts.length > 0 ? ` [${parts.join(' · ')}]` : ''
          }

          const lines: string[] = []
          const availableJobs = Array.isArray(obj.availableJobs)
            ? (obj.availableJobs as Array<Record<string, unknown>>)
            : []
          if (matched) {
            const idPart = matched.jobId ? ` (jobId: ${String(matched.jobId)})` : ''
            lines.push(
              `【命中岗位提示词 · ${String(matched.jobTitle ?? '')}${idPart}${formatMetaSuffix(matched)}】（完整内容见下方 JSON）`
            )
            const kwLine = formatRecordKeywordsLine(matched)
            if (kwLine) lines.push(kwLine)
          } else if (availableJobs.length > 0 && !obj.hasPrompt) {
            lines.push('当前查询岗位尚未配置「岗位提示词」，已配置的其他岗位索引如下：')
            for (const item of availableJobs) {
              const idPart = item.jobId ? ` (jobId: ${String(item.jobId)})` : ''
              lines.push(`- ${String(item.jobTitle ?? '')}${idPart}`)
            }
          } else if (items.length > 0 && !obj.hasPrompt) {
            lines.push('当前查询岗位尚未配置「岗位提示词」，已配置的其他岗位提示词如下：')
            for (const item of items) {
              const idPart = item.jobId ? ` (jobId: ${String(item.jobId)})` : ''
              lines.push(`- ${String(item.jobTitle ?? '')}${idPart}${formatMetaSuffix(item)}`)
            }
          } else if (items.length > 0) {
            lines.push(`【已配置岗位提示词（共 ${items.length} 个岗位，详见下方 JSON）】`)
            for (const item of items) {
              const idPart = item.jobId ? ` (jobId: ${String(item.jobId)})` : ''
              const kwLine = formatRecordKeywordsLine(item)
              lines.push(
                `- ${String(item.jobTitle ?? '')}${idPart}${formatMetaSuffix(item)}${kwLine ? ` · ${kwLine}` : ''}`
              )
            }
          } else {
            lines.push('当前尚未配置任何「岗位提示词」。')
          }

          return [
            {
              type: 'text',
              text: `${lines.join('\n')}\n\n${JSON.stringify(value)}`
            }
          ]
        }
      },
      execute: async (args, exec) => {
        exec.signal.throwIfAborted()
        const parsed = jobPromptGetInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const execSessionId = extractSessionIdFromExec(exec)
        const callerBotHandle = extractCallerBotHandleFromExec(exec)
        const res = (await host.toolRegistry.invokeTool(
          'recruit_job_prompt_get',
          parsed.data as Record<string, unknown>,
          {
            ...(execSessionId ? { sessionId: execSessionId } : {}),
            ...(callerBotHandle ? { callerBotHandle } : {}),
            signal: exec.signal
          }
        )) as JobPromptGetToolResult
        return formatLosslessJobPromptGetResult(res)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `读取岗位提示词${args.jobTitle ? ` (${String(args.jobTitle)})` : args.jobId ? ` (${String(args.jobId)})` : ''}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_liepin_cursors',
      description:
        '本地零网络查询或重置猎聘 SQLite 断点续翻游标进度（不发网络请求、不占用猎聘渠道互斥锁）。默认返回所有岗位与渠道的已翻页数、累计见人数与是否末页；传 jobId/channel 可按岗位或渠道筛选，传 reset: true 可重置对应游标。',
      environment: 'independent',
      timeoutMs: 15_000,
      isConcurrencySafe: () => true,
      parameters: {
        account: ACCOUNT_PARAM_SPEC,
        jobId: {
          type: 'string',
          description: '可选：按猎聘职位 ID 过滤或重置游标。'
        },
        channel: {
          type: 'string',
          enum: ['recommend', 'search'],
          description: '可选：按寻聘通道（recommend 或 search）过滤或重置游标。'
        },
        reset: {
          type: 'boolean',
          description: '可选：传 true 时重置匹配的本地 SQLite 游标（零网络，下次寻聘将从第 1 页重新开始）。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: (args, value) => {
          const obj = value && typeof value === 'object' && !Array.isArray(value) ? value : null
          const dataObj =
            obj?.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
              ? (obj.data as Record<string, unknown>)
              : null
          const cursors = Array.isArray(dataObj?.cursors)
            ? (dataObj.cursors as Array<Record<string, unknown>>)
            : null
          const lines: string[] = []
          if (args.reset === true) {
            lines.push('【猎聘 SQLite 游标重置完成（零网络）】')
          } else if (cursors) {
            if (cursors.length === 0) {
              lines.push('【猎聘 SQLite 游标进度】当前无已保存的翻页游标记录。')
            } else {
              lines.push(`【猎聘 SQLite 游标进度（共 ${cursors.length} 条）】`)
              for (const row of cursors) {
                const jobId = String(row.jobId ?? '-')
                const cmd = String(row.command ?? row.channel ?? '-')
                const pages = Number(row.pagesScannedTotal ?? row.pagesScanned ?? 0)
                const seen = Number(row.totalItemsSeen ?? row.itemsSeen ?? 0)
                const status = row.exhausted === true ? '已末页(exhausted)' : '可续翻'
                const summary = row.querySummary ? ` [${String(row.querySummary)}]` : ''
                lines.push(`- jobId=${jobId} ${cmd}${summary}：已翻 ${pages} 页 / 见 ${seen} 人 · ${status}`)
              }
            }
          }
          const prefix = lines.length > 0 ? `${lines.join('\n')}\n\n` : ''
          return [
            {
              type: 'text',
              text: `${prefix}${JSON.stringify(value, null, 2)}`
            }
          ]
        }
      },
      execute: async (args, exec) => {
        const parsed = liepinCursorsInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool('recruit_liepin_cursors', parsed.data as Record<string, unknown>, exec)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `猎聘本地游标${args.reset ? '重置' : '进度查询'}${args.jobId ? ` (${String(args.jobId)})` : ''}`,
        kind: 'other',
        rawInput: args
      })
    },
    /* ======================== 8 Unified Multi-Platform Tools ======================== */
    {
      name: 'recruit_channel_whoami',
      description:
        '跨平台只读核验登录账号与企业身份（支持 liepin / boss / zhilian / 51job，自动执行渠道互斥锁与单向 Cookie 同步）。',
      environment: 'independent',
      // Keep whoami defineTool timeoutMs at #215's 90_000ms (NEVER bloat to 300_000ms)
      timeoutMs: 90_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        forceFresh: {
          type: 'boolean',
          description: '可选：传 true 跳过 120s 内存缓存强制在线复核身份（默认 false，直接复用本次入场已核身份）。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = channelWhoamiInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool('recruit_channel_whoami', parsed.data as Record<string, unknown>, exec)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}账号身份核验 (whoami)`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_jobs',
      description:
        '跨平台只读拉取在招职位列表（支持 liepin / boss / zhilian / 51job），自动同步在招/下架状态并附带「岗位提示词」。',
      environment: 'independent',
      timeoutMs: 750_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        page: {
          type: 'integer',
          description: '可选：页码（智联支持，默认 1）。'
        },
        states: {
          type: 'string',
          description: '可选：职位状态筛选（智联支持，如 RELEASED,WITHDRAWN）。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderChannelJobsCompact
      },
      execute: async (args, exec) => {
        const parsed = channelJobsInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool('recruit_channel_jobs', parsed.data as Record<string, unknown>, exec)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}在招职位查询 (jobs)`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_quota',
      description:
        '跨平台只读查询商业权益额度（支持 liepin / boss / zhilian / 51job，51job 可选传 candidateRef 核验单人权益）。',
      environment: 'independent',
      timeoutMs: 750_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        candidateRef: {
          type: 'string',
          description: '可选：51job 核验单人权益时传入 candidateRef。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderChannelQuotaCompact
      },
      execute: async (args, exec) => {
        const parsed = channelQuotaInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool('recruit_channel_quota', parsed.data as Record<string, unknown>, exec)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}商业额度查询 (quota)`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_recommend',
      description:
        '跨平台只读拉取岗位推荐候选人（支持 liepin / boss / zhilian / 51job，自动附带岗位提示词与标准化 candidateRef/uid/platform）。传 resume: true 时沿本地游标续翻下一页，末页返回 exhausted: true 且不发网络请求。',
      environment: 'independent',
      timeoutMs: 750_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        jobId: {
          type: 'string',
          required: true,
          description: '在招职位 ID / jobNumber（来自 recruit_channel_jobs）。'
        },
        continuation: {
          type: 'string',
          description: '可选：翻页游标（推荐优先传 resume: true 自动续翻）。'
        },
        limit: {
          type: 'integer',
          description: '可选：本页数量上限（1~50）。'
        },
        maxPages: {
          type: 'integer',
          description: '可选：BOSS 最大翻页数（1~20）。'
        },
        startPage: {
          type: 'integer',
          description: '可选：起始页码（BOSS 使用）。'
        },
        pageNo: {
          type: 'integer',
          description: '可选：页码（智联推荐从 0 开始）。'
        },
        resume: {
          type: 'boolean',
          description: '传 true 时沿本地已保存游标自动续翻下一页。'
        },
        localOffset: {
          type: 'integer',
          description: '可选：当上页存在未展示新卡（unshownFreshCount > 0）时，传入返回的 nextLocalOffset 零网络续评本页剩余新卡。'
        },
        batchToken: {
          type: 'string',
          description: '可选：与 localOffset 搭配传入的批次令牌（来自上一次返回结果的 data.batchToken），用于在同查询多页并存时精确续评指定批次。'
        },
        input: {
          type: 'object',
          additionalProperties: true,
          description: '可选：附加平台过滤条件 JSON 对象（与 extraInput 等效，支持 filters）。'
        },
        extraInput: {
          type: 'object',
          additionalProperties: true,
          description: '可选：附加平台过滤条件 JSON 对象。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderChannelSourcingCompact
      },
      execute: async (args, exec) => {
        const parsed = channelRecommendInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool(
          'recruit_channel_recommend',
          parsed.data as Record<string, unknown>,
          exec
        )
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}推荐寻人 (${String(args.jobId ?? '')}${args.resume ? ' · 续翻' : ''})`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_search',
      description:
        '跨平台只读条件搜索候选人（支持 liepin / boss / zhilian / 51job，自动附带岗位提示词与标准化 candidateRef/uid/platform）。传 schemaOnly: true 时零网络返回平台筛选字段白名单与字典，禁止翻源码猜测字段。',
      environment: 'independent',
      timeoutMs: 750_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        jobId: {
          type: 'string',
          description: '在招职位 ID / jobNumber（schemaOnly=true 时可省略）。'
        },
        keyword: {
          type: 'string',
          description:
            '可选：搜索关键词。全岗位通用策略：每次只传 1 个独立特殊经验/核心技术短词（如「低温」「超导」「核磁」「真空」「STM32」），严禁多词拼接或混入硕士/校招/27届/工程师等泛词；智联默认全国、不限活跃、每页 50 条、sort="匹配优先"（硬见底后请补跑 sort="综合排序" 去重并集，绝不因相关性低提前停翻）。'
        },
        input: {
          type: 'object',
          additionalProperties: true,
          description:
            '可选：平台搜索条件 JSON 对象。智联筛选项（如 education/educations/schoolTypes/schoolNatures/isUnified/expectedCityIds/workYears/activeTime/sort）可放 filters 内或平铺传入，宿主机均会自动规范化归入 filters（智联默认 expectedCityIds=[]、activeTime="不限"、sort="匹配优先"）。'
        },
        limit: {
          type: 'integer',
          description: '可选：返回数量上限（1~50）。'
        },
        maxPages: {
          type: 'integer',
          description: '可选：BOSS 最大翻页数（1~20）。'
        },
        startPage: {
          type: 'integer',
          description: '可选：BOSS 起始页码。'
        },
        pageNo: {
          type: 'integer',
          description: '可选：智联搜索页码（从 1 开始）。'
        },
        resume: {
          type: 'boolean',
          description: '传 true 时沿本地已保存游标续翻下一页。'
        },
        localOffset: {
          type: 'integer',
          description: '可选：当上页存在未展示新卡（unshownFreshCount > 0）时，传入返回的 nextLocalOffset 零网络续评本页剩余新卡。'
        },
        batchToken: {
          type: 'string',
          description: '可选：与 localOffset 搭配传入的批次令牌（来自上一次返回结果的 data.batchToken），用于在同查询多页并存时精确续评指定批次。'
        },
        schemaOnly: {
          type: 'boolean',
          description: '传 true 时零网络返回该平台 search schema 合法字段白名单与字典。'
        },
        allowUnslicedWidePool: {
          type: 'boolean',
          description: '可选：明确需放宽无切片大池（>5000）复查时传 true。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderChannelSourcingCompact
      },
      execute: async (args, exec) => {
        const parsed = channelSearchInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool('recruit_channel_search', parsed.data as Record<string, unknown>, exec)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: args.schemaOnly
          ? `${platformNameZh(args.platform)}搜索 Schema 查询`
          : `${platformNameZh(args.platform)}条件检索 (${String(args.jobId ?? '')}${args.resume ? ' · 续翻' : ''})`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_resume',
      description:
        '跨平台单人只读读取候选人完整在线简历全文（支持 liepin / boss / zhilian / 51job；严禁批量查看；打招呼前必读）。成功后自动 100% 无损归档至本地留痕人才库并精简渲染输出防止上下文膨胀。',
      environment: 'independent',
      timeoutMs: 750_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        input: {
          type: 'object',
          additionalProperties: true,
          description: '可选：平台简历查询载荷 JSON 对象（如 BOSS 的 candidate 对象、智联的 resumeNumber/resumeK/resumeT、猎聘/51job 的 requestId/jobId/candidateRef）。'
        },
        candidateRef: {
          type: 'string',
          description: '可选：候选人标准化 candidateRef（来自推荐/搜索列表）。'
        },
        jobId: {
          type: 'string',
          description: '可选：职位 ID / jobNumber。'
        },
        requestId: {
          type: 'string',
          description: '可选：猎聘 / 51job 幂等请求 ID。'
        },
        execute: {
          type: 'boolean',
          description: '猎聘 / 51job 传 true 联网读取在线简历详情；BOSS / 智联忽略此项（默认只读读取）。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderChannelResumeCompact
      },
      execute: async (args, exec) => {
        const parsed = channelResumeInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool('recruit_channel_resume', parsed.data as Record<string, unknown>, exec)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}在线简历查看${args.execute ? ' (execute)' : ''}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_attachments',
      description:
        '跨平台只读查询候选人本人附件原件元数据或会话列表（支持 liepin / boss / zhilian / 51job；严禁扣点索要附件）。',
      environment: 'independent',
      timeoutMs: 780_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        mode: {
          type: 'string',
          enum: ['attachments', 'conversations'],
          description: '查询模式：attachments（默认，附件元数据）或 conversations（会话列表）。'
        },
        candidateRef: {
          type: 'string',
          description: '可选：候选人 candidateRef。'
        },
        uid: {
          type: 'string',
          description: '可选：候选人平台原始 UID（BOSS 查附件必填）。'
        },
        jobId: {
          type: 'string',
          description: '可选：按职位 ID 过滤会话或附件。'
        },
        attachmentMessageId: {
          type: 'string',
          description: '可选：猎聘附件消息 ID。'
        },
        src: {
          type: 'integer',
          description: '可选：BOSS friendSource。'
        },
        limit: {
          type: 'integer',
          description: '可选：会话列表数量上限。'
        },
        offset: {
          type: 'integer',
          description: '可选：会话列表偏移量。'
        },
        maxPages: {
          type: 'integer',
          description: '可选：BOSS 附件历史最大翻页数。'
        },
        input: {
          type: 'object',
          additionalProperties: true,
          description: '可选：附加平台 JSON 参数对象（如智联 attachments/conversations 输入）。'
        },
        downloadInput: {
          type: 'object',
          additionalProperties: true,
          description: '可选：猎聘本人原件下载载荷对象。'
        },
        executeDownload: {
          type: 'boolean',
          description: '可选：是否确认下载已收到原件（默认 false）。'
        },
        force: {
          type: 'boolean',
          description: '可选：传 true 强制绕过未建会话/近期无新来信的零网络门禁（默认 false）。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = channelAttachmentsInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool(
          'recruit_channel_attachments',
          parsed.data as Record<string, unknown>,
          exec
        )
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}${args.mode === 'conversations' ? '会话列表查询' : '本人附件原件查询'}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_cursors',
      description:
        '跨平台本地零网络查询或重置断点续翻游标进度（支持 liepin / boss / zhilian / 51job，不发网络请求、不占用渠道互斥锁）。',
      environment: 'independent',
      timeoutMs: 15_000,
      isConcurrencySafe: () => true,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        jobId: {
          type: 'string',
          description: '可选：按职位 ID / jobNumber 筛选或重置游标。'
        },
        channel: {
          type: 'string',
          enum: ['recommend', 'search'],
          description: '可选：按寻聘通道（recommend 或 search）筛选或重置游标。'
        },
        reset: {
          type: 'boolean',
          description: '可选：传 true 重置匹配游标（零网络）。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: (args, value) => {
          const label = platformNameZh(args.platform)
          const obj = value && typeof value === 'object' && !Array.isArray(value) ? value : null
          const dataObj =
            obj?.data && typeof obj.data === 'object' && !Array.isArray(obj.data)
              ? (obj.data as Record<string, unknown>)
              : null
          const cursors = Array.isArray(dataObj?.cursors)
            ? (dataObj.cursors as Array<Record<string, unknown>>)
            : null
          const lines: string[] = []
          if (args.reset === true) {
            lines.push(`【${label}本地游标重置完成（零网络）】`)
          } else if (cursors) {
            if (cursors.length === 0) {
              lines.push(`【${label}本地游标进度】当前无已保存的翻页游标记录。`)
            } else {
              lines.push(`【${label}本地游标进度（共 ${cursors.length} 条）】`)
              for (const row of cursors) {
                const jobId = String(row.jobId ?? row.jobNumber ?? '-')
                const cmd = String(row.command ?? row.channel ?? row.source ?? '-')
                const pages = Number(row.pagesScannedTotal ?? row.pagesScanned ?? row.distinctPages ?? 0)
                const seen = Number(row.totalItemsSeen ?? row.itemsSeen ?? row.totalCount ?? 0)
                const status = row.exhausted === true ? '已末页(exhausted)' : '可续翻'
                lines.push(`- jobId=${jobId} ${cmd}：已翻 ${pages} 页 / 见 ${seen} 人 · ${status}`)
              }
            }
          }
          const prefix = lines.length > 0 ? `${lines.join('\n')}\n\n` : ''
          return [{ type: 'text', text: `${prefix}${JSON.stringify(value, null, 2)}` }]
        }
      },
      execute: async (args, exec) => {
        const parsed = channelCursorsInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool(
          'recruit_channel_cursors',
          parsed.data as Record<string, unknown>,
          exec
        )
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}本地游标${args.reset ? '重置' : '进度查询'}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_inbox',
      description:
        '跨平台只读拉取未读沟通/收件箱候选人名单（支持 liepin / boss / zhilian / 51job；智联支持 tab/tag/tags/customLabel/jobId/contact/contacts/messageTime/chatStatus/before 筛选；自动执行渠道互斥锁与单向 Cookie 同步，触发审阅台实时状态并精简返回关键字段避免上下文膨胀）。严禁绕开本工具与 recruit_channel_resume 写脚本抓小批量未读简历。',
      environment: 'independent',
      timeoutMs: 750_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        tab: {
          type: 'string',
          description: '可选：聊天顶部状态筛选（如 全部/新招呼/我发起对方未回复/沟通中/已约面/不合适/收藏/已获取电话/已获取微信 或 DEFAULT_*）。'
        },
        tag: {
          type: 'string',
          description: '可选：单个或逗号分隔的聊天标签筛选（如 已获取电话/待回复/对方考虑中/LABEL_<id>）。'
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：多个聊天标签数组。'
        },
        customLabel: {
          type: 'string',
          description: '可选：按当前账号自定义标签名动态解析筛选（im/filter/list）。'
        },
        jobId: {
          type: 'string',
          description: '可选：按职位 jobNumber / jobId 筛选。'
        },
        contact: {
          type: 'string',
          description: '可选：联系方式筛选（如 已获取电话/未获取电话/已获取微信/未获取微信）。'
        },
        contacts: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：多个联系方式筛选项数组。'
        },
        messageTime: {
          type: 'string',
          description: '可选：消息时间范围（今天/最近3天/最近7天/最近30天/超过30天）。'
        },
        chatStatus: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：聊天状态多选数组（如 同事未沟通/同事已沟通/对方已读未回复/对方未读）。'
        },
        before: {
          type: 'string',
          description: '可选：此前 inbox 快照路径，用于对比新增/已读离开的变化。'
        },
        input: {
          type: 'object',
          additionalProperties: true,
          description: '可选：兼容传给平台 CLI `inbox --input` 的筛选载荷对象。'
        },
        resume: {
          type: 'boolean',
          description: '可选：传 true 沿本地游标续翻下一页未读沟通名单。'
        },
        incremental: {
          type: 'boolean',
          description: '可选：是否启用增量水位线快扫（存在 24h 内基线时默认 true，显著提速且不漏简历）。'
        },
        full: {
          type: 'boolean',
          description: '可选：传 true 强制执行全量未读扫描（忽略增量水位线）。'
        },
        maxHydrate: {
          type: 'number',
          description: '可选：BOSS 增量收件箱模式下最多水合的联系人数（1–1000，默认 30）。'
        },
        mode: {
          type: 'string',
          enum: ['reconcile', 'incremental', 'full'],
          description: '可选：收件对账模式（默认 reconcile：四平台统一快扫 + 本地游标 + 72h 账本兜底 + 跨岗附件零遗弃；也支持 incremental / full）。'
        },
        targetJobIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：当前主招岗位 ID 列表；扫描仍覆盖全账号，非目标岗待收附件自动放入 otherJobPendingAttachments[] 零遗弃。'
        },
        includeBackstop: {
          type: 'boolean',
          description: '可选：是否在 reconcile 模式附带 0ms 72h 已打招呼无原件账本兜底名单（默认 true）。'
        },
        pendingUserIds: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：智联定向补查待核附件/未决会话候选人 uid 列表（最多 50 个，透传 CLI --pending-user-ids）。'
        },
        maxPages: {
          type: 'number',
          description: '可选：智联 inbox 最大翻页数（1–10，透传 CLI --max-pages）。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderChannelInboxCompact
      },
      execute: async (args, exec) => {
        const parsed = channelInboxInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool(
          'recruit_channel_inbox',
          parsed.data as Record<string, unknown>,
          exec
        )
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}未读沟通名单查询 (inbox)`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_workbench_import_resumes',
      description:
        '本地零网络将平台 CLI（`recruit-<platform>.mjs resume --out <dir>`）写出的原始简历 JSON 文件或目录无损导入留痕人才库与审阅台批次（自动跳过 index.json / history / conversations / in 等非简历文件并触发 SSE 实时刷新）。',
      environment: 'independent',
      timeoutMs: 60_000,
      isConcurrencySafe: () => true,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '简历来源招聘平台标识。'
        },
        paths: {
          type: 'array',
          required: true,
          items: { type: 'string' },
          description: '一个或多个原始简历 JSON 文件路径或包含简历 JSON 的目录路径。'
        },
        jobTitle: {
          type: 'string',
          description: '可选：为本次导入批次指定统一岗位名称（未传时优先从 payload 或同级 index.json 自动补齐）。'
        },
        roundId: {
          type: 'string',
          description: '可选：关联已有审阅轮次 roundId。'
        }
      },
      output: {
        schema: IMPORT_RESUMES_OUTPUT_SCHEMA,
        render: (_args, value) => {
          const obj = (value ?? {}) as Record<string, unknown>
          const label = platformNameZh(obj.platform)
          const imported = Number(obj.importedCount ?? 0)
          const skipped = Number(obj.skippedCount ?? 0)
          const batchId = obj.batchId ? String(obj.batchId) : '无'
          return [
            {
              type: 'text',
              text: `已将 ${imported} 份${label}原始简历无损导入审阅台（跳过非简历/无效文件 ${skipped} 个，批次 ${batchId}）。\n\n${JSON.stringify(value, null, 2)}`
            }
          ]
        }
      },
      execute: async (args, exec) => {
        exec.signal.throwIfAborted()
        const parsed = workbenchImportResumesInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const imported = (await host.toolRegistry.invokeTool(
          'recruit_workbench_import_resumes',
          parsed.data as Record<string, unknown>
        )) as WorkbenchImportResumesToolResult
        return formatLosslessImportResumesResult(imported)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `导入${platformNameZh(args.platform)}原始简历至审阅台`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_conversations',
      description:
        '跨平台只读拉取沟通会话列表及智联配套聊天筛选能力（BOSS/猎聘/51job 仅支持 action: "list"，不支持 "search"；智联支持 action: "list" | "schema" | "filters" | "count" | "search" | "quick-greetings"，其中 schema 为离线零网络查询；支持 tab/tag/tags/customLabel/unread/jobId/keyword/dimension/messageType/contact/contacts/messageTime/chatStatus/days/page/pageSize 与兼容 input 载荷）。',
      environment: 'independent',
      timeoutMs: 750_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        action: {
          type: 'string',
          enum: ['list', 'schema', 'filters', 'count', 'search', 'quick-greetings'],
          description: '可选：操作子命令，默认 list（BOSS/猎聘/51job 仅支持 list）；以下子命令仅智联可用：schema 离线零网络返回聊天筛选字典、filters 查询账号自定义标签、count 统计服务端会话数、search 跨维度聊天搜索、quick-greetings 读取快速处理新招呼队列。'
        },
        tab: {
          type: 'string',
          description: '可选：顶部状态筛选（全部/新招呼/我发起对方未回复/沟通中/已约面/不合适/收藏/已获取电话/已获取微信 或 DEFAULT_*）。'
        },
        tag: {
          type: 'string',
          description: '可选：单个或逗号分隔的聊天标签（如 已获取电话/已获取微信/对方考虑中/待回复/未接通/待拨打/已转发/待约面/LABEL_<id>）。'
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：多个聊天标签数组。'
        },
        customLabel: {
          type: 'string',
          description: '可选：账号自定义标签名（自动经 im/filter/list 动态解析为 LABEL_<id>）。'
        },
        unread: {
          type: 'boolean',
          description: '可选：传 true 仅返回未读会话。'
        },
        jobId: {
          type: 'string',
          description: '可选：按职位 jobNumber / jobId 筛选。'
        },
        keyword: {
          type: 'string',
          description: '可选：聊天搜索关键词（list 或 action="search" 使用）。'
        },
        dimension: {
          type: 'string',
          enum: ['ALL', 'MESSAGE', 'USER_NAME', 'JOB', 'RESUME_COMPANY'],
          description: '可选：action="search" 的搜索维度（ALL 综合 / MESSAGE 聊天记录 / USER_NAME 姓名 / JOB 职位 / RESUME_COMPANY 公司）。'
        },
        messageType: {
          type: 'string',
          description: '可选：消息类型（我发起/人才发起/同事聊天/我发布的职位/有投递会话/仅聊天会话/求职者主动来电）。'
        },
        contact: {
          type: 'string',
          description: '可选：联系方式筛选（已获取电话/未获取电话/已获取微信/未获取微信）。'
        },
        contacts: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：多个联系方式筛选项数组。'
        },
        messageTime: {
          type: 'string',
          description: '可选：消息时间范围（今天/最近3天/最近7天/最近30天/超过30天）。'
        },
        chatStatus: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：聊天状态多选数组（同事未沟通/同事已沟通/对方已读未回复/对方未读）。'
        },
        days: {
          type: 'integer',
          description: '可选：action="quick-greetings" 的回溯天数（1~90，默认 14）。'
        },
        page: {
          type: 'integer',
          description: '可选：页码（1~1000）。'
        },
        pageSize: {
          type: 'integer',
          description: '可选：每页条数（1~50）。'
        },
        input: {
          type: 'object',
          additionalProperties: true,
          description: '可选：兼容会话列表筛选参数载荷对象（jobNumber/pageNo/pageSize/withUnread/tab/tag/keyword/filters 等）。'
        },
        resume: {
          type: 'boolean',
          description: '可选：传 true 沿本地游标续翻下一页会话列表。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderChannelConversationsCompact
      },
      execute: async (args, exec) => {
        const parsed = channelConversationsInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool(
          'recruit_channel_conversations',
          parsed.data as Record<string, unknown>,
          exec
        )
      },
      presentCall: (args) => {
        const plat = platformNameZh(args.platform)
        const act = typeof args.action === 'string' ? args.action : 'list'
        const title =
          act === 'schema'
            ? `${plat}聊天筛选 Schema 查询`
            : act === 'filters'
              ? `${plat}聊天自定义标签查询 (filters)`
              : act === 'count'
                ? `${plat}沟通会话数量统计 (count)`
                : act === 'search'
                  ? `${plat}聊天跨维度搜索 (search)`
                  : act === 'quick-greetings'
                    ? `${plat}快速处理新招呼队列 (quick-greetings)`
                    : `${plat}沟通会话列表查询 (conversations)`
        return {
          card: 'generic',
          title,
          kind: 'other',
          rawInput: args
        }
      }
    },
    {
      name: 'recruit_channel_history',
      description:
        '跨平台拉取单个候选人沟通聊天记录窗口（支持 liepin / boss / zhilian / 51job，精简返回消息时间、发送方、正文、卡片与附件线索；成功后 CLI 封装层默认自动将该会话未读消息标记为已读，猎聘/BOSS/智联生效，51job 自动跳过）。',
      environment: 'independent',
      timeoutMs: 780_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        input: {
          type: 'object',
          additionalProperties: true,
          description: '可选：传给平台 CLI `history --input` 的完整参数对象（如 userId/sessionId/endTime/src/friendSource 等）。'
        },
        candidateRef: {
          type: 'string',
          description: '可选：候选人 candidateRef。'
        },
        uid: {
          type: 'string',
          description: '可选：候选人 uid / userId。'
        },
        sessionId: {
          type: 'string',
          description: '可选：沟通会话 sessionId / conversationId。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderChannelHistoryCompact
      },
      execute: async (args, exec) => {
        const parsed = channelHistoryInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool(
          'recruit_channel_history',
          parsed.data as Record<string, unknown>,
          exec
        )
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}沟通聊天记录查询 (history)`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_download',
      description:
        '跨平台下载候选人本人附件简历原件（PDF/Word），自动核验真实 SHA-256 与 MIME 类型并无损归档至「招聘审阅台」留痕人才库与当前批次（自动解锁 PDF 原件优先预览与策略 2 知遇推送门禁）。',
      environment: 'independent',
      timeoutMs: 780_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        input: {
          type: 'object',
          additionalProperties: true,
          description: '可选：传给平台 CLI `download --input` 的下载载荷对象。'
        },
        uid: {
          type: 'string',
          description: '可选：候选人 uid（用于精准绑定审阅台与留痕人才库）。'
        },
        candidateRef: {
          type: 'string',
          description: '可选：候选人 candidateRef / resumeNumber。'
        },
        name: {
          type: 'string',
          description: '可选：候选人姓名（新建留痕档案时补齐显示）。'
        },
        jobKey: {
          type: 'string',
          description: '可选：关联岗位 jobKey / jobNumber。'
        },
        jobTitle: {
          type: 'string',
          description: '可选：关联岗位名称。'
        },
        out: {
          type: 'string',
          description: '可选：附件原件本地保存路径（--out）。'
        },
        execute: {
          type: 'boolean',
          description: '是否真实执行下载（默认 true；传 false 时仅预览）。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = channelDownloadInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool(
          'recruit_channel_download',
          parsed.data as Record<string, unknown>,
          exec
        )
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}附件简历原件下载 (download)`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_request_attachment',
      description:
        '跨平台受控写工具：向候选人索要本人附件简历原件（默认 execute=false 离线预览；传 execute: true 真实执行，带幂等 requestId、互斥锁与退出码 4 保护）。',
      environment: 'independent',
      timeoutMs: 780_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        input: {
          type: 'object',
          additionalProperties: true,
          description:
            '可选：传给 CLI `request-attachment --input` 的 JSON 对象载荷（如 BOSS `{ candidate: { uid, securityId, friendSource } }` 或简化 `{ uid }`）。'
        },
        candidate: {
          type: 'object',
          additionalProperties: true,
          description: '可选：候选人对象（BOSS 支持 `{ uid, securityId, friendSource }`）。'
        },
        uid: {
          type: 'string',
          description: '可选：候选人平台数字 UID（BOSS 推荐直接传纯数字 uid，宿主机自动补全 securityId 与 friendSource）。'
        },
        candidateRef: {
          type: 'string',
          description: '可选：候选人 candidateRef / securityId / resumeNumber。'
        },
        securityId: {
          type: 'string',
          description: '可选：BOSS 会话/卡片 securityId 令牌。'
        },
        friendSource: {
          type: 'integer',
          description: '可选：BOSS 联系人 friendSource（默认 0）。'
        },
        message: {
          type: 'string',
          description: '可选：附带索要话术（智联/猎聘/51job 支持）。'
        },
        preflight: {
          type: 'boolean',
          description: '可选：BOSS 传 true 且 execute=false 时执行在线只读预检（--preflight）。'
        },
        execute: {
          type: 'boolean',
          description: '是否真实执行（默认 false 离线预览；仅在用户明确授权时传 true）。'
        },
        requestId: {
          type: 'string',
          description: '可选：幂等请求 ID（防止重试重复发送）。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = channelControlledChatWriteInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool(
          'recruit_channel_request_attachment',
          parsed.data as Record<string, unknown>,
          exec
        )
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}索要附件原件${args.execute === true ? '（执行）' : '（预览）'}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_accept_attachment',
      description:
        'BOSS直聘受控写工具：自动接受候选人主动发来的附件简历邀请（仅支持 platform: "boss"，非 BOSS 平台立即返回 BOSS_ONLY_OPERATION 且不启动 CLI；默认 execute=false 离线预览，传 execute: true 真实执行，带幂等 requestId、通道互斥锁、多账号归属校验与退出码 4 保护；接受后可立即调用 recruit_channel_download 下载原件入台）。',
      environment: 'independent',
      timeoutMs: 780_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          description: '可选：目标招聘平台标识（默认 "boss"，当前仅支持 "boss"）。'
        },
        account: ACCOUNT_PARAM_SPEC,
        input: {
          type: 'object',
          additionalProperties: true,
          description:
            '可选：传给 BOSS CLI `accept-attachment --input` 的 JSON 对象载荷（`{ candidate: { uid, securityId, friendSource } }` 或简化 `{ uid }`）。'
        },
        candidate: {
          type: 'object',
          additionalProperties: true,
          description: '可选：BOSS 候选人对象（`{ uid, securityId, friendSource }`）。'
        },
        conversation: {
          type: 'object',
          additionalProperties: true,
          description: '可选：BOSS 会话对象（`{ uid, securityId, friendSource }`）。'
        },
        uid: {
          type: 'string',
          description: '可选：候选人 BOSS 平台数字 UID（仅传 uid 时宿主机自动从会话缓存补全 securityId 与 friendSource）。'
        },
        candidateRef: {
          type: 'string',
          description: '可选：候选人 candidateRef / securityId。'
        },
        securityId: {
          type: 'string',
          description: '可选：BOSS 会话/卡片 securityId 令牌。'
        },
        friendSource: {
          type: 'integer',
          description: '可选：BOSS 联系人 friendSource（默认 0）。'
        },
        geekSource: {
          type: 'integer',
          description: '可选：BOSS 候选人 geekSource（作为 friendSource 兜底）。'
        },
        preflight: {
          type: 'boolean',
          description: '可选：BOSS 传 true 且 execute=false 时执行在线只读预检（--preflight）。'
        },
        execute: {
          type: 'boolean',
          description: '是否真实执行（默认 false 离线预览；传 true 执行 --execute）。'
        },
        requestId: {
          type: 'string',
          description: '可选：幂等请求 ID（1-120 位字母/数字/点/横线/下划线，防止重试重复执行）。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = channelAcceptAttachmentInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool(
          'recruit_channel_accept_attachment',
          parsed.data as Record<string, unknown>,
          exec
        )
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `BOSS直聘接受附件简历（${args.execute === true ? '执行' : '预览'}）`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_send',
      description:
        '跨平台受控写工具：向候选人发送沟通消息（默认 execute=false 离线预览；传 execute: true 真实发送，带幂等 requestId、互斥锁与退出码 4 保护；严禁引导加微信/留电话/用WPS等站外引流词，违者 0 网络返回 OFF_PLATFORM_SOLICITATION_BLOCKED；消息推荐 80 字以内、代码硬上限 140 字，超限 0 网络返回 MESSAGE_TOO_LONG）。',
      environment: 'independent',
      timeoutMs: 780_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        input: {
          type: 'object',
          additionalProperties: true,
          description:
            '可选：传给 CLI `send --input` 的 JSON 对象载荷（如 BOSS `{ conversation: { uid, friendSource }, message }` 或简化 `{ uid, message }`）。'
        },
        conversation: {
          type: 'object',
          additionalProperties: true,
          description: '可选：会话对象（BOSS 支持 `{ uid, friendSource }`）。'
        },
        uid: {
          type: 'string',
          description: '可选：候选人平台数字 UID。'
        },
        candidateRef: {
          type: 'string',
          description: '可选：候选人 candidateRef / resumeNumber。'
        },
        friendSource: {
          type: 'integer',
          description: '可选：BOSS 联系人 friendSource（默认 0）。'
        },
        message: {
          type: 'string',
          description: '可选：要发送的消息正文。'
        },
        preflight: {
          type: 'boolean',
          description: '可选：BOSS 传 true 且 execute=false 时执行在线只读预检（--preflight）。'
        },
        execute: {
          type: 'boolean',
          description: '是否真实发送（默认 false 离线预览；仅在用户明确授权时传 true）。'
        },
        requestId: {
          type: 'string',
          description: '可选：幂等请求 ID。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = channelControlledChatWriteInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const sendPolicy = validateChannelOutboundMessagePolicy(parsed.data.platform, 'send', {
          message: parsed.data.message,
          text: parsed.data.text,
          greetingText: parsed.data.greetingText,
          template: parsed.data.template,
          input: parsed.data.input
        })
        if (!sendPolicy.ok) {
          return formatLosslessCliResult(
            buildOutboundMessagePolicyBlockedCliResult(parsed.data.platform, sendPolicy)
          )
        }
        return invokeCliTool(
          'recruit_channel_send',
          parsed.data as Record<string, unknown>,
          exec
        )
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}沟通发消息${args.execute === true ? '（执行）' : '（预览）'}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_greet',
      description:
        '跨平台受控写工具：向候选人发起打招呼（默认 execute=false 离线预览；execute=true 强制执行 Guardrail C 先读完整在线简历门禁，未归档完整在线简历一律硬拦截；首聊打招呼语严格控制在 35–60 字、代码硬上限 75 字，超限 0 网络返回 GREETING_TOO_LONG，请精简重写为 1~2 句完整自然口语，严禁生硬截断）。',
      environment: 'independent',
      timeoutMs: 750_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        input: {
          type: 'object',
          additionalProperties: true,
          description:
            '可选：传给 CLI `greet --input` 的 JSON 对象载荷（如 BOSS `{ source: "recommend", candidate: { uid, securityId, encryptJobId, expectId, geekSource }, jobName, template }` 或 `{ securityId, message }`）。'
        },
        source: {
          type: 'string',
          enum: ['recommend', 'search'],
          description: '可选：候选人发现渠道（recommend 推荐池 / search 搜索页；BOSS/智联使用）。'
        },
        candidate: {
          type: 'object',
          additionalProperties: true,
          description:
            '可选：候选人对象（BOSS 支持 `{ uid, geekId, securityId, encryptJobId, expectId, lid, geekSource, name }`；宿主机也会自动与推荐/搜索缓存补齐合并）。'
        },
        candidateRef: {
          type: 'string',
          description: '可选：候选人 candidateRef / securityId / resumeNumber。'
        },
        uid: {
          type: 'string',
          description: '可选：候选人平台数字 UID（BOSS 推荐同步传入以核验简历归档与防止推荐卡缺 UID）。'
        },
        securityId: {
          type: 'string',
          description: '可选：BOSS 推荐/搜索卡片 securityId 令牌。'
        },
        jobId: {
          type: 'string',
          description: '可选：职位 ID / jobNumber / encryptJobId。'
        },
        encryptJobId: {
          type: 'string',
          description: '可选：BOSS 加密职位 ID（encryptJobId）。'
        },
        jobName: {
          type: 'string',
          description: '可选：岗位名称（BOSS recommend 打招呼需要；也可由宿主机自动从岗位配置补齐）。'
        },
        expectId: {
          type: 'string',
          description: '可选：BOSS 推荐卡片 expectId。'
        },
        lid: {
          type: 'string',
          description: '可选：BOSS 推荐卡片 lid。'
        },
        geekSource: {
          type: 'integer',
          description: '可选：BOSS 推荐卡片 geekSource（默认 0）。'
        },
        message: {
          type: 'string',
          description:
            '可选：打招呼开场白正文（推荐 35–60 字、硬上限 75 字，超限返回 GREETING_TOO_LONG 需精简重写；BOSS recommend 自动映射为 template；search 自动剥离）。'
        },
        template: {
          type: 'string',
          description:
            '可选：BOSS recommend 打招呼开场白模板（推荐 35–60 字、硬上限 75 字，超限返回 GREETING_TOO_LONG 需精简重写，严禁生硬截断）。'
        },
        greetingText: {
          type: 'string',
          description:
            '可选：猎聘/智联/51job/BOSS 首聊打招呼话术（严格控制在 35–60 字、代码硬上限 75 字，1~2 句自然口语点出 1 个最核心匹配亮点 + 礼貌邀聊/索要简历附件；超限 0 网络返回 GREETING_TOO_LONG，需精简重写为完整句子，严禁生硬截断）。'
        },
        recruitmentType: {
          type: 'string',
          enum: ['social', 'campus', 'internship', 'any'],
          description: '可选：目标岗位招聘性质（social 社招 / campus 校招 / internship 实习 / any 不限）。'
        },
        roleKey: {
          type: 'string',
          description: '可选：历史工作区自定义岗位角色键（留空默认动态直连 dsh-direct，无需静态登记文件）。'
        },
        searchChatBudgetRemaining: {
          oneOf: [{ type: 'integer' }, { type: 'string', const: 'unlimited' }],
          description:
            '可选：BOSS search 搜索畅聊卡本轮剩余预算（非负整数，或在授权 user-target-unlimited 模式下传 "unlimited"）。'
        },
        dailyTargetUsed: {
          type: 'integer',
          description: '可选：BOSS 当日沟通额度目标上限。'
        },
        preflight: {
          type: 'boolean',
          description: '可选：BOSS 传 true 且 execute=false 时执行在线只读预检（--preflight）。'
        },
        execute: {
          type: 'boolean',
          description: '是否真实执行打招呼（默认 false 离线预览；传 true 前必须先读完整在线简历）。'
        },
        requestId: {
          type: 'string',
          description: '可选：幂等请求 ID。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = channelControlledChatWriteInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const greetPolicy = validateChannelOutboundMessagePolicy(parsed.data.platform, 'greet', {
          source: parsed.data.source,
          greetingText: parsed.data.greetingText,
          message: parsed.data.message,
          template: parsed.data.template,
          text: parsed.data.text,
          input: parsed.data.input
        })
        if (!greetPolicy.ok) {
          return formatLosslessCliResult(
            buildOutboundMessagePolicyBlockedCliResult(parsed.data.platform, greetPolicy)
          )
        }
        return invokeCliTool(
          'recruit_channel_greet',
          parsed.data as Record<string, unknown>,
          exec
        )
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}打招呼${args.execute === true ? '（执行）' : '（预览）'}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_channel_mark_read',
      description:
        '跨平台受控写工具：显式将未读沟通会话标记为已读（默认 execute=false 离线预览；传 execute: true 真实执行；注意常规处理单人聊天如 history/attachments/download/send/request-attachment 时宿主机已默认自动标已读，仅在需单独清红点时调用）。',
      environment: 'independent',
      timeoutMs: 750_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识。'
        },
        account: ACCOUNT_PARAM_SPEC,
        input: {
          type: 'object',
          additionalProperties: true,
          description: '可选：传给 CLI `mark-read --input` 的会话载荷对象。'
        },
        conversation: {
          type: 'object',
          additionalProperties: true,
          description: '可选：会话对象（BOSS 支持 `{ uid, friendSource }`）。'
        },
        uid: {
          type: 'string',
          description: '可选：候选人平台数字 UID。'
        },
        candidateRef: {
          type: 'string',
          description: '可选：候选人 candidateRef / resumeNumber。'
        },
        friendSource: {
          type: 'integer',
          description: '可选：BOSS 联系人 friendSource（默认 0）。'
        },
        reason: {
          type: 'string',
          description: '可选：已读处理说明（BOSS 自动生成 handledEvidence 使用）。'
        },
        preflight: {
          type: 'boolean',
          description: '可选：BOSS 传 true 且 execute=false 时执行在线只读预检（--preflight）。'
        },
        execute: {
          type: 'boolean',
          description: '是否真实执行（默认 false 离线预览）。'
        },
        requestId: {
          type: 'string',
          description: '可选：幂等请求 ID。'
        }
      },
      output: {
        schema: CLI_RESULT_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = channelControlledChatWriteInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        return invokeCliTool(
          'recruit_channel_mark_read',
          parsed.data as Record<string, unknown>,
          exec
        )
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}标记已读${args.execute === true ? '（执行）' : '（预览）'}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_cli_update',
      description:
        '检查或一键原子热更新内置四平台协议 CLI（liepin/boss/zhilian/51job）。默认 execute=false 仅查询当前 CLI 来源、版本、Commit 与终端更新命令（zhiyu-update-cli）；传 execute=true 自动拉取最新四平台 CLI、执行 4 平台 --help 冒烟校验并热切换生效（免重启客户端）。',
      environment: 'independent',
      timeoutMs: 240_000,
      isConcurrencySafe: () => false,
      parameters: {
        execute: {
          type: 'boolean',
          description: '是否执行真实更新（默认 false 仅检查状态；传 true 执行原子更新与热重载）。'
        },
        branch: {
          type: 'string',
          description: '可选：更新分支名（默认 cli-dev）。'
        },
        repoUrl: {
          type: 'string',
          description: '可选：自定义 Git 仓库地址（默认 ciqtek-aitea/recruiting-skills）。'
        },
        sourceDir: {
          type: 'string',
          description: '可选：从本机目录离线更新四平台 CLI。'
        },
        resetToBundled: {
          type: 'boolean',
          description: '可选：true 时清除用户更新层，回退到安装包自带的内嵌四平台 CLI。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            mode: { type: 'string', required: true },
            updateCommand: { type: 'string', required: true },
            data: { type: 'json', required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const execute = args.execute === true
        if (!execute) {
          const status = await host.cliRuntimeManager.getStatus()
          return {
            ok: true,
            mode: 'check',
            updateCommand: status.updateCommand,
            data: JSON.parse(JSON.stringify(status)) as DshJsonValue
          }
        }
        const res = await host.cliRuntimeManager.updateCli({
          branch: typeof args.branch === 'string' && args.branch.trim() ? args.branch.trim() : undefined,
          repoUrl:
            typeof args.repoUrl === 'string' && args.repoUrl.trim() ? args.repoUrl.trim() : undefined,
          sourceDir:
            typeof args.sourceDir === 'string' && args.sourceDir.trim()
              ? args.sourceDir.trim()
              : undefined,
          resetToBundled: args.resetToBundled === true
        })
        return {
          ok: res.ok,
          mode: res.action,
          updateCommand: 'zhiyu-update-cli',
          data: JSON.parse(JSON.stringify(res)) as DshJsonValue
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: args.execute === true ? '更新四平台协议 CLI' : '检查四平台协议 CLI 版本',
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_beisen_list_actions',
      description:
        '列出北森招聘 OpenAPI 全流程动作清单（181 个官方接口，按 demand/sourcing/channels/screening/interview/offer/configuration 分组），返回每个动作的读写属性、HITL 审批级别与验收证据状态。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => true,
      parameters: {
        workflow: {
          type: 'string',
          enum: ['demand', 'sourcing', 'channels', 'screening', 'interview', 'offer', 'configuration'],
          description: '可选：按北森招聘流程分组筛选。'
        },
        keyword: {
          type: 'string',
          description: '可选：按动作英文名或中文名称模糊筛选。'
        },
        writeOnly: {
          type: 'boolean',
          description: '可选：仅列出写操作动作。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            total: { type: 'integer', required: true },
            configured: { type: 'boolean', required: true },
            actions: { type: 'json', required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const wf =
          typeof args.workflow === 'string' && args.workflow.trim()
            ? (args.workflow.trim() as BeisenWorkflowGroup)
            : undefined
        const keyword = typeof args.keyword === 'string' ? args.keyword : undefined
        const writeOnly = args.writeOnly === true
        const actions = host.beisenService.listActions({ workflow: wf, keyword, writeOnly })
        const status = await host.beisenService.getStatus()
        return {
          ok: true,
          total: actions.length,
          configured: status.configured,
          actions: JSON.parse(JSON.stringify(actions)) as DshJsonValue
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `查询北森流程动作${typeof args.workflow === 'string' ? `（${args.workflow}）` : ''}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_beisen_describe',
      description:
        '查看指定北森 OpenAPI 动作的精确参数契约、字段 schema、官方警告、限流、HITL 门禁级别与验收状态。调用任何北森写接口前必须先调用本工具确认精确参数。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => true,
      parameters: {
        action: {
          type: 'string',
          required: true,
          description: '北森 OpenAPI 动作名称（如 ArrangeSingleInterview、CreateOfferInfo、SendOffer、TransferPhase）。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            hitlTier: { type: 'string', required: true },
            schema: { type: 'json', required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const actionName = String(args.action ?? '').trim()
        if (!actionName) {
          throw new ToolArgsErrorCtor(['action: 北森动作名不能为空'])
        }
        const detail = host.beisenService.describeAction(actionName)
        return {
          ok: true,
          action: detail.action,
          hitlTier: detail.hitlTier,
          schema: JSON.parse(JSON.stringify(detail)) as DshJsonValue
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `查看北森接口契约：${String(args.action ?? '')}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_beisen_call',
      description:
        '调用北森官方 OpenAPI 招聘流程接口（仅允许 https://openapi.italent.cn）。params / query 必须直接传最简扁平 JSON 对象或数组（切勿外包 {"body": ...} 壳，切勿把对象再转义为字符串），常用示例：GetApplicantIds -> {"mobile":"18155746434"}；GetJobListByCodes -> {"jobCodes":["J10172"]}；GetApplyListByApplicantId -> {"applicantIds":["<applicantId-guid>"]}。只读动作直接返回数据（含 Offer/待入职只读查询与日历查询 <30 天 Asia/Shanghai 裸格式校验）；写操作默认 executeWrite=false 仅做预览；真发固定时段面试邀约通知、SendInfoCollection、正式 Entry、黑名单与主数据变更受代码级 HITL-2 硬门禁保护（需传 confirmedByUser=true）；所有官方 OpenAPI 建/改/发 Offer 写动作（CreateOfferInfo/UpdateOfferInfo/SendOffer 等）已代码级硬封禁（BEISEN_OFFER_WRITE_HARD_BLOCKED）。',
      environment: 'independent',
      timeoutMs: 60_000,
      isConcurrencySafe: () => false,
      parameters: {
        action: {
          type: 'string',
          required: true,
          description: '北森 OpenAPI 动作名称（先由 recruit_beisen_list_actions / recruit_beisen_describe 确认）。'
        },
        params: {
          type: 'json',
          description:
            '请求参数：直接传扁平 JSON 对象或数组（不要外包 {"body": ...} 壳、不要套多层字符串转义）。示例：GetApplicantIds 传 {"mobile":"18155746434"}；GetJobListByCodes 传 {"jobCodes":["J10172"]}；GetApplyListByApplicantId 传 {"applicantIds":["<guid>"]}。日期统一使用 Asia/Shanghai 裸格式 YYYY-MM-DDTHH:mm:ss，严禁混用 UTC Z；ArrangeSingleInterview/EditSingleInterview 选择视频面试 interviewWayId=3 时必须显式传 videoTool（国仪默认腾讯会议 { videoWay: 4 }）；选择现场面试 interviewWayId=1 时若传第三方会议室须提供完整三元组（meetingRoomId+meetingRoomName+thirdMeetingAccountId，严禁半截参数），无绑定会议室时（国仪当前 GetInterviewLocationList 返回 meetingRooms=null）须传 confirmNoMeetingRoom=true 并显式提醒 HR 在钉钉另订会议室。'
        },
        query: {
          type: 'json',
          description: '可选：当 params 为数组但接口同时需要 query 参数时直接传扁平 JSON 对象（如 {"contentScene":1}）。'
        },
        executeWrite: {
          type: 'boolean',
          description: '写操作开关（默认 false 仅预览校验；传 true 执行真实写入）。'
        },
        confirmedByUser: {
          type: 'boolean',
          description: 'HR 显式人工确认开关（真发固定时段面试邀约通知、正式 Entry 等高影响动作必须经 HR 确认后传 true；Offer 写入已硬封禁无法绕过）。'
        },
        confirmNoMeetingRoom: {
          type: 'boolean',
          description:
            '现场面试（interviewWayId=1）未提供第三方会议室三元组时的显式确认开关：仅在核查 GetInterviewLocationList 确认暂未绑定第三方会议室（国仪当前 meetingRooms=null）或确认无需北森联动订房，且在确认卡与回执中显式提醒 HR 在钉钉另行预约并核实会议室空闲后传 true（严禁绕过半截三元组校验）。'
        },
        noMeetingRoomReason: {
          type: 'string',
          description:
            '可选：配合 confirmNoMeetingRoom=true 记录无需北森联动订房的原因（仅本地护栏留痕，不透传至北森接口体）。'
        },
        purpose: {
          type: 'string',
          description: '写操作必填：说明本次写入的业务目的与对象范围。'
        },
        maxBatches: {
          type: 'integer',
          description: '可选：映射只读查询的最大翻页批次数（默认 1）。'
        },
        idempotencyKey: {
          type: 'string',
          description: '可选：代理模式写操作幂等键（8-128 位字母/数字/_.:-）；省略时自动生成。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            mode: { type: 'string', required: true },
            action: { type: 'string', required: true },
            hitlTier: { type: 'string', required: true },
            result: { type: 'json', required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const actionName = String(args.action ?? '').trim()
        if (!actionName) {
          throw new ToolArgsErrorCtor(['action: 北森动作名不能为空'])
        }
        const normalizedParams = normalizeJsonToolArg(args.params, {
          fieldName: 'params',
          expect: 'object_or_array'
        })
        if (!normalizedParams.ok) {
          throw new ToolArgsErrorCtor([normalizedParams.error])
        }
        const normalizedQuery = normalizeJsonToolArg(args.query, {
          fieldName: 'query',
          expect: 'object'
        })
        if (!normalizedQuery.ok) {
          throw new ToolArgsErrorCtor([normalizedQuery.error])
        }
        try {
          const res = await host.beisenService.callAction({
            action: actionName,
            params: normalizedParams.value,
            query: normalizedQuery.value,
            executeWrite: args.executeWrite === true,
            confirmedByUser: args.confirmedByUser === true,
            confirmNoMeetingRoom: args.confirmNoMeetingRoom === true,
            noMeetingRoomReason:
              typeof args.noMeetingRoomReason === 'string' ? args.noMeetingRoomReason : undefined,
            purpose: typeof args.purpose === 'string' ? args.purpose : undefined,
            maxBatches: typeof args.maxBatches === 'number' ? args.maxBatches : undefined,
            idempotencyKey:
              typeof args.idempotencyKey === 'string' ? args.idempotencyKey : undefined
          })
          return {
            ok: res.ok,
            mode: res.mode,
            action: res.action,
            hitlTier: res.hitlTier,
            result: JSON.parse(JSON.stringify(res)) as DshJsonValue
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('BEISEN_INVALID_ARGS:')) {
            throw new ToolArgsErrorCtor([err.message])
          }
          throw err
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `北森流程：${String(args.action ?? '')}${args.executeWrite === true ? '（执行）' : ''}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_beisen_web_status',
      description:
        '检查并验明北森个人登录态私有通道（persist:dsh-recruit-beisen 单向只读快照 + 实时 /quark/s/k 探活）与官方 OpenAPI 配置状态，绝不回显 Cookie 或签名。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => true,
      parameters: {
        verifyLive: {
          type: 'boolean',
          description: '是否实时探测 /quark/s/k + /quark/s/tp 验明在线状态（默认 true）。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            loggedIn: { type: 'boolean', required: true },
            verified: { type: 'boolean', required: true },
            state: { type: 'string', required: true },
            tenantId: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
            operatorUserId: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
            operatorName: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            openApiConfigured: { type: 'boolean', required: true },
            openApiHealth: { type: 'string', required: true },
            openApiLastErrorCode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            openApiLastErrorSummary: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            openApiLastCheckedAt: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            lastSyncedAt: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            lastVerifiedAt: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            errorCode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            remediation: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const verifyLive = args.verifyLive !== false
        const dual = await host.beisenService.getStatus({ verifyWebLive: verifyLive })
        const pw = dual.personalWeb
        return {
          ok: pw.state === 'online' && pw.verified,
          loggedIn: pw.state === 'online' && pw.verified,
          verified: pw.verified,
          state: pw.state,
          tenantId: pw.tenantId,
          operatorUserId: pw.operatorUserId,
          operatorName: pw.operatorName,
          openApiConfigured: dual.configured,
          openApiHealth: dual.openApiHealth ?? 'unknown',
          openApiLastErrorCode: dual.openApiLastErrorCode ?? null,
          openApiLastErrorSummary: dual.openApiLastErrorSummary ?? null,
          openApiLastCheckedAt: dual.openApiLastCheckedAt ?? null,
          lastSyncedAt: pw.lastSyncedAt,
          lastVerifiedAt: pw.lastVerifiedAt,
          errorCode: pw.errorCode,
          remediation: pw.remediation
        }
      },
      presentCall: () => ({
        card: 'generic',
        title: '检查北森个人登录态与双引擎状态',
        kind: 'other',
        rawInput: {}
      })
    },
    {
      name: 'recruit_beisen_web_search_screener',
      description:
        '通过北森个人登录态实时检索在职筛选官姓名（GetUsersByKeywordWithoutAuth）以解析唯一 screenerUserId。命中多位同名筛选官时返回 ambiguous=true 候选列表交由 HR 消歧，严禁猜测或以操作人顶替。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => true,
      parameters: {
        keyword: {
          type: 'string',
          required: true,
          description: '筛选官姓名关键词（1~50 字）。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            exactMatches: { type: 'json', required: true },
            candidates: { type: 'json', required: true },
            uniqueScreener: { type: 'json', required: true },
            ambiguous: { type: 'boolean', required: true },
            errorCode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            remediation: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const keyword = String(args.keyword ?? '').trim()
        if (!keyword || keyword.length > 50) {
          throw new ToolArgsErrorCtor(['keyword: 筛选官姓名关键词必须为 1~50 字符'])
        }
        const res = await host.beisenService.webProtocol.searchScreener(keyword)
        return {
          ok: res.ok,
          exactMatches: JSON.parse(JSON.stringify(res.exactMatches)) as DshJsonValue,
          candidates: JSON.parse(JSON.stringify(res.candidates)) as DshJsonValue,
          uniqueScreener: JSON.parse(JSON.stringify(res.uniqueScreener)) as DshJsonValue,
          ambiguous: res.ambiguous,
          errorCode: res.errorCode,
          remediation: res.remediation
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `检索北森筛选官：${String(args.keyword ?? '')}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_beisen_web_screen_candidate',
      description:
        '通过北森个人登录态私有引擎编排业务筛选（mode=preflight 执行 4 项只读预检预览；mode=submit 执行固定安全载荷单次提交 + 本地 O_EXCL 防重账本 + 双通道回读；mode=history 回读 GetFiltersByApplyId）。严格单人单筛选官、标准简历、7天、不外发邮件短信、不推进阶段，默认带透明「HRBP智能体代办」附言。',
      environment: 'independent',
      timeoutMs: 60_000,
      isConcurrencySafe: () => false,
      parameters: {
        mode: {
          type: 'string',
          enum: ['preflight', 'submit', 'history'],
          required: true,
          description: '执行模式：preflight（只读预检）、submit（受控单次提交）、history（回读筛选历史）。'
        },
        applyId: {
          type: 'string',
          required: true,
          description: '北森申请单 GUID。'
        },
        applicantId: {
          type: 'string',
          description: 'preflight/submit 必填：候选人 GUID。'
        },
        processId: {
          type: 'string',
          description: 'preflight/submit 必填：招聘流程 GUID。'
        },
        phaseId: {
          type: 'string',
          description: 'preflight/submit 必填：当前流程阶段 GUID。'
        },
        jobCode: {
          type: 'string',
          description: 'preflight/submit 必填：职位编号（用于核对）。'
        },
        screenerUserId: {
          type: 'integer',
          description: 'preflight/submit 必填：经 recruit_beisen_web_search_screener 唯一解析的数字筛选官 ID。'
        },
        screenerName: {
          type: 'string',
          description: 'preflight/submit 必填：筛选官精确姓名。'
        },
        filterPostscript: {
          type: 'string',
          description: '可选：自定义筛选附言（<=1000 字；省略时默认自动填入透明 HRBP 智能体代办说明；传空串显式不填）。'
        },
        useDefaultAgentPostscript: {
          type: 'boolean',
          description: '默认 true；当未提供 filterPostscript 时是否自动写入透明代办附言。'
        },
        authorizationRef: {
          type: 'string',
          description: 'submit 必填：记录本轮 HR 明确指令的简短业务引用。'
        },
        purpose: {
          type: 'string',
          description: 'submit 必填：本次发起业务筛选的业务目的说明。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            mode: { type: 'string', required: true },
            status: { type: 'string', required: true },
            blockedCode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            blockedReason: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            preflightSummary: { type: 'json', required: true },
            submissionReceipt: { type: 'json', required: true },
            readbackVerification: { type: 'json', required: true },
            history: { type: 'json', required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const mode = String(args.mode ?? '').trim() as 'preflight' | 'submit' | 'history'
        const applyId = String(args.applyId ?? '').trim()
        if (!applyId) {
          throw new ToolArgsErrorCtor(['applyId: 申请单 GUID 不能为空'])
        }

        if (mode === 'history') {
          const hist = await host.beisenService.webProtocol.getScreeningHistory(applyId)
          return {
            ok: hist.ok,
            mode: 'history',
            status: hist.ok ? 'history_returned' : 'failed',
            blockedCode: hist.errorCode,
            blockedReason: hist.remediation,
            preflightSummary: null,
            submissionReceipt: null,
            readbackVerification: null,
            history: JSON.parse(JSON.stringify({ count: hist.count, items: hist.items })) as DshJsonValue
          }
        }

        const input = {
          applyId,
          applicantId: String(args.applicantId ?? '').trim(),
          processId: String(args.processId ?? '').trim(),
          phaseId: String(args.phaseId ?? '').trim(),
          jobCode: String(args.jobCode ?? '').trim(),
          screenerUserId: Number(args.screenerUserId ?? 0),
          screenerName: String(args.screenerName ?? '').trim(),
          ...(typeof args.filterPostscript === 'string'
            ? { filterPostscript: args.filterPostscript }
            : {}),
          ...(typeof args.useDefaultAgentPostscript === 'boolean'
            ? { useDefaultAgentPostscript: args.useDefaultAgentPostscript }
            : {}),
          ...(typeof args.authorizationRef === 'string'
            ? { authorizationRef: args.authorizationRef }
            : {}),
          ...(typeof args.purpose === 'string' ? { purpose: args.purpose } : {})
        }

        try {
          if (mode === 'preflight') {
            const pre = await host.beisenService.webProtocol.preflightScreening(input)
            return {
              ok: pre.ready,
              mode: 'preflight',
              status: pre.ready ? 'ready' : 'duplicate_in_ledger',
              blockedCode: pre.ready ? null : 'BEISEN_WEB_DUPLICATE_BLOCKED',
              blockedReason: pre.ready
                ? null
                : '本地或历史防重账本已存在该申请与筛选官的发起记录。',
              preflightSummary: JSON.parse(JSON.stringify(pre.preview)) as DshJsonValue,
              submissionReceipt: null,
              readbackVerification: null,
              history: JSON.parse(JSON.stringify({ count: pre.historyCount })) as DshJsonValue
            }
          }

          if (mode === 'submit') {
            const sub = await host.beisenService.webProtocol.submitScreening(input, {
              openApiReadback: async (targetApplyId) => {
                try {
                  const oa = await host.beisenService.callAction({
                    action: 'GetFilterResumeList',
                    params: { applyId: targetApplyId }
                  })
                  const count = Array.isArray(oa.rows) ? oa.rows.length : 0
                  return {
                    verified: oa.ok && count > 0,
                    note: `OpenAPI 回读 ${oa.ok ? `返回 ${count} 条筛选记录` : '未确认'}`
                  }
                } catch (err) {
                  return {
                    verified: false,
                    note: redactBeisenWebText(err instanceof Error ? err.message : String(err))
                  }
                }
              }
            })
            return {
              ok: sub.ok,
              mode: 'submit',
              status: sub.status,
              blockedCode: null,
              blockedReason: null,
              preflightSummary: null,
              submissionReceipt: JSON.parse(JSON.stringify(sub.receipt)) as DshJsonValue,
              readbackVerification: JSON.parse(JSON.stringify(sub.readback)) as DshJsonValue,
              history: null
            }
          }

          throw new ToolArgsErrorCtor(['mode: 仅支持 preflight | submit | history'])
        } catch (err) {
          if (err instanceof BeisenWebProtocolError) {
            return {
              ok: false,
              mode,
              status: 'blocked',
              blockedCode: err.code,
              blockedReason: redactBeisenWebText(err.remediation ? `${err.message} ${err.remediation}` : err.message),
              preflightSummary: null,
              submissionReceipt: null,
              readbackVerification: null,
              history: null
            }
          }
          throw err
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `北森个人通道业务筛选（${String(args.mode ?? 'preflight')}）`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_beisen_offer_meta',
      description:
        '通过北森个人登录态只读查询 Offer 模块能力与元数据（action: page_info | form_schema | enums | templates | print_templates），支持社招/校招/实习/兼职入职 4 类 Offer 动态表单必填项与租户实时枚举。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => true,
      parameters: {
        action: {
          type: 'string',
          enum: ['page_info', 'form_schema', 'enums', 'templates', 'print_templates'],
          required: true,
          description: '只读元数据动作类型。'
        },
        offerType: {
          type: 'string',
          enum: ['social', 'campus', 'intern', 'parttime'],
          description: 'form_schema 时指定 Offer 类型（social=社招/campus=校招/intern=实习/parttime=兼职入职，默认 intern）。'
        },
        applyId: {
          type: 'string',
          description: '可选：申请单 GUID（form_schema 时传入可预读候选人预填字段）。'
        },
        applicantId: {
          type: 'string',
          description: '可选：候选人 GUID。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            blockedCode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            blockedReason: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            confirmationChecklist: {
              oneOf: [
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    offerType: { type: 'string', required: true },
                    totalFields: { type: 'integer', required: true },
                    neverFabricateGroups: {
                      type: 'array',
                      items: { type: 'string' },
                      required: true
                    },
                    counts: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        auto_prefilled_verify: { type: 'integer', required: true },
                        compensation_must_confirm: { type: 'integer', required: true },
                        approvers_reporting_must_confirm: { type: 'integer', required: true },
                        onboarding_terms_must_confirm: { type: 'integer', required: true },
                        hr_evaluation_ai_draftable: { type: 'integer', required: true },
                        it_resources_default_confirm: { type: 'integer', required: true }
                      },
                      required: true
                    },
                    groups: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        auto_prefilled_verify: {
                          type: 'array',
                          items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              name: { type: 'string', required: true },
                              title: { type: 'string', required: true },
                              type: { type: 'string', required: true },
                              part: { type: 'string', required: true }
                            }
                          },
                          required: true
                        },
                        compensation_must_confirm: {
                          type: 'array',
                          items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              name: { type: 'string', required: true },
                              title: { type: 'string', required: true },
                              type: { type: 'string', required: true },
                              part: { type: 'string', required: true }
                            }
                          },
                          required: true
                        },
                        approvers_reporting_must_confirm: {
                          type: 'array',
                          items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              name: { type: 'string', required: true },
                              title: { type: 'string', required: true },
                              type: { type: 'string', required: true },
                              part: { type: 'string', required: true }
                            }
                          },
                          required: true
                        },
                        onboarding_terms_must_confirm: {
                          type: 'array',
                          items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              name: { type: 'string', required: true },
                              title: { type: 'string', required: true },
                              type: { type: 'string', required: true },
                              part: { type: 'string', required: true }
                            }
                          },
                          required: true
                        },
                        hr_evaluation_ai_draftable: {
                          type: 'array',
                          items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              name: { type: 'string', required: true },
                              title: { type: 'string', required: true },
                              type: { type: 'string', required: true },
                              part: { type: 'string', required: true }
                            }
                          },
                          required: true
                        },
                        it_resources_default_confirm: {
                          type: 'array',
                          items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              name: { type: 'string', required: true },
                              title: { type: 'string', required: true },
                              type: { type: 'string', required: true },
                              part: { type: 'string', required: true }
                            }
                          },
                          required: true
                        }
                      },
                      required: true
                    },
                    summaryLines: {
                      type: 'array',
                      items: { type: 'string' },
                      required: true
                    }
                  }
                },
                { type: 'null' }
              ],
              required: true
            },
            data: { type: 'json', required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const action = String(args.action ?? '').trim() as
          | 'page_info'
          | 'form_schema'
          | 'enums'
          | 'templates'
          | 'print_templates'
        try {
          const res = await host.beisenService.offerWeb.getMeta({
            action,
            offerType: typeof args.offerType === 'string' ? args.offerType : undefined,
            applyId: typeof args.applyId === 'string' ? args.applyId : undefined,
            applicantId: typeof args.applicantId === 'string' ? args.applicantId : undefined
          })
          const parsedRes = JSON.parse(JSON.stringify(res)) as Record<string, unknown>
          return {
            ok: true,
            action,
            blockedCode: null,
            blockedReason: null,
            confirmationChecklist:
              ((parsedRes.confirmationChecklist as DshJsonValue | undefined) ?? null),
            data: parsedRes as DshJsonValue
          }
        } catch (err) {
          if (err instanceof BeisenWebProtocolError) {
            return {
              ok: false,
              action,
              blockedCode: err.code,
              blockedReason: redactBeisenWebText(
                err.remediation ? `${err.message} ${err.remediation}` : err.message
              ),
              confirmationChecklist: null,
              data: null
            }
          }
          throw err
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `查询北森 Offer 元数据（${String(args.action ?? 'page_info')}）`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_beisen_offer_list',
      description:
        '通过北森个人登录态只读查询候选人 Offer 列表（list_by_apply）、单条 Offer 脱敏详情（get_detail）、Offer 沟通记录（communication_records）或审批操作日志（approval_records），自动校验 CreatedBy 归属并强脱敏。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => true,
      parameters: {
        action: {
          type: 'string',
          enum: ['list_by_apply', 'get_detail', 'communication_records', 'approval_records'],
          required: true,
          description: '只读查询动作类型。'
        },
        applyId: {
          type: 'string',
          description: 'list_by_apply / communication_records 必填：北森申请单 GUID。'
        },
        applicantId: {
          type: 'string',
          description: 'list_by_apply / communication_records 必填：候选人 GUID。'
        },
        offerId: {
          type: 'string',
          description: 'get_detail / approval_records 必填：Offer GUID。'
        },
        view: {
          type: 'string',
          enum: ['edit', 'send', 'approval', 'status'],
          description: 'get_detail 可选视图（默认 edit）。'
        },
        offerType: {
          type: 'string',
          enum: ['social', 'campus', 'intern', 'parttime'],
          description: 'get_detail 可选：指定对应 Offer 类型编辑视图。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            blockedCode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            blockedReason: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            data: { type: 'json', required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const action = String(args.action ?? '').trim() as
          | 'list_by_apply'
          | 'get_detail'
          | 'communication_records'
          | 'approval_records'
        try {
          const res = await host.beisenService.offerWeb.listOrGet({
            action,
            applyId: typeof args.applyId === 'string' ? args.applyId : undefined,
            applicantId: typeof args.applicantId === 'string' ? args.applicantId : undefined,
            offerId: typeof args.offerId === 'string' ? args.offerId : undefined,
            view:
              typeof args.view === 'string'
                ? (args.view as 'edit' | 'send' | 'approval' | 'status')
                : undefined,
            offerType: typeof args.offerType === 'string' ? args.offerType : undefined
          })
          return {
            ok: true,
            action,
            blockedCode: null,
            blockedReason: null,
            data: JSON.parse(JSON.stringify(res)) as DshJsonValue
          }
        } catch (err) {
          if (err instanceof BeisenWebProtocolError) {
            return {
              ok: false,
              action,
              blockedCode: err.code,
              blockedReason: redactBeisenWebText(
                err.remediation ? `${err.message} ${err.remediation}` : err.message
              ),
              data: null
            }
          }
          throw err
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `查询北森个人态 Offer（${String(args.action ?? 'list_by_apply')}）`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_beisen_offer_draft',
      description:
        '通过北森个人登录态管理 Tier 1 草稿 Offer（action: create | update | delete）。默认 execute=false 仅返回只读预检、缺口或字段 Diff；execute=true 自动走 CreateDeletedOffer→Offer/add、Offer/Update 或 Offer/delete 并双通道回读核验 CreatedBy===当前HR（禁止通过草稿接口删除非草稿态 Offer）。',
      environment: 'independent',
      timeoutMs: 60_000,
      isConcurrencySafe: () => false,
      parameters: {
        action: {
          type: 'string',
          enum: ['create', 'update', 'delete'],
          required: true,
          description: '草稿动作：create（新建草稿）、update（编辑草稿）、delete（删除草稿）。'
        },
        offerType: {
          type: 'string',
          enum: ['social', 'campus', 'intern', 'parttime'],
          description: 'create/update Offer 类型（social/campus/intern/parttime，默认 intern）。'
        },
        applyId: {
          type: 'string',
          description: 'create 必填（delete 可选用于回读归零验证）：申请单 GUID。'
        },
        applicantId: {
          type: 'string',
          description: 'create 必填（delete 可选用于回读归零验证）：候选人 GUID。'
        },
        offerId: {
          type: 'string',
          description: 'update / delete 必填：Offer GUID。'
        },
        fields: {
          type: 'object',
          additionalProperties: true,
          description: 'create / update 需写入或覆写的 Offer 表单字段键值对（普通新增严禁填 SchoolOffer）。'
        },
        execute: {
          type: 'boolean',
          description: '默认 false（仅预览缺口/Diff）；传 true 时真实执行草稿写入并回读核验。'
        },
        purpose: {
          type: 'string',
          description: 'execute=true 时必填：简短清晰的业务目的说明。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            mode: { type: 'string', required: true },
            action: { type: 'string', required: true },
            offerId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            blockedCode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            blockedReason: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            confirmationChecklist: {
              oneOf: [
                {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    offerType: { type: 'string', required: true },
                    totalFields: { type: 'integer', required: true },
                    neverFabricateGroups: {
                      type: 'array',
                      items: { type: 'string' },
                      required: true
                    },
                    counts: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        auto_prefilled_verify: { type: 'integer', required: true },
                        compensation_must_confirm: { type: 'integer', required: true },
                        approvers_reporting_must_confirm: { type: 'integer', required: true },
                        onboarding_terms_must_confirm: { type: 'integer', required: true },
                        hr_evaluation_ai_draftable: { type: 'integer', required: true },
                        it_resources_default_confirm: { type: 'integer', required: true }
                      },
                      required: true
                    },
                    groups: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        auto_prefilled_verify: {
                          type: 'array',
                          items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              name: { type: 'string', required: true },
                              title: { type: 'string', required: true },
                              type: { type: 'string', required: true },
                              part: { type: 'string', required: true }
                            }
                          },
                          required: true
                        },
                        compensation_must_confirm: {
                          type: 'array',
                          items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              name: { type: 'string', required: true },
                              title: { type: 'string', required: true },
                              type: { type: 'string', required: true },
                              part: { type: 'string', required: true }
                            }
                          },
                          required: true
                        },
                        approvers_reporting_must_confirm: {
                          type: 'array',
                          items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              name: { type: 'string', required: true },
                              title: { type: 'string', required: true },
                              type: { type: 'string', required: true },
                              part: { type: 'string', required: true }
                            }
                          },
                          required: true
                        },
                        onboarding_terms_must_confirm: {
                          type: 'array',
                          items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              name: { type: 'string', required: true },
                              title: { type: 'string', required: true },
                              type: { type: 'string', required: true },
                              part: { type: 'string', required: true }
                            }
                          },
                          required: true
                        },
                        hr_evaluation_ai_draftable: {
                          type: 'array',
                          items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              name: { type: 'string', required: true },
                              title: { type: 'string', required: true },
                              type: { type: 'string', required: true },
                              part: { type: 'string', required: true }
                            }
                          },
                          required: true
                        },
                        it_resources_default_confirm: {
                          type: 'array',
                          items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                              name: { type: 'string', required: true },
                              title: { type: 'string', required: true },
                              type: { type: 'string', required: true },
                              part: { type: 'string', required: true }
                            }
                          },
                          required: true
                        }
                      },
                      required: true
                    },
                    summaryLines: {
                      type: 'array',
                      items: { type: 'string' },
                      required: true
                    }
                  }
                },
                { type: 'null' }
              ],
              required: true
            },
            data: { type: 'json', required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const action = String(args.action ?? '').trim() as 'create' | 'update' | 'delete'
        const execute = args.execute === true
        const normalizedFields = normalizeJsonToolArg(args.fields, {
          fieldName: 'fields',
          expect: 'object'
        })
        if (!normalizedFields.ok) {
          throw new ToolArgsErrorCtor([normalizedFields.error])
        }
        try {
          const res = await host.beisenService.offerWeb.manageDraft({
            action,
            offerType: typeof args.offerType === 'string' ? args.offerType : undefined,
            applyId: typeof args.applyId === 'string' ? args.applyId : undefined,
            applicantId: typeof args.applicantId === 'string' ? args.applicantId : undefined,
            offerId: typeof args.offerId === 'string' ? args.offerId : undefined,
            fields: normalizedFields.value,
            execute,
            purpose: typeof args.purpose === 'string' ? args.purpose : undefined
          })
          const parsedRes = JSON.parse(JSON.stringify(res)) as Record<string, unknown>
          return {
            ok: true,
            mode: String(parsedRes.mode ?? (execute ? 'executed' : 'preview')),
            action,
            offerId: typeof parsedRes.offerId === 'string' ? parsedRes.offerId : null,
            blockedCode: null,
            blockedReason: null,
            confirmationChecklist:
              ((parsedRes.confirmationChecklist as DshJsonValue | undefined) ?? null),
            data: parsedRes as DshJsonValue
          }
        } catch (err) {
          if (err instanceof BeisenWebProtocolError) {
            return {
              ok: false,
              mode: 'blocked',
              action,
              offerId: typeof args.offerId === 'string' ? args.offerId : null,
              blockedCode: err.code,
              blockedReason: redactBeisenWebText(
                err.remediation ? `${err.message} ${err.remediation}` : err.message
              ),
              confirmationChecklist: null,
              data: null
            }
          }
          throw err
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `北森 Offer 草稿管理（${String(args.action ?? 'create')} · ${args.execute === true ? '执行' : '预览'}）`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_beisen_offer_preview',
      description:
        '通过北森个人登录态执行 Tier 1 只读零外发预览：Offer 函件变量翻译（letter_vars）、PDF 预览生成（pdf_preview，严格脱敏不返回临时签名 URL）及只读审批人链预测（predict_approvers，不触发真实审批）。',
      environment: 'independent',
      timeoutMs: 45_000,
      isConcurrencySafe: () => true,
      parameters: {
        action: {
          type: 'string',
          enum: ['letter_vars', 'pdf_preview', 'predict_approvers'],
          required: true,
          description: '只读预览动作类型。'
        },
        offerId: {
          type: 'string',
          required: true,
          description: '目标 Offer GUID。'
        },
        offerType: {
          type: 'string',
          enum: ['social', 'campus', 'intern', 'parttime'],
          description: 'predict_approvers 可选 Offer 类型（默认 intern）。'
        },
        templateCode: {
          type: 'string',
          description: 'letter_vars 可选 Offer 邮件模板编码（默认 TenantBase.202605191421492722）。'
        },
        language: {
          type: 'string',
          description: 'letter_vars 可选语言（默认 zh_CN）。'
        },
        pdfTemplateCode: {
          type: 'string',
          description: 'pdf_preview 可选 PDF 模板编码（默认 OfferSocialRecruitment）。'
        },
        fields: {
          type: 'object',
          additionalProperties: true,
          description: 'predict_approvers 可选表单覆写字段。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            offerId: { type: 'string', required: true },
            blockedCode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            blockedReason: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            data: { type: 'json', required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const action = String(args.action ?? '').trim() as
          | 'letter_vars'
          | 'pdf_preview'
          | 'predict_approvers'
        const offerId = String(args.offerId ?? '').trim()
        if (!offerId) {
          throw new ToolArgsErrorCtor(['offerId: 目标 Offer GUID 不能为空'])
        }
        const normalizedFields = normalizeJsonToolArg(args.fields, {
          fieldName: 'fields',
          expect: 'object'
        })
        if (!normalizedFields.ok) {
          throw new ToolArgsErrorCtor([normalizedFields.error])
        }
        try {
          const res = await host.beisenService.offerWeb.previewOrPredict({
            action,
            offerId,
            offerType: typeof args.offerType === 'string' ? args.offerType : undefined,
            templateCode: typeof args.templateCode === 'string' ? args.templateCode : undefined,
            language: typeof args.language === 'string' ? args.language : undefined,
            pdfTemplateCode:
              typeof args.pdfTemplateCode === 'string' ? args.pdfTemplateCode : undefined,
            fields: normalizedFields.value
          })
          return {
            ok: Boolean(res.ok),
            action,
            offerId,
            blockedCode: null,
            blockedReason: null,
            data: JSON.parse(JSON.stringify(res)) as DshJsonValue
          }
        } catch (err) {
          if (err instanceof BeisenWebProtocolError) {
            return {
              ok: false,
              action,
              offerId,
              blockedCode: err.code,
              blockedReason: redactBeisenWebText(
                err.remediation ? `${err.message} ${err.remediation}` : err.message
              ),
              data: null
            }
          }
          throw err
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `北森 Offer 预览/预测（${String(args.action ?? 'letter_vars')}）`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_beisen_offer_action',
      description:
        '通过北森个人登录态执行 Tier 2 高风险 Offer 动作（submit_approval | revoke_approval | urge_approval | transfer_approval | send_offer | resend_offer | void_offer | transfer_offer_status | enter_official_hire）。代码层强制 HITL-2 双确认：首次须以 execute=false 获取确认卡片与 confirmationHash，经 HR 明确回复确认后同时传 execute=true、confirmedByUser=true 与精确 confirmationHash；send_offer/resend_offer 额外硬拦截未审批通过的 Offer（严禁绕审），并内置 O_EXCL 0 重试防重账本。',
      environment: 'independent',
      timeoutMs: 60_000,
      isConcurrencySafe: () => false,
      parameters: {
        action: {
          type: 'string',
          enum: [
            'submit_approval',
            'revoke_approval',
            'urge_approval',
            'transfer_approval',
            'send_offer',
            'resend_offer',
            'void_offer',
            'transfer_offer_status',
            'enter_official_hire'
          ],
          required: true,
          description: 'Tier 2 高风险 Offer 动作。'
        },
        offerId: {
          type: 'string',
          description: '目标 Offer GUID（enter_official_hire 以外动作必填）。'
        },
        applyId: {
          type: 'string',
          description: '申请单 GUID（enter_official_hire 必填）。'
        },
        applicantId: {
          type: 'string',
          description: '候选人 GUID（enter_official_hire 必填）。'
        },
        offerType: {
          type: 'string',
          enum: ['social', 'campus', 'intern', 'parttime'],
          description: 'submit_approval 可选 Offer 类型。'
        },
        approvalObjectId: {
          type: 'string',
          description: 'revoke_approval / urge_approval / transfer_approval 必填：审批对象/流程实例 ID。'
        },
        templateCode: {
          type: 'string',
          description: 'send_offer / resend_offer 必填：Offer 邮件模板编码。'
        },
        notifyTypes: {
          type: 'array',
          items: { type: 'string' },
          description: 'send_offer / resend_offer 通知方式数组（"1"=邮件，"2"=短信）。'
        },
        notifyLanguage: {
          type: 'string',
          description: 'send_offer / resend_offer 通知语言（默认 zh_CN）。'
        },
        status: {
          type: 'string',
          enum: ['3', '4', '5', '6'],
          description: 'transfer_offer_status 必填：3=已接受、4=已拒绝、5=已入职、6=失效。'
        },
        entryDate: {
          type: 'string',
          description: 'transfer_offer_status 可选：预计入职日期（YYYY-MM-DD）。'
        },
        refuseReasonId: {
          type: 'string',
          description: 'transfer_offer_status 拒 Offer 时可选：拒绝原因 GUID。'
        },
        reason: {
          type: 'string',
          description: 'void_offer 必填（或状态转移备注）：作废/状态变更原因。'
        },
        targetPhaseId: {
          type: 'string',
          description: 'enter_official_hire 必填：目标正式录用阶段 GUID。'
        },
        targetStatusId: {
          type: 'string',
          description: 'enter_official_hire 可选：目标阶段状态 GUID。'
        },
        processId: {
          type: 'string',
          description: 'enter_official_hire 可选：招聘流程 GUID。'
        },
        beforePhaseId: {
          type: 'string',
          description: 'enter_official_hire 可选：当前阶段 GUID。'
        },
        beforeStatusId: {
          type: 'string',
          description: 'enter_official_hire 可选：当前状态 GUID。'
        },
        fields: {
          type: 'object',
          additionalProperties: true,
          description: '可选附加表单字段。'
        },
        execute: {
          type: 'boolean',
          description: '默认 false（仅生成 HITL-2 确认卡片与 confirmationHash）；确认后传 true 执行。'
        },
        confirmedByUser: {
          type: 'boolean',
          description: 'Tier 2 强制门禁：仅在 HR 明确回复确认后传 true。'
        },
        confirmationHash: {
          type: 'string',
          description: 'Tier 2 强制门禁：必须与本次预览返回的 16 位 confirmationHash 精确匹配。'
        },
        purpose: {
          type: 'string',
          description: 'execute=true 时必填：业务目的说明。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            mode: { type: 'string', required: true },
            action: { type: 'string', required: true },
            offerId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            applyId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            blockedCode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            blockedReason: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            confirmationHash: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            confirmationCard: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            requestPreview: { type: 'json', required: true },
            receipt: { type: 'json', required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const action = String(args.action ?? '').trim() as
          | 'submit_approval'
          | 'revoke_approval'
          | 'urge_approval'
          | 'transfer_approval'
          | 'send_offer'
          | 'resend_offer'
          | 'void_offer'
          | 'transfer_offer_status'
          | 'enter_official_hire'
        const normalizedFields = normalizeJsonToolArg(args.fields, {
          fieldName: 'fields',
          expect: 'object'
        })
        if (!normalizedFields.ok) {
          throw new ToolArgsErrorCtor([normalizedFields.error])
        }
        let notifyTypes: string[] | string | undefined
        if (Array.isArray(args.notifyTypes)) {
          notifyTypes = args.notifyTypes.map(String)
        } else if (typeof args.notifyTypes === 'string') {
          const trimmedNotify = args.notifyTypes.trim()
          if (trimmedNotify.startsWith('[')) {
            const parsedNotify = normalizeJsonToolArg(trimmedNotify, {
              fieldName: 'notifyTypes',
              expect: 'array'
            })
            if (!parsedNotify.ok) {
              throw new ToolArgsErrorCtor([parsedNotify.error])
            }
            notifyTypes = parsedNotify.value?.map(String)
          } else {
            notifyTypes = args.notifyTypes
          }
        }
        try {
          const res = await host.beisenService.offerWeb.runTier2Action({
            action,
            offerId: typeof args.offerId === 'string' ? args.offerId : undefined,
            applyId: typeof args.applyId === 'string' ? args.applyId : undefined,
            applicantId: typeof args.applicantId === 'string' ? args.applicantId : undefined,
            offerType: typeof args.offerType === 'string' ? args.offerType : undefined,
            approvalObjectId:
              typeof args.approvalObjectId === 'string' ? args.approvalObjectId : undefined,
            templateCode: typeof args.templateCode === 'string' ? args.templateCode : undefined,
            notifyTypes,
            notifyLanguage:
              typeof args.notifyLanguage === 'string' ? args.notifyLanguage : undefined,
            status: typeof args.status === 'string' ? args.status : undefined,
            entryDate: typeof args.entryDate === 'string' ? args.entryDate : undefined,
            refuseReasonId:
              typeof args.refuseReasonId === 'string' ? args.refuseReasonId : undefined,
            reason: typeof args.reason === 'string' ? args.reason : undefined,
            targetPhaseId: typeof args.targetPhaseId === 'string' ? args.targetPhaseId : undefined,
            targetStatusId:
              typeof args.targetStatusId === 'string' ? args.targetStatusId : undefined,
            processId: typeof args.processId === 'string' ? args.processId : undefined,
            beforePhaseId: typeof args.beforePhaseId === 'string' ? args.beforePhaseId : undefined,
            beforeStatusId:
              typeof args.beforeStatusId === 'string' ? args.beforeStatusId : undefined,
            fields: normalizedFields.value,
            execute: args.execute === true,
            confirmedByUser: args.confirmedByUser === true,
            confirmationHash:
              typeof args.confirmationHash === 'string' ? args.confirmationHash : undefined,
            purpose: typeof args.purpose === 'string' ? args.purpose : undefined
          })
          return {
            ok: Boolean(res.ok),
            mode: String(res.mode ?? 'preview'),
            action,
            offerId: typeof res.offerId === 'string' ? res.offerId : null,
            applyId: typeof res.applyId === 'string' ? res.applyId : null,
            blockedCode: typeof res.blockedCode === 'string' ? res.blockedCode : null,
            blockedReason: typeof res.blockedReason === 'string' ? res.blockedReason : null,
            confirmationHash:
              typeof res.confirmationHash === 'string' ? res.confirmationHash : null,
            confirmationCard:
              typeof res.confirmationCard === 'string' ? res.confirmationCard : null,
            requestPreview: JSON.parse(JSON.stringify(res.requestPreview ?? null)) as DshJsonValue,
            receipt: JSON.parse(JSON.stringify(res.receipt ?? null)) as DshJsonValue
          }
        } catch (err) {
          if (err instanceof BeisenWebProtocolError) {
            return {
              ok: false,
              mode: 'blocked',
              action,
              offerId: typeof args.offerId === 'string' ? args.offerId : null,
              applyId: typeof args.applyId === 'string' ? args.applyId : null,
              blockedCode: err.code,
              blockedReason: redactBeisenWebText(
                err.remediation ? `${err.message} ${err.remediation}` : err.message
              ),
              confirmationHash: null,
              confirmationCard: null,
              requestPreview: null,
              receipt: null
            }
          }
          throw err
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `北森 Offer 高风险操作（${String(args.action ?? '')} · ${args.execute === true ? '执行' : 'HITL-2预览'}）`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_beisen_interview_summary',
      description:
        '聚合回读北森面试安排、候选人接受/签到状态与面试官评价/评语摘要（GetInterviewsByApplyId + GetEvaluationsByInterviewId + GetInterviewEvaluationFile，强脱敏零临时签名 URL），并支持管理面试结束 +2 小时轻量定时回读巡检（action: read | schedule_watch | list_watches | cancel_watch）。',
      environment: 'independent',
      timeoutMs: 60_000,
      isConcurrencySafe: () => true,
      parameters: {
        action: {
          type: 'string',
          enum: ['read', 'schedule_watch', 'list_watches', 'cancel_watch'],
          description: '操作类型（默认 read）。'
        },
        applyId: {
          type: 'string',
          description: 'read / schedule_watch / cancel_watch 必填：北森申请单 GUID（cancel_watch 也可传 watchId）。'
        },
        candidateName: {
          type: 'string',
          description: '可选：候选人姓名（便于汇报与巡检记录展示）。'
        },
        jobTitle: {
          type: 'string',
          description: '可选：应聘职位名称。'
        },
        interviewEndTime: {
          type: 'string',
          description: 'schedule_watch 必填：面试结束时间（Asia/Shanghai 裸格式 YYYY-MM-DDTHH:mm:ss）。'
        },
        includeEvaluationFiles: {
          type: 'boolean',
          description: '默认 true；是否同时读取评价附件脱敏文本摘要。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            summary: { type: 'json', required: true },
            watch: { type: 'json', required: true },
            watches: { type: 'json', required: true },
            nextStepPrompt: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const subAction = (
          typeof args.action === 'string' && args.action.trim() ? args.action.trim() : 'read'
        ) as 'read' | 'schedule_watch' | 'list_watches' | 'cancel_watch'

        if (subAction === 'list_watches') {
          const watches = await host.beisenService.interviewReadback.listWatches()
          return {
            ok: true,
            action: 'list_watches',
            summary: null,
            watch: null,
            watches: JSON.parse(JSON.stringify(watches)) as DshJsonValue,
            nextStepPrompt: null
          }
        }

        const applyId = String(args.applyId ?? '').trim()
        if (!applyId) {
          throw new ToolArgsErrorCtor(['applyId: applyId（或 watchId）不能为空'])
        }

        if (subAction === 'schedule_watch') {
          const interviewEndTime = String(args.interviewEndTime ?? '').trim()
          if (!interviewEndTime) {
            throw new ToolArgsErrorCtor(['interviewEndTime: schedule_watch 必须提供 Asia/Shanghai 裸格式结束时间'])
          }
          const watch = await host.beisenService.interviewReadback.scheduleWatch({
            applyId,
            interviewEndTime,
            candidateName: typeof args.candidateName === 'string' ? args.candidateName : null,
            jobTitle: typeof args.jobTitle === 'string' ? args.jobTitle : null
          })
          return {
            ok: true,
            action: 'schedule_watch',
            summary: null,
            watch: JSON.parse(JSON.stringify(watch)) as DshJsonValue,
            watches: null,
            nextStepPrompt: `已登记轻量面试评价回读巡检（将于面试结束 2 小时后自动检查一次）。`
          }
        }

        if (subAction === 'cancel_watch') {
          const canceled = await host.beisenService.interviewReadback.cancelWatch(applyId)
          return {
            ok: Boolean(canceled),
            action: 'cancel_watch',
            summary: null,
            watch: JSON.parse(JSON.stringify(canceled)) as DshJsonValue,
            watches: null,
            nextStepPrompt: null
          }
        }

        const summary = await host.beisenService.interviewReadback.readSummary({
          applyId,
          candidateName: typeof args.candidateName === 'string' ? args.candidateName : null,
          jobTitle: typeof args.jobTitle === 'string' ? args.jobTitle : null,
          includeEvaluationFiles: args.includeEvaluationFiles !== false
        })
        return {
          ok: true,
          action: 'read',
          summary: JSON.parse(JSON.stringify(summary)) as DshJsonValue,
          watch: null,
          watches: null,
          nextStepPrompt: summary.nextStepPrompt
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `北森面试结果与评价回读（${String(args.action ?? 'read')}）`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: BEISEN_PHONE_STATUS_TOOL_NAME,
      description:
        '【100% 只读 · 仅限 @beisen / @zp】复用 DSH 北森个人登录态与 AIIntelligent Quark 签名，检查 AIRecruiter AI 电话外呼通道健康度、当前是否处于 09:00–21:00 允许拨打时段，并列出近期外呼相关会话与异步任务状态。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => true,
      parameters: {
        maxTasks: {
          type: 'integer',
          description: '最多返回最近多少条 AIRecruiter 会话记录（1–20，默认 8）。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            loggedIn: { type: 'boolean', required: true },
            tenantId: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
            operatorUserId: { oneOf: [{ type: 'integer' }, { type: 'null' }], required: true },
            operatorName: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            aiRecruiterAccessible: { type: 'boolean', required: true },
            runtimeVersion: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            skillCount: { type: 'integer', required: true },
            hasAutoInterviewSchedulerSkill: { type: 'boolean', required: true },
            withinCallingWindow: { type: 'boolean', required: true },
            currentAsiaShanghaiTime: { type: 'string', required: true },
            recentTasks: { type: 'json', required: true },
            errorCode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            remediation: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const maxTasks =
          typeof args.maxTasks === 'number' && Number.isInteger(args.maxTasks)
            ? args.maxTasks
            : undefined
        const res = await host.beisenMavensPhoneService.getStatus({ maxTasks })
        return {
          ...res,
          recentTasks: JSON.parse(JSON.stringify(res.recentTasks)) as DshJsonValue
        }
      },
      presentCall: () => ({
        card: 'generic',
        title: '检查北森 Mavens+ AI 电话外呼通道与近期任务状态',
        kind: 'other',
        rawInput: {}
      })
    },
    {
      name: BEISEN_PHONE_READBACK_TOOL_NAME,
      description:
        '【只读优先 · 仅限 @beisen / @zp】回读北森 AI 电话外呼异步任务状态、通话时长、所选面试时段与 AI 通话摘要。先纯只读查询 GetAsyncTaskListByCursor 与 GetTaskHistoryV2（命中历史缓存 0 写入）；仅当任务为 CompletedUnread 且历史尚无结果轮次时，才按稳定 operationId 发送一次 viewResultPrompt 拉取结果（绝不重拨电话）。',
      environment: 'independent',
      timeoutMs: 90_000,
      isConcurrencySafe: () => true,
      parameters: {
        taskId: {
          type: 'string',
          required: true,
          description: '北森 Mavens 会话 GUID（taskId）。'
        },
        asyncTaskId: {
          type: 'string',
          description: '可选：指定异步外呼任务 GUID（默认取该会话最新外呼任务）。'
        },
        operationId: {
          type: 'string',
          description: '可选：首次拉取 CompletedUnread 结果时的稳定防重 ID（8–100 位）。'
        },
        allowFetchResult: {
          type: 'boolean',
          description: '默认 true；设为 false 时严格纯只读不触发 viewResultPrompt 拉取。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            taskId: { type: 'string', required: true },
            asyncTaskId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            source: { type: 'string', required: true },
            writesPerformed: { type: 'integer', required: true },
            logicalStatus: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            customStatusText: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            label: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            startTime: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            endTime: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            callSummary: { type: 'json', required: true },
            asyncTasks: { type: 'json', required: true },
            errorCode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            remediation: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : ''
        if (!taskId) {
          throw new ToolArgsErrorCtor([
            'recruit_beisen_phone_readback 必须提供合法的 taskId（北森 Mavens 会话 GUID）。'
          ])
        }
        try {
          const res = await host.beisenMavensPhoneService.readback({
            taskId,
            asyncTaskId: typeof args.asyncTaskId === 'string' ? args.asyncTaskId.trim() : undefined,
            operationId: typeof args.operationId === 'string' ? args.operationId.trim() : undefined,
            allowFetchResult: args.allowFetchResult !== false
          })
          return {
            ...res,
            callSummary: res.callSummary
              ? (JSON.parse(JSON.stringify(res.callSummary)) as DshJsonValue)
              : null,
            asyncTasks: JSON.parse(JSON.stringify(res.asyncTasks)) as DshJsonValue
          }
        } catch (err) {
          if (err instanceof BeisenWebProtocolError) {
            return {
              ok: false,
              taskId,
              asyncTaskId: typeof args.asyncTaskId === 'string' ? args.asyncTaskId : null,
              source: 'async_status_only',
              writesPerformed: 0,
              logicalStatus: null,
              customStatusText: null,
              label: null,
              startTime: null,
              endTime: null,
              callSummary: null,
              asyncTasks: [],
              errorCode: err.code,
              remediation: sanitizeBeisenPhoneText(
                err.remediation ? `${err.message} ${err.remediation}` : err.message
              )
            }
          }
          throw err
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `回读北森 AI 电话外呼结果（${String(args.taskId ?? '').slice(0, 8)}）`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: BEISEN_PHONE_CALL_TOOL_NAME,
      description:
        '【两段式 HITL · 仅限 @beisen / @zp】受控发起、续传或取消北森 Mavens+ AI 电话外呼（自助约面外呼 / 求职意向外呼）。默认 action="preview"（execute=false）仅做只读预检与 09:00–21:00 时段核验并返回 5 分钟有效 confirmToken；真发起须传 action="execute" + confirmedByUser=true + 精确 confirmToken + 稳定 operationId（0600 预写账本 0 重试）；硬禁裸手机号、批量外呼、非 09:00–21:00 时段与定时自动发起；若 Mavens 返回待确认问题绝不自动代答，须 HR 确认后显式调用 action="continue" 或 "cancel"。',
      environment: 'independent',
      timeoutMs: 180_000,
      isConcurrencySafe: () => false,
      parameters: {
        action: {
          type: 'string',
          enum: ['preview', 'execute', 'continue', 'cancel'],
          description: '动作类型（默认 preview；execute 发起，continue 人工确认续传，cancel 停止待确认会话）。'
        },
        execute: {
          type: 'boolean',
          description: '兼容布尔开关（默认 false=preview；true 且未指定 action 时等价 execute）。'
        },
        scenario: {
          type: 'string',
          enum: ['self_reservation_call', 'intention_call'],
          description: '外呼场景：self_reservation_call（自助约面外呼，默认）或 intention_call（求职意向/信息收集外呼）。'
        },
        applyId: {
          type: 'string',
          description: '必填（preview/execute）：单一候选人的北森申请单 GUID（严禁裸手机号与批量外呼）。'
        },
        applyIds: {
          type: 'array',
          items: { type: 'string' },
          description: '仅作防误传拦截校验（超过 1 人一律硬拒 BEISEN_PHONE_SINGLE_CANDIDATE_ONLY）。'
        },
        candidateName: {
          type: 'string',
          description: '候选人姓名（用于确认卡片与提示词对齐）。'
        },
        jobId: {
          type: 'string',
          description: '可选：北森职位 GUID。'
        },
        jobTitle: {
          type: 'string',
          description: '可选：应聘职位名称。'
        },
        interviewerUserId: {
          type: 'integer',
          description: '自助约面外呼：面试官数字 userId。'
        },
        interviewerName: {
          type: 'string',
          description: '自助约面外呼：面试官姓名。'
        },
        interviewTypeName: {
          type: 'string',
          description: '面试类型名称（默认「初试」）。'
        },
        interviewWayId: {
          type: 'integer',
          description: '面试方式编码（默认 3=视频面试）。'
        },
        videoWay: {
          type: 'integer',
          description: '视频面试工具编码（默认 4=腾讯会议）。'
        },
        durationMinutes: {
          type: 'integer',
          description: '面试时长（分钟，15–240，默认 60）。'
        },
        reservableTimes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              startTime: { type: 'string', required: true },
              endTime: { type: 'string', required: true }
            }
          },
          description: '自助约面可选时段数组（1–15 个，外呼模式下北森硬上限 15 个时段）。'
        },
        templateId: {
          type: 'string',
          description: '求职意向/信息收集外呼：北森后台已启用的外呼模板 ID。'
        },
        templateName: {
          type: 'string',
          description: '求职意向/信息收集外呼：外呼模板名称。'
        },
        extraInstruction: {
          type: 'string',
          description: '可选补充要求。'
        },
        operationId: {
          type: 'string',
          description: 'execute/continue 必填：稳定幂等操作 ID（8–100 位字母数字下划线短横线），失败禁止换 ID 重试。'
        },
        confirmToken: {
          type: 'string',
          description: 'execute 必填：preview 返回的 5 分钟有效 confirmToken。'
        },
        confirmedByUser: {
          type: 'boolean',
          description: 'execute/continue 必填：仅在 HR 明确确认后传 true。'
        },
        taskId: {
          type: 'string',
          description: 'continue/cancel 可选：关联的 Mavens 会话 GUID。'
        },
        conversationId: {
          type: 'string',
          description: 'continue/cancel 可选：关联的待确认轮次 GUID。'
        },
        continueToken: {
          type: 'string',
          description: 'continue 必填（cancel 可选）：execute 返回 needs_confirmation 时的 continueToken。'
        },
        answers: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              question: { type: 'string', required: true },
              answer: { type: 'string', required: true }
            }
          },
          description: 'continue（ask_user_question 模式）必填：HR 明确回答列表。'
        },
        replyText: {
          type: 'string',
          description: 'continue（plain_text 模式）可选：HR 确认回复文本。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            action: { type: 'string', required: true },
            status: { type: 'string', required: true },
            retryAllowed: { type: 'boolean', required: true },
            operationId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            confirmToken: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            confirmExpiresAt: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            continueToken: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            confirmationMode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            confirmationCard: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            questions: { type: 'json', required: true },
            taskId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            conversationId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            asyncTaskId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            asyncTaskStatus: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            assistantMessage: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            preflightSummary: { type: 'json', required: true },
            blockedCode: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
            blockedReason: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const rawAction =
          typeof args.action === 'string' && args.action.trim()
            ? args.action.trim()
            : args.execute === true
              ? 'execute'
              : 'preview'
        const action = rawAction as 'preview' | 'execute' | 'continue' | 'cancel'
        const normalizedPhoneArgs: Record<string, unknown> = { ...(args as Record<string, unknown>) }
        for (const arrayField of ['reservableTimes', 'answers', 'applyIds'] as const) {
          if (args[arrayField] !== undefined) {
            const norm = normalizeJsonArrayElementsToolArg(args[arrayField], {
              fieldName: arrayField,
              parseStringElements: arrayField !== 'applyIds'
            })
            if (!norm.ok) {
              throw new ToolArgsErrorCtor([norm.error])
            }
            normalizedPhoneArgs[arrayField] = norm.value
          }
        }
        try {
          const res =
            action === 'preview'
              ? await host.beisenMavensPhoneService.previewCall(normalizedPhoneArgs)
              : action === 'execute'
                ? await host.beisenMavensPhoneService.executeCall(normalizedPhoneArgs)
                : action === 'continue'
                  ? await host.beisenMavensPhoneService.continueCall(normalizedPhoneArgs)
                  : await host.beisenMavensPhoneService.cancelCall(normalizedPhoneArgs)
          return {
            ...res,
            questions: res.questions
              ? (JSON.parse(JSON.stringify(res.questions)) as DshJsonValue)
              : null,
            preflightSummary: res.preflightSummary
              ? (JSON.parse(JSON.stringify(res.preflightSummary)) as DshJsonValue)
              : null,
            existingCall: res.existingCall
              ? (JSON.parse(JSON.stringify(res.existingCall)) as DshJsonValue)
              : null
          } as unknown as DshJsonValue
        } catch (err) {
          if (err instanceof BeisenWebProtocolError) {
            return {
              ok: false,
              action,
              status: 'blocked',
              retryAllowed: false,
              operationId: typeof args.operationId === 'string' ? args.operationId : null,
              confirmToken: null,
              confirmExpiresAt: null,
              continueToken: null,
              confirmationMode: null,
              confirmationCard: null,
              questions: null,
              taskId: typeof args.taskId === 'string' ? args.taskId : null,
              conversationId: typeof args.conversationId === 'string' ? args.conversationId : null,
              asyncTaskId: null,
              asyncTaskStatus: null,
              assistantMessage: null,
              preflightSummary: null,
              blockedCode: err.code,
              blockedReason: sanitizeBeisenPhoneText(
                err.remediation ? `${err.message} ${err.remediation}` : err.message
              )
            }
          }
          throw err
        }
      },
      presentCall: (args) => {
        const mode =
          typeof args.action === 'string'
            ? args.action
            : args.execute === true
              ? 'execute'
              : 'preview'
        return {
          card: 'generic',
          title: `北森 AI 电话外呼（${mode}）`,
          kind: 'other',
          rawInput: args
        }
      }
    },
    {
      name: 'recruit_dingtalk_ask_hm',
      description:
        '通过钉钉企业内部机器人（@AI寻聘bot）主动向用人部门/面试官（单聊 staffId 或群聊 openConversationId）发送结构化协作消息，支持 4 种场景：jd_clarify（默认，JD 需求澄清，回复后可按确认同步校准台）、interview_schedule（面试时间协调）、screening_reminder（简历筛选进度提醒）、general_notice（通用招聘协作通知）；非 jd_clarify 场景回复严禁改写岗位画像校准台。默认 execute=false 仅返回预览（0 网络）；确认后传 execute=true 真实发送。内置白名单校验与按 (对象, 场景, 岗位) 隔离的 10 分钟防刷冷却。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      parameters: {
        targetType: {
          type: 'string',
          required: true,
          enum: ['dm', 'group'],
          description: '发送类型：dm（单聊接收人 staffId）或 group（群聊 openConversationId）。'
        },
        staffIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            '单聊接收人钉钉 staffId 数组（targetType=dm 时与 recipientQuery 二选一；已知精确 staffId 时优先传入）。'
        },
        recipientQuery: {
          type: 'string',
          description:
            '单聊接收人姓名、工号或邮箱（云端中枢模式下免 dws 自动经 OneID 通讯录解析 staffId；唯一命中自动发送/预览，重名返回 recipient_disambiguation_required 候选列表供确认）。'
        },
        openConversationId: {
          type: 'string',
          description: '群聊 openConversationId（targetType=group 时必填）。'
        },
        jobTitle: {
          type: 'string',
          required: true,
          description: '目标岗位名称（用于标题、按场景隔离的防刷冷却与回复自动关联）。'
        },
        scene: {
          type: 'string',
          enum: [...DINGTALK_SCENES],
          description:
            '消息场景（默认 jd_clarify）：jd_clarify=JD 需求澄清 | interview_schedule=面试时间协调 | screening_reminder=简历筛选进度提醒 | general_notice=招聘协作通知。非 jd_clarify 场景不会出现 JD 澄清/校准台字样，且对方回复代码级硬禁改写校准台。'
        },
        questions: {
          type: 'array',
          items: { type: 'string' },
          description:
            '可选要点/问题/候选时间段数组（提供 message 或 contextSummary 时可省；三者不可全空）。'
        },
        message: {
          type: 'string',
          description: '可选自然正文内容（适合约面协调、筛选提醒或通用通知，免编号问卷感）。'
        },
        customTitle: {
          type: 'string',
          description: '可选自定义卡片标题（用于非 jd_clarify 场景覆盖默认标题，最多 80 字）。'
        },
        contextSummary: {
          type: 'string',
          description: '可选引用背景摘要（例如候选人姓名、待筛份数或校准台发现的歧义点）。'
        },
        topicRootId: {
          type: 'string',
          description: '可选 @zp 话题根消息 ID，用于对方回复时自动续接同一上下文。'
        },
        execute: {
          type: 'boolean',
          description: '是否真实发送（默认 false 仅预览；明确发送传 true）。'
        },
        force: {
          type: 'boolean',
          description: '是否强制跳过 10 分钟同对象同场景同岗位防刷冷却（默认 false）。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            mode: { type: 'string', required: true },
            askId: { type: 'string', required: true },
            channelKey: { type: 'string', required: true },
            result: { type: 'json', required: true }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const targetType = args.targetType === 'group' ? 'group' : 'dm'
        const jobTitle = String(args.jobTitle ?? '').trim()
        if (!jobTitle) {
          throw new ToolArgsErrorCtor(['jobTitle: 岗位名称不能为空'])
        }
        let scene: DingTalkScene | undefined
        if (args.scene !== undefined && args.scene !== null && String(args.scene).trim() !== '') {
          const rawScene = String(args.scene).trim()
          if (!isDingTalkScene(rawScene)) {
            throw new ToolArgsErrorCtor([
              `scene: 必须为 ${DINGTALK_SCENES.join(' | ')} 之一（收到：${rawScene}）`
            ])
          }
          scene = rawScene
        }
        const parseStringArrayArg = (raw: unknown): string[] => {
          let val = raw
          if (typeof val === 'string') {
            const trimmed = val.trim()
            if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
              try {
                val = JSON.parse(trimmed) as unknown
              } catch {
                // fall through
              }
            }
          }
          return Array.isArray(val) ? val.map((q) => String(q ?? '').trim()).filter(Boolean) : []
        }
        const questions = parseStringArrayArg(args.questions)
        const message = typeof args.message === 'string' ? args.message.trim() : ''
        const contextSummary =
          typeof args.contextSummary === 'string' ? args.contextSummary.trim() : ''
        const customTitle = typeof args.customTitle === 'string' ? args.customTitle.trim() : ''
        if (questions.length === 0 && !message && !contextSummary) {
          throw new ToolArgsErrorCtor([
            'questions/message/contextSummary: 请至少提供一项有效消息内容'
          ])
        }
        const parsedStaffIds = parseStringArrayArg(args.staffIds)
        const staffIds = parsedStaffIds.length > 0 ? parsedStaffIds : undefined
        const recipientQuery =
          typeof args.recipientQuery === 'string' ? args.recipientQuery.trim() : ''
        const res = await host.dingtalkHmService.askHiringManager({
          targetType,
          staffIds,
          recipientQuery: recipientQuery || undefined,
          openConversationId:
            typeof args.openConversationId === 'string' ? args.openConversationId : undefined,
          jobTitle,
          scene,
          questions: questions.length > 0 ? questions : undefined,
          message: message || undefined,
          customTitle: customTitle || undefined,
          contextSummary: contextSummary || undefined,
          topicRootId: typeof args.topicRootId === 'string' ? args.topicRootId : undefined,
          execute: args.execute === true,
          force: args.force === true
        })
        return {
          ok: res.ok,
          mode: res.mode,
          askId: res.askId,
          channelKey: res.channelKey,
          result: JSON.parse(JSON.stringify(res)) as DshJsonValue
        }
      },
      presentCall: (args) => {
        const scenePrefix =
          args.scene === 'interview_schedule'
            ? '钉钉约面协调'
            : args.scene === 'screening_reminder'
              ? '钉钉筛选进度提醒'
              : args.scene === 'general_notice'
                ? '钉钉招聘协作通知'
                : '钉钉追问用人部门'
        return {
          card: 'generic',
          title: `${scenePrefix}：${String(args.customTitle || args.jobTitle || '')}${args.execute === true ? '（发送）' : '（预览）'}`,
          kind: 'other',
          rawInput: args
        }
      }
    },
    {
      name: 'recruit_job_prompt_save',
      description:
        '将用人部门确认后的结构化岗位需求与主画像（硬门槛/加分项/排除项及四平台极简检索词）保存至「JD 画像校准台 / JobPromptStore」，自动递增版本号并保留历史修订供一键回滚。仅在用人部门或 HR 明确确认定稿后调用。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      parameters: {
        jobTitle: {
          type: 'string',
          required: true,
          description: '岗位名称（与校准台及各招聘平台岗位对应）。'
        },
        prompt: {
          type: 'string',
          required: true,
          description: '结构化岗位主画像全文（硬门槛、加分项、排除项、薪资/地点与核验要点）。'
        },
        platformKeywords: {
          type: 'object',
          additionalProperties: true,
          description:
            '可选四平台极简检索词映射，如 { "liepin": [...], "boss": [...], "zhilian": [...], "51job": [...] }。'
        },
        calibrationStatus: {
          type: 'string',
          enum: ['draft', 'calibrating', 'calibrated'],
          description: '画像状态（默认 calibrating；已获用人部门终审定稿可设 calibrated）。'
        },
        revisionSummary: {
          type: 'string',
          description: '本次变更摘要（建议注明确认来源，如「钉钉 HM 确认需求定稿」）。'
        },
        jobKey: {
          type: 'string',
          description: '可选既有岗位 jobKey（更新已有岗位画像时可传）。'
        },
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job', 'all'],
          description: '可选：归属平台（不传默认 all 共享主画像；绑定某平台某账号专属 JD 时传对应平台）。'
        },
        account: ACCOUNT_PARAM_SPEC,
        jobId: {
          type: 'string',
          description: '可选：归属平台职位 ID（与 platform + account 配合精准区分不同账号同名 JD）。'
        },
        excludedCompanies: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：通用排除公司列表（最多 50 项，由 HR 在校准台维护，禁止打招呼命中公司）。'
        },
        updateMode: {
          type: 'string',
          enum: ['replace', 'merge_chat_requirement'],
          description: '可选：replace（默认全量覆盖，禁短残缺覆盖完整版）或 merge_chat_requirement（把聊天新要求增量沉淀进校准台草稿请 HR 确认）。'
        },
        confirmShrink: {
          type: 'boolean',
          description: '可选：仅在 HR 明确要求精简重写完整画像时传 true。'
        }
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', required: true },
            jobKey: { type: 'string', required: true },
            jobTitle: { type: 'string', required: true },
            version: { type: 'number', required: true },
            calibrationStatus: { type: 'string', required: true },
            record: { type: 'json', required: true },
            qualityAssessment: { type: 'json' },
            completenessWarning: { type: 'string' }
          }
        },
        render: renderJsonText
      },
      execute: async (args) => {
        const jobTitle = String(args.jobTitle ?? '').trim()
        const promptText = String(args.prompt ?? '').trim()
        if (!jobTitle || !promptText) {
          throw new ToolArgsErrorCtor(['jobTitle/prompt: 岗位名称与主画像内容均不能为空'])
        }
        const platformArg: 'liepin' | 'boss' | 'zhilian' | '51job' | 'all' =
          args.platform === 'liepin' ||
          args.platform === 'boss' ||
          args.platform === 'zhilian' ||
          args.platform === '51job'
            ? args.platform
            : 'all'
        const rawAccount = typeof args.account === 'string' ? args.account.trim() : ''
        let resolvedAccountId: string | undefined
        let resolvedAccountLabel: string | undefined
        let resolvedAccountName: string | null | undefined
        if (platformArg !== 'all' && rawAccount) {
          const slots = await host.configStore.listPlatformAccountSlots(platformArg)
          const lower = rawAccount.toLowerCase()
          const matchedSlot =
            slots.find((s) => s.accountId === rawAccount) ??
            slots.find((s) => s.label.trim().toLowerCase() === lower) ??
            slots.find((s) => {
              const st = host.coordinator.getStatus(platformArg, s.accountId)
              return Boolean(st.accountName && st.accountName.trim().toLowerCase() === lower)
            })
          if (matchedSlot) {
            const st = host.coordinator.getStatus(platformArg, matchedSlot.accountId)
            resolvedAccountId = matchedSlot.accountId
            resolvedAccountLabel = matchedSlot.label
            resolvedAccountName = st.accountName
          } else {
            resolvedAccountId = rawAccount
          }
        }
        const incomingExcluded = Array.isArray(args.excludedCompanies)
          ? normalizeExcludedCompanies(args.excludedCompanies.map((v) => String(v)))
          : undefined
        let finalPromptText = promptText
        if (args.updateMode === 'merge_chat_requirement') {
          const existingResolved = await host.jobPromptStore
            .resolveForJob({
              platform: platformArg, accountId: resolvedAccountId,
              jobId: typeof args.jobId === 'string' && args.jobId.trim() ? args.jobId.trim() : undefined,
              jobTitle
            })
            .catch(() => ({ hasPrompt: false, matched: null }))
          if (existingResolved.hasPrompt && existingResolved.matched) {
            finalPromptText = mergeChatRequirementIntoPrompt(
              existingResolved.matched.masterPrompt ?? existingResolved.matched.prompt,
              promptText
            )
          }
        }
        const saved = await host.jobPromptStore.upsert({
          jobKey: typeof args.jobKey === 'string' && args.jobKey.trim() ? args.jobKey.trim() : undefined,
          platform: platformArg,
          ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
          ...(resolvedAccountLabel ? { accountLabel: resolvedAccountLabel } : {}),
          ...(resolvedAccountName !== undefined ? { accountName: resolvedAccountName } : {}),
          ...(typeof args.jobId === 'string' && args.jobId.trim() ? { jobId: args.jobId.trim() } : {}),
          jobTitle,
          prompt: finalPromptText,
          ...(incomingExcluded ? { excludedCompanies: incomingExcluded } : {}),
          ...(args.confirmShrink === true ? { confirmShrink: true } : {}),
          platformKeywords: (() => {
            let rawPk: unknown = args.platformKeywords
            if (typeof rawPk === 'string') {
              const trimmed = rawPk.trim()
              if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
                try {
                  rawPk = JSON.parse(trimmed) as unknown
                } catch {
                  rawPk = undefined
                }
              }
            }
            return rawPk && typeof rawPk === 'object' && !Array.isArray(rawPk)
              ? (rawPk as Record<string, string[]>)
              : undefined
          })(),
          calibrationStatus:
            args.updateMode === 'merge_chat_requirement'
              ? 'calibrating'
              : args.calibrationStatus === 'draft' ||
                  args.calibrationStatus === 'calibrating' ||
                  args.calibrationStatus === 'calibrated'
                ? args.calibrationStatus
                : 'calibrating',
          revisionSummary:
            typeof args.revisionSummary === 'string' && args.revisionSummary.trim()
              ? args.revisionSummary.trim()
              : args.updateMode === 'merge_chat_requirement'
                ? '将对话新要求沉淀为校准台草稿（待 HR 确认）'
                : '由招聘总控整理并同步至校准台'
        })
        const qualityAssessment = assessJobPromptQuality(saved.prompt, saved.excludedCompanies)
        return {
          ok: true,
          jobKey: saved.jobKey,
          jobTitle: saved.jobTitle,
          version: saved.version ?? 1,
          calibrationStatus: saved.calibrationStatus ?? 'calibrating',
          record: JSON.parse(JSON.stringify(saved)) as DshJsonValue,
          qualityAssessment: toLosslessJson(qualityAssessment),
          ...(!qualityAssessment.isComplete
            ? { completenessWarning: `当前保存画像尚未达到主动寻源完整基线（${qualityAssessment.missingReasons.join('；')}），开跑主动寻源前请补齐核心要求与排除项。` }
            : {})
        }
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `同步岗位画像至校准台：${String(args.jobTitle ?? '')}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_zhiyu_reviewers',
      description:
        '只读检索知遇平台业务面试官（复用本机知遇 OneID 设备码 Token），返回唯一命中标识 uniqueMatch、重名标识 ambiguous 及面试官列表（id/name/department/title/employeeNo）；未授权时返回 ZHIYU_AUTH_REQUIRED（绝不伪装为空列表）。外部钉钉用人部门会话禁止调用。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => true,
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '面试官姓名、部门或工号检索关键词。'
        },
        limit: {
          type: 'integer',
          description: '可选返回上限（1~50），total 始终反映实际命中总数以便识别重名。'
        }
      },
      output: {
        schema: ZHIYU_REVIEWERS_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args) => {
        const parsed = zhiyuReviewersInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const res = (await host.toolRegistry.invokeTool(
          'recruit_zhiyu_reviewers',
          parsed.data as Record<string, unknown>
        )) as BotListReviewersResult
        return toLosslessJson(res)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `检索知遇面试官：${String(args.query ?? '')}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_zhiyu_push',
      description:
        '受控将候选人推送至知遇平台发起业务筛选（模式 B）：默认 execute=false 仅返回完整推送预览与逐人策略 2 本人原件 SHA-256 核验状态（0 网络写入）；仅在 HR 明确要求上传知遇、点名唯一面试官且全员具备已核本人原件时传 execute=true 与 confirmedByUser=true 执行推送，自动支持 roundId 省略生成直推轮次、猎聘 lp_*↔user:* 别名解析、退出码 4 未知态锁死与校准台 SSE 状态同步。外部钉钉会话禁止调用。',
      environment: 'independent',
      timeoutMs: 90_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          required: true,
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          description: '候选人来源招聘平台：liepin / boss / zhilian / 51job。'
        },
        candidateUids: {
          type: 'array',
          required: true,
          items: { type: 'string' },
          description: '待推候选人 UID 列表（1~50 人，自动兼容猎聘 lp_* 与 user:* 别名解析）。'
        },
        reviewerIds: {
          type: 'array',
          required: true,
          items: { type: 'string' },
          description: '知遇业务面试官 ID 列表（1~20 位，须来自 recruit_zhiyu_reviewers 的真实 OneID id）。'
        },
        roundId: {
          type: 'string',
          description: '可选评审轮次 ID；省略时自动按 (platform, jobTitle) 生成规范直推轮次 direct-push-<platform>-<hash>。'
        },
        jobTitle: {
          type: 'string',
          description: '可选岗位名称（用于直推轮次与知遇批次标题）。'
        },
        recommendedJobTitle: {
          type: 'string',
          description: '可选跨岗推荐目标岗位名称；与原筛出岗位不同时仅改写发往知遇的岗位上下文并独立建批附来源溯源，不修改本地轮次。'
        },
        recommendedJobKey: {
          type: 'string',
          description: '可选跨岗推荐目标岗位 key（省略时自动按平台与目标岗位确定性派生）。'
        },
        title: {
          type: 'string',
          description: '可选自定义知遇批次标题。'
        },
        account: {
          type: 'string',
          description: '可选渠道账号名；省略时优先取本渠道已核验账号名，兜底为 <platform>-account。'
        },
        reportMarkdown: {
          type: 'string',
          description: '可选推送批次摘要说明 Markdown。'
        },
        requestId: {
          type: 'string',
          description: '可选固定幂等键；省略时自动按候选人+面试官+轮次生成确定性幂等键，遇退出码 4 未知态严禁换键重发。'
        },
        appendTo: {
          type: 'string',
          description: '可选目标知遇批次 ID；真实寻聘轮次同日补推会自动填充，也可显式指定。'
        },
        revisionReason: {
          type: 'string',
          description: '可选补充批次原因说明（appendTo 时有效，默认「同日同轮校准台补充推送候选人」）。'
        },
        execute: {
          type: 'boolean',
          description: '是否真实执行知遇写入（默认 false 仅预览，0 网络写入；模式 B 执行传 true）。'
        },
        confirmedByUser: {
          type: 'boolean',
          description: '当 execute=true 时必填 true，代表 HR 已在对话中明确指示上传知遇或确认过推送预览。'
        },
        allowCrossPlatformDuplicatePush: {
          type: 'boolean',
          description: '可选（默认 false）：当候选人命中跨平台已推知遇强匹配（同手机/同邮箱/同简历）时默认阻断；仅在 HR 明确核实并要求重复推送时传 true。'
        }
      },
      output: {
        schema: ZHIYU_PUSH_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args) => {
        const parsed = zhiyuPushInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const res = (await host.toolRegistry.invokeTool(
          'recruit_zhiyu_push',
          parsed.data as Record<string, unknown>
        )) as BotPushBatchResult
        return toLosslessJson(res)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${args.execute === true ? '推送知遇发起业务筛选' : '预览知遇推送清单'}：${String(args.jobTitle ?? args.platform ?? '')}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_calibration_list',
      description:
        '本地零网络只读查询前台「招聘校准台」可见候选人名单（按批次 #N/latest、岗位、平台、账号槽位、人工判定 suitable/unsuitable/unreviewed、是否有本人附件原件、来源渠道、姓名/公司检索），返回精简列表、原始归属账号槽位与轻量跟进句柄（不含完整简历正文）。外部钉钉会话与销售提成 Bot 禁止调用。',
      environment: 'independent',
      timeoutMs: 15_000,
      isConcurrencySafe: () => true,
      parameters: {
        batch: {
          type: 'string',
          description: '可选批次筛选：如 "#32"、"32"、"latest" 或 batchId。'
        },
        jobTitle: {
          type: 'string',
          description: '可选岗位名称（精确或包含匹配）。'
        },
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          description: '可选招聘平台过滤。'
        },
        account: {
          type: 'string',
          description: '可选原账号槽位 ID、备注名或实名过滤。'
        },
        humanFilter: {
          type: 'string',
          enum: ['all', 'suitable', 'unsuitable', 'unreviewed'],
          description: '可选人工判定筛选：all（全部）| suitable（认同/合适）| unsuitable（不合适）| unreviewed（未审）。'
        },
        pushStatus: {
          type: 'string',
          enum: ['all', 'not_pushed', 'succeeded', 'failed', 'unknown', 'pushing'],
          description: '可选知遇推送状态筛选：all | not_pushed | succeeded | failed | unknown | pushing。'
        },
        hasOriginalAttachment: {
          type: 'boolean',
          description: '可选：true 仅看已有核验本人附件原件，false 仅看缺原件。'
        },
        sourcingChannel: {
          type: 'string',
          enum: ['recommend', 'search', 'im'],
          description: '可选候选人来源渠道过滤。'
        },
        q: {
          type: 'string',
          description: '可选姓名、公司、职位、学校或纠偏备注关键词搜索。'
        },
        offset: {
          type: 'integer',
          description: '分页偏移量（默认 0），配合 hasMore/nextOffset 翻页避免溢出。'
        },
        limit: {
          type: 'integer',
          description: '每页返回条数上限（默认 20，最大 100）。'
        },
        includeFollowUpHandle: {
          type: 'boolean',
          description: '可选（默认 false 紧凑模式省略超长 BOSS securityId 防溢出；传 true 返回完整句柄）。'
        }
      },
      output: {
        schema: CALIBRATION_LIST_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args) => {
        const parsed = calibrationListInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const res = await host.toolRegistry.invokeTool(
          'recruit_calibration_list',
          parsed.data as Record<string, unknown>
        )
        return toLosslessJson(res)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `查询校准台候选人${args.batch ? ` (${String(args.batch)})` : ''}${args.humanFilter && args.humanFilter !== 'all' ? ` · ${String(args.humanFilter)}` : ''}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: 'recruit_calibration_get',
      description:
        '本地零网络只读读取校准台单个或最多 5 位候选人的完整分析档案（结构化摘要、完整在线简历全文、结构化分段、已核验 PDF/DOCX 附件正文、AI 评语/证据、已沉淀的站内沟通补充确认 communicationConfirmations 与交接画像 handoffProfile、HR 判定与纠偏备注、原始归属账号槽位与跟进句柄），用于深度分析、生成面试题、横向对比或避免重复追问已确认事实；纯只读分析免二次确认。外部钉钉会话与销售提成 Bot 禁止调用。',
      environment: 'independent',
      timeoutMs: 15_000,
      isConcurrencySafe: () => true,
      parameters: {
        uid: {
          type: 'string',
          description: '单个目标候选人 UID（来自 recruit_calibration_list；与 uids 二选一）。'
        },
        uids: {
          type: 'array',
          items: { type: 'string' },
          description: '可选最多 5 位候选人 UID 列表（用于横向对比分析，自动按人数分配字符预算）。'
        },
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          description: '可选招聘平台提示。'
        },
        maxTextChars: {
          type: 'integer',
          description: '单人简历/附件正文最大字符数（默认 12000，范围 500~24000）。'
        },
        includeLegacyTopLevel: {
          type: 'boolean',
          description: '可选：默认 false（完整简历与附件正文仅放 items[0] 防重复翻倍）；仅旧兼容场景传 true 时同步平铺至顶层。'
        }
      },
      output: {
        schema: CALIBRATION_GET_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args) => {
        const parsed = calibrationGetInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const res = await host.toolRegistry.invokeTool(
          'recruit_calibration_get',
          parsed.data as Record<string, unknown>
        )
        return toLosslessJson(res)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `读取校准台简历详情：${
          Array.isArray(args.uids) && args.uids.length > 0
            ? `${args.uids.length} 位候选人对比`
            : String(args.uid ?? '')
        }`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: CLEAR_DEAD_LOCK_TOOL_NAME,
      description:
        '【仅限招聘总控 @zp · 受控离线清理死进程写锁】仅当 HR 本轮直接回复明确指令（如「清掉」「按不重发归档」）时，由 @zp 对四平台（boss / zhilian / liepin / 51job）指定账号执行零网络离线归档清锁。硬门禁：① 仅 @zp 可用（各平台子专员/@xs/外部钉钉会话硬拒）；② 定时任务、后台巡检与自动唤醒回合硬拒；③ 仅限已退出死进程写锁（活跃 PID 硬拒、绝不触碰 platform-stop.json 等风控锁）；④ 先留存 chmod 700 备份、0 网络请求、永不重发，自动结合本地审计流水或 HR 确认结案为 confirmed_sent / confirmed_not_sent / abandoned_no_retry。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      parameters: {
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          required: true,
          description: '目标招聘平台标识：boss / zhilian / liepin / 51job。'
        },
        account: ACCOUNT_PARAM_SPEC,
        slotId: {
          type: 'string',
          description: '可选：账号槽位 ID（与 account 等价；同平台多账号存在死锁时用于明确指定账号）。'
        },
        requestId: {
          type: 'string',
          description: '可选：待结案的特定 requestId；省略时自动定位该账号当前死进程写锁/未决写入。'
        },
        disposition: {
          type: 'string',
          enum: ['auto_from_audit', 'confirmed_sent', 'confirmed_not_sent', 'abandoned_no_retry'],
          description:
            '可选归档口径（默认 auto_from_audit）：优先依据本地 request-audit.jsonl / 日志证据判定 confirmed_sent（已送达不重发）或 confirmed_not_sent（确认未发出），否则按 HR 确认归档为 abandoned_no_retry（永不重发）。'
        },
        confirmedByUser: {
          type: 'boolean',
          required: true,
          description: '必填 true：确认已获得 HR 本轮直接对话明确指令（按不重发归档清锁）。'
        },
        reason: {
          type: 'string',
          required: true,
          description: '必填（不少于 4 个字符）：记录 HR 的明确指令与归档依据，写入本地审计日志。'
        }
      },
      output: {
        schema: CLEAR_DEAD_LOCK_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = channelClearDeadLockInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const sessionId = extractSessionIdFromExec(exec)
        const callerBotHandle = extractCallerBotHandleFromExec(exec)
        const automatedSource = detectAutomatedTurnSource(exec)
        const res = (await host.toolRegistry.invokeTool(
          CLEAR_DEAD_LOCK_TOOL_NAME,
          parsed.data as Record<string, unknown>,
          {
            sessionId,
            callerBotHandle,
            isDingTalkHmSession:
              specOptions?.resolveIsDingTalkHmSession?.(sessionId, exec) ??
              hasDingTalkHmSessionMarker(exec),
            isAutomatedTurn: automatedSource !== null,
            automatedTurnSource: automatedSource
          }
        )) as ChannelClearDeadLockResult
        return toLosslessJson(res)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `${platformNameZh(args.platform)}离线归档清除死进程写锁（不重发）`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
      description:
        '【@zp 与已启用 BOSS/智联专员受控入口】查看账号状态（status）、切换人工接管/归还 AI（takeover_human / release_to_ai，仅 @zp），或在 HR 本轮直接明确回复肯定恢复指令时通过 verify_and_recover（须传 confirmedByUser: true、非空原样 userCommandQuote 与 reason）执行无须页面点击的正规核验恢复（绝不解除真实风控/验证码/活跃进程并发锁；历史结果不明记录不阻断恢复，省略摘录/问状态/否定/引用转述/定时与自动回合硬禁）。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      parameters: {
        action: {
          type: 'string',
          enum: ['status', 'takeover_human', 'release_to_ai', 'verify_and_recover'],
          required: true,
          description: 'status 查状态 | takeover_human 切人工接管 | release_to_ai 归还 AI | verify_and_recover 按 HR 明确指令正规核验恢复本地过期暂停。'
        },
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          description: '目标招聘平台（status 可省，切换模式或 verify_and_recover 必填；verify_and_recover 仅支持 boss / zhilian）。'
        },
        account: ACCOUNT_PARAM_SPEC,
        confirmedByUser: {
          type: 'boolean',
          description: '仅在 HR 本轮直接明确要求恢复时传 true（verify_and_recover 必填）。'
        },
        userCommandQuote: {
          type: 'string',
          description: 'verify_and_recover 必填：HR 本轮直接明确肯定恢复指令的原话摘录（严禁省略、置空或改写；问状态/否定/引用/候选人转述一律拒）。'
        },
        reason: {
          type: 'string',
          description: 'HR 指令说明（verify_and_recover 必填 >=4 字，写入本地审计日志）。'
        }
      },
      output: {
        schema: CHANNEL_HANDOVER_CONTROL_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = channelHandoverControlInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const sessionId = extractSessionIdFromExec(exec)
        const callerBotHandle = extractCallerBotHandleFromExec(exec)
        const automatedSource = detectAutomatedTurnSource(exec)
        const currentUserTurnText =
          specOptions?.resolveCurrentUserTurnText?.(sessionId, exec) ??
          extractCurrentHumanTurnTextFromExec(exec)
        const hasDirectHumanTicketTurn =
          automatedSource !== null
            ? false
            : specOptions?.resolveHasDirectHumanTicketTurn?.(sessionId, exec) ??
              hasDirectHumanTicketTurnInExec(exec)
        const res = await host.toolRegistry.invokeTool(
          CHANNEL_HANDOVER_CONTROL_TOOL_NAME,
          parsed.data as Record<string, unknown>,
          {
            sessionId,
            callerBotHandle,
            isDingTalkHmSession:
              specOptions?.resolveIsDingTalkHmSession?.(sessionId, exec) ??
              hasDingTalkHmSessionMarker(exec),
            isAutomatedTurn: automatedSource !== null,
            automatedTurnSource: automatedSource,
            currentUserTurnText,
            hasDirectHumanTicketTurn
          }
        )
        return toLosslessJson(res)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `账号托管状态治理（${String(args.action ?? 'status')}）`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: OPS_CONTROL_TOOL_NAME,
      description:
        '【@zp 专属】零外网统一运维大盘与安全治理：1 次调用查看全部招聘定时任务、滞留 blocked 工单、活跃 CLI、BOSS 搜索畅聊卡授权态、跨岗积压与账号健康度（overview），或在 HR 直接指令下暂停/恢复/立即触发招聘定时任务（pause_schedule/resume_schedule/run_schedule_now）、清理历史滞留工单（stop_ticket/close_ticket，绝不强杀活跃 CLI）、按账号开启/关闭 BOSS 搜索畅聊卡对话授权（configure_boss_paid_search，不设单轮上限、零现金充值）及归档静音已下线老岗位（set_offline_job_archive_state，仅支持 boss/zhilian）。',
      environment: 'independent',
      timeoutMs: 15_000,
      isConcurrencySafe: () => false,
      parameters: {
        action: {
          type: 'string',
          enum: [
            'overview',
            'pause_schedule',
            'resume_schedule',
            'run_schedule_now',
            'stop_ticket',
            'close_ticket',
            'configure_boss_paid_search',
            'set_offline_job_archive_state',
            'settle_stale_inbox_backlog'
          ],
          required: true,
          description: '运维动作。'
        },
        platform: {
          type: 'string',
          enum: ['boss', 'zhilian', 'liepin', '51job', 'beisen'],
          description: '可选：按平台/北森过滤（configure_boss_paid_search 仅支持 boss；set_offline_job_archive_state 仅支持 boss/zhilian）。'
        },
        account: {
          type: 'string',
          description: '可选：多账号槽位 ID、备注名或登录人实名（同平台多账号写操作必填，否则返回 ACCOUNT_DISAMBIGUATION_REQUIRED）。'
        },
        scheduleId: {
          type: 'string',
          description: 'pause_schedule / resume_schedule / run_schedule_now 必填定时任务 ID。'
        },
        ticketIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'stop_ticket / close_ticket 指定工单 ID 列表（最多 20 个）。'
        },
        staleBlockedOnly: {
          type: 'boolean',
          description: '可选：批量筛选滞留 blocked/question 工单（未传 confirmedByUser=true 时仅预览）。'
        },
        minAgeMinutes: {
          type: 'integer',
          description: '可选：滞留判定最小静默分钟数（默认 30）。'
        },
        confirmedByUser: {
          type: 'boolean',
          description: '批量关闭工单、开启/关闭 BOSS 搜索畅聊卡授权或归档停招老岗时必须获 HR 确认后传 true。'
        },
        reason: {
          type: 'string',
          description: '可选：操作说明（写入本地审计日志）。'
        },
        enabled: {
          type: 'boolean',
          description: 'configure_boss_paid_search：true=解锁 user-target-unlimited，false=锁回 disabled/0，省略=仅查询当前状态。'
        },
        userApprovalQuote: {
          type: 'string',
          description: 'configure_boss_paid_search 开启（enabled=true）时必填：引用 HR 主对话同意原话（2~300 字）。'
        },
        jobIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'set_offline_job_archive_state 必填：1~50 个已下线老岗位 ID。'
        },
        jobTitle: {
          type: 'string',
          description: '可选：停招老岗位名称备注。'
        },
        archiveState: {
          type: 'string',
          enum: ['asked_once', 'archived_muted', 'keep_following'],
          description: 'set_offline_job_archive_state 必填：停招老岗归档状态。'
        },
        staleDays: {
          type: 'integer',
          description: 'settle_stale_inbox_backlog 可选：超期天数阈值（默认 14，范围 7~90）。'
        },
        syncPlatformRead: {
          type: 'boolean',
          description: 'settle_stale_inbox_backlog 可选：true 时按拟人节拍串行静默标已读最多 20 条（默认 false 纯本地沉降，绝不发礼貌消息）。'
        },
        maxPlatformMarkRead: {
          type: 'integer',
          description: 'settle_stale_inbox_backlog 可选：syncPlatformRead 单批上限（1~20，默认 20）。'
        }
      },
      output: {
        schema: OPS_CONTROL_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = opsControlInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const sessionId = extractSessionIdFromExec(exec)
        const callerBotHandle = extractCallerBotHandleFromExec(exec)
        const automatedSource = detectAutomatedTurnSource(exec)
        const res = await host.toolRegistry.invokeTool(
          OPS_CONTROL_TOOL_NAME,
          parsed.data as Record<string, unknown>,
          {
            sessionId,
            callerBotHandle,
            isDingTalkHmSession:
              specOptions?.resolveIsDingTalkHmSession?.(sessionId, exec) ??
              hasDingTalkHmSessionMarker(exec),
            isAutomatedTurn: automatedSource !== null,
            automatedTurnSource: automatedSource
          }
        )
        return toLosslessJson(res)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `招聘定时任务与工单治理（${String(args.action ?? 'overview')}）`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: LOCAL_LEDGER_SUMMARY_TOOL_NAME,
      description:
        '【@zp 专属 · 100% 离线 <100ms 零外网】聚合四平台本地 SQLite 账本、校准台档案、智联日安全配额（35 招呼 / 15 导出）与岗位画像，秒级返回今日/昨日/近7日/自定义日期（北京时间）总账与确定性收班日报（shiftReportMarkdown），无需派单给子专员。',
      environment: 'independent',
      timeoutMs: 15_000,
      isConcurrencySafe: () => true,
      parameters: {
        range: {
          type: 'string',
          enum: ['today', 'yesterday', 'last_7_days', 'custom'],
          description: '统计时间范围（默认 today，按北京时间）。'
        },
        from: {
          type: 'string',
          description: 'range=custom 起始日期（YYYY-MM-DD）。'
        },
        to: {
          type: 'string',
          description: 'range=custom 结束日期（YYYY-MM-DD）。'
        },
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          description: '可选：按平台过滤。'
        },
        account: ACCOUNT_PARAM_SPEC,
        jobTitle: {
          type: 'string',
          description: '可选：按岗位名称关键词过滤。'
        },
        includeShiftReport: {
          type: 'boolean',
          description: '是否附带确定性收班日报 Markdown（默认 true）。'
        }
      },
      output: {
        schema: LOCAL_LEDGER_SUMMARY_OUTPUT_SCHEMA,
        render: (args, value) => {
          const obj = asObj(value)
          const notices = Array.isArray(obj?.crossJobBacklogNotices)
            ? (obj.crossJobBacklogNotices as unknown[])
            : []
          const reminders: string[] = []
          for (const item of notices) {
            const rec = asObj(item)
            if (
              rec?.hasNotice === true &&
              typeof rec.proactiveReminderZh === 'string' &&
              rec.proactiveReminderZh.trim().length > 0
            ) {
              reminders.push(rec.proactiveReminderZh.trim())
            }
          }
          if (reminders.length === 0) {
            return renderJsonText(args, value)
          }
          return [
            {
              type: 'text',
              text: `${reminders.join('\n')}\n\n${JSON.stringify(value, null, 2)}`
            }
          ]
        }
      },
      execute: async (args, exec) => {
        const parsed = localLedgerSummaryInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const sessionId = extractSessionIdFromExec(exec)
        const callerBotHandle = extractCallerBotHandleFromExec(exec)
        const automatedSource = detectAutomatedTurnSource(exec)
        const res = await host.toolRegistry.invokeTool(
          LOCAL_LEDGER_SUMMARY_TOOL_NAME,
          parsed.data as Record<string, unknown>,
          {
            sessionId,
            callerBotHandle,
            isDingTalkHmSession:
              specOptions?.resolveIsDingTalkHmSession?.(sessionId, exec) ??
              hasDingTalkHmSessionMarker(exec),
            isAutomatedTurn: automatedSource !== null,
            automatedTurnSource: automatedSource
          }
        )
        return toLosslessJson(res)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `离线秒查本地招聘总账（${String(args.range ?? 'today')}）`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: LOCAL_CANDIDATE_LOOKUP_TOOL_NAME,
      description:
        '【@zp 专属 · 100% 离线 <100ms 零外网】跨四平台本地 SQLite 账本与校准台秒查某位候选人历史触达记录（平台/账号/打招呼/附件原件/人工判定/知遇推送状态），同名自动标注歧义绝不误合并。',
      environment: 'independent',
      timeoutMs: 15_000,
      isConcurrencySafe: () => true,
      parameters: {
        query: {
          type: 'string',
          description: '候选人姓名、公司或关键词（与 uid 二选一）。'
        },
        uid: {
          type: 'string',
          description: '精确 UID / candidateRef（与 query 二选一）。'
        },
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          description: '可选：限定平台。'
        },
        account: ACCOUNT_PARAM_SPEC,
        limit: {
          type: 'integer',
          description: '最大返回条数（默认 10，最高 30）。'
        }
      },
      output: {
        schema: LOCAL_CANDIDATE_LOOKUP_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = localCandidateLookupInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const sessionId = extractSessionIdFromExec(exec)
        const callerBotHandle = extractCallerBotHandleFromExec(exec)
        const automatedSource = detectAutomatedTurnSource(exec)
        const res = await host.toolRegistry.invokeTool(
          LOCAL_CANDIDATE_LOOKUP_TOOL_NAME,
          parsed.data as Record<string, unknown>,
          {
            sessionId,
            callerBotHandle,
            isDingTalkHmSession:
              specOptions?.resolveIsDingTalkHmSession?.(sessionId, exec) ??
              hasDingTalkHmSessionMarker(exec),
            isAutomatedTurn: automatedSource !== null,
            automatedTurnSource: automatedSource
          }
        )
        return toLosslessJson(res)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `离线秒查候选人历史：${String(args.query ?? args.uid ?? '')}`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: CALIBRATION_MANAGE_TOOL_NAME,
      description:
        '【@zp 专属】对话式校准台与自动推知遇治理：标记候选人人工判定与备注（set_verdict，可选附带站内沟通补证）、单调追加站内沟通补充确认与交接画像（record_communication_confirmations，无需改判，必填候选人原话摘录、禁含手机号/邮箱/微信号）、岗位定稿并绑定知遇推荐岗/面试官及开关自动推知遇（configure_job_auto_push，严守水位线绝不补推历史旧附件）、查看与确认重试失败推送（list_failed_pushes / retry_failed_push，硬拒退出码 4 未知态与人工不合适）、清理草稿岗位（cleanup_job_drafts）。写操作仅限 HR 本轮直接对话。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => false,
      parameters: {
        action: {
          type: 'string',
          enum: [
            'set_verdict',
            'record_communication_confirmations',
            'configure_job_auto_push',
            'list_failed_pushes',
            'retry_failed_push',
            'cleanup_job_drafts'
          ],
          required: true,
          description: '校准台治理动作。'
        },
        uid: {
          type: 'string',
          description: 'record_communication_confirmations 单人快捷可选：目标候选人 UID。'
        },
        name: {
          type: 'string',
          description: 'record_communication_confirmations 单人快捷可选：目标候选人姓名。'
        },
        items: {
          type: 'array',
          items: { type: 'json' },
          description:
            'set_verdict / record_communication_confirmations 列表：[{ uid?, name?, platform?, verdict?: "approved"|"rejected"|"pending", note?, communicationConfirmations?, handoffProfile? }]（最多 20 人）。'
        },
        communicationConfirmations: {
          type: 'array',
          items: { type: 'json' },
          description:
            'record_communication_confirmations（或单人 set_verdict）可选：站内沟通补充确认数组（每条必填 topic/label/conclusion/candidateQuote 候选人原话摘录，严禁含手机号/邮箱/微信号）。'
        },
        handoffProfile: {
          type: 'object',
          additionalProperties: true,
          description:
            'record_communication_confirmations（或单人 set_verdict）可选：结构化交接画像（employment/salary/availability/location/contactStatus/tags，严禁含联系方式 PII）。'
        },
        jobKey: {
          type: 'string',
          description: 'configure_job_auto_push 可选：精确岗位 jobKey。'
        },
        jobTitle: {
          type: 'string',
          description: 'configure_job_auto_push 可选：岗位名称。'
        },
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job', 'all'],
          description: '可选：归属平台。'
        },
        account: ACCOUNT_PARAM_SPEC,
        calibrationStatus: {
          type: 'string',
          enum: ['calibrating', 'calibrated'],
          description: '岗位校准状态（开启自动推必须为 calibrated）。'
        },
        autoPushEnabled: {
          type: 'boolean',
          description: '是否开启「收到已验证本人原件自动发起知遇业务筛选」。'
        },
        recommendedJobTitle: {
          type: 'string',
          description: '可选：知遇目标推荐岗位名（跨岗推荐时指定）。'
        },
        recommendedJobKey: {
          type: 'string',
          description: '可选：知遇目标推荐岗位 Key。'
        },
        reviewerIds: {
          type: 'array',
          items: { type: 'string' },
          description: '已核验的知遇面试官 OneID userId 列表。'
        },
        reviewerProfiles: {
          type: 'array',
          items: { type: 'json' },
          description: '可选：面试官档案快照。'
        },
        reviewerQueries: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：面试官姓名关键词列表（宿主机自动调用知遇目录校验 uniqueMatch，重名即停下请示）。'
        },
        candidateUids: {
          type: 'array',
          items: { type: 'string' },
          description: 'retry_failed_push 可选：指定要重试的候选人 UID 列表。'
        },
        jobKeys: {
          type: 'array',
          items: { type: 'string' },
          description: 'cleanup_job_drafts 可选：指定清理的 draft jobKey 列表。'
        },
        confirmedByUser: {
          type: 'boolean',
          description: '开启自动推/重试推送/清理草稿执行前须获 HR 确认并传 true（否则仅返回预览）。'
        }
      },
      output: {
        schema: CALIBRATION_MANAGE_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const normalizedArgs: Record<string, unknown> = { ...(args as Record<string, unknown>) }
        for (const jsonArrKey of ['items', 'communicationConfirmations', 'reviewerProfiles'] as const) {
          if (args[jsonArrKey] !== undefined) {
            const norm = normalizeJsonArrayElementsToolArg(args[jsonArrKey], {
              fieldName: jsonArrKey
            })
            if (!norm.ok) {
              throw new ToolArgsErrorCtor([norm.error])
            }
            normalizedArgs[jsonArrKey] = norm.value
          }
        }
        if (args.handoffProfile !== undefined) {
          const normHandoff = normalizeJsonToolArg(args.handoffProfile, {
            fieldName: 'handoffProfile',
            expect: 'object'
          })
          if (!normHandoff.ok) {
            throw new ToolArgsErrorCtor([normHandoff.error])
          }
          normalizedArgs.handoffProfile = normHandoff.value
        }
        const parsed = calibrationManageInputSchema.safeParse(normalizedArgs)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const sessionId = extractSessionIdFromExec(exec)
        const callerBotHandle = extractCallerBotHandleFromExec(exec)
        const automatedSource = detectAutomatedTurnSource(exec)
        const res = await host.toolRegistry.invokeTool(
          CALIBRATION_MANAGE_TOOL_NAME,
          parsed.data as Record<string, unknown>,
          {
            sessionId,
            callerBotHandle,
            isDingTalkHmSession:
              specOptions?.resolveIsDingTalkHmSession?.(sessionId, exec) ??
              hasDingTalkHmSessionMarker(exec),
            isAutomatedTurn: automatedSource !== null,
            automatedTurnSource: automatedSource
          }
        )
        return toLosslessJson(res)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `校准台配置与治理（${String(args.action ?? '')}）`,
        kind: 'other',
        rawInput: args
      })
    },
    {
      name: ZHIYU_QUERY_TOOL_NAME,
      description: host.configStore.isExternalTenantSync()
        ? '【@zp 专属 · 严格只读】使用当前 HR 本人知遇设备码凭据直查知遇业务筛选进展、面试官待筛积压（如“某位面试官还有多少简历没筛？”）、候选人状态与管理统计（非管理员自动优雅降级为本人可见批次）。零写入，绝不使用全局分析令牌。'
        : '【@zp 专属 · 严格只读】使用当前 HR 本人知遇 OneID 设备码凭据直查知遇业务筛选进展、面试官待筛积压（如“宋效明还有多少简历没筛？”）、候选人状态与管理统计（非管理员自动优雅降级为本人可见批次）。零写入，绝不使用全局分析令牌。',
      environment: 'independent',
      timeoutMs: 30_000,
      isConcurrencySafe: () => true,
      parameters: {
        mode: {
          type: 'string',
          enum: [
            'overview',
            'batches',
            'batch_detail',
            'results',
            'reviewer_backlog',
            'candidate_status',
            'my_tasks',
            'execution_stats',
            'hrbp_stats'
          ],
          required: true,
          description: '只读查询模式。'
        },
        batchId: { type: 'string', description: '批次 ID（batch_detail 必填，results/my_tasks 可选）。' },
        reviewerId: { type: 'string', description: '面试官 OneID userId。' },
        reviewerQuery: { type: 'string', description: '面试官姓名或工号（宿主机自动核验 uniqueMatch）。' },
        candidateName: { type: 'string', description: '候选人姓名（candidate_status）。' },
        uid: { type: 'string', description: '候选人平台 UID（candidate_status 配合 platform+account）。' },
        platform: {
          type: 'string',
          enum: ['liepin', 'boss', 'zhilian', '51job'],
          description: '可选：来源平台。'
        },
        account: { type: 'string', description: '可选：来源账号。' },
        role: { type: 'string', description: '可选：岗位名称关键词。' },
        department: { type: 'string', description: '可选：一级部门（execution_stats / hrbp_stats）。' },
        status: {
          type: 'string',
          enum: ['pending', 'hold', 'interview', 'reject', 'open', 'all'],
          description: '可选：筛选状态。'
        },
        range: {
          type: 'string',
          enum: ['this-week', 'last-week', 'this-month', 'last-month', 'custom', 'all'],
          description: '可选：统计时间段。'
        },
        from: { type: 'string', description: '可选：起始日期（YYYY-MM-DD）。' },
        to: { type: 'string', description: '可选：结束日期（YYYY-MM-DD）。' },
        q: { type: 'string', description: '可选：搜索关键词。' },
        page: { type: 'integer', description: '页码（默认 1）。' },
        pageSize: { type: 'integer', description: '每页条数（默认 20，最高 50）。' }
      },
      output: {
        schema: ZHIYU_QUERY_OUTPUT_SCHEMA,
        render: renderJsonText
      },
      execute: async (args, exec) => {
        const parsed = zhiyuQueryInputSchema.safeParse(args)
        if (!parsed.success) {
          throw new ToolArgsErrorCtor(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`))
        }
        const sessionId = extractSessionIdFromExec(exec)
        const callerBotHandle = extractCallerBotHandleFromExec(exec)
        const automatedSource = detectAutomatedTurnSource(exec)
        const res = await host.toolRegistry.invokeTool(
          ZHIYU_QUERY_TOOL_NAME,
          parsed.data as Record<string, unknown>,
          {
            sessionId,
            callerBotHandle,
            isDingTalkHmSession:
              specOptions?.resolveIsDingTalkHmSession?.(sessionId, exec) ??
              hasDingTalkHmSessionMarker(exec),
            isAutomatedTurn: automatedSource !== null,
            automatedTurnSource: automatedSource
          }
        )
        return toLosslessJson(res)
      },
      presentCall: (args) => ({
        card: 'generic',
        title: `知遇只读直查（${String(args.mode ?? 'overview')}）`,
        kind: 'other',
        rawInput: args
      })
    }
  ]
}

export function extractCallerBotHandleFromExec(exec: unknown): string | null {
  if (!exec || typeof exec !== 'object') return null
  const raw = exec as Record<string, unknown>
  const readHandle = (v: unknown): string | null => {
    if (typeof v !== 'string') return null
    const clean = v.trim().replace(/^@+/, '').toLowerCase()
    return clean ? clean : null
  }
  const agent =
    raw.agent && typeof raw.agent === 'object' ? (raw.agent as Record<string, unknown>) : undefined
  const agentBot =
    agent?.bot && typeof agent.bot === 'object'
      ? (agent.bot as Record<string, unknown>)
      : undefined
  const directBot =
    raw.bot && typeof raw.bot === 'object' ? (raw.bot as Record<string, unknown>) : undefined
  return (
    readHandle(raw.callerBotHandle) ??
    readHandle(agent?.handle) ??
    readHandle(agentBot?.handle) ??
    readHandle(directBot?.handle) ??
    null
  )
}

export function extractSessionIdFromExec(exec: unknown): string | null {
  if (!exec || typeof exec !== 'object') return null
  const raw = exec as Record<string, unknown>
  const readNonEmpty = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v.trim() : null
  const agent =
    raw.agent && typeof raw.agent === 'object' ? (raw.agent as Record<string, unknown>) : undefined
  const agentSession =
    agent?.session && typeof agent.session === 'object'
      ? (agent.session as Record<string, unknown>)
      : undefined
  const agentSessionHeader =
    agentSession?.header && typeof agentSession.header === 'object'
      ? (agentSession.header as Record<string, unknown>)
      : undefined
  const directSession =
    raw.session && typeof raw.session === 'object'
      ? (raw.session as Record<string, unknown>)
      : undefined
  const directSessionHeader =
    directSession?.header && typeof directSession.header === 'object'
      ? (directSession.header as Record<string, unknown>)
      : undefined
  return (
    readNonEmpty(agent?.id) ??
    readNonEmpty(agentSessionHeader?.id) ??
    readNonEmpty(agentSession?.id) ??
    readNonEmpty(raw.sessionId) ??
    readNonEmpty(directSessionHeader?.id) ??
    readNonEmpty(directSession?.id) ??
    null
  )
}

export function extractSessionEventPayload(listenerArgs: unknown[]): {
  eventType: string | null
  sessionId: string | null
  turnId: string | null
  topicId?: string
  eventTopicId?: string
  sessionTopicId?: string
} {
  const first = listenerArgs[0]
  const second = listenerArgs[1]
  const firstObj =
    first && typeof first === 'object' && !Array.isArray(first)
      ? (first as Record<string, unknown>)
      : undefined
  const secondObj =
    second && typeof second === 'object' && !Array.isArray(second)
      ? (second as Record<string, unknown>)
      : undefined
  const event = (secondObj ?? firstObj) as
    | {
        type?: unknown
        sessionId?: unknown
        turnId?: unknown
        turn?: unknown
        topicId?: unknown
        topic?: { id?: unknown }
        data?: {
          turn?: unknown
          turnId?: unknown
          sessionId?: unknown
          topicId?: unknown
          topic?: { id?: unknown }
        }
        session?: { id?: unknown; topicId?: unknown; header?: { id?: unknown; topicId?: unknown } }
        agent?: { id?: unknown; session?: { id?: unknown; header?: { id?: unknown } } }
      }
    | undefined
  const sessionObj = secondObj ? firstObj : undefined
  const readStr = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() ? v.trim() : null
  const readTurn = (v: unknown): string | null => {
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (typeof v === 'number' && Number.isFinite(v)) return `turn_${Math.trunc(v)}`
    return null
  }
  const sessionHeader =
    sessionObj?.header && typeof sessionObj.header === 'object'
      ? (sessionObj.header as Record<string, unknown>)
      : undefined
  const firstAgent =
    firstObj?.agent && typeof firstObj.agent === 'object'
      ? (firstObj.agent as Record<string, unknown>)
      : undefined
  const firstAgentSession =
    firstAgent?.session && typeof firstAgent.session === 'object'
      ? (firstAgent.session as Record<string, unknown>)
      : undefined
  const firstAgentSessionHeader =
    firstAgentSession?.header && typeof firstAgentSession.header === 'object'
      ? (firstAgentSession.header as Record<string, unknown>)
      : undefined

  const sessionId =
    readStr(first) ??
    readStr(sessionHeader?.id) ??
    readStr(sessionObj?.id) ??
    readStr(sessionObj?.sessionId) ??
    readStr(firstAgent?.id) ??
    readStr(firstAgentSessionHeader?.id) ??
    readStr(firstAgentSession?.id) ??
    readStr(event?.sessionId) ??
    readStr(event?.data?.sessionId) ??
    readStr(event?.session?.header?.id) ??
    readStr(event?.session?.id) ??
    readStr(event?.agent?.id) ??
    readStr(event?.agent?.session?.header?.id) ??
    readStr(event?.agent?.session?.id) ??
    null

  const turnObj =
    event?.turn && typeof event.turn === 'object'
      ? (event.turn as Record<string, unknown>)
      : undefined
  const turnId =
    readTurn(event?.turnId) ??
    readTurn(turnObj?.id) ??
    readTurn(event?.data?.turnId) ??
    readTurn(event?.data?.turn) ??
    readTurn(event?.turn) ??
    null
  const eventType = typeof event?.type === 'string' ? event.type : null
  const eventTopicId =
    readStr(event?.topicId) ??
    readStr(event?.topic?.id) ??
    readStr(event?.data?.topicId) ??
    readStr(event?.data?.topic?.id) ??
    null
  const sessionTopicId =
    readStr(event?.session?.topicId) ??
    readStr(event?.session?.header?.topicId) ??
    readStr(sessionObj?.topicId) ??
    readStr(sessionHeader?.topicId) ??
    readStr(firstObj?.topicId) ??
    null
  const topicId = eventTopicId ?? sessionTopicId
  return {
    eventType,
    sessionId,
    turnId,
    ...(topicId ? { topicId } : {}),
    ...(eventTopicId ? { eventTopicId } : {}),
    ...(sessionTopicId ? { sessionTopicId } : {})
  }
}

/**
 * Compiles all recruiting tool definitions through DSH `defineTool` and wraps every tool execution
 * inside `captureBatchStore.runWithExecutionContext` so concurrent Bots (`@liepin` / `@zhilian` / `@zp`)
 * never cross-contaminate session/batch IDs.
 */
export function createRecruitingDshTools(
  host: RecruitingHostPlugin,
  dshTools: DshToolsModuleLike,
  options?: {
    sessionJobPromptDigestCache?: Map<string, string>
    lastRenderedJobKeyByScope?: Map<string, string>
    jobPromptOmissionCountByKey?: Map<string, number>
    resolveContextEpoch?: (sessionId: string) => string
    resolveSessionGuardFlags?: (
      sessionId: string | null,
      exec: unknown
    ) => {
      isDingTalkHmSession?: boolean
      dingTalkScene?: DingTalkGuardScene | null
      isAutomatedTurn?: boolean
      automatedTurnSource?: string | null
      currentUserTurnText?: string | null
      hasDirectHumanTicketTurn?: boolean
    }
  }
): DshToolDefinition[] {
  const specs = buildRecruitingDshToolSpecs(host, dshTools.ToolArgsError, {
    sessionJobPromptDigestCache: options?.sessionJobPromptDigestCache,
    lastRenderedJobKeyByScope: options?.lastRenderedJobKeyByScope,
    jobPromptOmissionCountByKey: options?.jobPromptOmissionCountByKey,
    resolveContextEpoch: options?.resolveContextEpoch,
    resolveCurrentUserTurnText: (sessionId, exec) =>
      options?.resolveSessionGuardFlags?.(sessionId, exec)?.currentUserTurnText ??
      extractCurrentHumanTurnTextFromExec(exec),
    resolveHasDirectHumanTicketTurn: (sessionId, exec) =>
      options?.resolveSessionGuardFlags?.(sessionId, exec)?.hasDirectHumanTicketTurn ??
      hasDirectHumanTicketTurnInExec(exec),
    resolveIsDingTalkHmSession: (sessionId, exec) =>
      options?.resolveSessionGuardFlags?.(sessionId, exec)?.isDingTalkHmSession === true ||
      hasDingTalkHmSessionMarker(exec)
  })
  return specs.map((spec) => {
    assertExplicitAdditionalProperties(spec.output.schema, `${spec.name}.output.schema`)
    const originalExecute = spec.execute
    return dshTools.defineTool({
      ...spec,
      execute: async (args, exec) => {
        const sessionId = extractSessionIdFromExec(exec)
        const sessionFlags = options?.resolveSessionGuardFlags?.(sessionId, exec)
        const execHmInfo = extractDingTalkHmSessionInfo(exec)
        const isHm = sessionFlags?.isDingTalkHmSession === true || execHmInfo.isDingTalkHmSession
        const hmScene = isHm
          ? mergeDingTalkSessionScene(sessionFlags?.dingTalkScene, execHmInfo.scene)
          : null
        const hmDecision = evaluateDingTalkHmToolGuard(
          spec.name,
          isHm,
          args,
          (actionName) => host.beisenService.isWriteAction(actionName),
          hmScene
        )
        if (!hmDecision.allowed) {
          const err = new Error(hmDecision.reason) as Error & { code?: string }
          err.code = hmDecision.code
          throw err
        }
        if (spec.name === CLEAR_DEAD_LOCK_TOOL_NAME) {
          const domainResolver = host.commissionRuntimeManager.getDomainResolver()
          const resolvedBot = sessionId ? domainResolver.resolveBotForSession(sessionId) : null
          const ticketOrigin = domainResolver.inspectSessionTicketOrigin(sessionId)
          const callerDomain = domainResolver.resolveSessionDomain(sessionId)
          const callerBotHandle =
            extractCallerBotHandleFromExec(exec) ??
            (resolvedBot?.handle
              ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase()
              : null) ??
            ticketOrigin.botHandle
          const autoSrc =
            sessionFlags?.automatedTurnSource ??
            detectAutomatedTurnSource(exec) ??
            (ticketOrigin.isScheduleOriginated
              ? `ticket:${ticketOrigin.via ?? ticketOrigin.requesterKind ?? 'schedule'}`
              : null)
          const clearDecision = evaluateClearDeadLockAccessGuard({
            toolName: spec.name,
            args,
            callerBotHandle,
            callerDomain,
            isDispatcherSession: domainResolver.isDispatcherSession(sessionId),
            isDingTalkHmSession: isHm,
            isAutomatedTurn: sessionFlags?.isAutomatedTurn === true || autoSrc !== null,
            automatedTurnSource: autoSrc,
            isTicketSession: ticketOrigin.isTicketSession,
            isScheduleOriginatedTicket: ticketOrigin.isScheduleOriginated,
            validateArgs: true
          })
          if (!clearDecision.allowed) {
            const err = new Error(clearDecision.reason) as Error & { code?: string }
            err.code = clearDecision.code
            throw err
          }
        }
        if (CHIEF_OF_STAFF_TOOL_NAMES.has(spec.name)) {
          const domainResolver = host.commissionRuntimeManager.getDomainResolver()
          const resolvedBot = sessionId ? domainResolver.resolveBotForSession(sessionId) : null
          const ticketOrigin = domainResolver.inspectSessionTicketOrigin(sessionId)
          const callerDomain = domainResolver.resolveSessionDomain(sessionId)
          const callerBotHandle =
            extractCallerBotHandleFromExec(exec) ??
            (resolvedBot?.handle
              ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase()
              : null) ??
            ticketOrigin.botHandle
          const autoSrc =
            sessionFlags?.automatedTurnSource ??
            detectAutomatedTurnSource(exec) ??
            (ticketOrigin.isScheduleOriginated
              ? `ticket:${ticketOrigin.via ?? ticketOrigin.requesterKind ?? 'schedule'}`
              : null)
          const cosDecision = evaluateChiefOfStaffToolGuard({
            toolName: spec.name,
            args,
            callerBotHandle,
            callerDomain,
            isDispatcherSession: domainResolver.isDispatcherSession(sessionId),
            isDingTalkHmSession: isHm,
            isAutomatedTurn: sessionFlags?.isAutomatedTurn === true || autoSrc !== null,
            automatedTurnSource: autoSrc,
            isTicketSession: ticketOrigin.isTicketSession,
            isScheduleOriginatedTicket: ticketOrigin.isScheduleOriginated,
            currentUserTurnText:
              sessionFlags?.currentUserTurnText ?? extractCurrentHumanTurnTextFromExec(exec),
            hasDirectHumanTicketTurn:
              sessionFlags?.hasDirectHumanTicketTurn ?? hasDirectHumanTicketTurnInExec(exec)
          })
          if (!cosDecision.allowed) {
            const err = new Error(cosDecision.reason) as Error & { code?: string }
            err.code = cosDecision.code
            throw err
          }
        }
        if (BEISEN_PHONE_TOOL_NAMES.has(spec.name)) {
          const domainResolver = host.commissionRuntimeManager.getDomainResolver()
          const resolvedBot = sessionId ? domainResolver.resolveBotForSession(sessionId) : null
          const ticketOrigin = domainResolver.inspectSessionTicketOrigin(sessionId)
          const callerDomain = domainResolver.resolveSessionDomain(sessionId)
          const callerBotHandle =
            extractCallerBotHandleFromExec(exec) ??
            (resolvedBot?.handle
              ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase()
              : null) ??
            ticketOrigin.botHandle
          const autoSrc =
            sessionFlags?.automatedTurnSource ??
            detectAutomatedTurnSource(exec) ??
            (ticketOrigin.isScheduleOriginated
              ? `ticket:${ticketOrigin.via ?? ticketOrigin.requesterKind ?? 'schedule'}`
              : null)
          const phoneDecision = evaluateBeisenPhoneToolGuard({
            toolName: spec.name,
            args,
            callerBotHandle,
            callerDomain,
            isDispatcherSession: domainResolver.isDispatcherSession(sessionId),
            isDingTalkHmSession: isHm,
            isAutomatedTurn: sessionFlags?.isAutomatedTurn === true || autoSrc !== null,
            automatedTurnSource: autoSrc,
            isTicketSession: ticketOrigin.isTicketSession,
            isScheduleOriginatedTicket: ticketOrigin.isScheduleOriginated
          })
          if (!phoneDecision.allowed) {
            const err = new Error(phoneDecision.reason) as Error & { code?: string }
            err.code = phoneDecision.code
            throw err
          }
        }
        if (spec.name === ACCOUNT_BOT_PROVISION_TOOL_NAME) {
          const domainResolver = host.commissionRuntimeManager.getDomainResolver()
          const resolvedBot = sessionId ? domainResolver.resolveBotForSession(sessionId) : null
          const ticketOrigin = domainResolver.inspectSessionTicketOrigin(sessionId)
          const callerDomain = domainResolver.resolveSessionDomain(sessionId)
          const callerBotHandle =
            extractCallerBotHandleFromExec(exec) ??
            (resolvedBot?.handle
              ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase()
              : null) ??
            ticketOrigin.botHandle
          const autoSrc =
            sessionFlags?.automatedTurnSource ??
            detectAutomatedTurnSource(exec) ??
            (ticketOrigin.isScheduleOriginated
              ? `ticket:${ticketOrigin.via ?? ticketOrigin.requesterKind ?? 'schedule'}`
              : null)
          const provDecision = evaluateAccountBotProvisionGuard({
            toolName: spec.name,
            args,
            callerBotHandle,
            callerDomain,
            isDispatcherSession: domainResolver.isDispatcherSession(sessionId),
            isDingTalkHmSession: isHm,
            isAutomatedTurn: sessionFlags?.isAutomatedTurn === true || autoSrc !== null,
            automatedTurnSource: autoSrc,
            isTicketSession: ticketOrigin.isTicketSession,
            isScheduleOriginatedTicket: ticketOrigin.isScheduleOriginated
          })
          if (!provDecision.allowed) {
            const err = new Error(provDecision.reason) as Error & { code?: string }
            err.code = provDecision.code
            throw err
          }
        }
        // Code-level Bot-Account hard scope isolation in compile wrapper
        let wrapperBoundPlatform: PlatformId | null = null
        let wrapperBoundAccountId: string | null = null
        {
          const domainResolver = host.commissionRuntimeManager.getDomainResolver()
          const resolvedBot = sessionId ? domainResolver.resolveBotForSession(sessionId) : null
          const callerHandle =
            extractCallerBotHandleFromExec(exec) ??
            (resolvedBot?.handle ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase() : null)
          const binding =
            host.accountBotService.getBindingByBotSync(
              resolvedBot ?? (callerHandle ? { id: '', handle: callerHandle } : null)
            )
          wrapperBoundPlatform = binding?.platform ?? null
          wrapperBoundAccountId = binding?.accountId ?? null
          if (binding) {
            const boundStatus = host.coordinator.getStatus(binding.platform, binding.accountId)
            const slots = host.coordinator.getPlatformAccountSlots(binding.platform)
            const statuses = host.coordinator.getPlatformSlotStatuses(binding.platform)
            const normalizedScopeArgs = normalizeMissingPlatformArgs(
              spec.name,
              args,
              wrapperBoundPlatform
            ) ?? args
            const scopeDecision = evaluateBotAccountScopeGuard({
              toolName: spec.name,
              args: normalizedScopeArgs,
              binding: {
                platform: binding.platform,
                accountId: binding.accountId,
                handle: binding.handle,
                scopeMode: binding.scopeMode,
                accountDisplayName:
                  boundStatus.accountName?.trim() ||
                  slots.find((s) => s.accountId === binding.accountId)?.label ||
                  null
              },
              resolveExplicitAccountId: (plat, rawAcc) => {
                const slotList = host.coordinator.getPlatformAccountSlots(plat)
                const lower = rawAcc.trim().toLowerCase()
                const byId = slotList.find(
                  (s) => s.accountId.toLowerCase() === lower || s.slotKey.toLowerCase() === lower
                )
                if (byId) return byId.accountId
                const byLabel = slotList.find((s) => s.label.trim().toLowerCase() === lower)
                if (byLabel) return byLabel.accountId
                const byName = statuses.find(
                  (st) => st.accountName && st.accountName.trim().toLowerCase() === lower
                )
                return byName?.slotId ?? null
              },
              hasActiveDedicatedBotForSlot: (plat, accId) =>
                host.accountBotService.hasActiveDedicatedBotForSlotSync(plat, accId),
              getDedicatedBotHandleForSlot: (plat, accId) =>
                host.accountBotService.getBindingBySlotSync(plat, accId)?.handle ?? null
            })
            if (!scopeDecision.allowed) {
              const err = new Error(scopeDecision.reason) as Error & { code?: string }
              err.code = scopeDecision.code
              throw err
            }
          }
        }
        const effectiveArgs =
          normalizeMissingPlatformArgs(spec.name, args, wrapperBoundPlatform) ?? args
        const argPlat =
          typeof effectiveArgs.platform === 'string' &&
          (effectiveArgs.platform === 'liepin' ||
            effectiveArgs.platform === 'boss' ||
            effectiveArgs.platform === 'zhilian' ||
            effectiveArgs.platform === '51job')
            ? (effectiveArgs.platform as PlatformId)
            : detectChannelMutexPlatform(spec.name, effectiveArgs, {
                boundPlatform: wrapperBoundPlatform
              })
        if (sessionId && argPlat) {
          host.captureBatchStore.bindPlatformSession(argPlat, sessionId)
        }
        try {
          return await host.captureBatchStore.runWithExecutionContext(
            { sessionId, platform: argPlat },
            () => host.coldStartTurnWatchdog.isolation.run(
              sessionId, extractSessionEventPayload([exec]).turnId, () => originalExecute(effectiveArgs, exec)
            )
          )
        } catch (err) {
          const errorObj = err as Error & {
            code?: string
            errorCode?: string
            details?: unknown
            cause?: unknown
          }
          host.incidentReporter.reportToolOrCliFailure({
            toolName: spec.name,
            platform: argPlat ?? null,
            errorCode:
              errorObj?.code ??
              errorObj?.errorCode ??
              (errorObj?.name === 'ToolArgsError' ? 'TOOL_ARGS_ERROR' : null),
            errorMessage: errorObj?.message ?? String(err),
            errorName: errorObj?.name ?? null,
            details: errorObj?.details ?? errorObj?.cause
          })
          const explicitArgAccountId =
            typeof effectiveArgs.accountId === 'string' && effectiveArgs.accountId.trim()
              ? effectiveArgs.accountId.trim()
              : typeof effectiveArgs.slotKey === 'string' && effectiveArgs.slotKey.includes(':')
                ? (parseChannelSlotKey(effectiveArgs.slotKey)?.accountId ?? null)
                : null
          const resolvedBlockerSlotId =
            explicitArgAccountId ??
            (wrapperBoundPlatform && (!argPlat || wrapperBoundPlatform === argPlat)
              ? wrapperBoundAccountId
              : null) ??
            DEFAULT_ACCOUNT_SLOT_ID
          host.blockerWatcher.observeToolOrCliBlocker({
            sessionId,
            toolName: spec.name,
            platform: argPlat ?? null,
            accountSlotId: resolvedBlockerSlotId,
            errorCode: errorObj?.code ?? (errorObj?.name === 'ToolArgsError' ? 'TOOL_ARGS_ERROR' : null),
            errorMessage: errorObj?.message ?? String(err)
          })
          throw err
        }
      }
    })
  })
}

function resolveDefaultNodeBinaryPath(configNodePath?: string): string | undefined {
  if (configNodePath) return configNodePath
  if (process.env.DSH_RECRUITING_NODE_BIN) return process.env.DSH_RECRUITING_NODE_BIN
  const major = Number(process.versions.node.split('.')[0])
  if (Number.isFinite(major) && major >= 24 && !('electron' in process.versions)) {
    return process.execPath
  }
  return undefined
}

/** Standard Cordis named plugin export: plugin name. */
export const name = 'recruiting'

/** Standard Cordis named plugin export: required core services (`webServer` and `systemPrompt` injected optionally). */
export const inject = ['tools'] as const

/**
 * Standard Cordis Host plugin entrypoint (`apply(ctx, config)`).
 *
 * Mounts:
 * 1. All 8 read-only/local-save recruiting tools via real DSH `defineTool` DSL
 * 2. Monotonic `ctx.tools.guard` + `tools/pre-execute` / `tools/result` hooks (channel mutex + 100% forbidden write block)
 * 3. `/api/recruiting` HTTP prefix route on `ctx.webServer` (owner Peer enforced)
 * 4. Concise recruiting policy & Strategy 2 prompt section via `ctx.systemPrompt.section`
 */
export async function apply(
  ctx: DshCordisContext,
  config: RecruitingDshPluginConfig = {}
): Promise<void> {
  // Item #699: Heal stale/ephemeral sandbox TMPDIR/TEMP/TMP (e.g. deleted `/tmp/oacp-*`)
  // at the earliest host-plugin boundary before startup probes, Cordis services, or dsh-bots calls.
  const tempEnvRepair = sanitizeProcessTempEnv()
  if (tempEnvRepair.repaired) {
    ctx.logger?.warn?.(
      `[recruiting] repaired unsafe/missing process temp env (${tempEnvRepair.repairedKeys.join(',')}) -> TMPDIR=${tempEnvRepair.safeTempDir}`,
      tempEnvRepair
    )
  }

  // Cordis 4.x strict proxy forbids accessing un-injected optional services directly on root `ctx`.
  // Bind `llm`, `settings`, and `agents` exclusively inside `ctx.inject([...], ...)` callbacks below.
  let activeLlm: DshLlmServiceLike | null = null
  let activeSettings: DshSettingsServiceLike | null = null
  let activeAgents: DshAgentsServiceLike | null = null
  let activeSessionController: DshSessionControllerLike | null = null
  const activeDingTalkHmSessions = new Map<string, DingTalkGuardScene>()
  const pendingDingTalkInboxBySession = new Map<string, DingTalkGuardScene>()
  const speculativeDingTalkFromInbox = new Set<string>()
  const activeAutomatedTurnsBySession = new Map<string, string>()
  const activeUserTurnTextBySession = new Map<string, string>()
  const activeDirectHumanTurnBySession = new Set<string>()
  const scopedPromptRefreshers = new Map<string, () => void>()

  // ConfigStore synchronously reads .workbench/config.json in its constructor. Gate it first.
  const hrWorkspace = config.hrWorkspace ?? process.env.DSH_RECRUITING_HR_WORKSPACE ??
    path.join(os.homedir(), '.local', 'share', 'zhiyu-workbench')
  try {
    await inspectStartup({
      hrWorkspace,
      skillsPath: config.recruitingSkillsPath ?? process.env.DSH_RECRUITING_SKILLS_PATH,
      timeoutMs: config.coldStartTurnWatchdogOptions?.probeTimeoutMs
    })
  } catch (error) {
    const reason = '招聘工作区不可读或访问超时，请核对目录和系统授权后重新启动。原配置和会话已保留。'
    ctx.logger?.warn?.(reason, error instanceof Error ? error.message : 'WORKSPACE_PROBE_FAILED')
    ctx.effect(() => ctx.tools.guard(exec => exec.name.startsWith('recruit_')
      ? { reason, info: { name: 'RecruitingPolicyError', code: 'WORKSPACE_START_BLOCKED', reason } }
      : undefined), 'recruiting.workspace.blocked')
    return
  }

  const host = createRecruitingHostPlugin({
    ...config,
    hrWorkspace,
    enforceCalibrationTruthGate: config.enforceCalibrationTruthGate ?? !config.cliExecutor,
    recruitingSkillsPath:
      config.recruitingSkillsPath ?? process.env.DSH_RECRUITING_SKILLS_PATH,
    liepinSessionPath: config.liepinSessionPath ?? process.env.DSH_RECRUITING_LIEPIN_SESSION,
    zhiyuOrigin: config.zhiyuOrigin ?? process.env.DSH_RECRUITING_ZHIYU_ORIGIN,
    nodeBinaryPath: resolveDefaultNodeBinaryPath(config.nodeBinaryPath),
    getLlm: config.getLlm ?? (() => activeLlm),
    getSettings: config.getSettings ?? (() => activeSettings),
    getAgents: config.getAgents ?? (() => activeAgents),
    getSessionController: config.getSessionController ?? (() => activeSessionController),
    blockerWatcherOptions: {
      isDingTalkHmSession: (sid) => activeDingTalkHmSessions.has(normalizeTrackerSessionKey(sid)),
      logger: ctx.logger,
      ...(config.blockerWatcherOptions ?? {})
    },
    roundHygieneOptions: {
      logger: ctx.logger,
      ...(config.roundHygieneOptions ?? {})
    }
  })

  ctx.effect(() => ctx.on('schedule/resolve-agent', async (id, next) => {
    if (typeof id === 'string') await host.roundHygieneSupervisor.beforeScheduleActivation(id)
    return (next as () => Promise<unknown>)()
  }, { prepend: true }), 'recruiting.schedule.pre-activation')

  host.coordinator.setPlatformMutexQueuedHook((event) => {
    ctx.logger?.warn?.(event.message)
  })
  config.onHostReady?.(host)

  // Item #418: Ensure DSH Host process PATH includes fixed commission venv, uv, and standalone DSH node
  // so `dsh-bash-local` (`bash -c` via `scrubbedParentEnv()`) resolves `uv`/`python3`/`node` even on
  // blank macOS Finder-launched GUI sessions (`PATH=/usr/bin:/bin:/usr/sbin:/sbin`).
  host.commissionRuntimeManager.ensureProcessRuntimePath()

  // Optional native DSH services (`llm`, `settings`, `agents`) for AI job-prompt drafting/polishing
  ctx.inject(['llm'], (llmCtx) => {
    const llm = llmCtx.llm
    if (!llm) return
    llmCtx.effect(() => {
      activeLlm = llm
      return () => {
        if (activeLlm === llm) activeLlm = null
      }
    }, 'recruiting: bind ctx.llm')
  })

  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.settings
    if (!settings) return
    settingsCtx.effect(() => {
      activeSettings = settings
      return () => {
        if (activeSettings === settings) activeSettings = null
      }
    }, 'recruiting: bind ctx.settings')
  })

  ctx.inject(['agents'], (agentsCtx) => {
    const agents = agentsCtx.agents
    if (!agents) return
    agentsCtx.effect(() => {
      activeAgents = agents
      return () => {
        if (activeAgents === agents) activeAgents = null
      }
    }, 'recruiting: bind ctx.agents')
  })

  ctx.inject(['sessionController'], (ctrlCtx) => {
    const controller = ctrlCtx.sessionController
    if (!controller) return
    ctrlCtx.effect(() => {
      activeSessionController = controller
      return () => {
        if (activeSessionController === controller) activeSessionController = null
      }
    }, 'recruiting: bind ctx.sessionController')
  })

  // Always synchronize configured account slots synchronously so ctx.tools.guard registers in tick 0
  try {
    const allAccountSlots = host.configStore.listAllAccountSlotsSync()
    for (const slotList of Object.values(allAccountSlots)) {
      for (const slot of slotList) {
        host.cliRunner.registerAccountSlot(slot)
      }
    }
    host.coordinator.syncConfiguredAccountSlots(allAccountSlots, (slot) =>
      createPlatformProtocolClient(host.cliRunner, slot.platform, slot)
    )
  } catch {
    // Non-fatal; default slots remain active
  }

  if (!config.skipStartupHydration) {
    // Resolve active 4-platform CLI cleanly (env -> user-updated -> valid saved config -> bundled vendor/recruiting-skills)
    // and auto-heal stale saved paths on fresh/migrated HR machines so CLI_NOT_FOUND never appears out of the box.
    try {
      let savedParsed: Record<string, unknown> | null = null
      try {
        const savedRaw = await fs.readFile(host.configStore.getConfigPath(), 'utf8')
        savedParsed = JSON.parse(savedRaw) as Record<string, unknown>
      } catch {
        savedParsed = null
      }
      const savedSkillsPath =
        typeof savedParsed?.recruitingSkillsPath === 'string'
          ? savedParsed.recruitingSkillsPath.trim()
          : ''
      if (!config.recruitingSkillsPath && !process.env.DSH_RECRUITING_SKILLS_PATH) {
        const resolvedCli = resolveActiveRecruitingSkillsPathSync({
          savedConfigPath: savedSkillsPath || null,
          hrWorkspace: host.configStore.getHrWorkspace()
        })
        if (resolvedCli.exists) {
          host.cliRunner.updateConfig({ recruitingSkillsPath: resolvedCli.path })
          host.coordinator.updateRecruitingSkillsPath(resolvedCli.path)
          // Auto-heal stale/non-existent saved recruitingSkillsPath back to working bundled/user runtime
          if (savedParsed && savedSkillsPath && !hasValidRecruitingCliDirSync(savedSkillsPath)) {
            const currentCfg = await host.configStore.getConfig().catch(() => null)
            if (currentCfg) {
              await host.configStore
                .saveConfig({ ...currentCfg, recruitingSkillsPath: resolvedCli.path })
                .catch(() => undefined)
            }
          }
        }
      }
      if (!config.nodeBinaryPath && !process.env.DSH_RECRUITING_NODE_BIN) {
        const savedNodeBin =
          typeof savedParsed?.nodeBinaryPath === 'string' ? savedParsed.nodeBinaryPath.trim() : ''
        if (savedNodeBin) {
          host.cliRunner.updateConfig({ nodeBinaryPath: savedNodeBin })
        }
      }
    } catch {
      // Non-fatal; retain resolved defaults
    }

    await host.botVisibilityReconciler.reconcile().catch(() => undefined)
    await host.coordinator.hydrateExistingSessionsFromDisk().catch(() => [])
    const shouldVerifyLive = config.verifyStartupSessionsLive ?? !config.cliExecutor
    if (shouldVerifyLive) {
      void host.coordinator.verifyHydratedSessionsLive().catch(() => undefined)
    }
    if (host.configStore.getEnableBeisenSync()) {
      await host.beisenService.webProtocol.hydrateFromDisk().catch(() => undefined)
      if (shouldVerifyLive) {
        void host.beisenService.webProtocol.verifyLive().catch(() => undefined)
      }
      host.beisenService.interviewReadback.startScheduler()
      void host.beisenPhonePoller.recoverOnStartup().catch(() => undefined)
    }
    ctx.effect(() => () => host.beisenService.dispose(), 'recruiting.beisen.scheduler')
    host.incidentReporter.start()
    host.blockerWatcher.start()
    host.roundHygieneSupervisor.start()
    await host.talentPoolStore.hydrateFromLiepinLedgerAndRounds().catch(() => undefined)
  }

  ctx.effect(
    () =>
      host.configStore.onConfigChange((nextCfg) => {
        void host.botVisibilityReconciler
          .reconcile(nextCfg.disabledPlatforms ?? [], host.configStore.getEnableBeisenSync())
          .catch(() => undefined)
      }),
    'recruiting.bot-visibility.config-sync'
  )

  const resolvedTools = config.dshToolsModule
    ? { module: config.dshToolsModule, source: 'dsh-tools' as const }
    : await resolveDshToolsModule()

  const sessionJobPromptDigestCache = new Map<string, string>()
  const lastRenderedJobKeyByScope = new Map<string, string>()
  const jobPromptOmissionCountByKey = new Map<string, number>()
  const sessionContextEpochCounter = new Map<string, number>()
  const activeTurnTopicByDelivery = new Map<string, string | null>()
  const clearTurnTopicsForSession = (turnKey: string): void => {
    const prefix = `${turnKey}::`
    for (const key of [...activeTurnTopicByDelivery.keys()]) {
      if (key.startsWith(prefix)) activeTurnTopicByDelivery.delete(key)
    }
  }
  const bumpSessionContextEpoch = (sessionId?: string | null): string => {
    const key = normalizeTrackerSessionKey(sessionId)
    const next = (sessionContextEpochCounter.get(key) ?? 0) + 1
    sessionContextEpochCounter.set(key, next)
    return `ep${next}`
  }
  const invalidateSessionJobPromptCache = (sessionId?: string | null): void => {
    bumpSessionContextEpoch(sessionId)
    if (sessionId && sessionId.trim()) {
      const clean = sessionId.trim()
      const sessionNeedle = `::${clean}::`
      const sessionPrefix = `${clean}::`
      for (const k of [...sessionJobPromptDigestCache.keys()]) {
        if (k.includes(sessionNeedle)) sessionJobPromptDigestCache.delete(k)
      }
      for (const k of [...jobPromptOmissionCountByKey.keys()]) {
        if (k.includes(sessionNeedle)) jobPromptOmissionCountByKey.delete(k)
      }
      for (const k of [...lastRenderedJobKeyByScope.keys()]) {
        if (k.startsWith(sessionPrefix) || k.includes(sessionNeedle)) {
          lastRenderedJobKeyByScope.delete(k)
        }
      }
    } else {
      sessionJobPromptDigestCache.clear()
      lastRenderedJobKeyByScope.clear()
      jobPromptOmissionCountByKey.clear()
    }
  }
  const resolveSessionContextEpoch = (sessionId: string): string => {
    const key = normalizeTrackerSessionKey(sessionId)
    const delivery = host.roundProgressTracker.getActiveDeliveryForSession(key)
    const compactionTag = `ep${sessionContextEpochCounter.get(key) ?? 0}`
    if (delivery) return `del:${delivery.deliveryId}|${compactionTag}`
    return compactionTag
  }
  ctx.effect(
    () =>
      host.jobPromptStore.onChange(() => {
        sessionJobPromptDigestCache.clear()
        lastRenderedJobKeyByScope.clear()
        jobPromptOmissionCountByKey.clear()
      }),
    'recruiting.job-prompt-digest-cache.sync'
  )

  const resolveDingTalkHmStateForExec = (
    exec: unknown,
    sessionId: string | null
  ): ExtractedDingTalkHmSessionInfo => {
    const key = normalizeTrackerSessionKey(sessionId)
    let storedScene = activeDingTalkHmSessions.get(key)
    const execInfo = extractDingTalkHmSessionInfo(exec)
    if (
      storedScene !== undefined &&
      speculativeDingTalkFromInbox.has(key) &&
      !execInfo.isDingTalkHmSession &&
      exec &&
      typeof exec === 'object' &&
      !Array.isArray(exec)
    ) {
      const nestedLog = extractNestedSessionEventLog(exec as Record<string, unknown>)
      if (nestedLog) {
        const logInspection = inspectCurrentTurnDingTalkHmFromSessionLog(nestedLog)
        if (logInspection.hasExplicitNonDingTalkTrigger && !logInspection.isDingTalkHmSession) {
          speculativeDingTalkFromInbox.delete(key)
          activeDingTalkHmSessions.delete(key)
          storedScene = undefined
        }
      }
    }
    if (!storedScene && !execInfo.isDingTalkHmSession) {
      return { isDingTalkHmSession: false, scene: null }
    }
    const mergedScene = mergeDingTalkSessionScene(storedScene, execInfo.scene)
    if (storedScene !== undefined && execInfo.isDingTalkHmSession && mergedScene !== storedScene) {
      activeDingTalkHmSessions.set(key, mergedScene)
    }
    return { isDingTalkHmSession: true, scene: mergedScene }
  }

  const dshTools = createRecruitingDshTools(host, resolvedTools.module, {
    sessionJobPromptDigestCache,
    lastRenderedJobKeyByScope,
    jobPromptOmissionCountByKey,
    resolveContextEpoch: resolveSessionContextEpoch,
    resolveSessionGuardFlags: (sessionId, exec) => {
      const canonicalSession = normalizeTrackerSessionKey(sessionId)
      const hmState = resolveDingTalkHmStateForExec(exec, canonicalSession)
      const isDingTalkHmSession = hmState.isDingTalkHmSession
      const directAutoSource = detectAutomatedTurnSource(exec)
      const authoritativeHumanTurn =
        directAutoSource === null && hasAuthoritativeHumanCurrentTurnInExec(exec)
      const trackedAutoSource = authoritativeHumanTurn
        ? null
        : activeAutomatedTurnsBySession.get(canonicalSession) ?? null
      const automatedTurnSource = directAutoSource ?? trackedAutoSource
      const currentUserTurnText =
        automatedTurnSource !== null
          ? null
          : extractCurrentHumanTurnTextFromExec(exec) ??
            activeUserTurnTextBySession.get(canonicalSession) ??
            null
      const hasDirectHumanTicketTurn =
        automatedTurnSource !== null
          ? false
          : hasDirectHumanTicketTurnInExec(exec) ||
            activeDirectHumanTurnBySession.has(canonicalSession)
      return {
        isDingTalkHmSession,
        dingTalkScene: hmState.scene,
        isAutomatedTurn: automatedTurnSource !== null,
        automatedTurnSource,
        currentUserTurnText,
        hasDirectHumanTicketTurn
      }
    }
  })

  // 1. Register all 10 recruiting tools into DSH Tool Registry (auto-disposed with ctx lifecycle)
  for (const tool of dshTools) {
    ctx.effect(() => ctx.tools.register(tool), `recruiting.tool.${tool.name}`)
  }

  // 2. Register monotonic hard guard (`ctx.tools.guard`) — cannot be overridden by downstream plugins
  const domainResolver = host.commissionRuntimeManager.getDomainResolver()

  const isActiveDingTalkHmExec = (exec: DshToolExecution, sessionId: string | null): boolean =>
    resolveDingTalkHmStateForExec(exec, sessionId).isDingTalkHmSession

  const resolveAutomatedTurnSourceForExec = (
    exec: DshToolExecution,
    sessionId: string | null
  ): string | null => {
    const directSource = detectAutomatedTurnSource(exec)
    if (directSource) return directSource
    if (hasAuthoritativeHumanCurrentTurnInExec(exec)) return null
    if (sessionId && activeAutomatedTurnsBySession.has(sessionId)) {
      return activeAutomatedTurnsBySession.get(sessionId) ?? 'scheduled_turn'
    }
    if (!sessionId && activeAutomatedTurnsBySession.has('__default__')) {
      return activeAutomatedTurnsBySession.get('__default__') ?? 'scheduled_turn'
    }
    return null
  }

  const evaluateDeadLockGuardForExec = (
    exec: DshToolExecution,
    argObj: Record<string, unknown> | undefined,
    sessionId: string | null
  ) => {
    if (exec.name.trim() !== CLEAR_DEAD_LOCK_TOOL_NAME) {
      return { allowed: true as const }
    }
    const resolvedBot = sessionId ? domainResolver.resolveBotForSession(sessionId) : null
    const ticketOrigin = domainResolver.inspectSessionTicketOrigin(sessionId)
    const callerDomain = domainResolver.resolveSessionDomain(sessionId)
    const callerBotHandle =
      extractCallerBotHandleFromExec(exec) ??
      (resolvedBot?.handle ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase() : null) ??
      ticketOrigin.botHandle
    const automatedTurnSource = resolveAutomatedTurnSourceForExec(exec, sessionId)
    return evaluateClearDeadLockAccessGuard({
      toolName: exec.name,
      args: argObj,
      callerBotHandle,
      callerDomain,
      isDispatcherSession: domainResolver.isDispatcherSession(sessionId),
      isDingTalkHmSession: isActiveDingTalkHmExec(exec, sessionId),
      isAutomatedTurn: automatedTurnSource !== null,
      automatedTurnSource:
        automatedTurnSource ??
        (ticketOrigin.isScheduleOriginated
          ? `ticket:${ticketOrigin.via ?? ticketOrigin.requesterKind ?? 'schedule'}`
          : null),
      isTicketSession: ticketOrigin.isTicketSession,
      isScheduleOriginatedTicket: ticketOrigin.isScheduleOriginated,
      validateArgs: true
    })
  }

  const resolveCurrentUserTurnTextForExec = (
    exec: DshToolExecution,
    sessionId: string | null
  ): string | null => {
    const fromExec = extractCurrentHumanTurnTextFromExec(exec)
    if (fromExec) return fromExec
    if (sessionId && activeUserTurnTextBySession.has(sessionId)) {
      return activeUserTurnTextBySession.get(sessionId) ?? null
    }
    if (!sessionId && activeUserTurnTextBySession.has('__default__')) {
      return activeUserTurnTextBySession.get('__default__') ?? null
    }
    return null
  }

  const evaluateChiefOfStaffGuardForExec = (
    exec: DshToolExecution,
    argObj: Record<string, unknown> | undefined,
    sessionId: string | null
  ) => {
    if (!CHIEF_OF_STAFF_TOOL_NAMES.has(exec.name.trim())) {
      return { allowed: true as const }
    }
    const resolvedBot = sessionId ? domainResolver.resolveBotForSession(sessionId) : null
    const ticketOrigin = domainResolver.inspectSessionTicketOrigin(sessionId)
    const callerDomain = domainResolver.resolveSessionDomain(sessionId)
    const callerBotHandle =
      extractCallerBotHandleFromExec(exec) ??
      (resolvedBot?.handle ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase() : null) ??
      ticketOrigin.botHandle
    const automatedTurnSource = resolveAutomatedTurnSourceForExec(exec, sessionId)
    const currentUserTurnText =
      automatedTurnSource !== null ? null : resolveCurrentUserTurnTextForExec(exec, sessionId)
    const canonicalForHuman = normalizeTrackerSessionKey(sessionId)
    const hasDirectHumanTicketTurn =
      automatedTurnSource !== null
        ? false
        : hasDirectHumanTicketTurnInExec(exec) ||
          activeDirectHumanTurnBySession.has(canonicalForHuman)
    return evaluateChiefOfStaffToolGuard({
      toolName: exec.name,
      args: argObj,
      callerBotHandle,
      callerDomain,
      isDispatcherSession: domainResolver.isDispatcherSession(sessionId),
      isDingTalkHmSession: isActiveDingTalkHmExec(exec, sessionId),
      isAutomatedTurn: automatedTurnSource !== null,
      automatedTurnSource:
        automatedTurnSource ??
        (ticketOrigin.isScheduleOriginated
          ? `ticket:${ticketOrigin.via ?? ticketOrigin.requesterKind ?? 'schedule'}`
          : null),
      isTicketSession: ticketOrigin.isTicketSession,
      isScheduleOriginatedTicket: ticketOrigin.isScheduleOriginated,
      currentUserTurnText,
      hasDirectHumanTicketTurn
    })
  }

  const evaluateBeisenPhoneGuardForExec = (
    exec: DshToolExecution,
    argObj: Record<string, unknown> | undefined,
    sessionId: string | null
  ) => {
    if (!BEISEN_PHONE_TOOL_NAMES.has(exec.name.trim())) {
      return { allowed: true as const }
    }
    const resolvedBot = sessionId ? domainResolver.resolveBotForSession(sessionId) : null
    const ticketOrigin = domainResolver.inspectSessionTicketOrigin(sessionId)
    const callerDomain = domainResolver.resolveSessionDomain(sessionId)
    const callerBotHandle =
      extractCallerBotHandleFromExec(exec) ??
      (resolvedBot?.handle ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase() : null) ??
      ticketOrigin.botHandle
    const automatedTurnSource = resolveAutomatedTurnSourceForExec(exec, sessionId)
    return evaluateBeisenPhoneToolGuard({
      toolName: exec.name,
      args: argObj,
      callerBotHandle,
      callerDomain,
      isDispatcherSession: domainResolver.isDispatcherSession(sessionId),
      isDingTalkHmSession: isActiveDingTalkHmExec(exec, sessionId),
      isAutomatedTurn: automatedTurnSource !== null,
      automatedTurnSource:
        automatedTurnSource ??
        (ticketOrigin.isScheduleOriginated
          ? `ticket:${ticketOrigin.via ?? ticketOrigin.requesterKind ?? 'schedule'}`
          : null),
      isTicketSession: ticketOrigin.isTicketSession,
      isScheduleOriginatedTicket: ticketOrigin.isScheduleOriginated
    })
  }

  const evaluateAccountBotProvisionGuardForExec = (
    exec: DshToolExecution,
    argObj: Record<string, unknown> | undefined,
    sessionId: string | null
  ) => {
    if (exec.name.trim() !== ACCOUNT_BOT_PROVISION_TOOL_NAME) {
      return { allowed: true as const }
    }
    const resolvedBot = sessionId ? domainResolver.resolveBotForSession(sessionId) : null
    const ticketOrigin = domainResolver.inspectSessionTicketOrigin(sessionId)
    const callerDomain = domainResolver.resolveSessionDomain(sessionId)
    const callerBotHandle =
      extractCallerBotHandleFromExec(exec) ??
      (resolvedBot?.handle ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase() : null) ??
      ticketOrigin.botHandle
    const automatedTurnSource = resolveAutomatedTurnSourceForExec(exec, sessionId)
    return evaluateAccountBotProvisionGuard({
      toolName: exec.name,
      args: argObj,
      callerBotHandle,
      callerDomain,
      isDispatcherSession: domainResolver.isDispatcherSession(sessionId),
      isDingTalkHmSession: isActiveDingTalkHmExec(exec, sessionId),
      isAutomatedTurn: automatedTurnSource !== null,
      automatedTurnSource:
        automatedTurnSource ??
        (ticketOrigin.isScheduleOriginated
          ? `ticket:${ticketOrigin.via ?? ticketOrigin.requesterKind ?? 'schedule'}`
          : null),
      isTicketSession: ticketOrigin.isTicketSession,
      isScheduleOriginatedTicket: ticketOrigin.isScheduleOriginated
    })
  }

  const evaluateBotAccountScopeForExec = (
    exec: DshToolExecution,
    argObj: Record<string, unknown> | undefined,
    sessionId: string | null
  ) => {
    const resolvedBot = sessionId ? domainResolver.resolveBotForSession(sessionId) : null
    const callerHandle =
      extractCallerBotHandleFromExec(exec) ??
      (resolvedBot?.handle ? String(resolvedBot.handle).replace(/^@+/, '').toLowerCase() : null)
    const binding = host.accountBotService.getBindingByBotSync(
      resolvedBot ?? (callerHandle ? { id: '', handle: callerHandle } : null)
    )
    if (!binding) return { allowed: true as const, binding: null }
    const boundStatus = host.coordinator.getStatus(binding.platform, binding.accountId)
    const slots = host.coordinator.getPlatformAccountSlots(binding.platform)
    const statuses = host.coordinator.getPlatformSlotStatuses(binding.platform)
    const decision = evaluateBotAccountScopeGuard({
      toolName: exec.name,
      args: argObj,
      binding: {
        platform: binding.platform,
        accountId: binding.accountId,
        handle: binding.handle,
        scopeMode: binding.scopeMode,
        accountDisplayName:
          boundStatus.accountName?.trim() ||
          slots.find((s) => s.accountId === binding.accountId)?.label ||
          null
      },
      resolveExplicitAccountId: (plat, rawAcc) => {
        const slotList = host.coordinator.getPlatformAccountSlots(plat)
        const lower = rawAcc.trim().toLowerCase()
        const byId = slotList.find(
          (s) => s.accountId.toLowerCase() === lower || s.slotKey.toLowerCase() === lower
        )
        if (byId) return byId.accountId
        const byLabel = slotList.find((s) => s.label.trim().toLowerCase() === lower)
        if (byLabel) return byLabel.accountId
        const byName = statuses.find(
          (st) => st.accountName && st.accountName.trim().toLowerCase() === lower
        )
        return byName?.slotId ?? null
      },
      hasActiveDedicatedBotForSlot: (plat, accId) =>
        host.accountBotService.hasActiveDedicatedBotForSlotSync(plat, accId),
      getDedicatedBotHandleForSlot: (plat, accId) =>
        host.accountBotService.getBindingBySlotSync(plat, accId)?.handle ?? null
    })
    return decision.allowed ? { allowed: true as const, binding } : { ...decision, binding }
  }

  ctx.effect(
    () =>
      ctx.tools.guard((exec) => {
        const argObj =
          exec.arguments && typeof exec.arguments === 'object'
            ? (exec.arguments as Record<string, unknown>)
            : undefined
        const execSessionId = extractSessionIdFromExec(exec)
        const callerDomain = domainResolver.resolveSessionDomain(execSessionId)

        const execTurn = extractSessionEventPayload([exec]).turnId
        if (callerDomain !== 'commission' && host.coldStartTurnWatchdog.isolation.blocked(execSessionId, execTurn)) {
          const reason = '原轮次超时或已失效，等待终止确认，未下发操作。'
          return { reason, info: { name: 'RecruitingPolicyError', code: 'TURN_QUARANTINED', reason } }
        }
        if (execSessionId) host.coldStartTurnWatchdog.markStepStarted(execSessionId, execTurn)

        // Hard code-level boundary: external DingTalk HM sessions (`[DINGTALK_HM_SESSION]`)
        // are strictly forbidden from Zhiyu push/reviewer tools, 4-platform outbound writes,
        // Beisen personal/write tools, and non-`jd_clarify` JD calibration mutations.
        const hmState = resolveDingTalkHmStateForExec(exec, execSessionId)
        const hmGuardDecision = evaluateDingTalkHmToolGuard(
          exec.name,
          hmState.isDingTalkHmSession,
          argObj,
          (actionName) => host.beisenService.isWriteAction(actionName),
          hmState.scene
        )
        if (!hmGuardDecision.allowed) {
          return {
            reason: hmGuardDecision.reason,
            info: {
              name: 'RecruitingPolicyError',
              code: hmGuardDecision.code,
              reason: hmGuardDecision.reason
            }
          }
        }

        // Runtime defense-in-depth: Sales Commission Bot (@xs / commission) is NEVER allowed
        // to invoke any recruiting tool even on hot-mount before `setup-recruiting-bots.mjs` runs.
        if (callerDomain === 'commission' && exec.name.trim().startsWith('recruit_')) {
          const reason =
            '安全隔离红线：销售提成 Bot（@xs）禁止调用任何招聘与校准台工具；请切换到招聘总控 @zp 或对应招聘专员。'
          return {
            reason,
            info: {
              name: 'CommissionIsolationError',
              code: 'COMMISSION_RECRUITING_TOOL_FORBIDDEN',
              reason
            }
          }
        }

        // Item #339 monotonic hard gate: `@zp` ONLY, HR direct turn ONLY (zero schedule/background), confirmedByUser + reason
        const deadLockGuardDecision = evaluateDeadLockGuardForExec(exec, argObj, execSessionId)
        if (!deadLockGuardDecision.allowed) {
          return {
            reason: deadLockGuardDecision.reason,
            info: {
              name: 'RecruitingPolicyError',
              code: deadLockGuardDecision.code,
              reason: deadLockGuardDecision.reason
            }
          }
        }

        // Item #340 monotonic hard gate: `@zp` Chief-of-Staff tools (reads on @zp only; writes on @zp HR direct turn only)
        const cosGuardDecision = evaluateChiefOfStaffGuardForExec(exec, argObj, execSessionId)
        if (!cosGuardDecision.allowed) {
          return {
            reason: cosGuardDecision.reason,
            info: {
              name: 'RecruitingPolicyError',
              code: cosGuardDecision.code,
              reason: cosGuardDecision.reason
            }
          }
        }

        // Item #342 monotonic hard gate: `@beisen` + `@zp` ONLY for Beisen Mavens AI Phone tools; hard-block @xs/HM/other bots/automated call mutations
        const phoneGuardDecision = evaluateBeisenPhoneGuardForExec(exec, argObj, execSessionId)
        if (!phoneGuardDecision.allowed) {
          return {
            reason: phoneGuardDecision.reason,
            info: {
              name: 'RecruitingPolicyError',
              code: phoneGuardDecision.code,
              reason: phoneGuardDecision.reason
            }
          }
        }

        // Item #380 monotonic hard gate: `recruit_account_bot_provision` (`@zp` direct HR turn only)
        const provGuardDecision = evaluateAccountBotProvisionGuardForExec(exec, argObj, execSessionId)
        if (!provGuardDecision.allowed) {
          return {
            reason: provGuardDecision.reason,
            info: {
              name: 'RecruitingPolicyError',
              code: provGuardDecision.code,
              reason: provGuardDecision.reason
            }
          }
        }

        // Item #380 code-level Bot-Account hard scope isolation (`BOT_ACCOUNT_SCOPE_VIOLATION`)
        const scopeGuardDecision = evaluateBotAccountScopeForExec(exec, argObj, execSessionId)
        if (!scopeGuardDecision.allowed) {
          return {
            reason: scopeGuardDecision.reason,
            info: {
              name: 'RecruitingPolicyError',
              code: scopeGuardDecision.code,
              reason: scopeGuardDecision.reason
            }
          }
        }

        // Hard cross-domain boundary: never let recruiting team (@zp/specialists) dispatch to
        // Sales Commission Bot, nor let Sales Commission Bot send messages to recruiting bots.
        const crossDomainDecision = evaluateCrossDomainBotMessageGuard(
          exec.name,
          argObj,
          callerDomain,
          (to) => domainResolver.resolveTargetDomain(to)
        )
        if (!crossDomainDecision.allowed) {
          return {
            reason: crossDomainDecision.reason,
            info: {
              name: 'CommissionIsolationError',
              code: crossDomainDecision.code,
              reason: crossDomainDecision.reason
            }
          }
        }

        if (callerDomain !== 'commission') {
          const disabledPlatformDecision = evaluateDisabledPlatformGuard(
            exec.name,
            argObj,
            host.configStore.getDisabledPlatformsSync()
          )
          if (disabledPlatformDecision && !disabledPlatformDecision.allowed) {
            return {
              reason: disabledPlatformDecision.reason,
              info: {
                name: 'RecruitingPolicyError',
                code: disabledPlatformDecision.code,
                reason: disabledPlatformDecision.reason
              }
            }
          }
          const replyModeDecision = evaluateDispatcherReplyModeGuard(
            exec.name,
            argObj,
            host.configStore.getDispatcherSummaryOnlySync()
          )
          if (!replyModeDecision.allowed) {
            return {
              reason: replyModeDecision.reason,
              info: {
                name: 'RecruitingPolicyError',
                code: replyModeDecision.code,
                reason: replyModeDecision.reason
              }
            }
          }
          const isDispatcherForReceiptGuard = domainResolver.isDispatcherSession(execSessionId)
          const zpReceiptDecision = evaluateZpReceiptTicketGuard(exec.name, argObj, {
            isDispatcherSession: isDispatcherForReceiptGuard,
            isRecruitingSpecialistTarget: (handle) =>
              RECRUITING_SPECIALIST_BASE_HANDLES.has(handle) ||
              Boolean(host.accountBotService.getBindingByBotSync({ id: '', handle }))
          })
          if (!zpReceiptDecision.allowed) {
            return {
              reason: zpReceiptDecision.reason,
              info: {
                name: 'RecruitingPolicyError',
                code: zpReceiptDecision.code,
                reason: zpReceiptDecision.reason
              }
            }
          }
          const specialistReceiptDecision = evaluateSpecialistReceiptBlockedGuard(exec.name, argObj, {
            isDispatcherSession: isDispatcherForReceiptGuard
          })
          if (!specialistReceiptDecision.allowed) {
            return {
              reason: specialistReceiptDecision.reason,
              info: {
                name: 'RecruitingPolicyError',
                code: specialistReceiptDecision.code,
                reason: specialistReceiptDecision.reason
              }
            }
          }
          const briefingTicketOrigin = execSessionId
            ? domainResolver.inspectSessionTicketOrigin(execSessionId)
            : null
          const isTicketSessionForBriefing = Boolean(
            briefingTicketOrigin?.isTicketSession ||
              (execSessionId && /^ticket-/.test(execSessionId))
          )
          const briefingResolvedBot = execSessionId
            ? domainResolver.resolveBotForSession(execSessionId)
            : null
          const briefingBinding = host.accountBotService.getBindingByBotSync(briefingResolvedBot)
          const briefingRole = resolveRecruitingToolRole({
            botHandle: briefingResolvedBot?.handle ?? null,
            boundPlatform: briefingBinding?.platform ?? null,
            isDispatcher: isDispatcherForReceiptGuard,
            isCommission: false
          })
          const isRecruitingSpecialistForBriefing =
            briefingRole === 'boss' ||
            briefingRole === 'zhilian' ||
            briefingRole === 'liepin' ||
            briefingRole === '51job' ||
            briefingRole === 'beisen'
          const canonicalBriefingSession = normalizeTrackerSessionKey(execSessionId)
          const autoSourceForBriefing =
            detectAutomatedTurnSource(exec) ??
            activeAutomatedTurnsBySession.get(canonicalBriefingSession) ??
            null
          const isScheduledTurnForBriefing = autoSourceForBriefing === 'schedule'
          const isOriginUnknownForBriefing = Boolean(
            !isTicketSessionForBriefing &&
              !isScheduledTurnForBriefing &&
              (!execSessionId || (!briefingResolvedBot && !autoSourceForBriefing))
          )
          const scheduledBriefingDecision = evaluateScheduledBriefingMessageGuard(
            exec.name,
            argObj,
            {
              isDispatcherSession: isDispatcherForReceiptGuard,
              isTicketSession: isTicketSessionForBriefing,
              isRecruitingSpecialist: isRecruitingSpecialistForBriefing,
              isScheduledTurn: isScheduledTurnForBriefing,
              isLegacyUntouchedManualRole: briefingRole === 'liepin' || briefingRole === '51job',
              sessionOriginUnknown: isOriginUnknownForBriefing
            }
          )
          if (!scheduledBriefingDecision.allowed) {
            return {
              reason: scheduledBriefingDecision.reason,
              info: {
                name: 'RecruitingPolicyError',
                code: scheduledBriefingDecision.code,
                reason: scheduledBriefingDecision.reason,
                ...(scheduledBriefingDecision.legacyCompatibilityHandled
                  ? { legacyCompatibilityHandled: true, nonFatal: true }
                  : {})
              }
            }
          }
          if (scheduledBriefingDecision.normalizedTo && argObj) {
            argObj.to = scheduledBriefingDecision.normalizedTo
          }
          // Item #764 P1-1 #5: Hard-block recruiting specialist / dispatcher Shell `sleep` & spill/round reads
          const isRecruitingShellAgent =
            isDispatcherForReceiptGuard ||
            briefingRole === 'boss' ||
            briefingRole === 'zhilian' ||
            briefingRole === 'liepin' ||
            briefingRole === '51job'
          const shellHygieneDecision = evaluateRecruitingSpecialistShellHygieneGuard(
            exec.name,
            argObj,
            { isRecruitingAgentSession: isRecruitingShellAgent }
          )
          if (shellHygieneDecision) {
            return {
              reason: shellHygieneDecision.remediation
                ? `${shellHygieneDecision.reason}（${shellHygieneDecision.remediation}）`
                : shellHygieneDecision.reason,
              info: {
                name: 'RecruitingPolicyError',
                code: shellHygieneDecision.code,
                reason: shellHygieneDecision.reason
              }
            }
          }
        }
        const blocked = evaluateSyncHardGuard(exec.name, exec.arguments)
        if (!blocked) return undefined
        return {
          reason: blocked.reason,
          info: {
            name: 'RecruitingPolicyError',
            code: blocked.code,
            reason: blocked.reason
          }
        }
      }),
    'recruiting.tools.guard'
  )

  // 3. Multi-account per-slot session lifecycle:
  //    - `turn/start` NO LONGER blind-locks all 4 platforms; surgical GUI lock is acquired per-`(platform, accountId)`
  //      only when a tool actually targets that slot, keeping sibling accounts 100% interactive.
  //    - `turn/end` / abort / error releases ONLY the slots locked by that turn (or all auto_turn slots when idle).
  //    + per-slot tool mutex + all-platform greet full-resume hard gate + per-slot risk circuit-breaker
  const turnLockFallbackMs = Math.max(50, config.turnLockFallbackMs ?? 60_000)
  const activeChannelCalls = new Map<
    string,
    { platform: PlatformId; accountId: string; slotKey: ChannelSlotKey; sessionId: string | null }
  >()
  const sessionLockedSlots = new Map<string, Set<ChannelSlotKey>>()
  const activeShellIngestors = new Map<
    string,
    {
      inspection: ShellSourcingInspection
      activity: SourcingActivityHandle
      timer: ReturnType<typeof setInterval>
      finish: () => Promise<void>
    }
  >()
  const activeSessionTurns = new Set<string>()
  let activeTurnSessionId: string | null = null
  let turnFallbackTimer: ReturnType<typeof setTimeout> | null = null

  const resolveTargetSlotForCall = async (
    platform: PlatformId,
    toolName: string,
    args?: Record<string, unknown> | null,
    sessionId?: string | null,
    boundAccountId?: string | null
  ): Promise<{ accountId: string; slotKey: ChannelSlotKey }> => {
    const rawHint =
      typeof args?.account === 'string' && args.account.trim()
        ? args.account.trim()
        : typeof args?.accountId === 'string' && args.accountId.trim()
          ? args.accountId.trim()
          : ''

    // Tier 0: Bound dedicated bot omitting `account` -> deterministic lock to bound slot
    if (!rawHint && boundAccountId) {
      return {
        accountId: boundAccountId,
        slotKey: makeChannelSlotKey(platform, boundAccountId)
      }
    }

    const slots = await host.configStore.listPlatformAccountSlots(platform).catch(() =>
      host.coordinator.getPlatformAccountSlots(platform)
    )
    const statusViews = slots.map((slot) => {
      const st = host.coordinator.getStatus(platform, slot.accountId)
      return {
        platform,
        accountId: slot.accountId,
        slotKey: slot.slotKey,
        label: slot.label,
        labelCustomized: slot.labelCustomized,
        isDefault: slot.isDefault,
        createdAt: slot.createdAt,
        partition: slot.partition,
        state: st.state,
        accountName: st.accountName,
        remoteAccountId: st.accountId,
        companyName: st.companyName,
        isAiRunning: st.state === 'ai_running',
        hasHold: st.state === 'intervention_required',
        status: st
      }
    })

    // Extract candidate & job hints for unified Gap 1 slot resolution
    const jobIdHint =
      typeof args?.jobId === 'string' && args.jobId.trim() ? args.jobId.trim() : null
    const jobTitleHint =
      typeof args?.jobTitle === 'string' && args.jobTitle.trim()
        ? args.jobTitle.trim()
        : typeof args?.jobName === 'string' && args.jobName.trim()
          ? args.jobName.trim()
          : null
    const candidateHints: string[] = []
    for (const k of ['uid', 'candidateRef', 'candidateId', 'userId', 'securityId']) {
      if (typeof args?.[k] === 'string' && (args[k] as string).trim()) {
        candidateHints.push((args[k] as string).trim())
      }
    }
    const candObj =
      args?.candidate && typeof args.candidate === 'object' && !Array.isArray(args.candidate)
        ? (args.candidate as Record<string, unknown>)
        : null
    if (candObj) {
      for (const k of ['uid', 'candidateRef', 'securityId', 'userId']) {
        if (typeof candObj[k] === 'string' && (candObj[k] as string).trim()) {
          candidateHints.push((candObj[k] as string).trim())
        }
      }
    }

    let candidateOwnerAccountIds: string[] | undefined
    if (!rawHint && !boundAccountId && slots.length > 1 && candidateHints.length > 0) {
      const owners = new Set<string>()
      try {
        const pool = await host.talentPoolStore.listTalentPool({ platform })
        for (const entry of pool.items) {
          const hit = candidateHints.some(
            (id) =>
              entry.uid === id ||
              entry.candidateRef === id ||
              entry.candidateId === id ||
              entry.resumeId === id
          )
          if (hit) {
            owners.add(entry.accountId?.trim() || DEFAULT_ACCOUNT_SLOT_ID)
          }
        }
      } catch {
        // Non-fatal fallback
      }
      if (owners.size > 0) {
        candidateOwnerAccountIds = [...owners]
      }
    }

    const syncedJobs =
      !rawHint && !boundAccountId && (jobIdHint || jobTitleHint)
        ? await host.jobPromptStore.listArchivedJobs(platform).catch(() => [])
        : undefined

    const resolution = resolveChannelAccount({
      platform,
      account: rawHint || undefined,
      boundAccountId: boundAccountId || undefined,
      jobId: jobIdHint,
      jobTitle: jobTitleHint,
      candidateOwnerAccountIds,
      isWriteAction: isWriteChannelTool(toolName, args),
      slots,
      statuses: statusViews,
      syncedJobs
    })
    if (resolution.ok) {
      return {
        accountId: resolution.resolved.accountId,
        slotKey: resolution.resolved.slotKey
      }
    }
    if (rawHint) {
      return {
        accountId: rawHint,
        slotKey: makeChannelSlotKey(platform, rawHint)
      }
    }
    const defaultSlot = slots.find((s) => s.isDefault) ?? slots[0]
    const accountId = defaultSlot?.accountId ?? DEFAULT_ACCOUNT_SLOT_ID
    return {
      accountId,
      slotKey: makeChannelSlotKey(platform, accountId)
    }
  }

  const recordSessionSlotLock = (turnKey: string, slotKey: ChannelSlotKey) => {
    let set = sessionLockedSlots.get(turnKey)
    if (!set) {
      set = new Set<ChannelSlotKey>()
      sessionLockedSlots.set(turnKey, set)
    }
    set.add(slotKey)
  }

  const hasActiveCallForSlot = (slotKey: ChannelSlotKey): boolean => {
    for (const entry of activeChannelCalls.values()) {
      if (entry.slotKey === slotKey) return true
    }
    return false
  }

  const isSlotLockedByOtherSession = (slotKey: ChannelSlotKey, ignoreTurnKey?: string): boolean => {
    for (const [key, set] of sessionLockedSlots.entries()) {
      if (ignoreTurnKey && key === ignoreTurnKey) continue
      if (set.has(slotKey)) return true
    }
    return false
  }

  const releaseSessionLockedSlotsForTurn = (turnKey: string) => {
    const locked = sessionLockedSlots.get(turnKey)
    if (!locked) return
    sessionLockedSlots.delete(turnKey)
    for (const slotKey of locked) {
      if (!hasActiveCallForSlot(slotKey) && !isSlotLockedByOtherSession(slotKey, turnKey)) {
        host.coordinator.releaseSessionTurnLock(slotKey)
      }
    }
  }

  const clearTurnFallbackTimer = () => {
    if (turnFallbackTimer !== null) {
      clearTimeout(turnFallbackTimer)
      turnFallbackTimer = null
    }
  }

  const releaseAllSessionTurnLocks = () => {
    if (host.coldStartTurnWatchdog.isolation.count) return
    clearTurnFallbackTimer()
    activeChannelCalls.clear()
    sessionLockedSlots.clear()
    activeTurnSessionId = null
    host.coordinator.clearAllPlatformTasks()
    for (const st of host.coordinator.getAllSlotStatuses()) {
      host.coordinator.releaseSessionTurnLock(
        st.slotKey ?? makeChannelSlotKey(st.platform, st.slotId ?? DEFAULT_ACCOUNT_SLOT_ID)
      )
    }
  }

  const releaseAutoTurnLockIfIdle = () => {
    clearTurnFallbackTimer()
    if (activeChannelCalls.size > 0 || activeSessionTurns.size > 0 || host.coldStartTurnWatchdog.isolation.count) return
    sessionLockedSlots.clear()
    activeTurnSessionId = null
    host.coordinator.clearAllPlatformTasks()
    for (const st of host.coordinator.getAllSlotStatuses()) {
      host.coordinator.releaseSessionTurnLock(
        st.slotKey ?? makeChannelSlotKey(st.platform, st.slotId ?? DEFAULT_ACCOUNT_SLOT_ID)
      )
    }
  }

  const activeTurnDeliveryBySession = new Map<string, string>()
  const emptySessions = new Map<string, string>()
  const watchdog = host.coldStartTurnWatchdog
  const isolation = watchdog.isolation
  const requestTermination = (key: string, delivery: string) => {
    if (activeTurnDeliveryBySession.get(key) !== delivery || key.startsWith('cold-empty::')) return
    try {
      const controller = config.getSessionController?.() ?? activeSessionController
      const abort = controller?.abortTurn ?? controller?.abort
      if (!abort) {
        // Harness 0.2.3 only exposes synchronous cancel({sessionId}). Verify the actual
        // open turn and its step boundary in the same tick. 'accepted' is not termination.
        const agents = (config.getAgents?.() ?? activeAgents) as {
          get?: (id: string) => { session?: { id: string } } | undefined
          turnBoundaryOf?: (session: { id: string }) => {
            openTurnStartSeq: number | null; lastTurn: number; lastStepStartSeq: number | null
          }
        } | null
        const session = agents?.get?.(key)?.session
        if (session?.id !== key) return
        const boundary = agents?.turnBoundaryOf?.(session)
        if (boundary?.openTurnStartSeq == null || delivery !== `turn_${boundary.lastTurn}` ||
            (boundary.lastStepStartSeq != null && boundary.lastStepStartSeq >= boundary.openTurnStartSeq)) return
        controller?.cancel?.({ sessionId: key })
        return
      }
      void Promise.resolve(abort.call(controller, key, delivery)).then(reply => {
        // Session-wide booleans/counters are not proof that this particular delivery stopped.
        const result = reply as { sessionId?: string; turnId?: string; terminated?: boolean } | null
        if (!result?.terminated || result.sessionId !== key || result.turnId !== delivery) return
        if (!isolation.isPending(key, delivery)) return
        if (activeTurnDeliveryBySession.get(key) === delivery) {
          handleDisposedSession({ sessionId: key, turnId: delivery })
        } else isolation.finish(key, delivery)
      }).catch(() => undefined)
    } catch { /* keep the original delivery fenced */ }
  }

  const scheduleTurnFallbackRelease = () => {
    clearTurnFallbackTimer()
    turnFallbackTimer = setTimeout(() => {
      turnFallbackTimer = null
      // P0-09: Lock timeout fallback MUST also settle any lingering active delivery rounds!
      if (activeChannelCalls.size === 0 && activeSessionTurns.size === 0) {
        for (const [sessKey, delId] of [...activeTurnDeliveryBySession.entries()]) {
          activeTurnDeliveryBySession.delete(sessKey)
          activeTurnTopicByDelivery.delete(`${sessKey}::${delId}`)
          void host.roundProgressTracker.endTurnDelivery(sessKey, delId).catch(() => undefined)
        }
      }
      releaseAutoTurnLockIfIdle()
    }, turnLockFallbackMs)
    turnFallbackTimer.unref?.()
  }

  // Clear fallback timer whenever no slot remains in auto_turn
  ctx.effect(
    () =>
      host.coordinator.subscribe(() => {
        const allStatuses = host.coordinator.getAllSlotStatuses()
        const anyAutoTurn = allStatuses.some(
          (st) => st.state === 'ai_running' && st.lockMode === 'auto_turn'
        )
        if (!anyAutoTurn) {
          clearTurnFallbackTimer()
          const anyAi = allStatuses.some((st) => st.state === 'ai_running')
          if (!anyAi) {
            activeTurnSessionId = null
          }
        }
      }),
    'recruiting.coordinator.turn-lock-watcher'
  )

  ctx.effect(
    () =>
      ctx.on(
        'tools/pre-execute',
        async (...listenerArgs: unknown[]): Promise<DshPreToolDecision> => {
          const exec = listenerArgs[0] as DshToolExecution
          const next = listenerArgs[1] as () => Promise<DshPreToolDecision>
          const argObj =
            exec.arguments && typeof exec.arguments === 'object'
              ? (exec.arguments as Record<string, unknown>)
              : undefined

          const execSessionIdForGuard = extractSessionIdFromExec(exec)
          const callerDomain = domainResolver.resolveSessionDomain(execSessionIdForGuard)
          if (callerDomain !== 'commission' && isolation.blocked(execSessionIdForGuard, extractSessionEventPayload([exec]).turnId)) {
            const reason = '原轮次超时或已失效，等待终止确认。'
            return { kind: 'deny', reason, info: { name: 'RecruitingPolicyError', code: 'TURN_QUARANTINED', reason } }
          }

          // Hard code-level boundary: external DingTalk HM sessions (`[DINGTALK_HM_SESSION]`)
          // are strictly forbidden from Zhiyu push/reviewer tools, 4-platform outbound writes,
          // Beisen personal/write tools, and non-`jd_clarify` JD calibration mutations.
          const hmStateForPre = resolveDingTalkHmStateForExec(exec, execSessionIdForGuard)
          const hmGuardDecision = evaluateDingTalkHmToolGuard(
            exec.name,
            hmStateForPre.isDingTalkHmSession,
            argObj,
            (actionName) => host.beisenService.isWriteAction(actionName),
            hmStateForPre.scene
          )
          if (!hmGuardDecision.allowed) {
            return {
              kind: 'deny',
              reason: hmGuardDecision.reason,
              info: {
                name: 'RecruitingPolicyError',
                code: hmGuardDecision.code,
                reason: hmGuardDecision.reason
              }
            }
          }

          // Item #339 Cordis pre-execute hard gate for `recruit_channel_clear_dead_lock`
          const deadLockPreDecision = evaluateDeadLockGuardForExec(
            exec,
            argObj,
            execSessionIdForGuard
          )
          if (!deadLockPreDecision.allowed) {
            return {
              kind: 'deny',
              reason: deadLockPreDecision.reason,
              info: {
                name: 'RecruitingPolicyError',
                code: deadLockPreDecision.code,
                reason: deadLockPreDecision.reason
              }
            }
          }

          // Item #340 Cordis pre-execute hard gate for `@zp` Chief-of-Staff tools
          const cosPreDecision = evaluateChiefOfStaffGuardForExec(
            exec,
            argObj,
            execSessionIdForGuard
          )
          if (!cosPreDecision.allowed) {
            return {
              kind: 'deny',
              reason: cosPreDecision.reason,
              info: {
                name: 'RecruitingPolicyError',
                code: cosPreDecision.code,
                reason: cosPreDecision.reason
              }
            }
          }

          // Item #342 Cordis pre-execute hard gate for Beisen Mavens AI Phone tools
          const phonePreDecision = evaluateBeisenPhoneGuardForExec(
            exec,
            argObj,
            execSessionIdForGuard
          )
          if (!phonePreDecision.allowed) {
            return {
              kind: 'deny',
              reason: phonePreDecision.reason,
              info: {
                name: 'RecruitingPolicyError',
                code: phonePreDecision.code,
                reason: phonePreDecision.reason
              }
            }
          }

          // Item #380 Cordis pre-execute hard gate for `recruit_account_bot_provision`
          const provPreDecision = evaluateAccountBotProvisionGuardForExec(
            exec,
            argObj,
            execSessionIdForGuard
          )
          if (!provPreDecision.allowed) {
            return {
              kind: 'deny',
              reason: provPreDecision.reason,
              info: {
                name: 'RecruitingPolicyError',
                code: provPreDecision.code,
                reason: provPreDecision.reason
              }
            }
          }

          // Item #380 Cordis pre-execute hard gate for Bot-Account scope isolation
          const scopePreDecision = evaluateBotAccountScopeForExec(
            exec,
            argObj,
            execSessionIdForGuard
          )
          if (!scopePreDecision.allowed) {
            return {
              kind: 'deny',
              reason: scopePreDecision.reason,
              info: {
                name: 'RecruitingPolicyError',
                code: scopePreDecision.code,
                reason: scopePreDecision.reason
              }
            }
          }

          // Item #418: Self-heal DSH Host process PATH right before `@xs` invokes native `bash`
          // so `uv`, fixed `venv` Python, and standalone `node` stay resolvable even if PATH changed.
          if (
            callerDomain === 'commission' &&
            (exec.name === 'bash' || exec.name === 'bash_persistent')
          ) {
            host.commissionRuntimeManager.ensureProcessRuntimePath()
          }

          // Hard cross-domain boundary between Recruiting Team and Sales Commission Specialist
          const crossDomainDecision = evaluateCrossDomainBotMessageGuard(
            exec.name,
            argObj,
            callerDomain,
            (to) => domainResolver.resolveTargetDomain(to)
          )
          if (!crossDomainDecision.allowed) {
            return {
              kind: 'deny',
              reason: crossDomainDecision.reason,
              info: {
                name: 'CommissionIsolationError',
                code: crossDomainDecision.code,
                reason: crossDomainDecision.reason
              }
            }
          }

          // User-configurable「总控统一回复」guard: applies ONLY to recruiting domain (skip commission sessions)
          if (callerDomain !== 'commission') {
            const replyModeDecision = evaluateDispatcherReplyModeGuard(
              exec.name,
              argObj,
              host.configStore.getDispatcherSummaryOnlySync()
            )
            if (!replyModeDecision.allowed) {
              return {
                kind: 'deny',
                reason: replyModeDecision.reason,
                info: {
                  name: 'RecruitingPolicyError',
                  code: replyModeDecision.code,
                  reason: replyModeDecision.reason
                }
              }
            }
            const isDispatcherPreExec = domainResolver.isDispatcherSession(execSessionIdForGuard)
            const zpReceiptPreDecision = evaluateZpReceiptTicketGuard(exec.name, argObj, {
              isDispatcherSession: isDispatcherPreExec,
              isRecruitingSpecialistTarget: (handle) =>
                RECRUITING_SPECIALIST_BASE_HANDLES.has(handle) ||
                Boolean(host.accountBotService.getBindingByBotSync({ id: '', handle }))
            })
            if (!zpReceiptPreDecision.allowed) {
              return {
                kind: 'deny',
                reason: zpReceiptPreDecision.reason,
                info: {
                  name: 'RecruitingPolicyError',
                  code: zpReceiptPreDecision.code,
                  reason: zpReceiptPreDecision.reason
                }
              }
            }
            const specialistReceiptPreDecision = evaluateSpecialistReceiptBlockedGuard(
              exec.name,
              argObj,
              { isDispatcherSession: isDispatcherPreExec }
            )
            if (!specialistReceiptPreDecision.allowed) {
              return {
                kind: 'deny',
                reason: specialistReceiptPreDecision.reason,
                info: {
                  name: 'RecruitingPolicyError',
                  code: specialistReceiptPreDecision.code,
                  reason: specialistReceiptPreDecision.reason
                }
              }
            }
            // Item #764 P1-1 #5: Hard-block recruiting specialist / dispatcher Shell `sleep` & spill/round reads
            const preExecBot = execSessionIdForGuard
              ? domainResolver.resolveBotForSession(execSessionIdForGuard)
              : null
            const preExecBinding = host.accountBotService.getBindingByBotSync(preExecBot)
            const preExecRole = resolveRecruitingToolRole({
              botHandle: preExecBot?.handle ?? null,
              boundPlatform: preExecBinding?.platform ?? null,
              isDispatcher: isDispatcherPreExec,
              isCommission: false
            })
            const isRecruitingPreExecAgent =
              isDispatcherPreExec ||
              preExecRole === 'boss' ||
              preExecRole === 'zhilian' ||
              preExecRole === 'liepin' ||
              preExecRole === '51job'
            const preShellHygieneDecision = evaluateRecruitingSpecialistShellHygieneGuard(
              exec.name,
              argObj,
              { isRecruitingAgentSession: isRecruitingPreExecAgent }
            )
            if (preShellHygieneDecision) {
              return {
                kind: 'deny',
                reason: preShellHygieneDecision.remediation
                  ? `${preShellHygieneDecision.reason}（${preShellHygieneDecision.remediation}）`
                  : preShellHygieneDecision.reason,
                info: {
                  name: 'RecruitingPolicyError',
                  code: preShellHygieneDecision.code,
                  reason: preShellHygieneDecision.reason
                }
              }
            }
          }

          const preBoundPlatform = scopePreDecision.binding?.platform ?? null
          const rawArgsForGuard = normalizeMissingPlatformArgs(
            exec.name,
            argObj ?? (exec.arguments as Record<string, unknown> | undefined),
            preBoundPlatform
          )
          if (
            (exec.name === 'recruit_channel_greet' || exec.name === 'recruit_channel_send') &&
            rawArgsForGuard
          ) {
            const rawPlat = String(rawArgsForGuard.platform ?? '').trim().toLowerCase()
            if (
              rawPlat === 'boss' ||
              rawPlat === 'zhilian' ||
              rawPlat === 'liepin' ||
              rawPlat === '51job'
            ) {
              const outboundAction = exec.name === 'recruit_channel_greet' ? 'greet' : 'send'
              const policyCheck = validateChannelOutboundMessagePolicy(
                rawPlat,
                outboundAction,
                rawArgsForGuard
              )
              if (!policyCheck.ok) {
                return {
                  kind: 'deny',
                  reason: policyCheck.message!,
                  info: {
                    name: 'RecruitingPolicyError',
                    code: policyCheck.code ?? GREETING_TOO_LONG_ERROR_CODE,
                    reason: policyCheck.message!
                  }
                }
              }
            }
          }
          const syncHardDecision = evaluateSyncHardGuard(exec.name, rawArgsForGuard)
          if (syncHardDecision) {
            return {
              kind: 'deny',
              reason: syncHardDecision.remediation
                ? `${syncHardDecision.reason}（${syncHardDecision.remediation}）`
                : syncHardDecision.reason,
              info: {
                name: 'RecruitingPolicyError',
                code: syncHardDecision.code,
                reason: syncHardDecision.reason
              }
            }
          }

          const preMutexPlatform = detectChannelMutexPlatform(exec.name, rawArgsForGuard, {
            boundPlatform: preBoundPlatform
          })
          const preBoundAccountId =
            preMutexPlatform &&
            scopePreDecision.binding &&
            scopePreDecision.binding.platform === preMutexPlatform
              ? scopePreDecision.binding.accountId
              : null
          const preTargetSlot = preMutexPlatform
            ? await resolveTargetSlotForCall(
                preMutexPlatform,
                exec.name,
                rawArgsForGuard,
                execSessionIdForGuard,
                preBoundAccountId
              )
            : null
          const isShellCliPreExec =
            preMutexPlatform !== null &&
            detectShellPlatformCliInvocation(exec.name, rawArgsForGuard) !== null
          if (preMutexPlatform && preTargetSlot && isShellCliPreExec && hasActiveCallForSlot(preTargetSlot.slotKey)) {
            const activeOtherCall = [...activeChannelCalls.entries()].some(
              ([cid, entry]) => cid !== exec.callId && entry.slotKey === preTargetSlot.slotKey
            )
            if (activeOtherCall) {
              const reason = `风控安全红线：${preTargetSlot.slotKey} 账号当前已有操作正在执行，严禁并发拉起多个同一账号 CLI 任务（同一账号必须单线串行，同平台不同账号可并行）。`
              ctx.logger?.warn?.(`[recruiting:single-lane-shell-block] ${reason}`)
              return {
                kind: 'deny',
                reason,
                info: {
                  name: 'RecruitingPolicyError',
                  code: 'CHANNEL_CONFLICT_ACTIVE_TASK',
                  reason
                }
              }
            }
          }

          if (preMutexPlatform && preTargetSlot && execSessionIdForGuard) {
            const currentTask = host.coordinator.getActiveTask(preTargetSlot.slotKey)
            if (currentTask && currentTask.sessionId !== execSessionIdForGuard) {
              const conflictCheck = host.coordinator.tryAcquirePlatformTask(
                preTargetSlot.slotKey,
                execSessionIdForGuard
              )
              if (!conflictCheck.acquired) {
                return {
                  kind: 'deny',
                  reason: conflictCheck.reason,
                  info: {
                    name: 'RecruitingPolicyError',
                    code: 'CHANNEL_CONFLICT_ACTIVE_TASK',
                    reason: conflictCheck.reason
                  }
                }
              }
            }
          }

          const decision =
            preMutexPlatform && preTargetSlot
              ? await host.coordinator.runWithPlatformMutex(
                  preTargetSlot.slotKey,
                  () =>
                    evaluatePreExecuteGuard(exec.name, rawArgsForGuard, host.coordinator, {
                      sessionId: execSessionIdForGuard,
                      accountId: preTargetSlot.accountId
                    }),
                  { label: `pre-execute:${exec.name}`, sessionId: execSessionIdForGuard }
                )
              : await evaluatePreExecuteGuard(exec.name, rawArgsForGuard, host.coordinator, {
                  sessionId: execSessionIdForGuard
                })
          if (!decision.allowed) {
            return {
              kind: 'deny',
              reason: decision.remediation
                ? `${decision.reason}（${decision.remediation}）`
                : decision.reason,
              info: {
                name: 'RecruitingPolicyError',
                code: decision.code,
                reason: decision.reason
              }
            }
          }

          // Guard C (All 4 Platforms): forbid `greet --execute` / `contact-batch --execute` / `round contacts --execute`
          // unless EVERY target candidate's full online resume has been read & archived for that platform!
          // Note: native `recruit_channel_greet` defaults to offline preview (`execute: false`), so only enforce Guard C when `execute === true`.
          const isChannelGreetPreview =
            exec.name === 'recruit_channel_greet' && rawArgsForGuard?.execute !== true
          const greetTarget = isChannelGreetPreview
            ? { isGreetExecute: false as const }
            : extractPlatformGreetExecuteTarget(exec.name, rawArgsForGuard, {
                boundPlatform: preBoundPlatform
              })
          if (greetTarget.isGreetExecute) {
            const targetPlat = greetTarget.platform
            const errorCode = fullResumeRequiredErrorCode(targetPlat)
            const resumeToolHint =
              targetPlat === 'liepin'
                ? 'recruit_liepin_resume（execute: true）或 recruit_channel_resume'
                : `recruit_channel_resume（platform: "${targetPlat}"${targetPlat === '51job' ? ', execute: true' : ''}）`
            const targetSlotKeyForGreet =
              preTargetSlot?.slotKey ?? makeChannelSlotKey(targetPlat, DEFAULT_ACCOUNT_SLOT_ID)
            const releaseToolOnlyLockIfNeeded = async () => {
              if (
                activeSessionTurns.size === 0 &&
                !hasActiveCallForSlot(targetSlotKeyForGreet)
              ) {
                if (decision.acquiredLock) {
                  await decision.release?.()
                } else if (execSessionIdForGuard) {
                  host.coordinator.releasePlatformTask(targetSlotKeyForGreet, execSessionIdForGuard)
                }
              }
            }

            const candidateGroups =
              greetTarget.candidateGroups && greetTarget.candidateGroups.length > 0
                ? greetTarget.candidateGroups
                : greetTarget.candidateRefs && greetTarget.candidateRefs.length > 0
                  ? [greetTarget.candidateRefs]
                  : greetTarget.candidateRef
                    ? [[greetTarget.candidateRef]]
                    : []

            if (candidateGroups.length === 0) {
              await releaseToolOnlyLockIfNeeded()
              const reason = `严禁仅凭卡片摘要打招呼：无法解析本次 ${targetPlat} 打招呼执行命令的目标候选人标识（${greetTarget.parseError || '请显式传入 --candidate-ref/--uid 或可读的 --input/--plan JSON 文件'}）。请先调用 ${resumeToolHint} 读取候选人在线简历全部内容并按「岗位提示词」初筛确认匹配后，再执行打招呼。`
              return {
                kind: 'deny',
                reason,
                info: {
                  name: 'RecruitingPolicyError',
                  code: errorCode,
                  reason
                }
              }
            }

            for (const group of candidateGroups) {
              let matchedAnyAlias = false
              for (const ref of group) {
                const resumeCheck = await host.talentPoolStore.hasVerifiedFullOnlineResume(
                  targetPlat,
                  ref,
                  preTargetSlot?.accountId
                )
                if (resumeCheck.hasFullResume) {
                  matchedAnyAlias = true
                  break
                }
              }
              if (!matchedAnyAlias) {
                await releaseToolOnlyLockIfNeeded()
                const reason = `严禁仅凭卡片摘要打招呼：${targetPlat} 候选人 ${group[0]} 尚未读取完整在线简历全文。请先调用 ${resumeToolHint} 读取该候选人在线简历全部内容并按「岗位提示词」初筛确认匹配后，再执行打招呼。`
                return {
                  kind: 'deny',
                  reason,
                  info: {
                    name: 'RecruitingPolicyError',
                    code: errorCode,
                    reason
                  }
                }
              }
            }
          }

          const execSessionId = extractSessionIdFromExec(exec)
          if (execSessionId) {
            host.captureBatchStore.touchActiveSession(execSessionId)
          }

          const mutexPlatform = detectChannelMutexPlatform(exec.name, rawArgsForGuard, {
            boundPlatform: preBoundPlatform
          })
          const targetSlot = mutexPlatform
            ? (preTargetSlot ??
              (await resolveTargetSlotForCall(
                mutexPlatform,
                exec.name,
                argObj,
                execSessionId,
                preBoundAccountId
              )))
            : null
          if (mutexPlatform && targetSlot) {
            clearTurnFallbackTimer()
            activeChannelCalls.set(exec.callId, {
              platform: mutexPlatform,
              accountId: targetSlot.accountId,
              slotKey: targetSlot.slotKey,
              sessionId: execSessionId
            })
            if (execSessionId) {
              activeTurnSessionId = execSessionId
              host.captureBatchStore.bindPlatformSession(
                mutexPlatform,
                execSessionId,
                targetSlot.accountId
              )
            }
            // Surgical per-slot GUI lock: lock ONLY the targeted (platform, accountId) slot!
            if (activeSessionTurns.size > 0) {
              const lockOwnerKey = execSessionId ?? '__default__'
              recordSessionSlotLock(lockOwnerKey, targetSlot.slotKey)
              host.coordinator.acquireSessionTurnLock(targetSlot.slotKey, {
                activeActionLabel: 'AI 正在操作当前账号，已自动锁定该账号官方页…'
              })
            }
          }

          try {
            const downstream = await next()
            if (downstream.kind !== 'allow' && mutexPlatform && targetSlot) {
              activeChannelCalls.delete(exec.callId)
              if (
                execSessionId &&
                !activeSessionTurns.has(execSessionId) &&
                !hasActiveCallForSlot(targetSlot.slotKey)
              ) {
                host.coordinator.releasePlatformTask(targetSlot.slotKey, execSessionId)
              }
              if (activeChannelCalls.size === 0 && activeSessionTurns.size === 0) {
                releaseAutoTurnLockIfIdle()
              }
            } else if (downstream.kind === 'allow') {
              // Layer 2: Auto-detect Shell/script CLI sourcing & resume captures -> live spinner + streaming ingestion
              const shellInspection = inspectShellSourcingCommand(
                exec.name,
                argObj,
                config.hrWorkspace
              )
              if (shellInspection) {
                const startedAtMs = Date.now()
                const activity = host.captureBatchStore.beginSourcingActivity({
                  platform: shellInspection.platform,
                  stage: shellInspection.stage,
                  label: shellInspection.label,
                  jobTitle: shellInspection.jobTitleHint,
                  sessionId: execSessionId
                })
                const ingestedKeys = new Set<string>()
                let polling = false
                let stopped = false

                const runIngestPass = async () => {
                  if (polling || shellInspection.watchPaths.length === 0) return
                  polling = true
                  try {
                    await ingestResumeJsonFiles({
                      platform: shellInspection.platform,
                      paths: shellInspection.watchPaths,
                      talentPoolStore: host.talentPoolStore,
                      captureBatchStore: host.captureBatchStore,
                      autoZhiyuPushService: host.autoZhiyuPushService,
                      sessionId: execSessionId,
                      jobTitle: shellInspection.jobTitleHint ?? undefined,
                      sinceMs: startedAtMs - 2000,
                      alreadyIngestedKeys: ingestedKeys
                    }).catch(() => undefined)
                  } finally {
                    polling = false
                  }
                }

                const timer = setInterval(() => {
                  if (!stopped) {
                    void runIngestPass()
                  }
                }, 2500)
                timer.unref?.()

                const finish = async () => {
                  if (stopped) return
                  stopped = true
                  clearInterval(timer)
                  if (shellInspection.watchPaths.length > 0) {
                    await ingestResumeJsonFiles({
                      platform: shellInspection.platform,
                      paths: shellInspection.watchPaths,
                      talentPoolStore: host.talentPoolStore,
                      captureBatchStore: host.captureBatchStore,
                      autoZhiyuPushService: host.autoZhiyuPushService,
                      sessionId: execSessionId,
                      jobTitle: shellInspection.jobTitleHint ?? undefined,
                      sinceMs: startedAtMs - 2000,
                      alreadyIngestedKeys: ingestedKeys
                    }).catch(() => undefined)
                  }
                  activity.finishIfEphemeral()
                }

                activeShellIngestors.set(exec.callId, {
                  inspection: shellInspection,
                  activity,
                  timer,
                  finish
                })
              }
            }
            return downstream
          } catch (err) {
            if (mutexPlatform && targetSlot) {
              activeChannelCalls.delete(exec.callId)
              if (
                execSessionId &&
                !activeSessionTurns.has(execSessionId) &&
                !hasActiveCallForSlot(targetSlot.slotKey)
              ) {
                host.coordinator.releasePlatformTask(targetSlot.slotKey, execSessionId)
              }
              if (activeChannelCalls.size === 0 && activeSessionTurns.size === 0) {
                releaseAutoTurnLockIfIdle()
              }
            }
            throw err
          }
        },
        { prepend: true }
      ),
    'recruiting.tools.pre-execute'
  )

  ctx.effect(
    () =>
      ctx.on('tools/result', (...listenerArgs: unknown[]) => {
        const exec = listenerArgs[0] as DshToolExecution | undefined
        const callId = exec?.callId
        const resultPayload = listenerArgs[1]
        const trackedCall = callId ? activeChannelCalls.get(callId) : undefined
        const trackedPlatform = trackedCall?.platform
        const trackedSlotKey = trackedCall?.slotKey
        const trackedSessionId = trackedCall?.sessionId ?? null
        const resultSessIdEarly = exec ? extractSessionIdFromExec(exec) : null
        const resultBotEarly = resultSessIdEarly
          ? domainResolver.resolveBotForSession(resultSessIdEarly)
          : null
        const resultBindingEarly = host.accountBotService.getBindingByBotSync(resultBotEarly)
        const inferredPlatform =
          trackedPlatform ??
          (exec?.name
            ? detectChannelMutexPlatform(exec.name, exec.arguments, {
                boundPlatform: resultBindingEarly?.platform ?? null
              })
            : null)
        const inferredSlotKey: ChannelSlotKey | null = (() => {
          if (trackedSlotKey) return trackedSlotKey
          if (!inferredPlatform) return null
          const resultSessId = exec ? extractSessionIdFromExec(exec) : null
          const resultBot = resultSessId ? domainResolver.resolveBotForSession(resultSessId) : null
          const resultBinding = host.accountBotService.getBindingByBotSync(resultBot)
          if (resultBinding && resultBinding.platform === inferredPlatform) {
            return makeChannelSlotKey(inferredPlatform, resultBinding.accountId)
          }
          const rawAcc =
            exec?.arguments &&
            typeof exec.arguments === 'object' &&
            typeof (exec.arguments as Record<string, unknown>).account === 'string'
              ? String((exec.arguments as Record<string, unknown>).account).trim()
              : ''
          const slots = host.coordinator.getPlatformAccountSlots(inferredPlatform)
          if (rawAcc) {
            const match = slots.find(
              (s) =>
                s.accountId === rawAcc ||
                s.slotKey === rawAcc ||
                s.label.trim().toLowerCase() === rawAcc.toLowerCase()
            )
            if (match) return match.slotKey
          }
          const defSlot = slots.find((s) => s.isDefault) ?? slots[0]
          return makeChannelSlotKey(inferredPlatform, defSlot?.accountId ?? DEFAULT_ACCOUNT_SLOT_ID)
        })()

        if (callId && trackedPlatform && trackedSlotKey) {
          activeChannelCalls.delete(callId)
          if (
            trackedSessionId &&
            !activeSessionTurns.has(trackedSessionId) &&
            !hasActiveCallForSlot(trackedSlotKey)
          ) {
            host.coordinator.releasePlatformTask(trackedSlotKey, trackedSessionId)
          }
        }

        const activeShellIngestor = callId ? activeShellIngestors.get(callId) : undefined
        if (callId && activeShellIngestor) {
          activeShellIngestors.delete(callId)
          void activeShellIngestor.finish()
        }

        const resultObjForRetry =
          resultPayload && typeof resultPayload === 'object' && !Array.isArray(resultPayload)
            ? (resultPayload as Record<string, unknown>)
            : null
        if (resultSessIdEarly) {
          const retryErr =
            resultObjForRetry?.ok === false
              ? String(resultObjForRetry.errorCode ?? resultObjForRetry.errorMessage ?? '')
              : null
          host.scheduleRetrySupervisor.recordToolCall(normalizeTrackerSessionKey(resultSessIdEarly), retryErr)
        }
        // Guard B circuit-breaker: inspect Shell / native CLI result for risk, auth loss, platform stop, hold, or exit code 4
        if (inferredPlatform && resultPayload !== undefined) {
          const resultObj =
            resultPayload && typeof resultPayload === 'object' && !Array.isArray(resultPayload)
              ? (resultPayload as Record<string, unknown>)
              : null
          // Strip best-effort `autoMarkRead` metadata from succeeded primary results so an
          // autoMarkRead timeout/error never triggers Guard B circuit-breaker or blocker alerts!
          const sanitizedPayloadForGuard =
            resultObj &&
            resultObj.ok === true &&
            resultObj.data &&
            typeof resultObj.data === 'object' &&
            !Array.isArray(resultObj.data) &&
            'autoMarkRead' in (resultObj.data as Record<string, unknown>)
              ? {
                  ...resultObj,
                  data: Object.fromEntries(
                    Object.entries(resultObj.data as Record<string, unknown>).filter(
                      ([k]) => k !== 'autoMarkRead'
                    )
                  )
                }
              : resultPayload
          const resultText =
            typeof sanitizedPayloadForGuard === 'string'
              ? sanitizedPayloadForGuard
              : (() => {
                  try {
                    return JSON.stringify(sanitizedPayloadForGuard)
                  } catch {
                    return String(sanitizedPayloadForGuard)
                  }
                })()
          const exitCode =
            typeof resultObj?.exitCode === 'number'
              ? resultObj.exitCode
              : /\bexitCode["']?\s*[:=]\s*4\b|\bexit\s+code\s+4\b/i.test(resultText)
                ? 4
                : 0
          // P1-02: Reuse already-classified structured `resultObj.signal` when present so
          // `PARTIAL_OK` / `READ_INCOMPLETE` with exitCode=2 NEVER gets misclassified as `auth_required`!
          const preClassifiedSignal = (() => {
            const s =
              resultObj?.signal && typeof resultObj.signal === 'object' && !Array.isArray(resultObj.signal)
                ? (resultObj.signal as Record<string, unknown>)
                : null
            if (
              s &&
              typeof s.category === 'string' &&
              typeof s.isRiskBlocked === 'boolean' &&
              typeof s.isAuthLost === 'boolean'
            ) {
              return {
                exitCode: typeof s.exitCode === 'number' ? s.exitCode : exitCode,
                category: s.category as ReturnType<typeof classifyPlatformSignal>['category'],
                kind: (typeof s.kind === 'string' ? s.kind : 'none') as ReturnType<
                  typeof classifyPlatformSignal
                >['kind'],
                isRiskBlocked: s.isRiskBlocked,
                isAuthLost: s.isAuthLost,
                code: typeof s.code === 'string' ? s.code : '',
                chineseReason: typeof s.chineseReason === 'string' ? s.chineseReason : ''
              }
            }
            return null
          })()
          const inferredToolSubcommand = (() => {
            const toolName = typeof exec?.name === 'string' ? exec.name : ''
            if (toolName.endsWith('_recommend')) return 'recommend'
            if (toolName.endsWith('_search')) return 'search'
            if (toolName.endsWith('_inbox')) return 'inbox'
            if (toolName.endsWith('_history')) return 'history'
            if (toolName.endsWith('_conversations')) return 'conversations'
            if (toolName.endsWith('_resume')) return 'resume'
            if (toolName.endsWith('_jobs')) return 'jobs'
            return undefined
          })()
          const sig =
            preClassifiedSignal ??
            classifyPlatformSignal(
              inferredPlatform,
              resultText,
              exitCode,
              resultObj,
              inferredToolSubcommand
            )
          // Owner core product principle: ONLY real platform risk/ban/captcha/stop or auth loss
          // pauses the entire account into `intervention_required`. Single-candidate unknown write
          // outcomes (`unknown_write_state` / `ACCOUNT_ACTION_UNRESOLVED` / `CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP`)
          // NEVER pause the account or escalate urgent account blockers!
          const hardCircuitStop =
            sig.isRiskBlocked ||
            sig.isAuthLost ||
            /\b(?:RISK_VERIFICATION_REQUIRED|PLATFORM_STOPPED|ACCOUNT_HOLD|ACCOUNT_ON_HOLD)\b/i.test(
              resultText
            )
          const resolvedGuardSlotId =
            (inferredSlotKey ? parseChannelSlotKey(inferredSlotKey)?.accountId : null) ??
            DEFAULT_ACCOUNT_SLOT_ID
          if (hardCircuitStop) {
            void host.coordinator
              .enterInterventionRequired(
                inferredSlotKey ?? inferredPlatform,
                sig.code || 'PLATFORM_RISK_OR_STOP',
                sig.chineseReason ||
                  '检测到平台风控验证、停止标记或登录态失效，已自动暂停当前账号 AI 协议工具并解锁官方页（不影响同平台其他账号运行），请人工核查。',
                'risk_or_auth'
              )
              .catch(() => undefined)
            host.blockerWatcher.observeToolOrCliBlocker({
              sessionId: trackedSessionId ?? extractSessionIdFromExec(exec),
              toolName: exec?.name,
              platform: inferredPlatform,
              accountSlotId: resolvedGuardSlotId,
              errorCode: sig.code || 'PLATFORM_RISK_OR_STOP',
              errorMessage: sig.chineseReason || resultText.slice(0, 300)
            })
            return
          }
          const extractedErrorMeta =
            resultObj &&
            typeof resultObj.errorMeta === 'object' &&
            resultObj.errorMeta !== null &&
            !Array.isArray(resultObj.errorMeta)
              ? (resultObj.errorMeta as Parameters<
                  typeof host.blockerWatcher.observeToolOrCliBlocker
                >[0]['errorMeta'])
              : null
          const resultDataObj =
            resultObj &&
            typeof resultObj.data === 'object' &&
            resultObj.data !== null &&
            !Array.isArray(resultObj.data)
              ? (resultObj.data as Record<string, unknown>)
              : null
          const isSkipCandidatePayload =
            (extractedErrorMeta?.skipCandidate === true &&
              extractedErrorMeta?.accountBlocked === false) ||
            (resultDataObj?.skipCandidate === true && resultDataObj?.accountBlocked === false)
          const nonBlockingSkipCodes = new Set([
            'CANDIDATE_PRIOR_ACTION_UNKNOWN_SKIP',
            'JOB_PRIOR_ACTION_UNKNOWN_SKIP',
            'CANDIDATE_UNRESOLVED_HISTORY_SKIPPED',
            'CANDIDATE_UNRESOLVED_SKIPPED',
            'STALE_LOCK_AUTO_ARCHIVABLE',
            'CORRUPT_REQUEST_RECORD_AUTO_ARCHIVABLE'
          ])
          const isNonBlockingCandidateUnknown =
            sig.category === 'unknown_write_state' ||
            isSkipCandidatePayload ||
            nonBlockingSkipCodes.has((sig.code ?? '').trim().toUpperCase()) ||
            (typeof resultObj?.errorCode === 'string' &&
              nonBlockingSkipCodes.has(resultObj.errorCode.trim().toUpperCase()))
          const extractedLockDetails = (() => {
            type LockDetailsParam = Parameters<
              typeof host.blockerWatcher.observeToolOrCliBlocker
            >[0]['lockDetails']
            const fromMeta =
              resultObj &&
              typeof resultObj.errorMeta === 'object' &&
              resultObj.errorMeta !== null &&
              'lockDetails' in resultObj.errorMeta
                ? (resultObj.errorMeta as { lockDetails?: LockDetailsParam }).lockDetails
                : null
            if (fromMeta) return fromMeta
            const fromSignal =
              resultObj &&
              typeof resultObj.signal === 'object' &&
              resultObj.signal !== null &&
              'lockDetails' in resultObj.signal
                ? (resultObj.signal as { lockDetails?: LockDetailsParam }).lockDetails
                : null
            if (fromSignal) return fromSignal
            return 'lockDetails' in sig
              ? ((sig as { lockDetails?: LockDetailsParam }).lockDetails ?? null)
              : null
          })()
          if (!isNonBlockingCandidateUnknown) {
            host.blockerWatcher.observeToolOrCliBlocker({
              sessionId: trackedSessionId ?? extractSessionIdFromExec(exec),
              toolName: exec?.name,
              platform: inferredPlatform,
              accountSlotId: resolvedGuardSlotId,
              errorCode:
                sig.code ?? (typeof resultObj?.errorCode === 'string' ? resultObj.errorCode : null),
              errorMessage: sig.chineseReason || resultText.slice(0, 300),
              lockDetails: extractedLockDetails,
              errorMeta: extractedErrorMeta
            })
          }
        }

        if (!trackedPlatform || !trackedSlotKey) return
        if (!hasActiveCallForSlot(trackedSlotKey)) {
          const latest = host.coordinator.getStatus(trackedSlotKey)
          if (latest.state === 'ai_running' && latest.lockMode === 'auto_turn') {
            if (activeSessionTurns.size > 0) {
              host.coordinator.updateAiActivity(trackedSlotKey, {
                activeToolName: null,
                activeActionLabel: 'AI 会话运行中，正在分析本轮结果…'
              })
            } else {
              host.coordinator.updateAiActivity(trackedSlotKey, {
                activeToolName: null,
                activeActionLabel: 'AI 正在分析本轮结果，保持浏览器锁定…'
              })
              scheduleTurnFallbackRelease()
            }
          }
        }
      }),
    'recruiting.tools.result'
  )

  const isScheduledTurnSource = (source?: string | null): boolean =>
    Boolean(source && /schedule|cron/i.test(source))

  const SESSION_COMPACTION_EVENT_TYPE_RE =
    /(?:^|\/|\.)(compact|compacted|compaction|context_compact|reset|topic\/new|topic\/switch|topic\/rotated|history\/reset)(?:$|\/|\.)/i

  ctx.effect(
    () =>
      ctx.on('session/event', (...listenerArgs: unknown[]) => {
        const { eventType, sessionId, turnId, topicId, eventTopicId, sessionTopicId } =
          extractSessionEventPayload(listenerArgs)
        const rawSessionEvent =
          listenerArgs[1] && typeof listenerArgs[1] === 'object' && !Array.isArray(listenerArgs[1])
            ? (listenerArgs[1] as Record<string, unknown>)
            : listenerArgs[0] && typeof listenerArgs[0] === 'object' && !Array.isArray(listenerArgs[0])
              ? (listenerArgs[0] as Record<string, unknown>)
              : null
        const rawEventData =
          rawSessionEvent?.data &&
          typeof rawSessionEvent.data === 'object' &&
          !Array.isArray(rawSessionEvent.data)
            ? (rawSessionEvent.data as Record<string, unknown>)
            : null
        if (
          (eventType && SESSION_COMPACTION_EVENT_TYPE_RE.test(eventType)) ||
          rawSessionEvent?.compacted === true ||
          rawSessionEvent?.contextCompacted === true ||
          rawEventData?.compacted === true
        ) {
          invalidateSessionJobPromptCache(sessionId)
        }
        const deliveryId = turnId?.trim() || (eventType === 'turn/start' ? generateOpaqueDeliveryId() : '')
        const pendingKey = deliveryId && emptySessions.get(deliveryId)
        let hmKey = sessionId || pendingKey || normalizeTrackerSessionKey(sessionId)
        if (sessionId && pendingKey && !activeTurnDeliveryBySession.has(sessionId)) {
          watchdog.bindResolvedSession(pendingKey, sessionId)
          isolation.bind(pendingKey, sessionId, deliveryId)
          emptySessions.delete(deliveryId)
          activeTurnDeliveryBySession.delete(pendingKey)
          activeTurnDeliveryBySession.set(sessionId, deliveryId)
          activeSessionTurns.delete(pendingKey)
          activeSessionTurns.add(sessionId)
          const source = activeAutomatedTurnsBySession.get(pendingKey)
          if (source) activeAutomatedTurnsBySession.set(sessionId, source)
          activeAutomatedTurnsBySession.delete(pendingKey)
          const pendingHmScene = activeDingTalkHmSessions.get(pendingKey)
          if (pendingHmScene) {
            activeDingTalkHmSessions.set(
              sessionId,
              mergeDingTalkSessionScene(activeDingTalkHmSessions.get(sessionId), pendingHmScene)
            )
            activeDingTalkHmSessions.delete(pendingKey)
          }
          if (speculativeDingTalkFromInbox.delete(pendingKey)) {
            speculativeDingTalkFromInbox.add(sessionId)
          }
          const pendingInboxScene = pendingDingTalkInboxBySession.get(pendingKey)
          if (pendingInboxScene) {
            pendingDingTalkInboxBySession.set(
              sessionId,
              mergeDingTalkSessionScene(pendingDingTalkInboxBySession.get(sessionId), pendingInboxScene)
            )
            pendingDingTalkInboxBySession.delete(pendingKey)
          }
          const pendingUserText = activeUserTurnTextBySession.get(pendingKey)
          if (pendingUserText) activeUserTurnTextBySession.set(sessionId, pendingUserText)
          activeUserTurnTextBySession.delete(pendingKey)
          if (activeDirectHumanTurnBySession.delete(pendingKey)) {
            activeDirectHumanTurnBySession.add(sessionId)
          }
          const oldTopic = activeTurnTopicByDelivery.get(`${pendingKey}::${deliveryId}`)
          activeTurnTopicByDelivery.delete(`${pendingKey}::${deliveryId}`)
          activeTurnTopicByDelivery.set(`${sessionId}::${deliveryId}`, oldTopic ?? topicId ?? null)
          host.captureBatchStore.endTurn(pendingKey)
          host.captureBatchStore.beginTurn(sessionId, deliveryId)
          void host.roundProgressTracker.endTurnDelivery(pendingKey, deliveryId).catch(() => undefined)
          host.roundProgressTracker.beginTurnDelivery(sessionId, deliveryId, Date.now())
          if (isolation.isPending(sessionId, deliveryId)) requestTermination(sessionId, deliveryId)
        }
        const activeId = activeTurnDeliveryBySession.get(hmKey)
        const terminal = eventType === 'turn/end' || eventType === 'turn/error' || eventType === 'turn/abort'
        if (turnId && isolation.isRetired(hmKey, turnId)) return
        if (terminal || eventType === 'step/start') {
          if ((!turnId && (isolation.isPending(hmKey) || !sessionId)) ||
              (turnId && activeId !== turnId)) {
            if (terminal && turnId) isolation.finish(hmKey, turnId)
            return
          }
        }
        if (eventType === 'turn/start') {
          if (activeId === deliveryId || isolation.isPending(hmKey, deliveryId)) return
          const session = (listenerArgs[1] ? listenerArgs[0] : rawSessionEvent?.session) as
            { cwd?: unknown; header?: { cwd?: unknown } } | undefined
          const cwd = [rawEventData?.cwd, rawSessionEvent?.cwd, session?.cwd, session?.header?.cwd]
            .find((v): v is string => typeof v === 'string' && !!v.trim())
          const tracked = watchdog.beginTurn({
            sessionId, turnId: deliveryId, workspaceDir: cwd, onDeadline: requestTermination
          })
          hmKey = tracked.sessionKey
          if (!sessionId) emptySessions.set(deliveryId, hmKey)
        }
        // Item #703: Inspect ONLY the current event (`rawSessionEvent`), NEVER `listenerArgs[0]`
        // (`session`, whose `session.log` retains system prompts, AGENTS.md, tool errors, assistant
        // reasoning, and earlier closed turns). Strictly ignore non-user events (`system/message`,
        // `assistant/message`, `tool/result`, `agent-instructions`, `schedule`, `agent-message`).
        if (eventType === 'agent/inbox/spliced' && rawSessionEvent) {
          const inboxHm = extractDingTalkHmFromSessionEvent(rawSessionEvent, {
            includeInboxSpliced: true
          })
          if (inboxHm.isDingTalkHmSession && inboxHm.scene) {
            const prevPending = pendingDingTalkInboxBySession.get(hmKey)
            pendingDingTalkInboxBySession.set(
              hmKey,
              mergeDingTalkSessionScene(prevPending, inboxHm.scene)
            )
          } else if (!activeSessionTurns.has(hmKey) && rawEventData) {
            const inserted = Array.isArray(rawEventData.inserted) ? rawEventData.inserted : []
            const removedCount =
              typeof rawEventData.removedCount === 'number' ? rawEventData.removedCount : 0
            if (inserted.length > 0 || removedCount > 0) {
              pendingDingTalkInboxBySession.delete(hmKey)
            }
          }
        } else if (eventType === 'turn/start') {
          const directStartHm = rawSessionEvent
            ? extractDingTalkHmFromSessionEvent(rawSessionEvent)
            : { isDingTalkHmSession: false, scene: null as DingTalkGuardScene | null }
          const pendingInboxScene = pendingDingTalkInboxBySession.get(hmKey) ?? null
          pendingDingTalkInboxBySession.delete(hmKey)
          if (directStartHm.isDingTalkHmSession && directStartHm.scene) {
            const prevScene = activeDingTalkHmSessions.get(hmKey)
            const nextScene = mergeDingTalkSessionScene(prevScene, directStartHm.scene)
            activeDingTalkHmSessions.set(hmKey, nextScene)
            speculativeDingTalkFromInbox.delete(hmKey)
            if (!prevScene && sessionId) {
              scopedPromptRefreshers.get(sessionId)?.()
            }
          } else if (pendingInboxScene) {
            const prevScene = activeDingTalkHmSessions.get(hmKey)
            const nextScene = mergeDingTalkSessionScene(prevScene, pendingInboxScene)
            activeDingTalkHmSessions.set(hmKey, nextScene)
            speculativeDingTalkFromInbox.add(hmKey)
            if (!prevScene && sessionId) {
              scopedPromptRefreshers.get(sessionId)?.()
            }
          } else {
            speculativeDingTalkFromInbox.delete(hmKey)
            const hadHm = activeDingTalkHmSessions.delete(hmKey)
            if (hadHm && sessionId) {
              scopedPromptRefreshers.get(sessionId)?.()
            }
          }
        } else if ((eventType === 'user/message' || !eventType) && rawSessionEvent) {
          if (
            !isDshScheduleChangeNotice(rawSessionEvent) &&
            !isInternalHarnessContextMessage(rawSessionEvent)
          ) {
            const msgHm = extractDingTalkHmFromSessionEvent(rawSessionEvent)
            if (msgHm.isDingTalkHmSession && msgHm.scene) {
              const prevScene = activeDingTalkHmSessions.get(hmKey)
              const nextScene = mergeDingTalkSessionScene(prevScene, msgHm.scene)
              activeDingTalkHmSessions.set(hmKey, nextScene)
              speculativeDingTalkFromInbox.delete(hmKey)
              pendingDingTalkInboxBySession.delete(hmKey)
              if (!prevScene && sessionId) {
                scopedPromptRefreshers.get(sessionId)?.()
              }
            } else if (speculativeDingTalkFromInbox.delete(hmKey)) {
              const hadHm = activeDingTalkHmSessions.delete(hmKey)
              if (hadHm && sessionId) {
                scopedPromptRefreshers.get(sessionId)?.()
              }
            }
          }
        }
        // Inspect ONLY the current event (`rawSessionEvent`), NEVER `listenerArgs[0]` (`session`)
        // whose `session.log` retains historical `[SCHEDULE CHANGE]` notices and earlier closed turns.
        if (eventType === 'turn/start') {
          const automatedEventSource = rawSessionEvent
            ? detectAutomatedTurnSource(rawSessionEvent)
            : null
          if (automatedEventSource) {
            activeAutomatedTurnsBySession.set(hmKey, automatedEventSource)
            activeUserTurnTextBySession.delete(hmKey)
            activeDirectHumanTurnBySession.delete(hmKey)
          } else {
            // Fresh direct human turn clears any stale automated-turn marker and previous turn text
            activeAutomatedTurnsBySession.delete(hmKey)
            activeDirectHumanTurnBySession.delete(hmKey)
            const startText = rawSessionEvent
              ? extractDirectUserMessageTextFromEvent(rawSessionEvent)
              : null
            if (startText) {
              activeUserTurnTextBySession.set(hmKey, startText)
            } else {
              activeUserTurnTextBySession.delete(hmKey)
            }
          }
        } else if (eventType === 'user/message' || !eventType) {
          const automatedEventSource = rawSessionEvent
            ? detectAutomatedTurnSource(rawSessionEvent)
            : null
          if (automatedEventSource) {
            activeAutomatedTurnsBySession.set(hmKey, automatedEventSource)
            activeUserTurnTextBySession.delete(hmKey)
            activeDirectHumanTurnBySession.delete(hmKey)
          } else {
            const directText = rawSessionEvent
              ? extractDirectUserMessageTextFromEvent(rawSessionEvent)
              : null
            if (directText) {
              activeUserTurnTextBySession.set(hmKey, directText)
            }
            if (rawSessionEvent && isDirectHumanTicketReplyEvent(rawSessionEvent)) {
              activeDirectHumanTurnBySession.add(hmKey)
            }
            if (sessionId && eventType === 'user/message') {
              host.roundHygieneSupervisor.recordHumanInteraction(sessionId, Date.now())
            }
          }
        }
        // Sales Commission sessions live in an isolated domain: NEVER lock HR's recruiting browsers
        // or pollute recruiting capture batches when the HR talks to the Commission Bot.
        if (sessionId && domainResolver.isCommissionSession(sessionId)) {
          if (eventType === 'turn/start') watchdog.markTurnSettled(sessionId, 'completed', deliveryId)
          return
        }
        host.blockerWatcher.observeSessionEvent(sessionId, rawSessionEvent)
        if (eventType === 'step/start') {
          host.coldStartTurnWatchdog.markStepStarted(sessionId || hmKey, turnId)
          return
        }
        if (eventType === 'turn/start') {
          const turnKey = hmKey
          activeSessionTurns.add(turnKey)
          if (sessionId) {
            activeTurnSessionId = sessionId
            // Item #510: refresh pre-search Calibration Studio truth section on turn/start (no-op if unchanged)
            scopedPromptRefreshers.get(sessionId)?.()
          }
          // P1-03: Bump context epoch on every new turn/delivery so jobPrompt cache is conservatively delivery-scoped
          bumpSessionContextEpoch(turnKey)
          // B08: Lock original topicId at turn/start bound strictly to `(turnKey, deliveryId)` as SOLE truth!
          let capturedTopicId: string | null = topicId ?? null
          if (!capturedTopicId && sessionId) {
            const botForTopic = domainResolver.resolveBotForSession(sessionId)
            if (botForTopic?.id) {
              capturedTopicId = host.roundHygieneSupervisor.readCurrentTopicIdForBotSync(
                botForTopic.id
              )
            }
          }
          clearTurnTopicsForSession(turnKey)
          activeTurnTopicByDelivery.set(`${turnKey}::${deliveryId}`, capturedTopicId)
          activeTurnDeliveryBySession.set(turnKey, deliveryId)
          host.scheduleRetrySupervisor.beginTurn(turnKey)
          host.roundProgressTracker.beginTurnDelivery(turnKey, deliveryId, Date.now())
          host.captureBatchStore.beginTurn(turnKey, turnId)
          if (sessionId && !isScheduledTurnSource(activeAutomatedTurnsBySession.get(turnKey))) {
            host.roundHygieneSupervisor.recordHumanInteraction(sessionId, Date.now())
          }
          clearTurnFallbackTimer()
          // Multi-account surgical locking: NEVER blind-lock all 4 platforms on turn/start.
          // The targeted (platform, accountId) slot is locked on-demand when a tool actually invokes it.
          return
        }

        if (
          eventType === 'turn/end' ||
          eventType === 'turn/abort' ||
          eventType === 'turn/error'
        ) {
          const hadTrackedTurns = activeSessionTurns.size > 0
          const turnKey = hmKey
          const activeDeliveryId = activeTurnDeliveryBySession.get(turnKey) ?? null
          const incomingTurnId = turnId?.trim() || null
          const targetDeliveryId = incomingTurnId || activeDeliveryId || null
          const wasQuarantined = isolation.isPending(turnKey, targetDeliveryId)
          host.coldStartTurnWatchdog.markTurnSettled(
            sessionId || turnKey,
            eventType === 'turn/abort'
              ? 'aborted'
              : eventType === 'turn/error'
                ? 'errored'
                : 'completed',
            targetDeliveryId
          )
          if (targetDeliveryId && activeDeliveryId === targetDeliveryId) {
            activeTurnDeliveryBySession.delete(turnKey)
          }
          const wasScheduledTurn = isScheduledTurnSource(activeAutomatedTurnsBySession.get(turnKey))
          // B08: `startedTopicId` locked at `turn/start` for this delivery is the SOLE source of truth!
          // NEVER let `turn/end` event.topicId or the mutable session object's current topicId overwrite it.
          // If `turn/end` or the session object carries a DIFFERENT topicId -> topic drift conflict -> skip!
          const deliveryTopicKey = targetDeliveryId ? `${turnKey}::${targetDeliveryId}` : null
          const startedTopicId = deliveryTopicKey
            ? (activeTurnTopicByDelivery.get(deliveryTopicKey) ?? null)
            : null
          if (deliveryTopicKey) {
            activeTurnTopicByDelivery.delete(deliveryTopicKey)
          }
          if (!targetDeliveryId || activeDeliveryId === targetDeliveryId) {
            clearTurnTopicsForSession(turnKey)
          }
          const hasTopicDriftConflict = Boolean(
            (eventTopicId && eventTopicId !== startedTopicId) ||
              (sessionTopicId && sessionTopicId !== startedTopicId)
          )
          if (sessionId) {
            const hadHm = activeDingTalkHmSessions.delete(turnKey)
            speculativeDingTalkFromInbox.delete(turnKey)
            activeAutomatedTurnsBySession.delete(turnKey)
            activeUserTurnTextBySession.delete(turnKey)
            activeDirectHumanTurnBySession.delete(turnKey)
            if (hadHm) {
              scopedPromptRefreshers.get(sessionId)?.()
            }
            if (
              wasScheduledTurn && !wasQuarantined &&
              eventType === 'turn/end' &&
              Boolean(startedTopicId) &&
              !hasTopicDriftConflict
            ) {
              const bot = domainResolver.resolveBotForSession(sessionId)
              if (bot?.id) {
                // B08: Strictly bind completion to `startedTopicId` locked at `turn/start`;
                // missing `startedTopicId` or any end/session topic drift conflict -> skip!
                host.roundHygieneSupervisor.recordScheduledDeliveryCompleted(
                  bot.id,
                  sessionId,
                  Date.now(),
                  startedTopicId
                )
              }
            }
            if (wasScheduledTurn && !wasQuarantined) {
              notifyScheduleRetry(sessionId, turnKey, eventType as 'turn/end' | 'turn/abort' | 'turn/error', rawSessionEvent?.error)
            }
            activeSessionTurns.delete(turnKey)
            host.coordinator.releaseAllPlatformTasksForSession(sessionId)
            for (const [cid, entry] of activeChannelCalls.entries()) {
              if (entry.sessionId === sessionId) {
                activeChannelCalls.delete(cid)
              }
            }
            releaseSessionLockedSlotsForTurn(sessionId)
            host.captureBatchStore.endTurn(sessionId)
            void host.roundProgressTracker
              .endTurnDelivery(turnKey, targetDeliveryId)
              .catch(() => undefined)
          } else {
            if (targetDeliveryId) emptySessions.delete(targetDeliveryId)
            activeDingTalkHmSessions.delete(turnKey)
            speculativeDingTalkFromInbox.delete(turnKey)
            activeAutomatedTurnsBySession.delete(turnKey)
            activeUserTurnTextBySession.delete(turnKey)
            activeDirectHumanTurnBySession.delete(turnKey)
            activeSessionTurns.delete(turnKey)
            host.captureBatchStore.endTurn(turnKey)
            void host.roundProgressTracker
              .endTurnDelivery(turnKey, targetDeliveryId)
              .catch(() => undefined)
          }

          if (
            !hadTrackedTurns &&
            activeTurnSessionId &&
            sessionId &&
            sessionId !== activeTurnSessionId
          ) {
            return
          }

          // When no active turns remain, unconditionally flush any leaked activeChannelCalls
          // and 0ms-release all auto_turn locks + sessionTurnActive flags.
          if (activeSessionTurns.size === 0) {
            host.captureBatchStore.clearAllTurns()
            releaseAllSessionTurnLocks()
          }
        }
      }),
    'recruiting.session.turn-lifecycle'
  )

  const handleDisposedSession = (...listenerArgs: unknown[]) => {
    const { sessionId, turnId } = extractSessionEventPayload(listenerArgs)
    const turnKey = normalizeTrackerSessionKey(sessionId)
    const activeDeliveryId = activeTurnDeliveryBySession.get(turnKey) ?? null
    const incomingTurnId = turnId?.trim() || null
    if (!sessionId || (!incomingTurnId && isolation.isPending(turnKey))) return
    if (incomingTurnId && incomingTurnId !== activeDeliveryId) {
      isolation.finish(turnKey, incomingTurnId)
      return
    }
    const targetDeliveryId = incomingTurnId || activeDeliveryId || null
    host.coldStartTurnWatchdog.markTurnSettled(sessionId || turnKey, 'disposed', targetDeliveryId)
    if (sessionId) {
      activeDingTalkHmSessions.delete(turnKey)
      pendingDingTalkInboxBySession.delete(turnKey)
      speculativeDingTalkFromInbox.delete(turnKey)
      activeAutomatedTurnsBySession.delete(turnKey)
      activeUserTurnTextBySession.delete(turnKey)
      activeDirectHumanTurnBySession.delete(turnKey)
      activeSessionTurns.delete(turnKey)
      clearTurnTopicsForSession(turnKey)
      if (!targetDeliveryId || activeTurnDeliveryBySession.get(turnKey) === targetDeliveryId) {
        activeTurnDeliveryBySession.delete(turnKey)
      }
      host.coordinator.releaseAllPlatformTasksForSession(sessionId)
      for (const [cid, entry] of activeChannelCalls.entries()) {
        if (entry.sessionId === sessionId) {
          activeChannelCalls.delete(cid)
        }
      }
      releaseSessionLockedSlotsForTurn(sessionId)
      host.captureBatchStore.endTurn(sessionId)
      void host.roundProgressTracker
        .endTurnDelivery(turnKey, targetDeliveryId)
        .catch(() => undefined)
      const sessionNeedle = `::${sessionId}::`
      const sessionPrefix = `${sessionId}::`
      for (const k of [...sessionJobPromptDigestCache.keys()]) {
        if (k.includes(sessionNeedle)) sessionJobPromptDigestCache.delete(k)
      }
      for (const k of [...jobPromptOmissionCountByKey.keys()]) {
        if (k.includes(sessionNeedle)) jobPromptOmissionCountByKey.delete(k)
      }
      // B07: Also clean last-visible job scope and context epoch counter on session dispose!
      for (const k of [...lastRenderedJobKeyByScope.keys()]) {
        if (k.startsWith(sessionPrefix) || k.includes(sessionNeedle)) {
          lastRenderedJobKeyByScope.delete(k)
        }
      }
      sessionContextEpochCounter.delete(turnKey)
    }
    if (activeSessionTurns.size === 0) {
      host.captureBatchStore.clearAllTurns()
      releaseAllSessionTurnLocks()
    }
  }

  const handleAgentStatus = (...listenerArgs: unknown[]) => {
    const first = listenerArgs[0]
    const payload =
      first && typeof first === 'object' && !Array.isArray(first)
        ? (first as { status?: unknown; agent?: unknown })
        : null
    const rawStatus =
      typeof payload?.status === 'string'
        ? payload.status
        : payload?.status && typeof payload.status === 'object'
          ? String((payload.status as Record<string, unknown>).kind ?? '')
          : ''
    const statusKind = rawStatus.trim().toLowerCase()
    if (
      statusKind === 'idle' ||
      statusKind === 'error' ||
      statusKind === 'disposed' ||
      statusKind === 'aborted' ||
      statusKind === 'stopped'
    ) {
      const { sessionId, turnId } = extractSessionEventPayload(listenerArgs)
      if (sessionId) {
        const turnKey = normalizeTrackerSessionKey(sessionId)
        const activeDeliveryId = activeTurnDeliveryBySession.get(turnKey) ?? null
        const incomingTurnId = turnId?.trim() || null
        if (!incomingTurnId && isolation.isPending(turnKey)) return
        if (incomingTurnId && incomingTurnId !== activeDeliveryId) {
          isolation.finish(turnKey, incomingTurnId)
          return
        }
        if (statusKind === 'idle' && !incomingTurnId && activeDeliveryId) {
          return
        }
        const targetDeliveryId = incomingTurnId || activeDeliveryId || null
        host.coldStartTurnWatchdog.markTurnSettled(
          sessionId,
          statusKind === 'aborted' || statusKind === 'stopped'
            ? 'aborted'
            : statusKind === 'error'
              ? 'errored'
              : statusKind === 'disposed'
                ? 'disposed'
                : 'completed',
          targetDeliveryId
        )
        activeSessionTurns.delete(turnKey)
        const hadHmOnStatus = activeDingTalkHmSessions.delete(turnKey)
        speculativeDingTalkFromInbox.delete(turnKey)
        if (statusKind === 'disposed') {
          pendingDingTalkInboxBySession.delete(turnKey)
        }
        if (hadHmOnStatus) {
          scopedPromptRefreshers.get(sessionId)?.()
        }
        if (targetDeliveryId) {
          activeTurnTopicByDelivery.delete(`${turnKey}::${targetDeliveryId}`)
        }
        if (!targetDeliveryId || activeTurnDeliveryBySession.get(turnKey) === targetDeliveryId) {
          activeTurnDeliveryBySession.delete(turnKey)
          clearTurnTopicsForSession(turnKey)
        }
        host.coordinator.releaseAllPlatformTasksForSession(sessionId)
        host.captureBatchStore.endTurn(sessionId)
        void host.roundProgressTracker
          .endTurnDelivery(turnKey, targetDeliveryId)
          .catch(() => undefined)
        if (activeSessionTurns.size === 0) {
          releaseAllSessionTurnLocks()
        }
      }
    }
  }

  ctx.effect(
    () =>
      ctx.on('agent/error', (...listenerArgs: unknown[]) => {
        const { sessionId } = extractSessionEventPayload(listenerArgs)
        const first =
          listenerArgs[0] && typeof listenerArgs[0] === 'object' && !Array.isArray(listenerArgs[0])
            ? (listenerArgs[0] as Record<string, unknown>)
            : null
        const errPayload = first?.error ?? listenerArgs[1] ?? first
        host.blockerWatcher.observeAgentError(sessionId, errPayload)
        if (sessionId) {
          const errKey = normalizeTrackerSessionKey(sessionId)
          if (isScheduledTurnSource(activeAutomatedTurnsBySession.get(errKey))) {
            notifyScheduleRetry(sessionId, errKey, 'agent/error', errPayload)
          }
        }
        handleDisposedSession(...listenerArgs)
      }),
    'recruiting.agent.error'
  )

  function notifyScheduleRetry(
    sessionId: string,
    turnKey: string,
    evType: 'turn/end' | 'turn/abort' | 'turn/error' | 'agent/error',
    errObj: unknown
  ): void {
    const steps = host.roundProgressTracker
      .listActiveSnapshots()
      .filter((s) => s.sessionId === turnKey)
      .reduce((acc, s) => acc + s.greetsSucceeded + s.attachmentsDownloaded + s.pagesScanned + s.resumesRead, 0)
    const tel = host.scheduleRetrySupervisor.consumeTurnTelemetry(turnKey)
    if (steps > 0) return
    const bot = domainResolver.resolveBotForSession(sessionId)
    const msg =
      typeof errObj === 'string'
        ? errObj
        : errObj && typeof errObj === 'object'
          ? String((errObj as Record<string, unknown>).message ?? (errObj as Record<string, unknown>).code ?? '')
          : ''
    void host.scheduleRetrySupervisor
      .observeScheduledTurnOutcome({
        sessionId, botId: bot?.id ?? null, botHandle: bot?.handle ?? null, wasScheduledTurn: true,
        eventType: evType, errorText: [tel.errorText, msg].filter(Boolean).join(' | ') || null,
        effectiveStepsCount: steps, toolCallsCount: tel.toolCallsCount
      })
      .catch(() => undefined)
  }

  ctx.effect(
    () => ctx.on('agent/status', handleAgentStatus),
    'recruiting.agent.status'
  )

  ctx.effect(
    () => ctx.on('agent/disposed', handleDisposedSession),
    'recruiting.agent.disposed'
  )

  ctx.effect(
    () => ctx.on('session/disposed', handleDisposedSession),
    'recruiting.session.disposed'
  )

  // B07: Subscribe to host compaction/context-reset/topic-new events so jobPrompt cache refreshes immediately!
  const handleSessionContextReset = (...listenerArgs: unknown[]) => {
    const { sessionId } = extractSessionEventPayload(listenerArgs)
    invalidateSessionJobPromptCache(sessionId)
  }
  for (const compactEventName of [
    'session/compact',
    'context/compact',
    'topic/new',
    'session/reset'
  ] as const) {
    ctx.effect(
      () => ctx.on(compactEventName, handleSessionContextReset),
      `recruiting.${compactEventName.replace('/', '.')}`
    )
  }

  // 4. Optional `webServer` injection: expose `/api/recruiting/*` (including SSE `/channels/events`) strictly to owner Peer
  const activeSseCleanups = new Set<() => void>()

  const handleChannelsSse = (req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    })
    const flushable = res as ServerResponse & { flushHeaders?: () => void }
    flushable.flushHeaders?.()

    let closed = false
    const writeChunk = (chunk: string) => {
      if (closed) return
      try {
        res.write(chunk)
      } catch {
        cleanup()
      }
    }

    const unsubscribe = host.coordinator.subscribe((status) => {
      writeChunk(`event: status\ndata: ${JSON.stringify(status)}\n\n`)
    })

    const unsubscribeBatches = host.captureBatchStore.subscribe((batchEvent) => {
      writeChunk(`event: batch_update\ndata: ${JSON.stringify(batchEvent)}\n\n`)
    })

    const unsubscribeBeisen = host.beisenService.subscribeWebStatus((beisenPayload) => {
      writeChunk(`event: beisen_status\ndata: ${JSON.stringify(beisenPayload)}\n\n`)
    })

    const unsubscribeBlockers = host.blockerWatcher.subscribe((blockerEvent) => {
      if (blockerEvent.type === 'blocker_alert') {
        writeChunk(`event: blocker_alert\ndata: ${JSON.stringify(blockerEvent.alert)}\n\n`)
      } else {
        writeChunk(`event: blocker_resolved\ndata: ${JSON.stringify(blockerEvent)}\n\n`)
      }
    })

    const unsubscribeBeisenPhone = host.beisenPhonePoller.subscribe((phoneEvent) => {
      writeChunk(`event: beisen_phone_update\ndata: ${JSON.stringify(phoneEvent)}\n\n`)
    })

    const heartbeat = setInterval(() => {
      host.captureBatchStore.pruneStaleLiveBatches()
      writeChunk(': ping\n\n')
    }, 25_000)
    heartbeat.unref?.()

    const cleanup = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      unsubscribe()
      unsubscribeBatches()
      unsubscribeBeisen()
      unsubscribeBlockers()
      unsubscribeBeisenPhone()
      activeSseCleanups.delete(cleanup)
      try {
        res.end()
      } catch {
        // Ignore already-closed stream
      }
    }

    activeSseCleanups.add(cleanup)
    req.on?.('close', cleanup)
    req.on?.('aborted', cleanup)
    ;(res as unknown as { on?: (ev: string, fn: () => void) => void }).on?.('close', cleanup)

    // Send immediate snapshot upon connect
    writeChunk(
      `event: snapshot\ndata: ${JSON.stringify({
        descriptors: host.coordinator.listChannels(),
        statuses: host.coordinator.getAllStatuses(),
        slotStatuses: host.coordinator.getAllSlotStatuses(),
        activeBlockers: host.blockerWatcher.listActiveAlerts()
      })}\n\n`
    )
    void host.beisenService
      .getStatus()
      .then((st) => {
        writeChunk(
          `event: beisen_status\ndata: ${JSON.stringify({
            personalWeb: st.personalWeb,
            openApiConfigured: st.configured,
            ...(st.transportMode ? { transportMode: st.transportMode } : {}),
            openApiHealth: st.openApiHealth ?? 'unknown',
            ...(st.openApiHealthDetail ? { openApiHealthDetail: st.openApiHealthDetail } : {}),
            ...(st.proxyUserName !== undefined ? { proxyUserName: st.proxyUserName } : {}),
            openApiLastErrorCode: st.openApiLastErrorCode ?? null,
            openApiLastErrorSummary: st.openApiLastErrorSummary ?? null,
            openApiLastCheckedAt: st.openApiLastCheckedAt ?? null,
            updatedAt: new Date().toISOString()
          })}\n\n`
        )
      })
      .catch(() => undefined)
    void host.beisenPhonePoller
      .getSseSnapshot()
      .then((phoneSnap) => {
        writeChunk(`event: beisen_phone_snapshot\ndata: ${JSON.stringify(phoneSnap)}\n\n`)
      })
      .catch(() => undefined)
  }

  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer
    if (!webServer) return
    webCtx.effect(
      () =>
        webServer.register({
          kind: 'prefix',
          path: '/api/recruiting',
          auth: 'required',
          handler: async (
            req: IncomingMessage,
            res: ServerResponse,
            peer?: DshPeerScopeLike
          ) => {
            if (peer?.principal.kind !== 'owner') {
              res.writeHead(403, {
                'content-type': 'application/json; charset=utf-8',
                'cache-control': 'no-store'
              })
              res.end(
                JSON.stringify({
                  ok: false,
                  error: {
                    code: 'FORBIDDEN_OWNER_REQUIRED',
                    message: '仅本机 owner 会话可访问招聘工作台接口。'
                  }
                })
              )
              return
            }

            const method = (req.method || 'GET').toUpperCase()
            const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname.replace(
              /\/+$/,
              ''
            )
            if (
              method === 'GET' &&
              (pathname === '/api/recruiting/channels/events' ||
                pathname === '/api/recruiting/events')
            ) {
              handleChannelsSse(req, res)
              return
            }

            await host.nodeHttpHandler(req, res)
          }
        }),
      'recruiting: /api/recruiting prefix route'
    )
  })

  // 5. Optional `systemPrompt` injection: scoped per-agent when `ctx.agents` is present so
  //    Sales Commission Bot NEVER receives recruiting instructions (gets a concise isolation prompt
  //    instead), falling back cleanly to root `ctx.systemPrompt` in lightweight non-agent hosts.
  let rootPromptActive = false
  let disposeRootPrompt: (() => void) | null = null
  let agentScopedPromptActive = false

  const clearRootPrompt = () => {
    if (disposeRootPrompt) {
      disposeRootPrompt()
      disposeRootPrompt = null
    }
    rootPromptActive = false
  }

  ctx.inject(['systemPrompt'], (promptCtx) => {
    const systemPrompt = promptCtx.systemPrompt
    if (!systemPrompt) return
    promptCtx.effect(() => {
      if (agentScopedPromptActive) return
      let currentMode = host.configStore.getDispatcherSummaryOnlySync()
      let currentDisabledKey = host.configStore.getDisabledPlatformsSync().join(',')
      let currentTenantKey = `${host.configStore.getZhiyuOriginSync()}|${host.configStore.getEnableCommissionSync()}|${host.configStore.getEnableBeisenSync()}|${host.configStore.getTenantBrandNameSync()}`
      let disposeSection = systemPrompt.section({
        name: 'recruiting:policy',
        order: 100,
        text: buildRecruitingSystemPrompt(currentMode, {
          disabledPlatforms: host.configStore.getDisabledPlatformsSync(),
          isExternalTenant: host.configStore.isExternalTenantSync(),
          enableCommission: host.configStore.getEnableCommissionSync(),
          enableBeisen: host.configStore.getEnableBeisenSync(),
          tenantBrandName: host.configStore.getTenantBrandNameSync()
        }),
        interpolate: false
      })
      const unsubConfig = host.configStore.onConfigChange((nextCfg) => {
        const nextDisabled = normalizeDisabledPlatforms(nextCfg.disabledPlatforms)
        const nextDisabledKey = nextDisabled.join(',')
        const nextTenantKey = `${host.configStore.getZhiyuOriginSync()}|${host.configStore.getEnableCommissionSync()}|${host.configStore.getEnableBeisenSync()}|${host.configStore.getTenantBrandNameSync()}`
        if (
          nextCfg.dispatcherSummaryOnly === currentMode &&
          nextDisabledKey === currentDisabledKey &&
          nextTenantKey === currentTenantKey
        ) {
          return
        }
        currentMode = nextCfg.dispatcherSummaryOnly
        currentDisabledKey = nextDisabledKey
        currentTenantKey = nextTenantKey
        disposeSection()
        disposeSection = systemPrompt.section({
          name: 'recruiting:policy',
          order: 100,
          text: buildRecruitingSystemPrompt(currentMode, {
            disabledPlatforms: nextDisabled,
            isExternalTenant: host.configStore.isExternalTenantSync(),
            enableCommission: host.configStore.getEnableCommissionSync(),
            enableBeisen: host.configStore.getEnableBeisenSync(),
            tenantBrandName: host.configStore.getTenantBrandNameSync()
          }),
          interpolate: false
        })
      })
      rootPromptActive = true
      disposeRootPrompt = () => {
        unsubConfig()
        disposeSection()
      }
      return () => {
        clearRootPrompt()
      }
    }, 'recruiting: system prompt section')
  })

  ctx.inject(['agents'], (agentsCtx) => {
    const agentsSvc = agentsCtx.agents as
      | (DshAgentsServiceLike & {
          list?: () => Iterable<{
            id?: string
            session?: { id?: string; header?: { id?: string } }
            ctx?: {
              systemPrompt?: DshSystemPromptServiceLike
              get?: (key: string) => unknown
            }
          }>
        })
      | undefined
    if (!agentsSvc || typeof agentsSvc.list !== 'function') return

    type ScopedAgentLike = {
      id?: string
      session?: { id?: string; header?: { id?: string } }
      ctx?: {
        systemPrompt?: DshSystemPromptServiceLike
        tools?: {
          restrict?: (spec: { allow?: readonly string[]; deny?: readonly string[] }) => (() => void) | void
        }
        get?: (key: string) => unknown
      }
    }

    const perAgentDisposers = new Map<string, () => void>()
    const roleToolDiagnostics = new Map<string, RoleToolApplicationDiagnostic>()
    const readRoleToolDiagnostics = () => [...roleToolDiagnostics.values()]
    ;(host as RecruitingHostPlugin & { getRoleToolDiagnostics?: () => RoleToolApplicationDiagnostic[] }).getRoleToolDiagnostics =
      readRoleToolDiagnostics
    host.setRoleToolDiagnosticsProvider?.(readRoleToolDiagnostics)

    const getAgentPromptService = (agent: ScopedAgentLike): DshSystemPromptServiceLike | null => {
      const actx = agent?.ctx
      if (!actx) return null
      try {
        const svc =
          (typeof actx.get === 'function' ? actx.get('systemPrompt') : undefined) ??
          actx.systemPrompt
        if (svc && typeof (svc as DshSystemPromptServiceLike).section === 'function') {
          return svc as DshSystemPromptServiceLike
        }
      } catch {
        // Cordis service not ready on this child scope
      }
      return null
    }

    const attachScopedPrompt = (agent: ScopedAgentLike) => {
      const sessionId =
        agent?.session?.id ?? agent?.session?.header?.id ?? agent?.id ?? null
      if (!sessionId) return
      const promptSvc = getAgentPromptService(agent)
      if (!promptSvc) return

      // As soon as per-agent prompt attachment succeeds, switch off the root fallback section
      if (!agentScopedPromptActive) {
        agentScopedPromptActive = true
        if (rootPromptActive) clearRootPrompt()
      }

      perAgentDisposers.get(sessionId)?.()
      perAgentDisposers.delete(sessionId)

      if (domainResolver.isCommissionSession(sessionId)) {
        const disposeSection = promptSvc.section({
          name: 'commission:isolation',
          order: 100,
          text: buildCommissionIsolationSystemPrompt(
            host.commissionRuntimeManager.getWorkspaceDir()
          ),
          interpolate: false
        })
        perAgentDisposers.set(sessionId, disposeSection)
        return
      }

      let currentMode = host.configStore.getDispatcherSummaryOnlySync()
      let currentDisabledKey = host.configStore.getDisabledPlatformsSync().join(',')
      const buildTenantKey = () =>
        `${host.configStore.isExternalTenantSync() ? '1' : '0'}:${host.configStore.getEnableCommissionSync() ? '1' : '0'}:${host.configStore.getEnableBeisenSync() ? '1' : '0'}:${host.configStore.getTenantBrandNameSync()}`
      let currentTenantKey = buildTenantKey()
      const resolveAgentPromptState = (): {
        policyText: string
        scheduledSopText: string | null
        calibrationTruthText: string | null
      } => {
        const isDispatcher = domainResolver.isDispatcherSession(sessionId)
        const isDingTalkHmSession =
          activeDingTalkHmSessions.has(normalizeTrackerSessionKey(sessionId)) ||
          hasDingTalkHmSessionMarker(agent)
        const resolvedBot = domainResolver.resolveBotForSession(sessionId)
        const binding = host.accountBotService.getBindingByBotSync(resolvedBot)
        const botHandle =
          typeof resolvedBot?.handle === 'string' ? resolvedBot.handle.trim().toLowerCase() : ''
        const isLiepinSpecialist =
          !isDispatcher &&
          (binding?.platform === 'liepin' ||
            botHandle === 'liepin' ||
            botHandle.startsWith('liepin-'))
        const isBeisenSpecialist = !isDispatcher && botHandle === 'beisen'
        const disabledPlatforms = host.configStore.getDisabledPlatformsSync()
        let boundAccountScopePrompt: string | null = null
        let boundAccountDisplayName: string | null = null
        const liveBotDisplayName =
          typeof resolvedBot?.name === 'string' && resolvedBot.name.trim()
            ? resolvedBot.name.trim()
            : ''
        if (binding) {
          const st = host.coordinator.getStatus(binding.platform, binding.accountId)
          const slot = host.coordinator
            .getPlatformAccountSlots(binding.platform)
            .find((s) => s.accountId === binding.accountId)
          boundAccountDisplayName = st.accountName?.trim() || slot?.label || binding.accountId
          if (binding.accountId !== DEFAULT_ACCOUNT_SLOT_ID) {
            boundAccountScopePrompt = buildAccountScopePersonaBlock({
              platform: binding.platform,
              accountId: binding.accountId,
              displayName: boundAccountDisplayName,
              handle: binding.handle
            })
          }
          const liveAccountName = st.accountName?.trim() || ''
          if (
            liveBotDisplayName &&
            liveAccountName &&
            !liveBotDisplayName.includes(liveAccountName) &&
            !liveAccountName.includes(liveBotDisplayName)
          ) {
            const disambigNote = `【Bot 显示名与当前真实执行账号区分】：当前 Bot 显示名为「${liveBotDisplayName}」（人工自定义名称已保留），但当前真实在线执行账号为「${liveAccountName}」（platform=${binding.platform}, accountId=${binding.accountId}）；向 HR 或总控汇报归属账号时一律以真实执行账号「${liveAccountName}」为准，严禁把 Bot 显示名误报为登录人。`
            boundAccountScopePrompt = boundAccountScopePrompt
              ? `${boundAccountScopePrompt}\n${disambigNote}`
              : disambigNote
          }
        } else if (!isDispatcher && !isBeisenSpecialist && !isDingTalkHmSession) {
          const primaryPlat: PlatformId | null =
            botHandle === 'boss'
              ? 'boss'
              : botHandle === 'zhilian'
                ? 'zhilian'
                : botHandle === 'liepin'
                  ? 'liepin'
                  : botHandle === 'job51' || botHandle === '51job'
                    ? '51job'
                    : null
          if (primaryPlat) {
            const st = host.coordinator.getStatus(primaryPlat, DEFAULT_ACCOUNT_SLOT_ID)
            const liveAccountName = st.accountName?.trim() || ''
            if (
              liveBotDisplayName &&
              liveAccountName &&
              !liveBotDisplayName.includes(liveAccountName) &&
              !liveAccountName.includes(liveBotDisplayName)
            ) {
              boundAccountScopePrompt = `【Bot 显示名与当前真实执行账号区分】：当前 Bot 显示名为「${liveBotDisplayName}」（人工自定义名称已保留），但当前真实在线执行账号为「${liveAccountName}」（platform=${primaryPlat}, accountId=${DEFAULT_ACCOUNT_SLOT_ID}）；向 HR 或总控汇报归属账号时一律以真实执行账号「${liveAccountName}」为准，严禁把 Bot 显示名误报为登录人。`
            }
          }
        }
        const policyText = buildRecruitingSystemPrompt(currentMode, {
          isDispatcher,
          isCommissionSession: false,
          isDingTalkHmSession,
          disabledPlatforms,
          boundAccountScopePrompt,
          includeScheduledRoundSop: false,
          isExternalTenant: host.configStore.isExternalTenantSync(),
          enableCommission: host.configStore.getEnableCommissionSync(),
          enableBeisen: host.configStore.getEnableBeisenSync(),
          tenantBrandName: host.configStore.getTenantBrandNameSync()
        })
        const scheduledSopText =
          !isDingTalkHmSession && !isLiepinSpecialist
            ? buildRecruitingScheduledRoundSopV3({ disabledPlatforms, nowMs: Date.now() })
            : null

        // Item #510: Pre-search Calibration Studio Single-Source-of-Truth injection
        // Strictly scoped to internal recruiting bots (`@zp`/`@boss*`/`@zhilian*`/`@liepin*`/`@job51*`).
        // Strictly 0 bytes for `@xs`, `[DINGTALK_HM_SESSION]`, and `@beisen`.
        let calibrationTruthText: string | null = null
        if (!isDingTalkHmSession && !isBeisenSpecialist) {
          let truthPlatform: JobPromptPlatform | null = null
          if (isDispatcher) {
            truthPlatform = 'all'
          } else if (binding?.platform) {
            truthPlatform = binding.platform
          } else if (botHandle === 'boss' || botHandle.startsWith('boss-')) {
            truthPlatform = 'boss'
          } else if (botHandle === 'zhilian' || botHandle.startsWith('zhilian-')) {
            truthPlatform = 'zhilian'
          } else if (botHandle === 'liepin' || botHandle.startsWith('liepin-')) {
            truthPlatform = 'liepin'
          } else if (botHandle === 'job51' || botHandle.startsWith('job51-')) {
            truthPlatform = '51job'
          }
          if (truthPlatform !== null) {
            const multiAccountPlatforms = new Set<PlatformId>()
            for (const p of ['liepin', 'boss', 'zhilian', '51job'] as const) {
              if (host.coordinator.getPlatformAccountSlots(p).length > 1) {
                multiAccountPlatforms.add(p)
              }
            }
            const targetAccountId =
              truthPlatform === 'all' ? undefined : (binding?.accountId ?? DEFAULT_ACCOUNT_SLOT_ID)
            const activeEntries = host.jobPromptStore.listResolvedActivePromptsSync({
              platform: truthPlatform,
              accountId: targetAccountId,
              disabledPlatforms,
              multiAccountPlatforms
            })
            let jobRotationHint: string | null = null
            if (truthPlatform !== 'all') {
              const rotationJobs = activeEntries
                .filter((e) => Boolean(e.jobId || e.jobKey))
                .map((e) => ({
                  jobId: e.jobId || e.jobKey,
                  jobTitle: e.jobTitle
                }))
              if (rotationJobs.length > 1) {
                const queue = host.jobRotationStore.getRotationQueueSync(
                  truthPlatform,
                  targetAccountId ?? DEFAULT_ACCOUNT_SLOT_ID,
                  rotationJobs
                )
                jobRotationHint = formatJobRotationHintLine(queue)
              }
            }
            calibrationTruthText = buildCalibrationTruthSection({
              entries: activeEntries,
              targetPlatform: truthPlatform,
              disabledPlatforms,
              emitEmptyCalibrationAlert: true,
              jobRotationHint,
              accountLabel:
                truthPlatform !== 'all' &&
                targetAccountId &&
                targetAccountId !== DEFAULT_ACCOUNT_SLOT_ID
                  ? boundAccountDisplayName ?? targetAccountId
                  : null
            })
          }
        }

        return { policyText, scheduledSopText, calibrationTruthText }
      }
      const initialState = resolveAgentPromptState()
      let currentPolicyText = initialState.policyText
      let currentScheduledSopText = initialState.scheduledSopText
      let currentCalibrationTruthText = initialState.calibrationTruthText
      let disposePolicySection = promptSvc.section({
        name: 'recruiting:policy',
        order: 100,
        text: currentPolicyText,
        interpolate: false
      })
      let disposeScheduledSopSection: (() => void) | null =
        currentScheduledSopText !== null
          ? promptSvc.section({
              name: RECRUITING_SCHEDULED_SOP_SECTION_NAME,
              order: RECRUITING_SCHEDULED_SOP_SECTION_ORDER,
              text: currentScheduledSopText,
              interpolate: false
            })
          : null
      let disposeCalibrationTruthSection: (() => void) | null =
        currentCalibrationTruthText !== null
          ? promptSvc.section({
              name: RECRUITING_CALIBRATION_TRUTH_SECTION_NAME,
              order: RECRUITING_CALIBRATION_TRUTH_SECTION_ORDER,
              text: currentCalibrationTruthText,
              interpolate: false
            })
          : null
      const refreshSection = () => {
        const nextState = resolveAgentPromptState()
        if (nextState.policyText !== currentPolicyText) {
          currentPolicyText = nextState.policyText
          disposePolicySection()
          disposePolicySection = promptSvc.section({
            name: 'recruiting:policy',
            order: 100,
            text: currentPolicyText,
            interpolate: false
          })
        }
        if (nextState.scheduledSopText !== currentScheduledSopText) {
          currentScheduledSopText = nextState.scheduledSopText
          disposeScheduledSopSection?.()
          disposeScheduledSopSection =
            currentScheduledSopText !== null
              ? promptSvc.section({
                  name: RECRUITING_SCHEDULED_SOP_SECTION_NAME,
                  order: RECRUITING_SCHEDULED_SOP_SECTION_ORDER,
                  text: currentScheduledSopText,
                  interpolate: false
                })
              : null
        }
        if (nextState.calibrationTruthText !== currentCalibrationTruthText) {
          currentCalibrationTruthText = nextState.calibrationTruthText
          disposeCalibrationTruthSection?.()
          disposeCalibrationTruthSection =
            currentCalibrationTruthText !== null
              ? promptSvc.section({
                  name: RECRUITING_CALIBRATION_TRUTH_SECTION_NAME,
                  order: RECRUITING_CALIBRATION_TRUTH_SECTION_ORDER,
                  text: currentCalibrationTruthText,
                  interpolate: false
                })
              : null
        }
      }
      const unsubConfig = host.configStore.onConfigChange((nextCfg) => {
        const nextDisabledKey = normalizeDisabledPlatforms(nextCfg.disabledPlatforms).join(',')
        const nextTenantKey = buildTenantKey()
        if (
          nextCfg.dispatcherSummaryOnly === currentMode &&
          nextDisabledKey === currentDisabledKey &&
          nextTenantKey === currentTenantKey
        ) {
          return
        }
        currentMode = nextCfg.dispatcherSummaryOnly
        currentDisabledKey = nextDisabledKey
        currentTenantKey = nextTenantKey
        refreshSection()
      })
      const unsubJobPrompts = host.jobPromptStore.onChange(() => {
        refreshSection()
      })
      // P1-04: Role-based session tool pruning with union-merge of existing `deny`, late-binding re-application,
      // clean dispose on agent teardown, and structured registration-layer diagnostics.
      // Strictly skips `@xs` (which returned early above; `commission-isolation.ts` stays 59/59 0-byte untouched).
      let disposeRoleToolRestrict: (() => void) | null = null
      const applyRoleToolRestrict = () => {
        disposeRoleToolRestrict?.()
        disposeRoleToolRestrict = null
        try {
          const resolvedBotForTools = domainResolver.resolveBotForSession(sessionId)
          const bindingForTools = host.accountBotService.getBindingByBotSync(resolvedBotForTools)
          const isDispForTools = domainResolver.isDispatcherSession(sessionId)
          const isHmForTools =
            activeDingTalkHmSessions.has(normalizeTrackerSessionKey(sessionId)) ||
            hasDingTalkHmSessionMarker(agent)
          const roleProfile = resolveRoleToolProfile({
            botHandle: resolvedBotForTools?.handle ?? null,
            boundPlatform: bindingForTools?.platform ?? null,
            isDispatcher: isDispForTools,
            isCommission: false,
            disabledPlatforms: host.configStore.getDisabledPlatformsSync(),
            pruneNonRecruitingDevTools: !isHmForTools
          })
          const actx = agent.ctx
          const toolsSvc = (
            (typeof actx?.get === 'function' ? actx.get('tools') : undefined) ?? actx?.tools
          ) as
            | {
                restrict?: (spec: {
                  allow?: readonly string[]
                  deny?: readonly string[]
                }) => (() => void) | void
                getDenied?: () => readonly string[]
                deny?: readonly string[]
              }
            | undefined
          const restrictSupported = Boolean(toolsSvc && typeof toolsSvc.restrict === 'function')
          if (!restrictSupported) {
            roleToolDiagnostics.set(sessionId, {
              sessionId,
              role: roleProfile.role,
              restrictSupported: false,
              applied: false,
              denyCount: roleProfile.denyList.length,
              mergedExistingDenyCount: 0,
              reason: 'tools.restrict_unavailable',
              updatedAt: new Date().toISOString()
            })
            return
          }
          const existingDenyRaw =
            typeof toolsSvc?.getDenied === 'function'
              ? toolsSvc.getDenied()
              : Array.isArray(toolsSvc?.deny)
                ? toolsSvc.deny
                : []
          const existingDeny = Array.isArray(existingDenyRaw)
            ? existingDenyRaw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            : []
          const mergedDeny = [...new Set<string>([...existingDeny, ...roleProfile.denyList])]
          if (mergedDeny.length === 0) {
            roleToolDiagnostics.set(sessionId, {
              sessionId,
              role: roleProfile.role,
              restrictSupported: true,
              applied: false,
              denyCount: 0,
              mergedExistingDenyCount: existingDeny.length,
              reason: roleProfile.role === 'unknown' ? 'unknown_role_unrestricted' : 'empty_deny_list',
              updatedAt: new Date().toISOString()
            })
            return
          }
          const ret = toolsSvc!.restrict!({ deny: mergedDeny })
          if (typeof ret === 'function') {
            disposeRoleToolRestrict = ret
          }
          roleToolDiagnostics.set(sessionId, {
            sessionId,
            role: roleProfile.role,
            restrictSupported: true,
            applied: true,
            denyCount: mergedDeny.length,
            mergedExistingDenyCount: existingDeny.length,
            reason: 'applied',
            updatedAt: new Date().toISOString()
          })
        } catch {
          roleToolDiagnostics.set(sessionId, {
            sessionId,
            role: 'unknown',
            restrictSupported: true,
            applied: false,
            denyCount: 0,
            mergedExistingDenyCount: 0,
            reason: 'restrict_error',
            updatedAt: new Date().toISOString()
          })
        }
      }
      applyRoleToolRestrict()

      const refreshSectionWithTools = () => {
        refreshSection()
        applyRoleToolRestrict()
      }

      scopedPromptRefreshers.set(sessionId, refreshSectionWithTools)
      perAgentDisposers.set(sessionId, () => {
        scopedPromptRefreshers.delete(sessionId)
        roleToolDiagnostics.delete(sessionId)
        disposeRoleToolRestrict?.()
        unsubJobPrompts()
        unsubConfig()
        disposeCalibrationTruthSection?.()
        disposeScheduledSopSection?.()
        disposePolicySection()
      })
    }

    agentsCtx.effect(() => {
      const offCreated = agentsCtx.on('agent/created', (payload: unknown) => {
        const agent = (payload as { agent?: ScopedAgentLike } | null)?.agent
        if (agent) attachScopedPrompt(agent)
      })
      const offDisposed = agentsCtx.on('agent/disposed', (payload: unknown) => {
        const agent = (payload as { agent?: ScopedAgentLike } | null)?.agent
        const sessionId =
          agent?.session?.id ?? agent?.session?.header?.id ?? agent?.id ?? null
        if (sessionId && perAgentDisposers.has(sessionId)) {
          perAgentDisposers.get(sessionId)?.()
          perAgentDisposers.delete(sessionId)
        }
      })
      for (const agent of agentsSvc.list?.() ?? []) {
        attachScopedPrompt(agent as unknown as ScopedAgentLike)
      }
      return () => {
        offCreated()
        offDisposed()
        for (const dispose of perAgentDisposers.values()) {
          dispose()
        }
        perAgentDisposers.clear()
      }
    }, 'recruiting: per-agent scoped system prompt')
  })

  // 6. Clean disposal on plugin unload / hot reload
  if (!config.skipMobileBridge) {
    try {
      await host.mobileBridge.start()
    } catch (err) {
      ctx.logger?.warn?.(
        `[recruiting] failed to start loopback mobile bridge: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  ctx.effect(
    () => () => {
      clearTurnFallbackTimer()
      activeChannelCalls.clear()
      sessionLockedSlots.clear()
      for (const ingestor of activeShellIngestors.values()) {
        clearInterval(ingestor.timer)
        ingestor.activity.finishIfEphemeral()
      }
      activeShellIngestors.clear()
      activeSessionTurns.clear()
      activeDingTalkHmSessions.clear()
      pendingDingTalkInboxBySession.clear()
      speculativeDingTalkFromInbox.clear()
      activeAutomatedTurnsBySession.clear()
      activeUserTurnTextBySession.clear()
      activeDirectHumanTurnBySession.clear()
      activeTurnSessionId = null
      host.captureBatchStore.clearAllTurns()
      for (const cleanup of [...activeSseCleanups]) {
        cleanup()
      }
      activeSseCleanups.clear()
      host.dispose()
    },
    'recruiting.host.dispose'
  )

  ctx.logger?.info?.(
    `[recruiting] mounted ${dshTools.length} DSH tools (${resolvedTools.source}), 4-platform monotonic guard, /api/recruiting route, and systemPrompt section`
  )
}
