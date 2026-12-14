import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import type { BeisenOfferTier2Action, BeisenOfferTypeKey } from '../../shared/types.js'
import { BeisenWebProtocolError } from './beisen-web-quark.js'
import type { BeisenWebProtocolService } from './beisen-web-protocol-service.js'
import {
  defaultBeisenWebStateDir,
  writeJsonFileAtomically0600
} from './beisen-web-session-bridge.js'
import { redactSecrets } from './secret-store.js'

export const BEISEN_OFFER_FRONTEND_VERSION = '2025061300' as const

export interface BeisenOfferTypeConfig {
  readonly key: BeisenOfferTypeKey
  readonly label: string
  readonly offerTypeCode: '1' | '2' | '3' | '4'
  readonly bindingfunc:
    | 'Add'
    | 'AddSchoolRecruitOffer'
    | 'AddTraineeOffer'
    | 'AddOfferMatchByOfferType'
  readonly viewName: string
  readonly defaultEmployType: '0' | '2'
  readonly defaultContractType: string
  readonly subApprovalButton: boolean
  readonly extraSaveQuery: Readonly<Record<string, string>>
}

export const BEISEN_OFFER_TYPE_CONFIGS: Readonly<Record<BeisenOfferTypeKey, BeisenOfferTypeConfig>> =
  Object.freeze({
    social: Object.freeze({
      key: 'social',
      label: '社招Offer',
      offerTypeCode: '2',
      bindingfunc: 'Add',
      viewName: 'TenantBase.AddOfferFromView',
      defaultEmployType: '0',
      defaultContractType: '0',
      subApprovalButton: false,
      extraSaveQuery: Object.freeze({})
    }),
    campus: Object.freeze({
      key: 'campus',
      label: '校招Offer',
      offerTypeCode: '1',
      bindingfunc: 'AddSchoolRecruitOffer',
      viewName: 'TenantBase.AddSchoolRecruitOfferFromView',
      defaultEmployType: '0',
      defaultContractType: '0',
      subApprovalButton: true,
      extraSaveQuery: Object.freeze({})
    }),
    intern: Object.freeze({
      key: 'intern',
      label: '实习Offer',
      offerTypeCode: '3',
      bindingfunc: 'AddTraineeOffer',
      viewName: 'TenantBase.AddTraineeOfferFromView',
      defaultEmployType: '2',
      defaultContractType: '91',
      subApprovalButton: true,
      extraSaveQuery: Object.freeze({})
    }),
    parttime: Object.freeze({
      key: 'parttime',
      label: '兼职入职Offer',
      offerTypeCode: '4',
      bindingfunc: 'AddOfferMatchByOfferType',
      viewName: 'TenantBase.OfferFromViewMatchByOfferType',
      defaultEmployType: '2',
      defaultContractType: '1',
      subApprovalButton: false,
      extraSaveQuery: Object.freeze({ ExtOfferSource: '4' })
    })
  })

export const BEISEN_OFFER_ROUTES = Object.freeze({
  createOfferPageInfo: '/mrest/Recruitment/OfferV6/100000/Offer/CreateOfferPageInfo',
  applyTableList: '/api/v2/UI/TableList',
  applyDetailHeader: '/mrest/Recruitment/RecruitmentV6/100000/ApplyDetail/GetApplyDetailHeaderById',
  applyExtraDetail: '/mrest/Recruitment/RecruitmentV6/100000/ApplyDetail/GetApplyExtraDetail',
  offerTableList: '/mrest/Recruitment/OfferV6/100000/CoreHrOffer/OfferTableList',
  formView: '/api/v2/UI/FormView',
  datasource: '/api/v2/data/datasource',
  autocomplete: '/api/v1/autocomplete/DataSourceSearch',
  createOfferBasicInfo: '/mrest/Recruitment/OfferV6/100000/CoreHrOffer/CreateOfferFormBasicInfo',
  printTemplates: '/TenantBaseMRest/100000/Offer/GetOfferPrintTemplate',
  offerCommunications:
    '/mrest/Recruitment/RecruitmentV6/100000/CommunicationRecord/GetApplicantOfferCommunicationRecord',
  approvalOperationRecords: '/mrest/Recruitment/OfferV6/100000/Offer/GetApprovalOperationRecords',
  createOfferCheck: '/mrest/Recruitment/RecruitmentV6/100000/CheckApplicant/CreateOfferCheck',
  createDeletedOffer: '/mrest/Recruitment/OfferV6/100000/CoreHrOffer/CreateDeletedOffer',
  offerAdd: '/TenantBaseMRest/100000/Offer/add',
  offerUpdate: '/TenantBaseMRest/100000/Offer/Update',
  offerDelete: '/mrest/TenantBase/OnBoarding/100000/Offer/delete',
  translateOfferTemplate:
    '/mrest/TenantBase/OnBoarding/100000/OfferFrontExt/SendOfferTranslateFormData',
  offerTemplateContent: '/tenantbasemrest/100000/FrontExt/getoffertemplatecontent',
  autoGeneratePdf: '/TenantBaseMRest/100000/Offer/AutoGeneratePdf',
  predictApprovers:
    '/mrest/TenantBase/TenantBaseNonBusiness/100000/ProcessPrediction/StartProcessBeforePrediction',
  offerApproval: '/tenantbasemrest/100000/EmpApproval/OfferApproval',
  addOfferApproval: '/tenantbasemrest/100000/EmpApproval/AddOfferApproval',
  revokeApproval: '/tenantbasemrest/100000/EmpApproval/revoke',
  urgePrompt: '/TenantBaseMRest/100000/FrontExt/getUrgePrompt',
  urgeApproval: '/tenantbasemrest/100000/EmpApproval/Urging',
  transferApproval: '/TenantBaseMRest/100000/EmpApproval/transferprocess',
  sendOffer: '/TenantBaseMRest/100000/Offer/sendoffer',
  voidOffer: '/mrest/TenantBase/OnBoarding/100000/Offer/cancle',
  establishmentCheck: '/tenantbasemrest/100000/FrontExt/commonfrontinteraction',
  transferOfferStatus: '/TenantBaseMRest/100000/Offer/transferstatus',
  transferPhaseCheck: '/mrest/Recruitment/RecruitmentV6/100000/CheckApplicant/TransferPhaseCheck',
  transferBatchApply: '/mrest/Recruitment/RecruitmentV6/100000/TransferPhase/TransferBatchApply'
} as const)

export const BEISEN_OFFER_ENUM_DATASOURCES = Object.freeze([
  {
    fieldName: 'OfferType',
    dsName: 'TenantBase.OfferTypeEnum',
    viewName: 'TenantBase.OfferFromViewMatchByOfferType',
    refreshParams: ''
  },
  {
    fieldName: 'EmployType',
    dsName: 'TenantBase.EmployType',
    viewName: 'TenantBase.AddTraineeOfferFromView',
    refreshParams: ''
  },
  {
    fieldName: 'OfferStatus',
    dsName: 'TenantBase.OfferStatus',
    viewName: 'TenantBase.StatusTransferFormView',
    refreshParams: ''
  },
  {
    fieldName: 'OfferTemplate',
    dsName: 'TenantBase.OfferTemplateTriggerDataSource',
    viewName: 'TenantBase.SendOfferFormView',
    refreshParams: ''
  },
  {
    fieldName: 'NotifyType',
    dsName: 'TenantBase.NotifyType',
    viewName: 'TenantBase.SendOfferFormView',
    refreshParams: ''
  },
  {
    fieldName: 'NotifyLanguage',
    dsName: 'TenantBase.SupportLanguagesTriggerDataSource',
    viewName: 'TenantBase.SendOfferFormView',
    refreshParams: ''
  },
  {
    fieldName: 'ReasonOfRefuseID',
    dsName: 'TenantBase.ReasonsOfRefuseOfferTriggerDataSource',
    viewName: 'TenantBase.StatusTransferFormView',
    refreshParams: 'HR'
  },
  {
    fieldName: 'ContractType',
    dsName: 'TenantBase.ContractTypeTriggerDataSource',
    viewName: 'TenantBase.AddTraineeOfferFromView',
    refreshParams: ''
  },
  {
    fieldName: 'ContractDueTimeType',
    dsName: 'TenantBase.ContractDueTimeType',
    viewName: 'TenantBase.AddTraineeOfferFromView',
    refreshParams: ''
  },
  {
    fieldName: 'OIdJobSequence',
    dsName: 'TenantBase.JobSequenceTriggerDataSource',
    viewName: 'TenantBase.AddTraineeOfferFromView',
    refreshParams: ''
  },
  {
    fieldName: 'extbaodaodizhi_616719_1724608404',
    dsName: '20260519180300784',
    viewName: 'TenantBase.AddTraineeOfferFromView',
    refreshParams: ''
  }
] as const)

export const BEISEN_OFFER_TIER2_ACTIONS = new Set<BeisenOfferTier2Action>([
  'submit_approval',
  'revoke_approval',
  'urge_approval',
  'transfer_approval',
  'send_offer',
  'resend_offer',
  'void_offer',
  'transfer_offer_status',
  'enter_official_hire'
])

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type BeisenOfferChecklistBucketKey =
  | 'auto_prefilled_verify'
  | 'compensation_must_confirm'
  | 'approvers_reporting_must_confirm'
  | 'onboarding_terms_must_confirm'
  | 'hr_evaluation_ai_draftable'
  | 'it_resources_default_confirm'

export const BEISEN_OFFER_CHECKLIST_BUCKET_KEYS: readonly BeisenOfferChecklistBucketKey[] =
  Object.freeze([
    'auto_prefilled_verify',
    'compensation_must_confirm',
    'approvers_reporting_must_confirm',
    'onboarding_terms_must_confirm',
    'hr_evaluation_ai_draftable',
    'it_resources_default_confirm'
  ])

export const BEISEN_OFFER_NEVER_FABRICATE_GROUPS: readonly BeisenOfferChecklistBucketKey[] =
  Object.freeze([
    'compensation_must_confirm',
    'approvers_reporting_must_confirm',
    'onboarding_terms_must_confirm'
  ])

const BEISEN_CHECKLIST_BUCKET_META: Readonly<Record<BeisenOfferChecklistBucketKey, string>> =
  Object.freeze({
    auto_prefilled_verify: '系统自动带出·缺项再补',
    compensation_must_confirm: '核心薪酬·严禁 AI 编造',
    approvers_reporting_must_confirm: '汇报与审批链人员·严禁 AI 瞎填',
    onboarding_terms_must_confirm: '录用与入职安排·需 HR 拍板',
    hr_evaluation_ai_draftable: '人资综合评价·AI 基于简历与面评草拟供 HR 确认微调',
    it_resources_default_confirm: 'IT 办公资源·默认常规是/是/是供确认'
  })

const AUTO_PREFILLED_FIELD_NAMES = new Set<string>([
  'ApplicantPosition',
  'RecruitmentRequirement',
  'UserID',
  'SchoolOffer',
  'Name',
  'BackupMail',
  'Gender',
  'Age',
  'WorkYearTotal',
  'EducationLevel',
  'Major',
  'RegistAddress',
  'MarryCategory',
  'IDType',
  'IDNumber',
  'MobilePhone',
  'OIdDepartment',
  'OIdJobSequence',
  'OIdJobPost',
  'Address',
  'extxianjuzhudi_616719_2001659651'
])

