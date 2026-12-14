import { BeisenSignedHttpClient, codeOf, dataOf } from './client.mjs'
import {
  TIER2_OFFER_ACTIONS,
  acquireOfferLedger,
  assertOfferApprovedForSend,
  assertOfferDraftDeletable,
  assertSchoolOfferFkValid,
  computeOfferConfirmationHash,
  computeOfferOperationDedupeKey,
  finalizeOfferLedger,
  isOfferApprovalPassed,
  validateTier2Confirmation
} from './confirm-gate.mjs'
import { BeisenOfferError } from './quark.mjs'
import { redactObject, redactText } from './redact.mjs'
import { defaultOfferLedgerDir } from './session.mjs'

export const OFFER_FRONTEND_VERSION = '2025061300'

export const OFFER_TYPE_CONFIGS = Object.freeze({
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

export const OFFER_ROUTES = Object.freeze({
  // Session / Discovery / Apply
  createOfferPageInfo: '/mrest/Recruitment/OfferV6/100000/Offer/CreateOfferPageInfo',
  applyTableList: '/api/v2/UI/TableList',
  applyDetailHeader: '/mrest/Recruitment/RecruitmentV6/100000/ApplyDetail/GetApplyDetailHeaderById',
  applyExtraDetail: '/mrest/Recruitment/RecruitmentV6/100000/ApplyDetail/GetApplyExtraDetail',
  // Offer List / Detail / Metadata
  offerTableList: '/mrest/Recruitment/OfferV6/100000/CoreHrOffer/OfferTableList',
  formView: '/api/v2/UI/FormView',
  datasource: '/api/v2/data/datasource',
  autocomplete: '/api/v1/autocomplete/DataSourceSearch',
  createOfferBasicInfo: '/mrest/Recruitment/OfferV6/100000/CoreHrOffer/CreateOfferFormBasicInfo',
  printTemplates: '/TenantBaseMRest/100000/Offer/GetOfferPrintTemplate',
  offerCommunications: '/mrest/Recruitment/RecruitmentV6/100000/CommunicationRecord/GetApplicantOfferCommunicationRecord',
  approvalOperationRecords: '/mrest/Recruitment/OfferV6/100000/Offer/GetApprovalOperationRecords',
  // Draft Lifecycle (Tier 1)
  createOfferCheck: '/mrest/Recruitment/RecruitmentV6/100000/CheckApplicant/CreateOfferCheck',
  createDeletedOffer: '/mrest/Recruitment/OfferV6/100000/CoreHrOffer/CreateDeletedOffer',
  offerAdd: '/TenantBaseMRest/100000/Offer/add',
  offerUpdate: '/TenantBaseMRest/100000/Offer/Update',
  offerDelete: '/mrest/TenantBase/OnBoarding/100000/Offer/delete',
  // Preview & Approver Prediction (Tier 1 Read-Only)
  translateOfferTemplate: '/mrest/TenantBase/OnBoarding/100000/OfferFrontExt/SendOfferTranslateFormData',
  offerTemplateContent: '/tenantbasemrest/100000/FrontExt/getoffertemplatecontent',
  autoGeneratePdf: '/TenantBaseMRest/100000/Offer/AutoGeneratePdf',
  predictApprovers: '/mrest/TenantBase/TenantBaseNonBusiness/100000/ProcessPrediction/StartProcessBeforePrediction',
  // Approval Lifecycle (Tier 2 HITL-2)
  offerApproval: '/tenantbasemrest/100000/EmpApproval/OfferApproval',
  addOfferApproval: '/tenantbasemrest/100000/EmpApproval/AddOfferApproval',
  revokeApproval: '/tenantbasemrest/100000/EmpApproval/revoke',
  urgePrompt: '/TenantBaseMRest/100000/FrontExt/getUrgePrompt',
  urgeApproval: '/tenantbasemrest/100000/EmpApproval/Urging',
  transferApproval: '/TenantBaseMRest/100000/EmpApproval/transferprocess',
  // Delivery & Post-Send (Tier 2 HITL-2)
  sendOffer: '/TenantBaseMRest/100000/Offer/sendoffer',
  voidOffer: '/mrest/TenantBase/OnBoarding/100000/Offer/cancle', // Beisen literal spelling!
  establishmentCheck: '/tenantbasemrest/100000/FrontExt/commonfrontinteraction',
  transferOfferStatus: '/TenantBaseMRest/100000/Offer/transferstatus',
  // Right-panel Stage Actions (Tier 2 HITL-2)
  transferPhaseCheck: '/mrest/Recruitment/RecruitmentV6/100000/CheckApplicant/TransferPhaseCheck',
  transferBatchApply: '/mrest/Recruitment/RecruitmentV6/100000/TransferPhase/TransferBatchApply'
})

export const OFFER_ENUM_DATASOURCES = Object.freeze([
  { fieldName: 'OfferType', dsName: 'TenantBase.OfferTypeEnum', viewName: 'TenantBase.OfferFromViewMatchByOfferType', refreshParams: '' },
  { fieldName: 'EmployType', dsName: 'TenantBase.EmployType', viewName: 'TenantBase.AddTraineeOfferFromView', refreshParams: '' },
  { fieldName: 'OfferStatus', dsName: 'TenantBase.OfferStatus', viewName: 'TenantBase.StatusTransferFormView', refreshParams: '' },
  { fieldName: 'OfferTemplate', dsName: 'TenantBase.OfferTemplateTriggerDataSource', viewName: 'TenantBase.SendOfferFormView', refreshParams: '' },
  { fieldName: 'NotifyType', dsName: 'TenantBase.NotifyType', viewName: 'TenantBase.SendOfferFormView', refreshParams: '' },
  { fieldName: 'NotifyLanguage', dsName: 'TenantBase.SupportLanguagesTriggerDataSource', viewName: 'TenantBase.SendOfferFormView', refreshParams: '' },
  {
    fieldName: 'ReasonOfRefuseID',
    dsName: 'TenantBase.ReasonsOfRefuseOfferTriggerDataSource',
    viewName: 'TenantBase.StatusTransferFormView',
    refreshParams: 'HR'
  },
  { fieldName: 'ContractType', dsName: 'TenantBase.ContractTypeTriggerDataSource', viewName: 'TenantBase.AddTraineeOfferFromView', refreshParams: '' },
  { fieldName: 'ContractDueTimeType', dsName: 'TenantBase.ContractDueTimeType', viewName: 'TenantBase.AddTraineeOfferFromView', refreshParams: '' },
  { fieldName: 'OIdJobSequence', dsName: 'TenantBase.JobSequenceTriggerDataSource', viewName: 'TenantBase.AddTraineeOfferFromView', refreshParams: '' },
  { fieldName: 'extbaodaodizhi_616719_1724608404', dsName: '20260519180300784', viewName: 'TenantBase.AddTraineeOfferFromView', refreshParams: '' }
])

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const OFFER_CHECKLIST_BUCKET_KEYS = Object.freeze([
  'auto_prefilled_verify',
  'compensation_must_confirm',
  'approvers_reporting_must_confirm',
  'onboarding_terms_must_confirm',
  'hr_evaluation_ai_draftable',
  'it_resources_default_confirm'
])

export const OFFER_NEVER_FABRICATE_GROUPS = Object.freeze([
  'compensation_must_confirm',
  'approvers_reporting_must_confirm',
  'onboarding_terms_must_confirm'
])

const CHECKLIST_BUCKET_META = Object.freeze({
  auto_prefilled_verify: '系统自动带出·缺项再补',
  compensation_must_confirm: '核心薪酬·严禁 AI 编造',
  approvers_reporting_must_confirm: '汇报与审批链人员·严禁 AI 瞎填',
  onboarding_terms_must_confirm: '录用与入职安排·需 HR 拍板',
  hr_evaluation_ai_draftable: '人资综合评价·AI 基于简历与面评草拟供 HR 确认微调',
  it_resources_default_confirm: 'IT 办公资源·默认常规是/是/是供确认'
})

const AUTO_PREFILLED_FIELD_NAMES = new Set([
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

const COMPENSATION_FIELD_NAMES = new Set([
  'SalaryAmount2BeforeFullTime',
  'SalaryAmount2AfterFullTime',
  'SalaryAmount2',
  'SalaryAmount4',
  'extshifouyounianzhongjiang_616719_733382948'
])

const APPROVER_REPORTING_FIELD_NAMES = new Set([
  'POIdEmpAdmin',
  'extbumenfuzeren_616719_1864949347',
  'extyijibumenfuzeren1_616719_1136864328',
  'extfenguanlingdao_616719_1534770376',
  'extyongrenbumenmianshipingjiaguan_616719_845758259'
])

const ONBOARDING_TERMS_FIELD_NAMES = new Set([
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

const HR_EVALUATION_FIELD_NAMES = new Set([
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

const IT_RESOURCE_FIELD_NAMES = new Set([
  'extsfxygw_616719_848941629',
  'extsfxydn_616719_934304774',
  'extsfxyxsq_616719_341030094'
])

export function classifyOfferFieldBucket(field) {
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
  if (/薪酬信息/.test(part) || (/薪|工资|年终奖|绩效|津贴|补贴/.test(title) && !/现有薪酬|期望薪酬/.test(title))) {
    return 'compensation_must_confirm'
  }
  if (/人力资源评价|人资评价/.test(part)) return 'hr_evaluation_ai_draftable'
  return 'onboarding_terms_must_confirm'
}

export function buildOfferConfirmationChecklist({ offerType = 'intern', fields = [] } = {}) {
  const cfg = resolveOfferTypeConfig(offerType)
  const groups = {
    auto_prefilled_verify: [],
    compensation_must_confirm: [],
    approvers_reporting_must_confirm: [],
    onboarding_terms_must_confirm: [],
    hr_evaluation_ai_draftable: [],
    it_resources_default_confirm: []
  }
  const seen = new Set()
  for (const field of Array.isArray(fields) ? fields : []) {
    const name = String(field?.name ?? '').trim()
    if (!name || seen.has(name)) continue
    seen.add(name)
    const bucket = classifyOfferFieldBucket(field)
    groups[bucket].push({
      name,
      title: String(field?.title ?? name).trim() || name,
      type: String(field?.type ?? 'unknown').trim() || 'unknown',
      part: String(field?.part ?? '').trim()
    })
  }
  const counts = {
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
  for (const key of OFFER_CHECKLIST_BUCKET_KEYS) {
    const list = groups[key]
    if (list.length === 0) continue
    const titles = list.map((item) => item.title).join('、')
    summaryLines.push(`- ${CHECKLIST_BUCKET_META[key]}（${list.length}项）：${titles}`)
  }
  return {
    offerType: cfg.key,
    totalFields,
    neverFabricateGroups: [...OFFER_NEVER_FABRICATE_GROUPS],
    counts,
    groups,
    summaryLines
  }
}

export function resolveOfferTypeConfig(offerType) {
  const key = String(offerType ?? '').trim().toLowerCase()
  const aliases = {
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
    throw new BeisenOfferError(
      'BEISEN_WEB_PREFLIGHT_FAILED',
      `不支持的 Offer 类型「${String(offerType ?? '')}」，仅支持 social(社招)/campus(校招)/intern(实习)/parttime(兼职入职)。`
    )
  }
  return OFFER_TYPE_CONFIGS[canonical]
}

export function unpackFormViewBizData(formViewJson) {
  const raw = formViewJson?.biz_data
  if (Array.isArray(raw)) {
    return raw[0] && typeof raw[0] === 'object' ? raw[0] : {}
  }
  if (raw && typeof raw === 'object') {
    return raw
  }
  return {}
}

export function parseFormViewFields(formViewJson) {
  const biz = unpackFormViewBizData(formViewJson)
  const fields = []
  let currentPart = ''

  function walk(node) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      node.forEach(walk)
      return
    }
    if (node.cmp_type === 'FormPart' && node.cmp_data?.title) {
      currentPart = String(node.cmp_data.title)
    }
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
    if (node.cmp_name && node.cmp_type && !skipTypes.has(node.cmp_type)) {
      const cd = node.cmp_data || {}
      const fieldName = String(cd.field_name || node.cmp_name.replace(/^TenantBaseOffer_/, ''))
      const required = Boolean(
        cd.isrequired ||
          cd.isRequired ||
          cd.required ||
          cd.validate?.required ||
          (Array.isArray(cd.rules) && cd.rules.some((r) => r?.required))
      )
      const visible = cd.visible !== false && cd.isVisible !== false && cd.hidden !== true
      const editable = cd.editable !== false && cd.disabled !== true && cd.readOnly !== true
      const bVal = biz[fieldName]
      fields.push({
        part: currentPart,
        name: fieldName,
        cmpName: node.cmp_name,
        title: String(cd.title || cd.label || cd.displayName || fieldName),
        type: String(node.cmp_type),
        required,
        visible,
        editable,
        dsName: cd.datasourcename || cd.dataSourceName || cd.dsName || null,
        hasPrefilledValue:
          bVal !== undefined && bVal !== null && String(bVal?.value ?? '').trim().length > 0
      })
    }
    if (node.sub_cmps) walk(node.sub_cmps)
  }

  walk(formViewJson?.sub_cmps || [])
  return fields
}

export function buildMetaFieldsFromBizAndOverrides(formViewJson, overrides = {}, options = {}) {
  const biz = unpackFormViewBizData(formViewJson)
  const fields = parseFormViewFields(formViewJson)
  const allowedFieldNames = new Set(fields.map((f) => f.name))

  const merged = {}
  for (const [k, v] of Object.entries(biz)) {
    if (allowedFieldNames.has(k) || k.endsWith(':_id') || k === 'ApplicantId') {
      merged[k] = {
        value: v?.value ?? '',
        text: v?.text ?? ''
      }
    }
  }

  for (const [k, rawVal] of Object.entries(overrides || {})) {
    if (rawVal === undefined) continue
    if (rawVal && typeof rawVal === 'object' && !Array.isArray(rawVal) && 'value' in rawVal) {
      merged[k] = {
        value: rawVal.value === null ? '' : String(rawVal.value),
        text: rawVal.text === undefined || rawVal.text === null ? String(rawVal.value ?? '') : String(rawVal.text)
      }
    } else {
      const str = rawVal === null ? '' : String(rawVal)
      merged[k] = { value: str, text: str }
    }
  }

  // Enforce SchoolOffer FK safety rule before sending anything
  assertSchoolOfferFkValid({
    OfferSource: merged.OfferSource?.value ?? '2',
    SchoolOffer: merged.SchoolOffer?.value ?? ''
  })

  // Ensure integer ApplicantId from prefilled biz_data is preserved unless explicitly overridden
  if (options.fallbackApplicantId && !merged.ApplicantId?.value) {
    merged.ApplicantId = {
      value: String(options.fallbackApplicantId),
      text: String(options.fallbackApplicantId)
    }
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
      return !entry || String(entry.value ?? '').trim().length === 0
    })
    .map((f) => ({ name: f.name, title: f.title, type: f.type, part: f.part }))

  return { metaFields, merged, missingRequiredFields }
}

export function summarizeOfferBizRow(row, operatorUserId = null) {
  if (!row || typeof row !== 'object') return null
  const createdByVal = String(row.CreatedBy?.value ?? row.StdCreatedBy?.value ?? '').trim()
  const approvalVal = String(
    row.ApprovalStatus?.value ?? row.WorkFlowStatus?.value ?? row.ApproveStatus?.value ?? ''
  ).trim()
  const approvalText = String(
    row.ApprovalStatus?.text ?? row.WorkFlowStatus?.text ?? row.ApproveStatus?.text ?? ''
  ).trim()
  const offerStatusVal = String(row.OfferStatus?.value ?? '').trim()
  const offerStatusText = String(row.OfferStatus?.text ?? '').trim()
  const offerTypeVal = String(row.OfferType?.value ?? '').trim()
  const offerTypeText = String(row.OfferType?.text ?? '').trim()

  return {
    offerId: String(row._id?.value ?? '').trim() || null,
    applyId: String(row.ApplyIdV6?.value ?? '').trim() || null,
    applicantIdGuid: String(row.ApplicantIdV6?.value ?? '').trim() || null,
    applicantIntId: String(row.ApplicantId?.value ?? '').trim() || null,
    applicantPosition: String(row.ApplicantPosition?.text ?? row.ApplicantPosition?.value ?? '').trim() || null,
    departmentId: String(row.OIdDepartment?.value ?? '').trim() || null,
    departmentName: String(row.OIdDepartment?.text ?? '').trim() || null,
    entryDate: String(row.EntryDate?.text ?? row.EntryDate?.value ?? '').trim() || null,
    offerTypeValue: offerTypeVal || null,
    offerTypeText: offerTypeText || null,
    offerStatusValue: offerStatusVal || null,
    offerStatusText: offerStatusText || null,
    approvalStatusValue: approvalVal || null,
    approvalStatusText: approvalText || null,
    approvalPassed: isOfferApprovalPassed({
      approvalStatusValue: approvalVal,
      approvalStatusText: approvalText
    }),
    approvalObjectId: String(row.ApprovalObjectID?.value ?? '').trim() || null,
    workflowProcessId: String(row.WorkFlowProcessId?.value ?? '').trim() || null,
    createdBy: createdByVal || null,
    createdByMatchesCurrentHR:
      operatorUserId != null && createdByVal.length > 0
        ? createdByVal === String(operatorUserId)
        : null,
    createdTime: String(row.CreatedTime?.text ?? row.CreatedTime?.value ?? '').trim() || null,
    modifiedTime: String(row.ModifiedTime?.text ?? row.ModifiedTime?.value ?? '').trim() || null
  }
}

export function buildTier2ConfirmationCard({
  action,
  offerSummary,
  applyId,
  offerId,
  payloadSummary,
  confirmationHash
}) {
  const labels = {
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
    `【待确认 · ${labels[action] ?? action}（Tier 2 HITL-2）】`,
    `- 动作标识：${action}`,
    ...(offerId ? [`- Offer ID：${offerId}`] : []),
    ...(applyId ? [`- 申请 ID：${applyId}`] : []),
    ...(offerSummary?.applicantPosition ? [`- 应聘职位：${offerSummary.applicantPosition}`] : []),
    ...(offerSummary?.departmentName ? [`- 录用部门：${offerSummary.departmentName}`] : []),
    ...(offerSummary?.offerTypeText ? [`- Offer 类型：${offerSummary.offerTypeText}`] : []),
    ...(offerSummary?.entryDate ? [`- 预计报到日期：${offerSummary.entryDate}`] : []),
    ...(offerSummary?.offerStatusText ? [`- 当前 Offer 状态：${offerSummary.offerStatusText}`] : []),
    ...(offerSummary?.approvalStatusText ? [`- 当前审批状态：${offerSummary.approvalStatusText}`] : []),
    `- 变更载荷摘要：${JSON.stringify(redactObject(payloadSummary))}`,
    `- 确认校验哈希（confirmationHash）：${confirmationHash}`,
    '请 HR 核对无误后明确回复「确认执行」，再携带 confirmedByUser=true 与上述 confirmationHash 提交。'
  ]
  return lines.join('\n')
}

function assertGuid(val, label) {
  const clean = String(val ?? '').trim()
  if (!GUID_RE.test(clean)) {
    throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', `${label} 必须为合法 GUID。`)
  }
  return clean
}

export class BeisenOfferProtocolClient {
  constructor(options = {}) {
    this.http = options.httpClient ?? new BeisenSignedHttpClient(options)
    this.ledgerDir = options.ledgerDir ?? defaultOfferLedgerDir()
  }

  async getStatus() {
    const session = await this.http.loadSession()
    await this.http.ensureQuarkPolicy(session, { app: 'Recruitment', force: true })
    const pageInfoRes = await this.http.signedRequest(OFFER_ROUTES.createOfferPageInfo, {
      method: 'GET',
      app: 'Recruitment'
    })
    const pageInfo = dataOf(pageInfoRes.raw) || {}
    return {
      ok: true,
      online: true,
      tenantId: Number(session.identity.tenantId),
      operatorUserId: Number(session.identity.operatorUserId),
      offerMode: String(pageInfo.AppName || 'TenantBase'),
      isCoreHrTenantBase: String(pageInfo.AppName || '') === 'TenantBase',
      capabilities: {
        requireApproval: Boolean(pageInfo.RequireApproval),
        canCreateOffer: Boolean(pageInfo.CanCreateOffer),
        canStartApproval: Boolean(pageInfo.CanStartApproval),
        canSendOffer: Boolean(pageInfo.CanSendOffer),
        canEditWhenApproved: Boolean(pageInfo.CanEditWhenApproved),
        canSendWhenCreate: Boolean(pageInfo.CanSendWhenCreate),
        canApproveWhenCreate: Boolean(pageInfo.CanApproveWhenCreate),
        isOpenRecruitOnBoarding: Boolean(pageInfo.IsOpenRecruitOnBoarding)
      }
    }
  }

  async locateCandidate({ candidateCode }) {
    const code = String(candidateCode ?? '').trim()
    if (!code) {
      throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', 'candidateCode 不能为空（如 C00264426）。')
    }
    const res = await this.http.signedRequest(OFFER_ROUTES.applyTableList, {
      method: 'POST',
      app: 'Recruitment',
      query: {
        app: 'Recruitment',
        metaObjName: 'Recruitment.Apply',
        viewName: 'Recruitment.SingleObjectListView.ApplyList'
      },
      body: {
        table_data: {
          viewName: 'Recruitment.SingleObjectListView.ApplyList',
          metaObjName: 'Recruitment.Apply',
          paging: { page: 0, capacity: 15 },
          sort: []
        },
        search_data: {
          metaObjName: 'Recruitment.Apply',
          searchView: 'Recruitment.ApplySearch',
          items: [
            {
              name: 'Recruitment.PersonProfile.RecruitV6SearchSpecialFiledCandidateId',
              text: code,
              value: code,
              num: '1'
            }
          ]
        }
      },
      forceJson: true
    })
    const total = Number(res.raw?.cmp_data?.paging?.total ?? 0)
    const items = (res.raw?.biz_data || []).map((row) => ({
      candidateCode: code,
      applyId: String(row._id?.value ?? '').trim() || null,
      applicantId: String(row.ApplicantId?.value ?? '').trim() || null,
      processId: String(row.ProcessId?.value ?? '').trim() || null,
      phaseId: String(row.PhaseId?.value ?? row.ProcessPhaseId?.value ?? '').trim() || null,
      statusId: String(row.ProcessStatusId?.value ?? '').trim() || null,
      jobId: String(row.JobId?.value ?? '').trim() || null
    }))
    return { ok: true, candidateCode: code, total, items }
  }

  async getApplyDetail({ applyId, applicantId }) {
    const cleanApplyId = assertGuid(applyId, 'applyId')
    const cleanApplicantId = assertGuid(applicantId, 'applicantId')
    const [hdrRes, extraRes] = await Promise.all([
      this.http.signedRequest(OFFER_ROUTES.applyDetailHeader, {
        method: 'GET',
        app: 'Recruitment',
        query: { applyId: cleanApplyId, applicantId: cleanApplicantId }
      }),
      this.http.signedRequest(OFFER_ROUTES.applyExtraDetail, {
        method: 'GET',
        app: 'Recruitment',
        query: { applyId: cleanApplyId, applicantId: cleanApplicantId }
      })
    ])
    const d = dataOf(hdrRes.raw) || {}
    return {
      ok: true,
      applyId: cleanApplyId,
      applicantId: cleanApplicantId,
      jobCode: d.JobCode ?? null,
      jobName: d.JobName ?? null,
      processId: d.ProcessId ?? null,
      currentPhaseId: d.CurrentProcessPhaseId ?? null,
      currentPhaseName: d.CurrentProcessPhaseName ?? null,
      currentStatusId: d.CurrentProcessStatusId ?? null,
      currentStatusName: d.CurrentProcessStatusName ?? null,
      currentStatusCode: d.CurrentProcessStatusCode ?? null,
      phases: (d.ApplyProcessPhaseDTOList || []).map((p) => ({
        phaseId: p.ProcessPhaseId || p.PhaseId || p.Id || null,
        phaseName: p.ProcessPhaseName || p.PhaseName || p.Name || null
      })),
      lockInfo: Array.isArray(dataOf(extraRes.raw))
        ? dataOf(extraRes.raw).map((x) => ({
            lockStatus: x.LockStatus ?? null,
            lockedJobName: x.LockedJobName ?? null,
            applyLockedJobTime: x.ApplyLockedJobTime ?? null
          }))
        : []
    }
  }

  async getMeta({
    offerType = 'intern',
    applyId,
    applicantId,
    withEnums = true,
    withTemplates = true,
    withPrintTemplates = true
  } = {}) {
    const cfg = resolveOfferTypeConfig(offerType)
    const fvRes = await this.http.signedRequest(OFFER_ROUTES.formView, {
      method: 'GET',
      app: 'TenantBase',
      query: {
        app: 'TenantBase',
        metaObjName: 'TenantBase.Offer',
        viewName: cfg.viewName,
        formState: 'create',
        frontendVersion: OFFER_FRONTEND_VERSION
      }
    })
    const fields = parseFormViewFields(fvRes.raw)
    const visibleFields = fields.filter((f) => f.visible)
    const requiredFields = visibleFields.filter((f) => f.required)

    let enums = null
    if (withEnums) {
      const dsRes = await this.http.signedRequest(OFFER_ROUTES.datasource, {
        method: 'POST',
        app: 'TenantBase',
        query: {
          metaObjName: 'TenantBase.Offer',
          app: 'TenantBase',
          scence: 'form',
          sourceMetaObjName: 'TenantBase.Offer'
        },
        body: OFFER_ENUM_DATASOURCES.map((item) => ({
          fieldName: item.fieldName,
          filter: `metaObjName=TenantBase.Offer&formState=create&viewName=${item.viewName}&app=TenantBase&q=`,
          dsName: item.dsName,
          refreshParams: item.refreshParams ?? ''
        })),
        forceJson: true
      })
      enums = {}
      if (Array.isArray(dsRes.raw)) {
        for (const item of dsRes.raw) {
          enums[item.fieldName] = (item.dataSourceResults || []).map((o) => ({
            value: String(o.value ?? o.Value ?? ''),
            text: String(o.text ?? o.Text ?? '')
          }))
        }
      }
    }

    let templates = null
    if (withTemplates) {
      const tplRes = await this.http.signedRequest(OFFER_ROUTES.applyTableList, {
        method: 'POST',
        app: 'TenantBase',
        query: {
          app: 'TenantBase',
          metaObjName: 'TenantBase.SYSMessageTemplate',
          viewName: 'TenantBase.SingleObjectListView.EnableOfferTemplateListView'
        },
        body: {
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
        },
        forceJson: true
      })
      templates = (tplRes.raw?.biz_data || []).map((row) => ({
        id: String(row._id?.value ?? ''),
        code: String(row.Code?.value ?? row.TemplateCode?.value ?? ''),
        name: String(row.Name?.value ?? row.Title?.value ?? row.TemplateName?.value ?? '')
      }))
    }

    let printTemplates = null
    if (withPrintTemplates) {
      const ptRes = await this.http.signedRequest(OFFER_ROUTES.printTemplates, {
        method: 'POST',
        app: 'TenantBase',
        body: { metaFields: [] },
        forceJson: true
      })
      printTemplates = (ptRes.raw?.BusinessResult || []).map((o) => ({
        value: String(o.value ?? ''),
        text: String(o.text ?? '')
      }))
    }

    const confirmationChecklist = buildOfferConfirmationChecklist({
      offerType: cfg.key,
      fields: requiredFields
    })

    return {
      ok: true,
      offerType: cfg.key,
      offerTypeConfig: cfg,
      totalFields: fields.length,
      visibleFieldCount: visibleFields.length,
      requiredFieldCount: requiredFields.length,
      requiredFields,
      confirmationChecklist,
      fields: visibleFields,
      enums,
      templates,
      printTemplates
    }
  }

  async listOffers({
    applyId,
    applicantId,
    includeCommunications = false,
    includeApprovalRecords = false
  }) {
    const cleanApplyId = assertGuid(applyId, 'applyId')
    const cleanApplicantId = assertGuid(applicantId, 'applicantId')
    const session = await this.http.loadSession()
    const operatorUserId = Number(session.identity.operatorUserId)

    const res = await this.http.signedRequest(OFFER_ROUTES.offerTableList, {
      method: 'GET',
      app: 'Recruitment',
      query: { applyId: cleanApplyId, applicantId: cleanApplicantId }
    })
    const d = dataOf(res.raw) || {}
    const total = Number(d.cmp_data?.paging?.total ?? (d.biz_data?.length || 0))
    const offers = (d.biz_data || []).map((row) => summarizeOfferBizRow(row, operatorUserId))

    let communications = null
    if (includeCommunications) {
      const commRes = await this.http.signedRequest(OFFER_ROUTES.offerCommunications, {
        method: 'GET',
        app: 'Recruitment',
        query: { applyId: cleanApplyId, applicantId: cleanApplicantId }
      })
      communications = redactObject(dataOf(commRes.raw) || [])
    }

    let approvalRecords = null
    if (includeApprovalRecords && offers[0]?.offerId) {
      const appRes = await this.http.signedRequest(OFFER_ROUTES.approvalOperationRecords, {
        method: 'GET',
        app: 'Recruitment',
        query: { offerId: offers[0].offerId, applyId: cleanApplyId },
        allowNon2xx: true
      })
      approvalRecords = appRes.ok ? redactObject(dataOf(appRes.raw) || []) : []
    }

    return {
      ok: true,
      applyId: cleanApplyId,
      applicantId: cleanApplicantId,
      total,
      offers,
      communications,
      approvalRecords
    }
  }

  async getOffer({ offerId, view = 'edit', offerType } = {}) {
    const cleanOfferId = assertGuid(offerId, 'offerId')
    const session = await this.http.loadSession()
    const operatorUserId = Number(session.identity.operatorUserId)

    const viewMap = {
      edit: offerType ? resolveOfferTypeConfig(offerType).viewName : 'TenantBase.EditOfferFromView',
      send: 'TenantBase.SendOfferFormView',
      approval: 'TenantBase.OfferApprovalFormView',
      status: 'TenantBase.StatusTransferFormView'
    }
    const viewName = viewMap[view] || viewMap.edit
    const res = await this.http.signedRequest(OFFER_ROUTES.formView, {
      method: 'GET',
      app: 'TenantBase',
      query: {
        app: 'TenantBase',
        metaObjName: 'TenantBase.Offer',
        viewName,
        formState: 'edit',
        id: cleanOfferId,
        frontendVersion: OFFER_FRONTEND_VERSION
      }
    })
    const biz = unpackFormViewBizData(res.raw)
    const summary = summarizeOfferBizRow(biz, operatorUserId)
    const redactedFields = {}
    for (const [k, v] of Object.entries(biz)) {
      if (v && typeof v === 'object' && ('value' in v || 'text' in v)) {
        redactedFields[k] = redactObject({ value: v.value, text: v.text })
      }
    }
    return {
      ok: true,
      offerId: cleanOfferId,
      viewName,
      summary,
      fields: redactedFields
    }
  }

  async createDraft({
    offerType,
    applyId,
    applicantId,
    fields = {},
    execute = false,
    purpose = ''
  }) {
    const cfg = resolveOfferTypeConfig(offerType)
    const cleanApplyId = assertGuid(applyId, 'applyId')
    const cleanApplicantId = assertGuid(applicantId, 'applicantId')
    const session = await this.http.loadSession()
    const operatorUserId = Number(session.identity.operatorUserId)

    // Pre-validate SchoolOffer FK before any remote call
    assertSchoolOfferFkValid(fields)

    // Step 1: Read-only CreateOfferCheck
    const checkRes = await this.http.signedRequest(OFFER_ROUTES.createOfferCheck, {
      method: 'POST',
      app: 'Recruitment',
      body: {
        Candidates: [{ ApplyId: cleanApplyId, ApplicantId: cleanApplicantId }]
      },
      forceJson: true
    })
    const checkData = dataOf(checkRes.raw) || {}
    const checkPassed =
      codeOf(checkRes.raw) === 200 &&
      Number(checkData.SuccessCount ?? 0) >= 1 &&
      Number(checkData.LockedCount ?? 0) === 0 &&
      Number(checkData.BlackCount ?? 0) === 0 &&
      Number(checkData.EntryControlCount ?? 0) === 0

    if (!checkPassed) {
      throw new BeisenOfferError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        `CreateOfferCheck 预检未通过（Locked=${checkData.LockedCount ?? 0}, Black=${checkData.BlackCount ?? 0}, EntryControl=${checkData.EntryControlCount ?? 0}）。`
      )
    }

    if (!execute) {
      // Pure read-only preview: load create schema (without calling CreateDeletedOffer or passing unallocated applyId/source=recruit!)
      const fvRes = await this.http.signedRequest(OFFER_ROUTES.formView, {
        method: 'GET',
        app: 'TenantBase',
        query: {
          app: 'TenantBase',
          metaObjName: 'TenantBase.Offer',
          viewName: cfg.viewName,
          formState: 'create',
          frontendVersion: OFFER_FRONTEND_VERSION
        }
      })
      const { missingRequiredFields } = buildMetaFieldsFromBizAndOverrides(fvRes.raw, {
        OfferType: { value: cfg.offerTypeCode, text: cfg.label },
        ...fields
      })
      const confirmationChecklist = buildOfferConfirmationChecklist({
        offerType: cfg.key,
        fields: missingRequiredFields
      })
      return {
        ok: true,
        mode: 'preview',
        offerType: cfg.key,
        viewName: cfg.viewName,
        bindingfunc: cfg.bindingfunc,
        applyId: cleanApplyId,
        applicantId: cleanApplicantId,
        checkPassed: true,
        missingRequiredFields,
        confirmationChecklist,
        fieldCountProvided: Object.keys(fields || {}).length,
        offerId: null,
        readback: null
      }
    }

    if (!String(purpose || '').trim()) {
      throw new BeisenOfferError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        '执行草稿 Offer 创建（execute=true）必须提供清晰的 purpose 说明。'
      )
    }

    // Step 2: Pre-allocate soft-deleted Offer shell linked to ApplyId
    const allocRes = await this.http.signedRequest(OFFER_ROUTES.createDeletedOffer, {
      method: 'POST',
      app: 'Recruitment',
      body: { ApplyId: cleanApplyId },
      forceJson: true
    })
    const allocatedOfferId = dataOf(allocRes.raw)?.OfferId
    if (!allocatedOfferId) {
      throw new BeisenOfferError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        'CoreHrOffer/CreateDeletedOffer 未返回有效 OfferId。'
      )
    }

    // Step 3: Load prefilled FormView for allocatedOfferId
    const fvRes = await this.http.signedRequest(OFFER_ROUTES.formView, {
      method: 'GET',
      app: 'TenantBase',
      query: {
        app: 'TenantBase',
        metaObjName: 'TenantBase.Offer',
        viewName: cfg.viewName,
        formState: 'create',
        id: allocatedOfferId,
        source: 'recruit',
        bindingfunc: cfg.bindingfunc,
        frontendVersion: OFFER_FRONTEND_VERSION
      }
    })
    const { metaFields, missingRequiredFields } = buildMetaFieldsFromBizAndOverrides(
      fvRes.raw,
      {
        OfferType: { value: cfg.offerTypeCode, text: cfg.label },
        ...fields
      },
      { fallbackApplicantId: cleanApplicantId }
    )

    // Step 4: Save Draft Offer via /TenantBaseMRest/100000/Offer/add (auto form-urlencoded dataObject)
    const addPayload = {
      id: allocatedOfferId,
      metaFields,
      viewName: cfg.viewName,
      checkRequired: false,
      formState: 'create'
    }
    const addRes = await this.http.signedRequest(OFFER_ROUTES.offerAdd, {
      method: 'POST',
      app: 'TenantBase',
      query: {
        app: 'TenantBase',
        source: 'recruit',
        bindingfunc: cfg.bindingfunc,
        id: allocatedOfferId,
        ...cfg.extraSaveQuery
      },
      body: addPayload
    })
    const addCode = codeOf(addRes.raw)
    if (addCode !== 200 && addCode !== '200') {
      throw new BeisenOfferError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        `Offer/add 创建草稿失败（code=${String(addCode)}）：${redactText(String(addRes.raw?.message || addRes.raw?.Message || ''))}`
      )
    }

    // Step 5: Mandatory dual read-back verifying visibility & CreatedBy === currentHR
    const listReadback = await this.listOffers({ applyId: cleanApplyId, applicantId: cleanApplicantId })
    const matchedOffer =
      listReadback.offers.find((o) => o?.offerId?.toLowerCase() === allocatedOfferId.toLowerCase()) ||
      listReadback.offers[0] ||
      null

    return {
      ok: true,
      mode: 'executed',
      offerType: cfg.key,
      viewName: cfg.viewName,
      bindingfunc: cfg.bindingfunc,
      applyId: cleanApplyId,
      applicantId: cleanApplicantId,
      offerId: allocatedOfferId,
      missingRequiredFields,
      readback: {
        offerListTotal: listReadback.total,
        offer: matchedOffer,
        createdByMatchesCurrentHR:
          matchedOffer?.createdBy === String(operatorUserId)
      }
    }
  }

  async updateDraft({
    offerId,
    offerType = 'intern',
    fields = {},
    execute = false,
    purpose = ''
  }) {
    const cleanOfferId = assertGuid(offerId, 'offerId')
    const cfg = resolveOfferTypeConfig(offerType)
    assertSchoolOfferFkValid(fields)

    // Always read current form first to preserve untouched fields & compute diff
    const fvRes = await this.http.signedRequest(OFFER_ROUTES.formView, {
      method: 'GET',
      app: 'TenantBase',
      query: {
        app: 'TenantBase',
        metaObjName: 'TenantBase.Offer',
        viewName: cfg.viewName,
        formState: 'edit',
        id: cleanOfferId,
        frontendVersion: OFFER_FRONTEND_VERSION
      }
    })
    const currentBiz = unpackFormViewBizData(fvRes.raw)
    const { metaFields } = buildMetaFieldsFromBizAndOverrides(fvRes.raw, fields)

    const diff = Object.keys(fields || {}).map((k) => ({
      field: k,
      before: redactObject(currentBiz[k]?.value ?? null),
      after: redactObject(
        fields[k] && typeof fields[k] === 'object' && 'value' in fields[k] ? fields[k].value : fields[k]
      )
    }))

    if (!execute) {
      return {
        ok: true,
        mode: 'preview',
        offerId: cleanOfferId,
        offerType: cfg.key,
        viewName: cfg.viewName,
        diff,
        readback: null
      }
    }

    if (!String(purpose || '').trim()) {
      throw new BeisenOfferError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        '执行草稿 Offer 编辑（execute=true）必须提供清晰的 purpose 说明。'
      )
    }

    const updatePayload = {
      id: cleanOfferId,
      metaFields,
      viewName: cfg.viewName,
      checkRequired: false,
      formState: 'edit'
    }
    const updRes = await this.http.signedRequest(OFFER_ROUTES.offerUpdate, {
      method: 'POST',
      app: 'TenantBase',
      query: {
        id: cleanOfferId,
        app: 'TenantBase',
        frombtn: 'OfferLineOpEdit',
        bindingfunc: 'OfferLineOpEdit'
      },
      body: updatePayload
    })
    const updCode = codeOf(updRes.raw)
    if (updCode !== 200 && updCode !== '200') {
      throw new BeisenOfferError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        `Offer/Update 编辑草稿失败（code=${String(updCode)}）：${redactText(String(updRes.raw?.message || updRes.raw?.Message || ''))}`
      )
    }

    // Read back updated fields
    const afterRes = await this.getOffer({ offerId: cleanOfferId, view: 'edit', offerType: cfg.key })
    return {
      ok: true,
      mode: 'executed',
      offerId: cleanOfferId,
      offerType: cfg.key,
      viewName: cfg.viewName,
      diff,
      readback: {
        summary: afterRes.summary,
        updatedFieldCount: diff.length
      }
    }
  }

  async deleteDraft({
    offerId,
    applyId,
    applicantId,
    execute = false,
    purpose = ''
  }) {
    const cleanOfferId = assertGuid(offerId, 'offerId')
    const current = await this.getOffer({ offerId: cleanOfferId, view: 'edit' })
    assertOfferDraftDeletable(current.summary)

    if (!execute) {
      return {
        ok: true,
        mode: 'preview',
        offerId: cleanOfferId,
        summary: current.summary,
        deleted: false,
        readback: null
      }
    }

    if (!String(purpose || '').trim()) {
      throw new BeisenOfferError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        '执行草稿 Offer 删除（execute=true）必须提供清晰的 purpose 说明。'
      )
    }

    const delRes = await this.http.signedRequest(OFFER_ROUTES.offerDelete, {
      method: 'POST',
      app: 'TenantBase',
      query: { id: cleanOfferId, app: 'TenantBase' },
      body: {},
      forceJson: true
    })
    const delCode = codeOf(delRes.raw)
    if (delCode !== 200 && delCode !== '200') {
      throw new BeisenOfferError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        `Offer/delete 删除草稿失败（code=${String(delCode)}）：${redactText(String(delRes.raw?.message || delRes.raw?.Message || ''))}`
      )
    }

    let readback = null
    if (applyId && applicantId) {
      const after = await this.listOffers({ applyId, applicantId })
      const stillPresent = after.offers.some(
        (o) => o?.offerId?.toLowerCase() === cleanOfferId.toLowerCase()
      )
      readback = {
        offerListTotal: after.total,
        stillPresent,
        cleanRemoved: !stillPresent
      }
    }

    return {
      ok: true,
      mode: 'executed',
      offerId: cleanOfferId,
      summary: current.summary,
      deleted: true,
      readback
    }
  }

  async previewOffer({
    offerId,
    templateCode = 'TenantBase.202605191421492722',
    language = 'zh_CN',
    pdfTemplateCode = 'OfferSocialRecruitment',
    generatePdf = true
  }) {
    const cleanOfferId = assertGuid(offerId, 'offerId')

    const sendFvRes = await this.http.signedRequest(OFFER_ROUTES.formView, {
      method: 'GET',
      app: 'TenantBase',
      query: {
        app: 'TenantBase',
        metaObjName: 'TenantBase.Offer',
        viewName: 'TenantBase.SendOfferFormView',
        formState: 'edit',
        id: cleanOfferId,
        frontendVersion: OFFER_FRONTEND_VERSION
      }
    })
    const sendBiz = unpackFormViewBizData(sendFvRes.raw)

    const translateRes = await this.http.signedRequest(OFFER_ROUTES.translateOfferTemplate, {
      method: 'POST',
      app: 'TenantBase',
      query: {
        id: cleanOfferId,
        matchedLanguage: language,
        app: 'TenantBase'
      },
      body: {
        formSate: 'edit', // Beisen literal spelling!
        metaFields: [
          {
            metaObjName: 'TenantBase.Offer',
            name: 'OfferTemplate',
            value: templateCode,
            text: templateCode
          }
        ],
        viewName: 'TenantBase.SendOfferFormView',
        id: cleanOfferId
      },
      forceJson: true
    })
    const rawVars = dataOf(translateRes.raw) || {}
    const variableKeys = Object.keys(rawVars)

    let pdfPreview = null
    if (generatePdf) {
      const pdfRes = await this.http.signedRequest(OFFER_ROUTES.autoGeneratePdf, {
        method: 'POST',
        app: 'TenantBase',
        query: {
          id: cleanOfferId,
          templateCode: pdfTemplateCode,
          app: 'TenantBase'
        },
        body: {},
        forceJson: true
      })
      const r = pdfRes.raw || {}
      // NEVER expose temporary signed ClientUrl/DownloadUrl/DfsUrl!
      pdfPreview = {
        ok: Number(r.Code) === 0 || Number(r.Code) === 200,
        code: r.Code ?? null,
        templateCode: pdfTemplateCode,
        hasClientUrl: Boolean(r.ClientUrl),
        hasDownloadUrl: Boolean(r.DownloadUrl),
        hasDfsUrl: Boolean(r.DfsUrl),
        fileNameLength: typeof r.PdfFileName === 'string' ? r.PdfFileName.length : 0
      }
    }

    return {
      ok: true,
      offerId: cleanOfferId,
      templateCode,
      language,
      sendFormSummary: {
        configuredTemplate: sendBiz.OfferTemplate?.value || null,
        notifyTypes: sendBiz.NotifyType?.value || null,
        notifyLanguage: sendBiz.NotifyLanguage?.value || null,
        hasEmailTopic: Boolean(sendBiz.EmailTopic?.value),
        emailTemplateCharCount: String(sendBiz.EmailTemplate?.value || '').length,
        smsTemplateCharCount: String(sendBiz.SMSTemplate?.value || '').length
      },
      translatedVariableCount: variableKeys.length,
      translatedVariableKeys: variableKeys.slice(0, 40),
      pdfPreview
    }
  }

  async predictApprovers({ offerId, offerType = 'intern', fields = {} }) {
    const cleanOfferId = assertGuid(offerId, 'offerId')
    const cfg = resolveOfferTypeConfig(offerType)
    const fvRes = await this.http.signedRequest(OFFER_ROUTES.formView, {
      method: 'GET',
      app: 'TenantBase',
      query: {
        app: 'TenantBase',
        metaObjName: 'TenantBase.Offer',
        viewName: cfg.viewName,
        formState: 'edit',
        id: cleanOfferId,
        frontendVersion: OFFER_FRONTEND_VERSION
      }
    })
    const { metaFields } = buildMetaFieldsFromBizAndOverrides(fvRes.raw, fields)
    const predRes = await this.http.signedRequest(OFFER_ROUTES.predictApprovers, {
      method: 'POST',
      app: 'TenantBase',
      query: {
        type: '1',
        bindingfunc: cfg.bindingfunc,
        app: 'TenantBase'
      },
      body: {
        app: 'TenantBase',
        formState: 'edit',
        viewName: cfg.viewName,
        metaObjName: 'TenantBase.Offer',
        id: cleanOfferId,
        metaFields
      },
      forceJson: true
    })
    const predData = dataOf(predRes.raw) || {}
    return {
      ok: Boolean(predRes.raw?.isSuccess ?? codeOf(predRes.raw) === '200' ?? codeOf(predRes.raw) === 200),
      readOnly: true,
      offerId: cleanOfferId,
      offerType: cfg.key,
      bindingfunc: cfg.bindingfunc,
      processInstanceId: predData.processInstanceId ?? null
    }
  }

  async runTier2Action(input) {
    const action = String(input?.action ?? '').trim()
    if (!TIER2_OFFER_ACTIONS.has(action)) {
      throw new BeisenOfferError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        `不支持的 Tier 2 动作「${action}」。`
      )
    }

    const session = await this.http.loadSession()
    const tenantId = Number(session.identity.tenantId)
    const operatorUserId = Number(session.identity.operatorUserId)
    const execute = input.execute === true
    const confirmedByUser = input.confirmedByUser === true
    const confirmationHash = typeof input.confirmationHash === 'string' ? input.confirmationHash : ''
    const purpose = String(input.purpose ?? '').trim()

    let offerId = input.offerId ? assertGuid(input.offerId, 'offerId') : ''
    const applyId = input.applyId ? assertGuid(input.applyId, 'applyId') : ''
    const applicantId = input.applicantId ? assertGuid(input.applicantId, 'applicantId') : ''
    let offerSummary = null

    if (offerId) {
      const detail = await this.getOffer({
        offerId,
        view: action === 'send_offer' || action === 'resend_offer' ? 'send' : 'edit',
        offerType: input.offerType
      })
      offerSummary = detail.summary
    }

    // Hard anti-bypass approval gate for send_offer / resend_offer!
    if (action === 'send_offer' || action === 'resend_offer') {
      if (!offerId) {
        throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', `${action} 必须提供 offerId。`)
      }
      assertOfferApprovedForSend(offerSummary)
    }

    // Build canonical business payload summary & target route for hashing + execution
    const canonicalBusinessPayload = this.buildTier2BusinessPayload(action, {
      ...input,
      offerId,
      applyId,
      applicantId,
      offerSummary
    })

    const expectedHash = computeOfferConfirmationHash({
      tenantId,
      operatorUserId,
      action,
      applyId: applyId || offerSummary?.applyId || '',
      offerId,
      payload: canonicalBusinessPayload.hashPayload
    })

    const confirmationCard = buildTier2ConfirmationCard({
      action,
      offerSummary,
      applyId: applyId || offerSummary?.applyId || '',
      offerId,
      payloadSummary: canonicalBusinessPayload.hashPayload,
      confirmationHash: expectedHash
    })

    const gate = validateTier2Confirmation({
      action,
      expectedHash,
      execute,
      confirmedByUser,
      confirmationHash
    })

    if (!gate.allowed) {
      return {
        ok: gate.mode === 'preview',
        mode: gate.mode,
        action,
        offerId: offerId || null,
        applyId: applyId || offerSummary?.applyId || null,
        blockedCode: gate.blockedCode,
        blockedReason: gate.blockedReason,
        confirmationHash: expectedHash,
        confirmationCard,
        requestPreview: {
          method: canonicalBusinessPayload.method,
          route: canonicalBusinessPayload.route,
          app: canonicalBusinessPayload.app
        },
        receipt: null
      }
    }

    if (!purpose) {
      throw new BeisenOfferError(
        'BEISEN_WEB_PREFLIGHT_FAILED',
        `执行 Tier 2 动作「${action}」必须提供清晰的 purpose 业务说明。`
      )
    }

    // Acquire O_EXCL idempotency ledger BEFORE firing write request (0 retries on timeout!)
    const dedupeKey = computeOfferOperationDedupeKey({
      tenantId,
      action,
      offerId,
      applyId: applyId || offerSummary?.applyId || '',
      confirmationHash: expectedHash
    })
    const { ledgerPath, record } = await acquireOfferLedger({
      ledgerDir: this.ledgerDir,
      dedupeKey,
      metadata: {
        tenantId,
        operatorUserId,
        action,
        offerId: offerId || null,
        applyId: applyId || offerSummary?.applyId || null,
        confirmationHash: expectedHash,
        purpose
      }
    })

    // Optional pre-flight checks for urge / transfer_offer_status / enter_official_hire
    if (action === 'urge_approval' && offerId) {
      await this.http.signedRequest(OFFER_ROUTES.urgePrompt, {
        method: 'GET',
        app: 'TenantBase',
        query: { offerId, app: 'TenantBase' },
        allowNon2xx: true
      })
    } else if (action === 'enter_official_hire') {
      await this.http.signedRequest(OFFER_ROUTES.transferPhaseCheck, {
        method: 'POST',
        app: 'Recruitment',
        body: { Candidates: [{ ApplyId: applyId, ApplicantId: applicantId }] },
        forceJson: true
      })
    }

    try {
      const execRes = await this.http.signedRequest(canonicalBusinessPayload.route, {
        method: canonicalBusinessPayload.method,
        app: canonicalBusinessPayload.app,
        query: canonicalBusinessPayload.query,
        body: canonicalBusinessPayload.body,
        forceJson: canonicalBusinessPayload.forceJson
      })
      const bizCode = codeOf(execRes.raw)
      const finalized = await finalizeOfferLedger(ledgerPath, record, {
        status: 'response_received',
        http: execRes.http,
        businessCode: bizCode
      })
      return {
        ok: true,
        mode: 'executed',
        action,
        offerId: offerId || null,
        applyId: applyId || offerSummary?.applyId || null,
        blockedCode: null,
        blockedReason: null,
        confirmationHash: expectedHash,
        confirmationCard,
        requestPreview: {
          method: canonicalBusinessPayload.method,
          route: canonicalBusinessPayload.route,
          app: canonicalBusinessPayload.app
        },
        receipt: {
          operationId: finalized.operationId,
          ledgerPath,
          http: execRes.http,
          businessCode: bizCode,
          message: redactText(String(execRes.raw?.message || execRes.raw?.Message || '操作成功'))
        }
      }
    } catch (err) {
      if (err instanceof BeisenOfferError && err.code === 'BEISEN_WEB_OUTCOME_UNKNOWN') {
        throw err
      }
      await finalizeOfferLedger(ledgerPath, record, {
        status: 'failed_preflight_or_rejected',
        errorCode: err?.code ?? 'EXECUTION_ERROR'
      }).catch(() => undefined)
      throw err
    }
  }

  buildTier2BusinessPayload(action, ctx) {
    const offerId = ctx.offerId || ''
    const approvalObjectId =
      String(ctx.approvalObjectId ?? ctx.offerSummary?.approvalObjectId ?? '').trim()

    switch (action) {
      case 'submit_approval': {
        if (!offerId) throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', 'submit_approval 必须提供 offerId。')
        const cfg = resolveOfferTypeConfig(ctx.offerType || ctx.offerSummary?.offerTypeValue || 'intern')
        const metaFields = Object.entries(ctx.fields || {}).map(([name, val]) => ({
          metaObjName: 'TenantBase.Offer',
          name,
          value: String(val?.value ?? val ?? ''),
          text: String(val?.text ?? val?.value ?? val ?? '')
        }))
        return {
          method: 'POST',
          route: OFFER_ROUTES.offerApproval,
          app: 'TenantBase',
          query: { id: offerId, app: 'TenantBase', showCard: 'true' },
          body: {
            id: offerId,
            viewName: cfg.viewName,
            formState: 'edit',
            checkRequired: true,
            metaFields
          },
          forceJson: true,
          hashPayload: { offerId, offerType: cfg.key, viewName: cfg.viewName, fieldKeys: Object.keys(ctx.fields || {}).sort() }
        }
      }
      case 'revoke_approval': {
        if (!approvalObjectId) {
          throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', 'revoke_approval 必须提供 approvalObjectId。')
        }
        return {
          method: 'POST',
          route: OFFER_ROUTES.revokeApproval,
          app: 'TenantBase',
          query: { _processInstanceId: approvalObjectId, app: 'TenantBase' },
          body: {},
          forceJson: true,
          hashPayload: { offerId, approvalObjectId }
        }
      }
      case 'urge_approval': {
        if (!approvalObjectId) {
          throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', 'urge_approval 必须提供 approvalObjectId。')
        }
        return {
          method: 'POST',
          route: OFFER_ROUTES.urgeApproval,
          app: 'TenantBase',
          query: { _approvalObjectid: approvalObjectId, app: 'TenantBase' },
          body: {},
          forceJson: true,
          hashPayload: { offerId, approvalObjectId }
        }
      }
      case 'transfer_approval': {
        if (!approvalObjectId) {
          throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', 'transfer_approval 必须提供 approvalObjectId。')
        }
        const metaFields = Object.entries(ctx.fields || {}).map(([name, val]) => ({
          metaObjName: 'TenantBase.Offer',
          name,
          value: String(val?.value ?? val ?? ''),
          text: String(val?.text ?? val?.value ?? val ?? '')
        }))
        return {
          method: 'POST',
          route: OFFER_ROUTES.transferApproval,
          app: 'TenantBase',
          query: { _approvalObjectid: approvalObjectId, app: 'TenantBase' },
          body: {
            viewName: 'TenantBase.TransferFunctionForm',
            formState: 'edit',
            checkRequired: true,
            metaFields
          },
          forceJson: false,
          hashPayload: { offerId, approvalObjectId, fields: ctx.fields || {} }
        }
      }
      case 'send_offer':
      case 'resend_offer': {
        const templateCode = String(ctx.templateCode ?? '').trim()
        if (!templateCode) {
          throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', `${action} 必须提供 templateCode。`)
        }
        const notifyTypes = Array.isArray(ctx.notifyTypes)
          ? ctx.notifyTypes.map(String)
          : String(ctx.notifyTypes ?? '1')
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
        const notifyLanguage = String(ctx.notifyLanguage ?? 'zh_CN').trim() || 'zh_CN'
        const sendFields = {
          OfferTemplate: templateCode,
          NotifyType: notifyTypes.join(','),
          NotifyLanguage: notifyLanguage,
          ...(ctx.fields || {})
        }
        const metaFields = Object.entries(sendFields).map(([name, val]) => ({
          metaObjName: 'TenantBase.Offer',
          name,
          value: String(val?.value ?? val ?? ''),
          text: String(val?.text ?? val?.value ?? val ?? '')
        }))
        return {
          method: 'POST',
          route: OFFER_ROUTES.sendOffer,
          app: 'TenantBase',
          query: { id: offerId, app: 'TenantBase', r_from: 'offermanager', showCard: 'true' },
          body: {
            id: offerId,
            viewName: 'TenantBase.SendOfferFormView',
            formState: 'edit',
            checkRequired: true,
            metaFields
          },
          forceJson: false,
          hashPayload: { offerId, templateCode, notifyTypes, notifyLanguage }
        }
      }
      case 'void_offer': {
        if (!offerId) throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', 'void_offer 必须提供 offerId。')
        const reason = String(ctx.reason ?? '').trim()
        if (!reason) throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', 'void_offer 必须提供作废原因 reason。')
        return {
          method: 'POST',
          route: OFFER_ROUTES.voidOffer,
          app: 'TenantBase',
          query: { offerid: offerId, app: 'TenantBase' },
          body: {
            id: offerId,
            viewName: 'TenantBase.OfferInvalidFormView',
            formState: 'edit',
            checkRequired: false,
            metaFields: [
              { metaObjName: 'TenantBase.Offer', name: 'InvalidRemarks', value: reason, text: reason }
            ]
          },
          forceJson: true,
          hashPayload: { offerId, reason }
        }
      }
      case 'transfer_offer_status': {
        if (!offerId) {
          throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', 'transfer_offer_status 必须提供 offerId。')
        }
        const status = String(ctx.status ?? '').trim()
        if (!['3', '4', '5', '6'].includes(status)) {
          throw new BeisenOfferError(
            'BEISEN_WEB_PREFLIGHT_FAILED',
            'transfer_offer_status 的 status 必须为 3(已接受)/4(已拒绝)/5(已入职)/6(失效)。'
          )
        }
        const transferFields = {
          OfferStatus: status,
          ...(ctx.entryDate ? { EntryDate: ctx.entryDate } : {}),
          ...(ctx.refuseReasonId ? { ReasonOfRefuseID: ctx.refuseReasonId } : {}),
          ...(ctx.reason ? { Remarks: ctx.reason } : {}),
          ...(ctx.fields || {})
        }
        const metaFields = Object.entries(transferFields).map(([name, val]) => ({
          metaObjName: 'TenantBase.Offer',
          name,
          value: String(val?.value ?? val ?? ''),
          text: String(val?.text ?? val?.value ?? val ?? '')
        }))
        return {
          method: 'POST',
          route: OFFER_ROUTES.transferOfferStatus,
          app: 'TenantBase',
          query: { id: offerId, r_from: 'offermanager', app: 'TenantBase' },
          body: {
            id: offerId,
            viewName: 'TenantBase.StatusTransferFormView',
            formState: 'edit',
            checkRequired: false,
            metaFields
          },
          forceJson: false,
          hashPayload: { offerId, status, entryDate: ctx.entryDate || null, refuseReasonId: ctx.refuseReasonId || null }
        }
      }
      case 'enter_official_hire': {
        const cleanApplyId = assertGuid(ctx.applyId, 'applyId')
        const cleanApplicantId = assertGuid(ctx.applicantId, 'applicantId')
        const targetPhaseId = assertGuid(ctx.targetPhaseId, 'targetPhaseId')
        const body = {
          Applicants: [{ ApplyId: cleanApplyId, ApplicantId: cleanApplicantId }],
          ProcessId: ctx.processId || undefined,
          BeforePhaseId: ctx.beforePhaseId || undefined,
          BeforeStatusId: ctx.beforeStatusId || undefined,
          TargetPhaseId: targetPhaseId,
          TargetStatusId: ctx.targetStatusId || undefined,
          Type: 0,
          ...(ctx.reason ? { ReasonId: ctx.reason } : {})
        }
        return {
          method: 'POST',
          route: OFFER_ROUTES.transferBatchApply,
          app: 'Recruitment',
          query: {},
          body,
          forceJson: true,
          hashPayload: { applyId: cleanApplyId, applicantId: cleanApplicantId, targetPhaseId, targetStatusId: ctx.targetStatusId || null }
        }
      }
      default:
        throw new BeisenOfferError('BEISEN_WEB_PREFLIGHT_FAILED', `未实现的 Tier 2 动作：${action}`)
    }
  }
}