const COMPENSATION_FIELD_NAMES = new Set<string>([
  'SalaryAmount2BeforeFullTime',
  'SalaryAmount2AfterFullTime',
  'SalaryAmount2',
  'SalaryAmount4',
  'extshifouyounianzhongjiang_616719_733382948'
])

const APPROVER_REPORTING_FIELD_NAMES = new Set<string>([
  'POIdEmpAdmin',
  'extbumenfuzeren_616719_1864949347',
  'extyijibumenfuzeren1_616719_1136864328',
  'extfenguanlingdao_616719_1534770376',
  'extyongrenbumenmianshipingjiaguan_616719_845758259'
])

const ONBOARDING_TERMS_FIELD_NAMES = new Set<string>([
  'EntryDate',
  'EndDate',
  'StopDate',
  'extjieshushijian_616719_1924886689',
  'Place',
  'extbaodaodizhi_616719_1724608404',
  'IsHaveProbation',
  'Probation',
  'extkaohezhouqi_616719_1308383453',
  'extxfxybd_616719_1878736585',
  'OfferType',
  'EmployType',
  'EmploymentForm',
  'ContractType',
  'ContractDueTimeType',
  'FirstPartyCode',
  'ContactLength'
])

const HR_EVALUATION_FIELD_NAMES = new Set<string>([
  'extneituidengji_616719_1972059539',
  'extlizhiyuanyin_616719_1477523536',
  'extxianyouxinchou_616719_1118704457',
  'extqiwangxinchou_616719_195199113',
  'extjianlizhenshixing_616719_1733041538',
  'extpinhangpanduan_616719_1669275576',
  'extWJJHGTZHPD_616719_1405065452',
  'extqiuzhiyixiangdu_616719_15684572',
  'exthouxuanrenhexinguanzhudian_616719_1313120667',
  'extyugongsijuli_616719_1988188302',
  'extZZSFYXJHXZ_616719_700036829',
  'extrenzizonghepingjia_616719_335205929'
])

const IT_RESOURCE_FIELD_NAMES = new Set<string>([
  'extsfxygw_616719_848941629',
  'extsfxydn_616719_934304774',
  'extsfxyxsq_616719_341030094'
])

export interface BeisenOfferChecklistFieldItem {
  readonly name: string
  readonly title: string
  readonly type: string
  readonly part: string
}

export interface BeisenOfferConfirmationChecklist {
  readonly offerType: BeisenOfferTypeKey
  readonly totalFields: number
  readonly neverFabricateGroups: readonly BeisenOfferChecklistBucketKey[]
  readonly counts: Readonly<Record<BeisenOfferChecklistBucketKey, number>>
  readonly groups: Readonly<Record<BeisenOfferChecklistBucketKey, readonly BeisenOfferChecklistFieldItem[]>>
  readonly summaryLines: readonly string[]
}

export function classifyBeisenOfferFieldBucket(field: {
  name?: string
  title?: string
  part?: string
}): BeisenOfferChecklistBucketKey {
  const name = String(field?.name ?? '').trim()
  const title = String(field?.title ?? '').trim()
  const part = String(field?.part ?? '').trim()
  if (IT_RESOURCE_FIELD_NAMES.has(name)) return 'it_resources_default_confirm'
  if (APPROVER_REPORTING_FIELD_NAMES.has(name)) return 'approvers_reporting_must_confirm'
  if (COMPENSATION_FIELD_NAMES.has(name)) return 'compensation_must_confirm'
  if (HR_EVALUATION_FIELD_NAMES.has(name)) return 'hr_evaluation_ai_draftable'
  if (ONBOARDING_TERMS_FIELD_NAMES.has(name)) return 'onboarding_terms_must_confirm'
  if (AUTO_PREFILLED_FIELD_NAMES.has(name)) return 'auto_prefilled_verify'
  if (/工位|电脑|显示器/.test(title)) return 'it_resources_default_confirm'
  if (/直线上级|部门负责人|分管领导|面试评价官|审批人/.test(title)) {
    return 'approvers_reporting_must_confirm'
  }
  if (
    /薪酬信息/.test(part) ||
    (/薪|工资|年终奖|绩效|津贴|补贴/.test(title) && !/现有薪酬|期望薪酬/.test(title))
  ) {
    return 'compensation_must_confirm'
  }
  if (/人力资源评价|人资评价/.test(part)) return 'hr_evaluation_ai_draftable'
  return 'onboarding_terms_must_confirm'
}

export function buildBeisenOfferConfirmationChecklist(input: {
  offerType?: string
  fields?: ReadonlyArray<{ name?: string; title?: string; type?: string; part?: string }>
}): BeisenOfferConfirmationChecklist {
  const cfg = resolveBeisenOfferTypeConfig(input.offerType ?? 'intern')
  const groups: Record<BeisenOfferChecklistBucketKey, BeisenOfferChecklistFieldItem[]> = {
    auto_prefilled_verify: [],
    compensation_must_confirm: [],
    approvers_reporting_must_confirm: [],
    onboarding_terms_must_confirm: [],
    hr_evaluation_ai_draftable: [],
    it_resources_default_confirm: []
  }
  const seen = new Set<string>()
  for (const field of input.fields ?? []) {
    const name = String(field?.name ?? '').trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    const bucket = classifyBeisenOfferFieldBucket(field)
    groups[bucket].push({
      name,
      title: String(field?.title ?? name).trim() || name,
      type: String(field?.type ?? 'unknown').trim() || 'unknown',
      part: String(field?.part ?? '').trim()
    })
  }
  const counts: Record<BeisenOfferChecklistBucketKey, number> = {
    auto_prefilled_verify: groups.auto_prefilled_verify.length,
    compensation_must_confirm: groups.compensation_must_confirm.length,
    approvers_reporting_must_confirm: groups.approvers_reporting_must_confirm.length,
    onboarding_terms_must_confirm: groups.onboarding_terms_must_confirm.length,
    hr_evaluation_ai_draftable: groups.hr_evaluation_ai_draftable.length,
    it_resources_default_confirm: groups.it_resources_default_confirm.length
  }
  const totalFields = Object.values(counts).reduce((acc, n) => acc + n, 0)
  const summaryLines = [
    `【${cfg.label} 起草前分组确认清单（共 ${totalFields} 项必填/缺口；严禁 AI 编造薪酬、汇报/审批人与入职条款）】`
  ]
  for (const key of BEISEN_OFFER_CHECKLIST_BUCKET_KEYS) {
    const list = groups[key]
    if (list.length === 0) continue
    const titles = list.map((item) => item.title).join('、')
    summaryLines.push(`- ${BEISEN_CHECKLIST_BUCKET_META[key]}（${list.length}项）：${titles}`)
  }
  return {
    offerType: cfg.key,
    totalFields,
    neverFabricateGroups: [...BEISEN_OFFER_NEVER_FABRICATE_GROUPS],
    counts,
    groups,
    summaryLines
  }
}
const SENSITIVE_KEY_RE =
  /^(?:mobile|mobilephone|phone|tel|telephone|backupmail|email|mail|idcard|idnumber|certificatenumber|bankcard|bankaccount|clienturl|downloadurl|dfsurl|signedurl|cookie|authorization|token|password|attachmentpassword|secret|quark_s|avatar|photo)$/i
const SAFE_KEY_RE =
  /^(?:viewName|metaObjName|fieldName|jobName|phaseName|statusName|processName|appName|departmentName|orgName|title|templateName|templateCode|dsName|cmp_name|action|code|offerType|offerStatus|approvalStatus|bindingfunc|formState|source|mode)$/i
const TEMP_URL_RE =
  /https?:\/\/[^\s"'<>]+(?:signature|expires|ossaccesskeyid|token|dfs|download|clienturl|quark_s=)[^\s"'<>]*/gi
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const CN_MOBILE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g
const CN_IDCARD_RE = /(?<!\d)\d{17}[\dXx](?!\d)/g

export function defaultBeisenOfferLedgerDir(stateDir = defaultBeisenWebStateDir()): string {
  return path.join(stateDir, 'offer-ledger')
}

export function checkBeisenNewContentType(urlOrPath: string): boolean {
  return /(M|D)Rest/.test(String(urlOrPath ?? ''))
}

export function encodeBeisenOfferBody(
  urlOrPath: string,
  payload: unknown,
  options?: { forceJson?: boolean }
): { contentType?: string; wireBody?: string } {
  if (payload === undefined) return {}
  if (typeof payload === 'string') {
    return { contentType: 'application/json', wireBody: payload }
  }
  const useForm = options?.forceJson !== true && checkBeisenNewContentType(urlOrPath)
  if (useForm) {
    return {
      contentType: 'application/x-www-form-urlencoded',
      wireBody: `dataObject=${encodeURIComponent(JSON.stringify(payload))}`
    }
  }
  return {
    contentType: 'application/json',
    wireBody: JSON.stringify(payload)
  }
}

export function redactBeisenOfferText(input: string): string {
  return redactSecrets(input)
    .replace(/(\bquark_s=)[^&\s"'<>]+/gi, '$1[REDACTED]')
    .replace(/(cookie\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/(set-cookie\s*[:=]\s*)[^\r\n]+/gi, '$1[REDACTED]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]')
    .replace(/(Tita_PC|ssn_Tita_PC)=[^;\s"']+/gi, '$1=[REDACTED]')
    .replace(TEMP_URL_RE, '[REDACTED_TEMP_URL]')
    .replace(EMAIL_RE, '[REDACTED_EMAIL]')
    .replace(CN_IDCARD_RE, '[REDACTED_ID]')
    .replace(CN_MOBILE_RE, '[REDACTED_PHONE]')
}

export function redactBeisenOfferObject(value: unknown, depth = 0): unknown {
  if (depth > 10 || value === null || value === undefined) return value
  if (typeof value === 'string') return redactBeisenOfferText(value)
  if (typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((item) => redactBeisenOfferObject(item, depth + 1))
  }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (!SAFE_KEY_RE.test(k) && SENSITIVE_KEY_RE.test(k)) {
      out[k] = typeof v === 'string' ? (v.length > 0 ? `[REDACTED:${v.length}]` : '') : '[REDACTED]'
    } else if (typeof v === 'object' && v !== null) {
      out[k] = redactBeisenOfferObject(v, depth + 1)
    } else if (typeof v === 'string') {
      out[k] = redactBeisenOfferText(v)
    } else {
      out[k] = v
    }
  }
  return out
}

export function resolveBeisenOfferTypeConfig(offerType: string): BeisenOfferTypeConfig {
  const key = String(offerType ?? '').trim().toLowerCase()
  const aliases: Record<string, BeisenOfferTypeKey> = {
    social: 'social',
    社招: 'social',
    '2': 'social',
    campus: 'campus',
    校招: 'campus',
    '1': 'campus',
    intern: 'intern',
    trainee: 'intern',
    实习: 'intern',
    '3': 'intern',
    parttime: 'parttime',
    part_time: 'parttime',
    兼职: 'parttime',
    兼职入职: 'parttime',
    '4': 'parttime'
  }
  const canonical = aliases[key]
  if (!canonical) {
    throw new BeisenWebProtocolError(
      'BEISEN_WEB_PREFLIGHT_FAILED',
      `不支持的 Offer 类型「${String(offerType ?? '')}」，仅支持 social(社招)/campus(校招)/intern(实习)/parttime(兼职入职)。`
    )
  }
  return BEISEN_OFFER_TYPE_CONFIGS[canonical]
}

function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`
}

export function computeBeisenOfferConfirmationHash(input: {
  tenantId: number
  operatorUserId: number
  action: BeisenOfferTier2Action | string
  applyId?: string
  offerId?: string
  payload?: Record<string, unknown>
}): string {
  const canonicalPayloadSha256 = createHash('sha256')
    .update(canonicalJson(input.payload ?? {}))
    .digest('hex')
  const envelope = {
    v: 1,
    tenantId: Number(input.tenantId),
    operatorUserId: Number(input.operatorUserId),
    action: String(input.action).trim(),
    applyId: String(input.applyId ?? '').trim().toLowerCase(),
    offerId: String(input.offerId ?? '').trim().toLowerCase(),
    canonicalPayloadSha256
  }
  return createHash('sha256').update(JSON.stringify(envelope)).digest('hex').slice(0, 16)
}

export function assertBeisenSchoolOfferFkValid(fields: Record<string, unknown> = {}): void {
  const offerSourceRaw = fields.OfferSource
  const offerSource =
    offerSourceRaw && typeof offerSourceRaw === 'object' && 'value' in offerSourceRaw
      ? String((offerSourceRaw as { value?: unknown }).value ?? '2').trim()
      : String(offerSourceRaw ?? '2').trim()

  const schoolOfferRaw = fields.SchoolOffer
  const schoolOffer =
    schoolOfferRaw && typeof schoolOfferRaw === 'object' && 'value' in schoolOfferRaw
      ? String((schoolOfferRaw as { value?: unknown }).value ?? '').trim()
      : String(schoolOfferRaw ?? '').trim()

  if (offerSource !== '4' && schoolOffer.length > 0) {
    throw new BeisenWebProtocolError(
      'BEISEN_OFFER_SCHOOL_FK_INVALID',
      '当 OfferSource !== "4"（非校招生提前实习）时，严禁填写 SchoolOffer 外键字段，否则北森服务端会报 417「所选Offer不在你的权限范围内」。',
      '请清空 SchoolOffer 字段（仅在 OfferSource="4" 时传入真实校招 Offer GUID）。'
    )
  }
  if (offerSource === '4' && schoolOffer.length > 0 && !GUID_RE.test(schoolOffer)) {
    throw new BeisenWebProtocolError(
      'BEISEN_OFFER_SCHOOL_FK_INVALID',
      '当 OfferSource === "4" 时，SchoolOffer 必须为合法的校招 Offer GUID。'
    )
  }
}

export interface BeisenOfferSummary {
  readonly offerId: string | null
  readonly applyId: string | null
  readonly applicantIdGuid: string | null
  readonly applicantIntId: string | null
  readonly applicantPosition: string | null
  readonly departmentId: string | null
  readonly departmentName: string | null
  readonly entryDate: string | null
  readonly offerTypeValue: string | null
  readonly offerTypeText: string | null
  readonly offerStatusValue: string | null
  readonly offerStatusText: string | null
  readonly approvalStatusValue: string | null
  readonly approvalStatusText: string | null
  readonly approvalPassed: boolean
  readonly approvalObjectId: string | null
  readonly workflowProcessId: string | null
  readonly createdBy: string | null
  readonly createdByMatchesCurrentHR: boolean | null
  readonly createdTime: string | null
  readonly modifiedTime: string | null
}

export function isBeisenOfferApprovalPassed(
  summary: Pick<BeisenOfferSummary, 'approvalStatusValue' | 'approvalStatusText'> | null | undefined
): boolean {
  const statusVal = String(summary?.approvalStatusValue ?? '').trim().toLowerCase()
  const statusText = String(summary?.approvalStatusText ?? '').trim()
  if (statusVal === 'approved' || statusVal === 'pass' || statusVal === '2') return true
  if (
    /审批通过|已通过|同意|无需审批/.test(statusText) &&
    !/未通过|驳回|拒绝|审批中|未发起/.test(statusText)
  ) {
    return true
  }
  return false
}

export function assertBeisenOfferApprovedForSend(
  summary: Pick<BeisenOfferSummary, 'approvalStatusValue' | 'approvalStatusText'> | null | undefined
): void {
  if (!isBeisenOfferApprovalPassed(summary)) {
    throw new BeisenWebProtocolError(
      'BEISEN_OFFER_APPROVAL_NOT_PASSED',
      `严禁绕过公司审批链发送 Offer：当前审批状态为「${summary?.approvalStatusText || summary?.approvalStatusValue || '未发起审批'}」，必须等待审批通过后方可正式发放。`,
      '请先提交 Offer 审批并确认审批通过后再执行发送。'
    )
  }
}

export function assertBeisenOfferDraftDeletable(
  summary:
    | Pick<BeisenOfferSummary, 'offerStatusValue' | 'offerStatusText' | 'approvalStatusValue' | 'approvalStatusText'>
    | null
    | undefined
): void {
  const offerStatusVal = String(summary?.offerStatusValue ?? '').trim()
  const offerStatusText = String(summary?.offerStatusText ?? '').trim()
  const approvalText = String(summary?.approvalStatusText ?? '').trim()
  const approvalVal = String(summary?.approvalStatusValue ?? '').trim().toLowerCase()

  const isPending = offerStatusVal === '' || offerStatusVal === '1' || /待发/.test(offerStatusText)
  const isApprovingOrApproved =
    /审批中|审批通过|已通过/.test(approvalText) ||
    approvalVal === 'approving' ||
    approvalVal === 'approved' ||
    approvalVal === '1' ||
    approvalVal === '2'

  if (!isPending || isApprovingOrApproved) {
    throw new BeisenWebProtocolError(
      'BEISEN_OFFER_DELETE_NON_DRAFT_BLOCKED',
      `禁止通过草稿删除接口删除非草稿态 Offer（OfferStatus=${offerStatusText || offerStatusVal || 'unknown'}，ApprovalStatus=${approvalText || approvalVal || 'unknown'}）。`,
      '审批中 Offer 请走「撤回审批」，已审批/已发送 Offer 请走「作废/失效 Offer」。'
    )
  }
}

function dataOf(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  return 'Data' in obj ? obj.Data : obj.data
}

function codeOf(raw: unknown): number | string | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  const val = 'Code' in obj ? obj.Code : obj.code
  return typeof val === 'number' || typeof val === 'string' ? val : null
}

function assertGuid(val: unknown, label: string): string {
  const clean = String(val ?? '').trim()
  if (!GUID_RE.test(clean)) {
    throw new BeisenWebProtocolError('BEISEN_WEB_PREFLIGHT_FAILED', `${label} 必须为合法 GUID。`)
  }
  return clean
}

export function unpackBeisenFormViewBizData(
  formViewJson: unknown
): Record<string, { value?: unknown; text?: unknown }> {
  if (!formViewJson || typeof formViewJson !== 'object') return {}
  const raw = (formViewJson as Record<string, unknown>).biz_data
  if (Array.isArray(raw)) {
    return raw[0] && typeof raw[0] === 'object'
      ? (raw[0] as Record<string, { value?: unknown; text?: unknown }>)
      : {}
  }
  if (raw && typeof raw === 'object') {
    return raw as Record<string, { value?: unknown; text?: unknown }>
  }
  return {}
}

export interface BeisenOfferFormFieldMeta {
  readonly part: string
  readonly name: string
  readonly cmpName: string
  readonly title: string
  readonly type: string
  readonly required: boolean
  readonly visible: boolean
  readonly editable: boolean
  readonly dsName: string | null
  readonly hasPrefilledValue: boolean
}

export function parseBeisenFormViewFields(formViewJson: unknown): BeisenOfferFormFieldMeta[] {
  const biz = unpackBeisenFormViewBizData(formViewJson)
  const fields: BeisenOfferFormFieldMeta[] = []
  let currentPart = ''
  const skipTypes = new Set([
    'Form',
    'Group',
    'FormGroup',
    'FieldGroup',
    'FormPart',
    'TabPanel',
    'Row',
    'Col',
    'Layout',
    'Button',
    'FormHeader',
    'FormFooter'
  ])

  const walk = (node: unknown): void => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      node.forEach(walk)
      return
    }
    const obj = node as Record<string, unknown>
    const cd = (obj.cmp_data && typeof obj.cmp_data === 'object'
      ? obj.cmp_data
      : {}) as Record<string, unknown>
    if (obj.cmp_type === 'FormPart' && typeof cd.title === 'string' && cd.title) {
      currentPart = cd.title
    }
    if (
      typeof obj.cmp_name === 'string' &&
      obj.cmp_name &&
      typeof obj.cmp_type === 'string' &&
      !skipTypes.has(obj.cmp_type)
    ) {
      const fieldName = String(cd.field_name || obj.cmp_name.replace(/^TenantBaseOffer_/, ''))
      const validateObj =
        cd.validate && typeof cd.validate === 'object' ? (cd.validate as Record<string, unknown>) : null
      const rules = Array.isArray(cd.rules) ? cd.rules : []
      const required = Boolean(
        cd.isrequired ||
          cd.isRequired ||
          cd.required ||
          validateObj?.required ||
          rules.some((r) => Boolean(r && typeof r === 'object' && (r as Record<string, unknown>).required))
      )
      const visible = cd.visible !== false && cd.isVisible !== false && cd.hidden !== true
      const editable = cd.editable !== false && cd.disabled !== true && cd.readOnly !== true
      const bVal = biz[fieldName]
      const dsRaw = cd.datasourcename ?? cd.dataSourceName ?? cd.dsName
      fields.push({
        part: currentPart,
        name: fieldName,
        cmpName: obj.cmp_name,
        title: String(cd.title || cd.label || cd.displayName || fieldName),
        type: obj.cmp_type,
        required,
        visible,
        editable,
        dsName: typeof dsRaw === 'string' && dsRaw ? dsRaw : null,
        hasPrefilledValue:
          bVal !== undefined && bVal !== null && String(bVal.value ?? '').trim().length > 0
      })
    }
    if (obj.sub_cmps) walk(obj.sub_cmps)
  }

  if (formViewJson && typeof formViewJson === 'object') {
    walk((formViewJson as Record<string, unknown>).sub_cmps ?? [])
  }
  return fields
}

export function summarizeBeisenOfferBizRow(
  row: Record<string, { value?: unknown; text?: unknown }> | null | undefined,
  operatorUserId: number | null = null
): BeisenOfferSummary | null {
  if (!row || typeof row !== 'object') return null
  const valOf = (key: string): string => String(row[key]?.value ?? '').trim()
  const textOf = (key: string): string => String(row[key]?.text ?? '').trim()

  const createdByVal = valOf('CreatedBy') || valOf('StdCreatedBy')
  const approvalVal = valOf('ApprovalStatus') || valOf('WorkFlowStatus') || valOf('ApproveStatus')
  const approvalText = textOf('ApprovalStatus') || textOf('WorkFlowStatus') || textOf('ApproveStatus')

  return {
    offerId: valOf('_id') || null,
    applyId: valOf('ApplyIdV6') || null,
    applicantIdGuid: valOf('ApplicantIdV6') || null,
    applicantIntId: valOf('ApplicantId') || null,
    applicantPosition: textOf('ApplicantPosition') || valOf('ApplicantPosition') || null,
    departmentId: valOf('OIdDepartment') || null,
    departmentName: textOf('OIdDepartment') || null,
    entryDate: textOf('EntryDate') || valOf('EntryDate') || null,
    offerTypeValue: valOf('OfferType') || null,
    offerTypeText: textOf('OfferType') || null,
    offerStatusValue: valOf('OfferStatus') || null,
    offerStatusText: textOf('OfferStatus') || null,
    approvalStatusValue: approvalVal || null,
    approvalStatusText: approvalText || null,
    approvalPassed: isBeisenOfferApprovalPassed({
      approvalStatusValue: approvalVal || null,
      approvalStatusText: approvalText || null
    }),
    approvalObjectId: valOf('ApprovalObjectID') || null,
    workflowProcessId: valOf('WorkFlowProcessId') || null,
    createdBy: createdByVal || null,
    createdByMatchesCurrentHR:
      operatorUserId !== null && createdByVal.length > 0
        ? createdByVal === String(operatorUserId)
        : null,
    createdTime: textOf('CreatedTime') || valOf('CreatedTime') || null,
    modifiedTime: textOf('ModifiedTime') || valOf('ModifiedTime') || null
  }
}

export interface BeisenOfferProtocolServiceOptions {
  readonly webProtocol: BeisenWebProtocolService
  readonly ledgerDir?: string
}

export class BeisenOfferProtocolService {
  private readonly webProtocol: BeisenWebProtocolService
  private readonly ledgerDir: string

  constructor(options: BeisenOfferProtocolServiceOptions) {
    this.webProtocol = options.webProtocol
    this.ledgerDir = options.ledgerDir ?? defaultBeisenOfferLedgerDir()
  }

  getLedgerDir(): string {
    return this.ledgerDir
  }

  async getMeta(input: {
    action: 'page_info' | 'form_schema' | 'enums' | 'templates' | 'print_templates'
    offerType?: string
    applyId?: string
    applicantId?: string
  }): Promise<Record<string, unknown>> {
    return this.webProtocol.withControlledSerialLock(
      async ({ session, signedCall }) => {
        if (input.action === 'page_info') {
          const res = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.createOfferPageInfo,
            method: 'GET',
            app: 'Recruitment'
          })
          const info = (dataOf(res.raw) ?? {}) as Record<string, unknown>
          return {
            ok: true,
            action: 'page_info',
            tenantId: session.identity.tenantId,
            operatorUserId: session.identity.operatorUserId,
            offerMode: String(info.AppName || 'TenantBase'),
            capabilities: {
              requireApproval: Boolean(info.RequireApproval),
              canCreateOffer: Boolean(info.CanCreateOffer),
              canStartApproval: Boolean(info.CanStartApproval),
              canSendOffer: Boolean(info.CanSendOffer),
              canEditWhenApproved: Boolean(info.CanEditWhenApproved),
              canSendWhenCreate: Boolean(info.CanSendWhenCreate),
              canApproveWhenCreate: Boolean(info.CanApproveWhenCreate),
              isOpenRecruitOnBoarding: Boolean(info.IsOpenRecruitOnBoarding)
            }
          }
        }

        if (input.action === 'form_schema') {
          const cfg = resolveBeisenOfferTypeConfig(input.offerType ?? 'intern')
          const query: Record<string, string> = {
            app: 'TenantBase',
            metaObjName: 'TenantBase.Offer',
            viewName: cfg.viewName,
            formState: 'create',
            frontendVersion: BEISEN_OFFER_FRONTEND_VERSION
          }
          const fv = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.formView,
            method: 'GET',
            app: 'TenantBase',
            query
          })
          const fields = parseBeisenFormViewFields(fv.raw)
          const visible = fields.filter((f) => f.visible)
          const required = visible.filter((f) => f.required)
          const confirmationChecklist = buildBeisenOfferConfirmationChecklist({
            offerType: cfg.key,
            fields: required
          })
          return {
            ok: true,
            action: 'form_schema',
            offerType: cfg.key,
            offerTypeConfig: cfg,
            totalFields: fields.length,
            visibleFieldCount: visible.length,
            requiredFieldCount: required.length,
            requiredFields: required,
            confirmationChecklist,
            fields: visible
          }
        }

        if (input.action === 'enums') {
          const body = BEISEN_OFFER_ENUM_DATASOURCES.map((item) => ({
            fieldName: item.fieldName,
            filter: `metaObjName=TenantBase.Offer&formState=create&viewName=${item.viewName}&app=TenantBase&q=`,
            dsName: item.dsName,
            refreshParams: item.refreshParams
          }))
          const enc = encodeBeisenOfferBody(BEISEN_OFFER_ROUTES.datasource, body, { forceJson: true })
          const res = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.datasource,
            method: 'POST',
            app: 'TenantBase',
            query: {
              metaObjName: 'TenantBase.Offer',
              app: 'TenantBase',
              scence: 'form',
              sourceMetaObjName: 'TenantBase.Offer'
            },
            wireBody: enc.wireBody,
            contentType: enc.contentType
          })
          const enums: Record<string, Array<{ value: string; text: string }>> = {}
          if (Array.isArray(res.raw)) {
            for (const entry of res.raw as Array<Record<string, unknown>>) {
              const name = String(entry.fieldName ?? '')
              const list = Array.isArray(entry.dataSourceResults) ? entry.dataSourceResults : []
              enums[name] = list.map((o) => {
                const row = (o ?? {}) as Record<string, unknown>
                return {
                  value: String(row.value ?? row.Value ?? ''),
                  text: String(row.text ?? row.Text ?? '')
                }
              })
            }
          }
          return { ok: true, action: 'enums', enums }
        }

        if (input.action === 'templates') {
          const body = {
            table_data: {
              viewName: 'TenantBase.SingleObjectListView.EnableOfferTemplateListView',
              metaObjName: 'TenantBase.SYSMessageTemplate',
              paging: { page: 0, capacity: 30 },
              sort: []
            },
            search_data: {
              metaObjName: 'TenantBase.SYSMessageTemplate',
              searchView: 'TenantBase.EnableOfferTemplateSearchView',
              items: []
            }
          }
          const enc = encodeBeisenOfferBody(BEISEN_OFFER_ROUTES.applyTableList, body, {
            forceJson: true
          })
          const res = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.applyTableList,
            method: 'POST',
            app: 'TenantBase',
            query: {
              app: 'TenantBase',
              metaObjName: 'TenantBase.SYSMessageTemplate',
              viewName: 'TenantBase.SingleObjectListView.EnableOfferTemplateListView'
            },
            wireBody: enc.wireBody,
            contentType: enc.contentType
          })
          const bizData = Array.isArray((res.raw as Record<string, unknown>)?.biz_data)
            ? ((res.raw as Record<string, unknown>).biz_data as Array<
                Record<string, { value?: unknown }>
              >)
            : []
          const templates = bizData.map((row) => ({
            id: String(row._id?.value ?? ''),
            code: String(row.Code?.value ?? row.TemplateCode?.value ?? ''),
            name: String(row.Name?.value ?? row.Title?.value ?? row.TemplateName?.value ?? '')
          }))
          return { ok: true, action: 'templates', templates }
        }

        const enc = encodeBeisenOfferBody(
          BEISEN_OFFER_ROUTES.printTemplates,
          { metaFields: [] },
          { forceJson: true }
        )
        const ptRes = await signedCall({
          routePath: BEISEN_OFFER_ROUTES.printTemplates,
          method: 'POST',
          app: 'TenantBase',
          wireBody: enc.wireBody,
          contentType: enc.contentType
        })
        const rawList = Array.isArray((ptRes.raw as Record<string, unknown>)?.BusinessResult)
          ? ((ptRes.raw as Record<string, unknown>).BusinessResult as Array<Record<string, unknown>>)
          : []
        return {
          ok: true,
          action: 'print_templates',
          printTemplates: rawList.map((o) => ({
            value: String(o.value ?? ''),
            text: String(o.text ?? '')
          }))
        }
      },
      { broadcastBusy: false }
    )
  }

  async listOrGet(input: {
    action: 'list_by_apply' | 'get_detail' | 'communication_records' | 'approval_records'
    applyId?: string
    applicantId?: string
    offerId?: string
    view?: 'edit' | 'send' | 'approval' | 'status'
    offerType?: string
  }): Promise<Record<string, unknown>> {
    return this.webProtocol.withControlledSerialLock(
      async ({ session, signedCall }) => {
        const operatorUserId = session.identity.operatorUserId

        if (input.action === 'list_by_apply') {
          const applyId = assertGuid(input.applyId, 'applyId')
          const applicantId = assertGuid(input.applicantId, 'applicantId')
          const res = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.offerTableList,
            method: 'GET',
            app: 'Recruitment',
            query: { applyId, applicantId }
          })
          const d = (dataOf(res.raw) ?? {}) as Record<string, unknown>
          const cmpData = (d.cmp_data ?? {}) as Record<string, unknown>
          const paging = (cmpData.paging ?? {}) as Record<string, unknown>
          const bizList = Array.isArray(d.biz_data)
            ? (d.biz_data as Array<Record<string, { value?: unknown; text?: unknown }>>)
            : []
          const total = Number(paging.total ?? bizList.length)
          return {
            ok: true,
            action: 'list_by_apply',
            applyId,
            applicantId,
            total,
            offers: bizList.map((row) => summarizeBeisenOfferBizRow(row, operatorUserId))
          }
        }

        if (input.action === 'get_detail') {
          const offerId = assertGuid(input.offerId, 'offerId')
          const viewMap: Record<string, string> = {
            edit: input.offerType
              ? resolveBeisenOfferTypeConfig(input.offerType).viewName
              : 'TenantBase.EditOfferFromView',
            send: 'TenantBase.SendOfferFormView',
            approval: 'TenantBase.OfferApprovalFormView',
            status: 'TenantBase.StatusTransferFormView'
          }
          const viewName = viewMap[input.view ?? 'edit'] ?? viewMap.edit
          const res = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.formView,
            method: 'GET',
            app: 'TenantBase',
            query: {
              app: 'TenantBase',
              metaObjName: 'TenantBase.Offer',
              viewName,
              formState: 'edit',
              id: offerId,
              frontendVersion: BEISEN_OFFER_FRONTEND_VERSION
            }
          })
          const biz = unpackBeisenFormViewBizData(res.raw)
          const redactedFields: Record<string, unknown> = {}
          for (const [k, v] of Object.entries(biz)) {
            if (v && typeof v === 'object') {
              redactedFields[k] = redactBeisenOfferObject({ value: v.value, text: v.text })
            }
          }
          return {
            ok: true,
            action: 'get_detail',
            offerId,
            viewName,
            summary: summarizeBeisenOfferBizRow(biz, operatorUserId),
            fields: redactedFields
          }
        }

        if (input.action === 'communication_records') {
          const applyId = assertGuid(input.applyId, 'applyId')
          const applicantId = assertGuid(input.applicantId, 'applicantId')
          const res = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.offerCommunications,
            method: 'GET',
            app: 'Recruitment',
            query: { applyId, applicantId }
          })
          return {
            ok: true,
            action: 'communication_records',
            applyId,
            applicantId,
            records: redactBeisenOfferObject(dataOf(res.raw) ?? [])
          }
        }

        const offerId = assertGuid(input.offerId, 'offerId')
        const applyId = input.applyId ? assertGuid(input.applyId, 'applyId') : ''
        const res = await signedCall({
          routePath: BEISEN_OFFER_ROUTES.approvalOperationRecords,
          method: 'GET',
          app: 'Recruitment',
          query: applyId ? { offerId, applyId } : { offerId },
          allowNon2xx: true
        })
        return {
          ok: res.ok,
          action: 'approval_records',
          offerId,
          records: res.ok ? redactBeisenOfferObject(dataOf(res.raw) ?? []) : []
        }
      },
      { broadcastBusy: false }
    )
  }

  async manageDraft(input: {
    action: 'create' | 'update' | 'delete'
    offerType?: string
    applyId?: string
    applicantId?: string
    offerId?: string
    fields?: Record<string, unknown>
    execute?: boolean
    purpose?: string
  }): Promise<Record<string, unknown>> {
    const execute = input.execute === true
    const purpose = String(input.purpose ?? '').trim()
    const fields = input.fields ?? {}

    if (input.action === 'create' || input.action === 'update') {
      assertBeisenSchoolOfferFkValid(fields)
    }

    return this.webProtocol.withControlledSerialLock(
      async ({ session, signedCall }) => {
        const operatorUserId = session.identity.operatorUserId

        if (input.action === 'create') {
          const cfg = resolveBeisenOfferTypeConfig(input.offerType ?? 'intern')
          const applyId = assertGuid(input.applyId, 'applyId')
          const applicantId = assertGuid(input.applicantId, 'applicantId')

          const checkEnc = encodeBeisenOfferBody(
            BEISEN_OFFER_ROUTES.createOfferCheck,
            { Candidates: [{ ApplyId: applyId, ApplicantId: applicantId }] },
            { forceJson: true }
          )
          const checkRes = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.createOfferCheck,
            method: 'POST',
            app: 'Recruitment',
            wireBody: checkEnc.wireBody,
            contentType: checkEnc.contentType
          })
          const checkData = (dataOf(checkRes.raw) ?? {}) as Record<string, unknown>
          const checkPassed =
            codeOf(checkRes.raw) === 200 &&
            Number(checkData.SuccessCount ?? 0) >= 1 &&
            Number(checkData.LockedCount ?? 0) === 0 &&
            Number(checkData.BlackCount ?? 0) === 0 &&
            Number(checkData.EntryControlCount ?? 0) === 0

          if (!checkPassed) {
            throw new BeisenWebProtocolError(
              'BEISEN_WEB_PREFLIGHT_FAILED',
              `CreateOfferCheck 预检未通过（Locked=${String(checkData.LockedCount ?? 0)}, Black=${String(checkData.BlackCount ?? 0)}, EntryControl=${String(checkData.EntryControlCount ?? 0)}）。`
            )
          }

          if (!execute) {
            const fvRes = await signedCall({
              routePath: BEISEN_OFFER_ROUTES.formView,
              method: 'GET',
              app: 'TenantBase',
              query: {
                app: 'TenantBase',
                metaObjName: 'TenantBase.Offer',
                viewName: cfg.viewName,
                formState: 'create',
                frontendVersion: BEISEN_OFFER_FRONTEND_VERSION
              }
            })
            const { missingRequiredFields } = this.mergeFormFields(fvRes.raw, {
              OfferType: { value: cfg.offerTypeCode, text: cfg.label },
              ...fields
            })
            const confirmationChecklist = buildBeisenOfferConfirmationChecklist({
              offerType: cfg.key,
              fields: missingRequiredFields
            })
            return {
              ok: true,
              mode: 'preview',
              action: 'create',
              offerType: cfg.key,
              viewName: cfg.viewName,
              applyId,
              applicantId,
              offerId: null,
              missingRequiredFields,
              confirmationChecklist,
              diff: null,
              readback: null
            }
          }

          if (!purpose) {
            throw new BeisenWebProtocolError(
              'BEISEN_WEB_PREFLIGHT_FAILED',
              '执行草稿 Offer 创建（execute=true）必须提供清晰的 purpose 说明。'
            )
          }

          const allocEnc = encodeBeisenOfferBody(
            BEISEN_OFFER_ROUTES.createDeletedOffer,
            { ApplyId: applyId },
            { forceJson: true }
          )
          const allocRes = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.createDeletedOffer,
            method: 'POST',
            app: 'Recruitment',
            wireBody: allocEnc.wireBody,
            contentType: allocEnc.contentType
          })
          const allocatedId = String(
            ((dataOf(allocRes.raw) ?? {}) as Record<string, unknown>).OfferId ?? ''
          ).trim()
          if (!allocatedId) {
            throw new BeisenWebProtocolError(
              'BEISEN_WEB_PREFLIGHT_FAILED',
              'CoreHrOffer/CreateDeletedOffer 未返回有效 OfferId。'
            )
          }

          const fvRes = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.formView,
            method: 'GET',
            app: 'TenantBase',
            query: {
              app: 'TenantBase',
              metaObjName: 'TenantBase.Offer',
              viewName: cfg.viewName,
              formState: 'create',
              id: allocatedId,
              source: 'recruit',
              bindingfunc: cfg.bindingfunc,
              frontendVersion: BEISEN_OFFER_FRONTEND_VERSION
            }
          })
          const { metaFields, missingRequiredFields } = this.mergeFormFields(
            fvRes.raw,
            {
              OfferType: { value: cfg.offerTypeCode, text: cfg.label },
              ...fields
            },
            applicantId
          )

          const addEnc = encodeBeisenOfferBody(BEISEN_OFFER_ROUTES.offerAdd, {
            id: allocatedId,
            metaFields,
            viewName: cfg.viewName,
            checkRequired: false,
            formState: 'create'
          })
          const addRes = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.offerAdd,
            method: 'POST',
            app: 'TenantBase',
            query: {
              app: 'TenantBase',
              source: 'recruit',
              bindingfunc: cfg.bindingfunc,
              id: allocatedId,
              ...cfg.extraSaveQuery
            },
            wireBody: addEnc.wireBody,
            contentType: addEnc.contentType
          })
          const addCode = codeOf(addRes.raw)
          if (addCode !== 200 && addCode !== '200') {
            throw new BeisenWebProtocolError(
              'BEISEN_WEB_PREFLIGHT_FAILED',
              `Offer/add 创建草稿失败（code=${String(addCode)}）。`
            )
          }

          const listRes = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.offerTableList,
            method: 'GET',
            app: 'Recruitment',
            query: { applyId, applicantId }
          })
          const listData = (dataOf(listRes.raw) ?? {}) as Record<string, unknown>
          const bizList = Array.isArray(listData.biz_data)
            ? (listData.biz_data as Array<Record<string, { value?: unknown; text?: unknown }>>)
            : []
          const offers = bizList.map((r) => summarizeBeisenOfferBizRow(r, operatorUserId))
          const matched =
            offers.find((o) => o?.offerId?.toLowerCase() === allocatedId.toLowerCase()) ??
            offers[0] ??
            null

          return {
            ok: true,
            mode: 'executed',
            action: 'create',
            offerType: cfg.key,
            viewName: cfg.viewName,
            applyId,
            applicantId,
            offerId: allocatedId,
            missingRequiredFields,
            diff: null,
            readback: {
              offerListTotal: Number(
                ((listData.cmp_data as Record<string, unknown> | undefined)?.paging as
                  | Record<string, unknown>
                  | undefined)?.total ?? offers.length
              ),
              offer: matched,
              createdByMatchesCurrentHR: matched?.createdByMatchesCurrentHR ?? null
            }
          }
        }

        if (input.action === 'update') {
          const offerId = assertGuid(input.offerId, 'offerId')
          const cfg = resolveBeisenOfferTypeConfig(input.offerType ?? 'intern')
          const fvRes = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.formView,
            method: 'GET',
            app: 'TenantBase',
            query: {
              app: 'TenantBase',
              metaObjName: 'TenantBase.Offer',
              viewName: cfg.viewName,
              formState: 'edit',
              id: offerId,
              frontendVersion: BEISEN_OFFER_FRONTEND_VERSION
            }
          })
          const currentBiz = unpackBeisenFormViewBizData(fvRes.raw)
          const { metaFields } = this.mergeFormFields(fvRes.raw, fields)
          const diff = Object.keys(fields).map((k) => {
            const rawNext = fields[k]
            const afterVal =
              rawNext && typeof rawNext === 'object' && 'value' in rawNext
                ? (rawNext as { value?: unknown }).value
                : rawNext
            return {
              field: k,
              before: redactBeisenOfferObject(currentBiz[k]?.value ?? null),
              after: redactBeisenOfferObject(afterVal ?? null)
            }
          })

          if (!execute) {
            return {
              ok: true,
              mode: 'preview',
              action: 'update',
              offerType: cfg.key,
              viewName: cfg.viewName,
              applyId: null,
              applicantId: null,
              offerId,
              missingRequiredFields: [],
              diff,
              readback: null
            }
          }

          if (!purpose) {
            throw new BeisenWebProtocolError(
              'BEISEN_WEB_PREFLIGHT_FAILED',
              '执行草稿 Offer 编辑（execute=true）必须提供清晰的 purpose 说明。'
            )
          }

          const updEnc = encodeBeisenOfferBody(BEISEN_OFFER_ROUTES.offerUpdate, {
            id: offerId,
            metaFields,
            viewName: cfg.viewName,
            checkRequired: false,
            formState: 'edit'
          })
          const updRes = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.offerUpdate,
            method: 'POST',
            app: 'TenantBase',
            query: {
              id: offerId,
              app: 'TenantBase',
              frombtn: 'OfferLineOpEdit',
              bindingfunc: 'OfferLineOpEdit'
            },
            wireBody: updEnc.wireBody,
            contentType: updEnc.contentType
          })
          const updCode = codeOf(updRes.raw)
          if (updCode !== 200 && updCode !== '200') {
            throw new BeisenWebProtocolError(
              'BEISEN_WEB_PREFLIGHT_FAILED',
              `Offer/Update 编辑草稿失败（code=${String(updCode)}）。`
            )
          }

          const verifyRes = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.formView,
            method: 'GET',
            app: 'TenantBase',
            query: {
              app: 'TenantBase',
              metaObjName: 'TenantBase.Offer',
              viewName: cfg.viewName,
              formState: 'edit',
              id: offerId,
              frontendVersion: BEISEN_OFFER_FRONTEND_VERSION
            }
          })
          return {
            ok: true,
            mode: 'executed',
            action: 'update',
            offerType: cfg.key,
            viewName: cfg.viewName,
            applyId: null,
            applicantId: null,
            offerId,
            missingRequiredFields: [],
            diff,
            readback: {
              summary: summarizeBeisenOfferBizRow(
                unpackBeisenFormViewBizData(verifyRes.raw),
                operatorUserId
              ),
              updatedFieldCount: diff.length
            }
          }
        }

        // delete draft
        const offerId = assertGuid(input.offerId, 'offerId')
        const fvRes = await signedCall({
          routePath: BEISEN_OFFER_ROUTES.formView,
          method: 'GET',
          app: 'TenantBase',
          query: {
            app: 'TenantBase',
            metaObjName: 'TenantBase.Offer',
            viewName: 'TenantBase.EditOfferFromView',
            formState: 'edit',
            id: offerId,
            frontendVersion: BEISEN_OFFER_FRONTEND_VERSION
          }
        })
        const summary = summarizeBeisenOfferBizRow(
          unpackBeisenFormViewBizData(fvRes.raw),
          operatorUserId
        )
        assertBeisenOfferDraftDeletable(summary)

        if (!execute) {
          return {
            ok: true,
            mode: 'preview',
            action: 'delete',
            offerType: null,
            viewName: 'TenantBase.EditOfferFromView',
            applyId: input.applyId ?? summary?.applyId ?? null,
            applicantId: input.applicantId ?? summary?.applicantIdGuid ?? null,
            offerId,
            missingRequiredFields: [],
            diff: null,
            readback: { summary, deleted: false }
          }
        }

        if (!purpose) {
          throw new BeisenWebProtocolError(
            'BEISEN_WEB_PREFLIGHT_FAILED',
            '执行草稿 Offer 删除（execute=true）必须提供清晰的 purpose 说明。'
          )
        }

        const delEnc = encodeBeisenOfferBody(BEISEN_OFFER_ROUTES.offerDelete, {}, { forceJson: true })
        const delRes = await signedCall({
          routePath: BEISEN_OFFER_ROUTES.offerDelete,
          method: 'POST',
          app: 'TenantBase',
          query: { id: offerId, app: 'TenantBase' },
          wireBody: delEnc.wireBody,
          contentType: delEnc.contentType
        })
        const delCode = codeOf(delRes.raw)
        if (delCode !== 200 && delCode !== '200') {
          throw new BeisenWebProtocolError(
            'BEISEN_WEB_PREFLIGHT_FAILED',
            `Offer/delete 删除草稿失败（code=${String(delCode)}）。`
          )
        }

        let readback: Record<string, unknown> = { deleted: true }
        if (input.applyId && input.applicantId) {
          const afterRes = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.offerTableList,
            method: 'GET',
            app: 'Recruitment',
            query: {
              applyId: assertGuid(input.applyId, 'applyId'),
              applicantId: assertGuid(input.applicantId, 'applicantId')
            }
          })
          const afterData = (dataOf(afterRes.raw) ?? {}) as Record<string, unknown>
          const bizList = Array.isArray(afterData.biz_data)
            ? (afterData.biz_data as Array<Record<string, { value?: unknown }>>)
            : []
          const stillPresent = bizList.some(
            (r) => String(r._id?.value ?? '').toLowerCase() === offerId.toLowerCase()
          )
          readback = {
            deleted: true,
            offerListTotal: Number(
              ((afterData.cmp_data as Record<string, unknown> | undefined)?.paging as
                | Record<string, unknown>
                | undefined)?.total ?? bizList.length
            ),
            stillPresent,
            cleanRemoved: !stillPresent
          }
        }

        return {
          ok: true,
          mode: 'executed',
          action: 'delete',
          offerType: null,
          viewName: 'TenantBase.EditOfferFromView',
          applyId: input.applyId ?? summary?.applyId ?? null,
          applicantId: input.applicantId ?? summary?.applicantIdGuid ?? null,
          offerId,
          missingRequiredFields: [],
          diff: null,
          readback
        }
      },
      { broadcastBusy: execute }
    )
  }

  async previewOrPredict(input: {
    action: 'letter_vars' | 'pdf_preview' | 'predict_approvers'
    offerId: string
    offerType?: string
    templateCode?: string
    language?: string
    pdfTemplateCode?: string
    fields?: Record<string, unknown>
  }): Promise<Record<string, unknown>> {
    const offerId = assertGuid(input.offerId, 'offerId')
    return this.webProtocol.withControlledSerialLock(
      async ({ signedCall }) => {
        if (input.action === 'letter_vars') {
          const templateCode = input.templateCode?.trim() || 'TenantBase.202605191421492722'
          const language = input.language?.trim() || 'zh_CN'
          const sendFv = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.formView,
            method: 'GET',
            app: 'TenantBase',
            query: {
              app: 'TenantBase',
              metaObjName: 'TenantBase.Offer',
              viewName: 'TenantBase.SendOfferFormView',
              formState: 'edit',
              id: offerId,
              frontendVersion: BEISEN_OFFER_FRONTEND_VERSION
            }
          })
          const sendBiz = unpackBeisenFormViewBizData(sendFv.raw)
          const enc = encodeBeisenOfferBody(
            BEISEN_OFFER_ROUTES.translateOfferTemplate,
            {
              formSate: 'edit',
              metaFields: [
                {
                  metaObjName: 'TenantBase.Offer',
                  name: 'OfferTemplate',
                  value: templateCode,
                  text: templateCode
                }
              ],
              viewName: 'TenantBase.SendOfferFormView',
              id: offerId
            },
            { forceJson: true }
          )
          const trRes = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.translateOfferTemplate,
            method: 'POST',
            app: 'TenantBase',
            query: { id: offerId, matchedLanguage: language, app: 'TenantBase' },
            wireBody: enc.wireBody,
            contentType: enc.contentType
          })
          const vars = (dataOf(trRes.raw) ?? {}) as Record<string, unknown>
          const keys = Object.keys(vars)
          return {
            ok: true,
            action: 'letter_vars',
            offerId,
            templateCode,
            language,
            translatedVariableCount: keys.length,
            translatedVariableKeys: keys.slice(0, 40),
            sendFormSummary: {
              configuredTemplate: sendBiz.OfferTemplate?.value ?? null,
              notifyTypes: sendBiz.NotifyType?.value ?? null,
              notifyLanguage: sendBiz.NotifyLanguage?.value ?? null,
              hasEmailTopic: Boolean(sendBiz.EmailTopic?.value),
              emailTemplateCharCount: String(sendBiz.EmailTemplate?.value ?? '').length,
              smsTemplateCharCount: String(sendBiz.SMSTemplate?.value ?? '').length
            },
            pdfPreview: null,
            prediction: null
          }
        }

        if (input.action === 'pdf_preview') {
          const pdfTemplateCode = input.pdfTemplateCode?.trim() || 'OfferSocialRecruitment'
          const enc = encodeBeisenOfferBody(BEISEN_OFFER_ROUTES.autoGeneratePdf, {}, { forceJson: true })
          const res = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.autoGeneratePdf,
            method: 'POST',
            app: 'TenantBase',
            query: { id: offerId, templateCode: pdfTemplateCode, app: 'TenantBase' },
            wireBody: enc.wireBody,
            contentType: enc.contentType
          })
          const r = (res.raw ?? {}) as Record<string, unknown>
          return {
            ok: Number(r.Code) === 0 || Number(r.Code) === 200,
            action: 'pdf_preview',
            offerId,
            templateCode: pdfTemplateCode,
            language: null,
            translatedVariableCount: 0,
            translatedVariableKeys: [],
            sendFormSummary: null,
            pdfPreview: {
              code: r.Code ?? null,
              templateCode: pdfTemplateCode,
              hasClientUrl: Boolean(r.ClientUrl),
              hasDownloadUrl: Boolean(r.DownloadUrl),
              hasDfsUrl: Boolean(r.DfsUrl),
              fileNameLength: typeof r.PdfFileName === 'string' ? r.PdfFileName.length : 0
            },
            prediction: null
          }
        }

        const cfg = resolveBeisenOfferTypeConfig(input.offerType ?? 'intern')
        const fvRes = await signedCall({
          routePath: BEISEN_OFFER_ROUTES.formView,
          method: 'GET',
          app: 'TenantBase',
          query: {
            app: 'TenantBase',
            metaObjName: 'TenantBase.Offer',
            viewName: cfg.viewName,
            formState: 'edit',
            id: offerId,
            frontendVersion: BEISEN_OFFER_FRONTEND_VERSION
          }
        })
        const { metaFields } = this.mergeFormFields(fvRes.raw, input.fields ?? {})
        const predEnc = encodeBeisenOfferBody(
          BEISEN_OFFER_ROUTES.predictApprovers,
          {
            app: 'TenantBase',
            formState: 'edit',
            viewName: cfg.viewName,
            metaObjName: 'TenantBase.Offer',
            id: offerId,
            metaFields
          },
          { forceJson: true }
        )
        const predRes = await signedCall({
          routePath: BEISEN_OFFER_ROUTES.predictApprovers,
          method: 'POST',
          app: 'TenantBase',
          query: { type: '1', bindingfunc: cfg.bindingfunc, app: 'TenantBase' },
          wireBody: predEnc.wireBody,
          contentType: predEnc.contentType
        })
        const predData = (dataOf(predRes.raw) ?? {}) as Record<string, unknown>
        const rawObj = (predRes.raw ?? {}) as Record<string, unknown>
        return {
          ok: Boolean(rawObj.isSuccess ?? (codeOf(predRes.raw) === '200' || codeOf(predRes.raw) === 200)),
          action: 'predict_approvers',
          offerId,
          templateCode: null,
          language: null,
          translatedVariableCount: 0,
          translatedVariableKeys: [],
          sendFormSummary: null,
          pdfPreview: null,
          prediction: {
            readOnly: true,
            offerType: cfg.key,
            bindingfunc: cfg.bindingfunc,
            processInstanceId: predData.processInstanceId ?? null
          }
        }
      },
      { broadcastBusy: false }
    )
  }

  async runTier2Action(input: {
    action: BeisenOfferTier2Action
    offerId?: string
    applyId?: string
    applicantId?: string
    offerType?: string
    approvalObjectId?: string
    templateCode?: string
    notifyTypes?: string[] | string
    notifyLanguage?: string
    status?: string
    entryDate?: string
    refuseReasonId?: string
    reason?: string
    targetPhaseId?: string
    targetStatusId?: string
    processId?: string
    beforePhaseId?: string
    beforeStatusId?: string
    fields?: Record<string, unknown>
    execute?: boolean
    confirmedByUser?: boolean
    confirmationHash?: string
    purpose?: string
  }): Promise<Record<string, unknown>> {
    if (!BEISEN_OFFER_TIER2_ACTIONS.has(input.action)) {
      throw new BeisenWebProtocolError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        `不支持的 Tier 2 Offer 动作：${String(input.action)}`
      )
    }

    const execute = input.execute === true
    const confirmedByUser = input.confirmedByUser === true
    const providedHash = typeof input.confirmationHash === 'string' ? input.confirmationHash.trim().toLowerCase() : ''
    const purpose = String(input.purpose ?? '').trim()

    return this.webProtocol.withControlledSerialLock(
      async ({ session, signedCall }) => {
        const tenantId = session.identity.tenantId!
        const operatorUserId = session.identity.operatorUserId!
        const offerId = input.offerId ? assertGuid(input.offerId, 'offerId') : ''
        const applyId = input.applyId ? assertGuid(input.applyId, 'applyId') : ''
        const applicantId = input.applicantId ? assertGuid(input.applicantId, 'applicantId') : ''

        let offerSummary: BeisenOfferSummary | null = null
        if (offerId) {
          const viewName =
            input.action === 'send_offer' || input.action === 'resend_offer'
              ? 'TenantBase.SendOfferFormView'
              : 'TenantBase.EditOfferFromView'
          const fvRes = await signedCall({
            routePath: BEISEN_OFFER_ROUTES.formView,
            method: 'GET',
            app: 'TenantBase',
            query: {
              app: 'TenantBase',
              metaObjName: 'TenantBase.Offer',
              viewName,
              formState: 'edit',
              id: offerId,
              frontendVersion: BEISEN_OFFER_FRONTEND_VERSION
            }
          })
          offerSummary = summarizeBeisenOfferBizRow(
            unpackBeisenFormViewBizData(fvRes.raw),
            operatorUserId
          )
        }

        // Anti-bypass approval guard: NEVER allow send_offer/resend_offer unless approved!
        if (input.action === 'send_offer' || input.action === 'resend_offer') {
          if (!offerId) {
            throw new BeisenWebProtocolError(
              'BEISEN_WEB_PREFLIGHT_FAILED',
              `${input.action} 必须提供 offerId。`
            )
          }
          assertBeisenOfferApprovedForSend(offerSummary)
        }

        const spec = this.buildTier2Spec(input.action, {
          ...input,
          offerId,
          applyId,
          applicantId,
          offerSummary
        })

        const resolvedApplyId = applyId || offerSummary?.applyId || ''
        const expectedHash = computeBeisenOfferConfirmationHash({
          tenantId,
          operatorUserId,
          action: input.action,
          applyId: resolvedApplyId,
          offerId,
          payload: spec.hashPayload
        })

        const confirmationCard = this.formatConfirmationCard({
          action: input.action,
          offerId,
          applyId: resolvedApplyId,
          offerSummary,
          payloadSummary: spec.hashPayload,
          confirmationHash: expectedHash
        })

        if (!execute) {
          return {
            ok: true,
            mode: 'preview',
            action: input.action,
            offerId: offerId || null,
            applyId: resolvedApplyId || null,
            blockedCode: null,
            blockedReason: null,
            confirmationHash: expectedHash,
            confirmationCard,
            requestPreview: {
              method: spec.method,
              route: spec.route,
              app: spec.app
            },
            receipt: null
          }
        }

        if (!confirmedByUser || !providedHash) {
          return {
            ok: false,
            mode: 'hitl_blocked',
            action: input.action,
            offerId: offerId || null,
            applyId: resolvedApplyId || null,
            blockedCode: 'BEISEN_OFFER_TIER2_CONFIRM_REQUIRED',
            blockedReason: `高风险 Offer 动作「${input.action}」受 Tier 2 HITL-2 硬门禁保护，必须先展示确认卡片并经 HR 明确同意后同时传 confirmedByUser=true 与 confirmationHash=${expectedHash}。`,
            confirmationHash: expectedHash,
            confirmationCard,
            requestPreview: {
              method: spec.method,
              route: spec.route,
              app: spec.app
            },
            receipt: null
          }
        }

        if (providedHash !== expectedHash) {
          return {
            ok: false,
            mode: 'hitl_blocked',
            action: input.action,
            offerId: offerId || null,
            applyId: resolvedApplyId || null,
            blockedCode: 'BEISEN_OFFER_CONFIRM_HASH_MISMATCH',
            blockedReason: `confirmationHash 校验不匹配（期望 ${expectedHash}，收到 ${providedHash}），请重新预览并经 HR 二次确认。`,
            confirmationHash: expectedHash,
            confirmationCard,
            requestPreview: {
              method: spec.method,
              route: spec.route,
              app: spec.app
            },
            receipt: null
          }
        }

        if (!purpose) {
          throw new BeisenWebProtocolError(
            'BEISEN_WEB_PREFLIGHT_FAILED',
            `执行 Tier 2 动作「${input.action}」必须提供清晰的 purpose 业务说明。`
          )
        }

        // Acquire O_EXCL 0600 ledger BEFORE firing write
        const dedupeKey = createHash('sha256')
          .update(
            JSON.stringify([
              tenantId,
              input.action,
              offerId.toLowerCase(),
              resolvedApplyId.toLowerCase(),
              expectedHash
            ])
          )
          .digest('hex')
        await fs.mkdir(this.ledgerDir, { recursive: true, mode: 0o700 })
        await fs.chmod(this.ledgerDir, 0o700).catch(() => undefined)
        const ledgerPath = path.join(this.ledgerDir, `${dedupeKey}.json`)
        const initialRecord = {
          operationId: randomUUID(),
          dedupeKey,
          attemptedAt: new Date().toISOString(),
          tenantId,
          operatorUserId,
          action: input.action,
          offerId: offerId || null,
          applyId: resolvedApplyId || null,
          confirmationHash: expectedHash,
          purpose,
          status: 'outcome_unknown',
          maximumAttempts: 1
        }
        try {
          const handle = await fs.open(ledgerPath, 'wx', 0o600)
          try {
            await handle.writeFile(`${JSON.stringify(initialRecord, null, 2)}\n`, 'utf8')
            await handle.sync().catch(() => undefined)
          } finally {
            await handle.close()
          }
          await fs.chmod(ledgerPath, 0o600).catch(() => undefined)
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
            throw new BeisenWebProtocolError(
              'BEISEN_WEB_DUPLICATE_BLOCKED',
              '本地 O_EXCL 防重账本已存在同一次 Offer 写操作记录，禁止重复提交；请先只读回读核对。'
            )
          }
          throw err
        }

        if (input.action === 'urge_approval' && offerId) {
          await signedCall({
            routePath: BEISEN_OFFER_ROUTES.urgePrompt,
            method: 'GET',
            app: 'TenantBase',
            query: { offerId, app: 'TenantBase' },
            allowNon2xx: true
          })
        } else if (input.action === 'enter_official_hire') {
          const preEnc = encodeBeisenOfferBody(
            BEISEN_OFFER_ROUTES.transferPhaseCheck,
            { Candidates: [{ ApplyId: applyId, ApplicantId: applicantId }] },
            { forceJson: true }
          )
          await signedCall({
            routePath: BEISEN_OFFER_ROUTES.transferPhaseCheck,
            method: 'POST',
            app: 'Recruitment',
            wireBody: preEnc.wireBody,
            contentType: preEnc.contentType
          })
        }

        const enc = encodeBeisenOfferBody(spec.route, spec.body, { forceJson: spec.forceJson })
        const execRes = await signedCall({
          routePath: spec.route,
          method: spec.method,
          app: spec.app,
          query: spec.query,
          wireBody: enc.wireBody,
          contentType: enc.contentType
        })

        const bizCode = codeOf(execRes.raw)
        const finalized = {
          ...initialRecord,
          status: 'response_received',
          http: execRes.http,
          businessCode: bizCode,
          updatedAt: new Date().toISOString()
        }
        await writeJsonFileAtomically0600(ledgerPath, finalized)

        const rawObj = (execRes.raw ?? {}) as Record<string, unknown>
        return {
          ok: true,
          mode: 'executed',
          action: input.action,
          offerId: offerId || null,
          applyId: resolvedApplyId || null,
          blockedCode: null,
          blockedReason: null,
          confirmationHash: expectedHash,
          confirmationCard,
          requestPreview: {
            method: spec.method,
            route: spec.route,
            app: spec.app
          },
          receipt: {
            operationId: finalized.operationId,
            http: execRes.http,
            businessCode: bizCode,
            message: redactBeisenOfferText(String(rawObj.message ?? rawObj.Message ?? '操作成功'))
          }
        }
      },
      { broadcastBusy: execute }
    )
  }

  private mergeFormFields(
    formViewJson: unknown,
    overrides: Record<string, unknown>,
    fallbackApplicantId?: string
  ): {
    metaFields: Array<{ metaObjName: string; name: string; value: string; text: string }>
    missingRequiredFields: Array<{ name: string; title: string; type: string; part: string }>
  } {
    const biz = unpackBeisenFormViewBizData(formViewJson)
    const fields = parseBeisenFormViewFields(formViewJson)
    const allowed = new Set(fields.map((f) => f.name))

    const merged: Record<string, { value: string; text: string }> = {}
    for (const [k, v] of Object.entries(biz)) {
      if (allowed.has(k) || k.endsWith(':_id') || k === 'ApplicantId') {
        merged[k] = {
          value: v?.value === undefined || v?.value === null ? '' : String(v.value),
          text: v?.text === undefined || v?.text === null ? '' : String(v.text)
        }
      }
    }

    for (const [k, rawVal] of Object.entries(overrides)) {
      if (rawVal === undefined) continue
      if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal) && 'value' in rawVal) {
        const obj = rawVal as { value?: unknown; text?: unknown }
        const vStr = obj.value === undefined || obj.value === null ? '' : String(obj.value)
        const tStr = obj.text === undefined || obj.text === null ? vStr : String(obj.text)
        merged[k] = { value: vStr, text: tStr }
      } else {
        const str = rawVal === null ? '' : String(rawVal)
        merged[k] = { value: str, text: str }
      }
    }

    assertBeisenSchoolOfferFkValid({
      OfferSource: merged.OfferSource?.value ?? '2',
      SchoolOffer: merged.SchoolOffer?.value ?? ''
    })

    if (fallbackApplicantId && !merged.ApplicantId?.value) {
      merged.ApplicantId = { value: fallbackApplicantId, text: fallbackApplicantId }
    }

    const metaFields = Object.entries(merged)
      .filter(([k]) => k !== '_id')
      .map(([name, val]) => ({
        metaObjName: 'TenantBase.Offer',
        name,
        value: val.value,
        text: val.text
      }))

    const missingRequiredFields = fields
      .filter((f) => f.visible && f.required && f.name !== 'SchoolOffer')
      .filter((f) => {
        const entry = merged[f.name]
        return !entry || entry.value.trim().length === 0
      })
      .map((f) => ({ name: f.name, title: f.title, type: f.type, part: f.part }))

    return { metaFields, missingRequiredFields }
  }

  private buildTier2Spec(
    action: BeisenOfferTier2Action,
    ctx: {
      offerId: string
      applyId: string
      applicantId: string
      offerType?: string
      approvalObjectId?: string
      templateCode?: string
      notifyTypes?: string[] | string
      notifyLanguage?: string
      status?: string
      entryDate?: string
      refuseReasonId?: string
      reason?: string
      targetPhaseId?: string
      targetStatusId?: string
      processId?: string
      beforePhaseId?: string
      beforeStatusId?: string
      fields?: Record<string, unknown>
      offerSummary: BeisenOfferSummary | null
    }
  ): {
    method: 'POST'
    route: string
    app: 'Recruitment' | 'TenantBase'
    query: Record<string, string>
    body: Record<string, unknown>
    forceJson: boolean
    hashPayload: Record<string, unknown>
  } {
    const approvalObjectId = String(
      ctx.approvalObjectId ?? ctx.offerSummary?.approvalObjectId ?? ''
    ).trim()

    const toMetaFields = (obj: Record<string, unknown>) =>
      Object.entries(obj).map(([name, val]) => {
        const vObj = val && typeof val === 'object' && 'value' in val
          ? (val as { value?: unknown; text?: unknown })
          : null
        const vStr = vObj ? String(vObj.value ?? '') : String(val ?? '')
        const tStr = vObj ? String(vObj.text ?? vObj.value ?? '') : vStr
        return { metaObjName: 'TenantBase.Offer', name, value: vStr, text: tStr }
      })

    switch (action) {
      case 'submit_approval': {
        if (!ctx.offerId) {
          throw new BeisenWebProtocolError('BEISEN_WEB_PREFLIGHT_FAILED', 'submit_approval 必须提供 offerId。')
        }
        const cfg = resolveBeisenOfferTypeConfig(
          ctx.offerType ?? ctx.offerSummary?.offerTypeValue ?? 'intern'
        )
        return {
          method: 'POST',
          route: BEISEN_OFFER_ROUTES.offerApproval,
          app: 'TenantBase',
          query: { id: ctx.offerId, app: 'TenantBase', showCard: 'true' },
          body: {
            id: ctx.offerId,
            viewName: cfg.viewName,
            formState: 'edit',
            checkRequired: true,
            metaFields: toMetaFields(ctx.fields ?? {})
          },
          forceJson: true,
          hashPayload: {
            offerId: ctx.offerId,
            offerType: cfg.key,
            viewName: cfg.viewName,
            fieldKeys: Object.keys(ctx.fields ?? {}).sort()
          }
        }
      }
      case 'revoke_approval': {
        if (!approvalObjectId) {
          throw new BeisenWebProtocolError(
            'BEISEN_WEB_PREFLIGHT_FAILED',
            'revoke_approval 必须提供 approvalObjectId。'
          )
        }
        return {
          method: 'POST',
          route: BEISEN_OFFER_ROUTES.revokeApproval,
          app: 'TenantBase',
          query: { _processInstanceId: approvalObjectId, app: 'TenantBase' },
          body: {},
          forceJson: true,
          hashPayload: { offerId: ctx.offerId, approvalObjectId }
        }
      }
      case 'urge_approval': {
        if (!approvalObjectId) {
          throw new BeisenWebProtocolError(
            'BEISEN_WEB_PREFLIGHT_FAILED',
            'urge_approval 必须提供 approvalObjectId。'
          )
        }
        return {
          method: 'POST',
          route: BEISEN_OFFER_ROUTES.urgeApproval,
          app: 'TenantBase',
          query: { _approvalObjectid: approvalObjectId, app: 'TenantBase' },
          body: {},
          forceJson: true,
          hashPayload: { offerId: ctx.offerId, approvalObjectId }
        }
      }
      case 'transfer_approval': {
        if (!approvalObjectId) {
          throw new BeisenWebProtocolError(
            'BEISEN_WEB_PREFLIGHT_FAILED',
            'transfer_approval 必须提供 approvalObjectId。'
          )
        }
        return {
          method: 'POST',
          route: BEISEN_OFFER_ROUTES.transferApproval,
          app: 'TenantBase',
          query: { _approvalObjectid: approvalObjectId, app: 'TenantBase' },
          body: {
            viewName: 'TenantBase.TransferFunctionForm',
            formState: 'edit',
            checkRequired: true,
            metaFields: toMetaFields(ctx.fields ?? {})
          },
          forceJson: false,
          hashPayload: { offerId: ctx.offerId, approvalObjectId, fields: ctx.fields ?? {} }
        }
      }
      case 'send_offer':
      case 'resend_offer': {
        const templateCode = String(ctx.templateCode ?? '').trim()
        if (!templateCode) {
          throw new BeisenWebProtocolError(
            'BEISEN_WEB_PREFLIGHT_FAILED',
            `${action} 必须提供 templateCode。`
          )
        }
        const notifyTypes = Array.isArray(ctx.notifyTypes)
          ? ctx.notifyTypes.map(String)
          : String(ctx.notifyTypes ?? '1')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
        const notifyLanguage = String(ctx.notifyLanguage ?? 'zh_CN').trim() || 'zh_CN'
        const mergedFields: Record<string, unknown> = {
          OfferTemplate: templateCode,
          NotifyType: notifyTypes.join(','),
          NotifyLanguage: notifyLanguage,
          ...(ctx.fields ?? {})
        }
        return {
          method: 'POST',
          route: BEISEN_OFFER_ROUTES.sendOffer,
          app: 'TenantBase',
          query: { id: ctx.offerId, app: 'TenantBase', r_from: 'offermanager', showCard: 'true' },
          body: {
            id: ctx.offerId,
            viewName: 'TenantBase.SendOfferFormView',
            formState: 'edit',
            checkRequired: true,
            metaFields: toMetaFields(mergedFields)
          },
          forceJson: false,
          hashPayload: { offerId: ctx.offerId, templateCode, notifyTypes, notifyLanguage }
        }
      }
      case 'void_offer': {
        if (!ctx.offerId) {
          throw new BeisenWebProtocolError('BEISEN_WEB_PREFLIGHT_FAILED', 'void_offer 必须提供 offerId。')
        }
        const reason = String(ctx.reason ?? '').trim()
        if (!reason) {
          throw new BeisenWebProtocolError('BEISEN_WEB_PREFLIGHT_FAILED', 'void_offer 必须提供作废原因 reason。')
        }
        return {
          method: 'POST',
          route: BEISEN_OFFER_ROUTES.voidOffer,
          app: 'TenantBase',
          query: { offerid: ctx.offerId, app: 'TenantBase' },
          body: {
            id: ctx.offerId,
            viewName: 'TenantBase.OfferInvalidFormView',
            formState: 'edit',
            checkRequired: false,
            metaFields: [
              { metaObjName: 'TenantBase.Offer', name: 'InvalidRemarks', value: reason, text: reason }
            ]
          },
          forceJson: true,
          hashPayload: { offerId: ctx.offerId, reason }
        }
      }
      case 'transfer_offer_status': {
        if (!ctx.offerId) {
          throw new BeisenWebProtocolError(
            'BEISEN_WEB_PREFLIGHT_FAILED',
            'transfer_offer_status 必须提供 offerId。'
          )
        }
        const status = String(ctx.status ?? '').trim()
        if (!['3', '4', '5', '6'].includes(status)) {
          throw new BeisenWebProtocolError(
            'BEISEN_WEB_PREFLIGHT_FAILED',
            'transfer_offer_status 的 status 必须为 3(已接受)/4(已拒绝)/5(已入职)/6(失效)。'
          )
        }
        const mergedFields: Record<string, unknown> = {
          OfferStatus: status,
          ...(ctx.entryDate ? { EntryDate: ctx.entryDate } : {}),
          ...(ctx.refuseReasonId ? { ReasonOfRefuseID: ctx.refuseReasonId } : {}),
          ...(ctx.reason ? { Remarks: ctx.reason } : {}),
          ...(ctx.fields ?? {})
        }
        return {
          method: 'POST',
          route: BEISEN_OFFER_ROUTES.transferOfferStatus,
          app: 'TenantBase',
          query: { id: ctx.offerId, r_from: 'offermanager', app: 'TenantBase' },
          body: {
            id: ctx.offerId,
            viewName: 'TenantBase.StatusTransferFormView',
            formState: 'edit',
            checkRequired: false,
            metaFields: toMetaFields(mergedFields)
          },
          forceJson: false,
          hashPayload: {
            offerId: ctx.offerId,
            status,
            entryDate: ctx.entryDate ?? null,
            refuseReasonId: ctx.refuseReasonId ?? null
          }
        }
      }
      case 'enter_official_hire': {
        const cleanApplyId = assertGuid(ctx.applyId, 'applyId')
        const cleanApplicantId = assertGuid(ctx.applicantId, 'applicantId')
        const targetPhaseId = assertGuid(ctx.targetPhaseId, 'targetPhaseId')
        const body: Record<string, unknown> = {
          Applicants: [{ ApplyId: cleanApplyId, ApplicantId: cleanApplicantId }],
          TargetPhaseId: targetPhaseId,
          Type: 0
        }
        if (ctx.processId) body.ProcessId = ctx.processId
        if (ctx.beforePhaseId) body.BeforePhaseId = ctx.beforePhaseId
        if (ctx.beforeStatusId) body.BeforeStatusId = ctx.beforeStatusId
        if (ctx.targetStatusId) body.TargetStatusId = ctx.targetStatusId
        if (ctx.reason) body.ReasonId = ctx.reason
        return {
          method: 'POST',
          route: BEISEN_OFFER_ROUTES.transferBatchApply,
          app: 'Recruitment',
          query: {},
          body,
          forceJson: true,
          hashPayload: {
            applyId: cleanApplyId,
            applicantId: cleanApplicantId,
            targetPhaseId,
            targetStatusId: ctx.targetStatusId ?? null
          }
        }
      }
    }
  }

  private formatConfirmationCard(input: {
    action: BeisenOfferTier2Action
    offerId: string
    applyId: string
    offerSummary: BeisenOfferSummary | null
    payloadSummary: Record<string, unknown>
    confirmationHash: string
  }): string {
    const labels: Record<BeisenOfferTier2Action, string> = {
      submit_approval: '提交北森 Offer 审批',
      revoke_approval: '撤回北森 Offer 审批',
      urge_approval: '催办北森 Offer 审批',
      transfer_approval: '转交北森 Offer 审批',
      send_offer: '正式发放北森 Offer（将外发邮件/短信）',
      resend_offer: '重新发送北森 Offer（将外发邮件/短信）',
      void_offer: '作废 / 失效北森 Offer',
      transfer_offer_status: '转移北森 Offer 状态（录用沟通）',
      enter_official_hire: '推进候选人进入「正式录用」阶段'
    }
    const lines = [
      `【待确认 · ${labels[input.action]}（Tier 2 HITL-2）】`,
      `- 动作标识：${input.action}`,
      ...(input.offerId ? [`- Offer ID：${input.offerId}`] : []),
      ...(input.applyId ? [`- 申请 ID：${input.applyId}`] : []),
      ...(input.offerSummary?.applicantPosition
        ? [`- 应聘职位：${input.offerSummary.applicantPosition}`]
        : []),
      ...(input.offerSummary?.departmentName
        ? [`- 录用部门：${input.offerSummary.departmentName}`]
        : []),
      ...(input.offerSummary?.offerTypeText
        ? [`- Offer 类型：${input.offerSummary.offerTypeText}`]
        : []),
      ...(input.offerSummary?.entryDate ? [`- 预计报到日期：${input.offerSummary.entryDate}`] : []),
      ...(input.offerSummary?.offerStatusText
        ? [`- 当前 Offer 状态：${input.offerSummary.offerStatusText}`]
        : []),
      ...(input.offerSummary?.approvalStatusText
        ? [`- 当前审批状态：${input.offerSummary.approvalStatusText}`]
        : []),
      `- 变更载荷摘要：${JSON.stringify(redactBeisenOfferObject(input.payloadSummary))}`,
      `- 确认校验哈希（confirmationHash）：${input.confirmationHash}`,
      '请 HR 核对无误后明确回复「确认执行」，再携带 confirmedByUser=true 与上述 confirmationHash 提交。'
    ]
    return lines.join('\n')
  }
}
