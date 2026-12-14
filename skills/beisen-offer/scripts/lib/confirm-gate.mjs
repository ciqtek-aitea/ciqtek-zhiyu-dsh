import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { BeisenOfferError } from './quark.mjs'
import { defaultOfferLedgerDir, writeJsonFileAtomically0600 } from './session.mjs'

export const TIER2_OFFER_ACTIONS = new Set([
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

export function canonicalJson(value) {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`
}

/**
 * Deterministic 16-hex confirmation hash binding tenant, operator, action, target IDs,
 * and canonical business payload. Any field tamper invalidates the hash immediately.
 */
export function computeOfferConfirmationHash({
  tenantId,
  operatorUserId,
  action,
  applyId = '',
  offerId = '',
  payload = {}
}) {
  const canonicalPayloadSha256 = createHash('sha256')
    .update(canonicalJson(payload))
    .digest('hex')
  const envelope = {
    v: 1,
    tenantId: Number(tenantId),
    operatorUserId: Number(operatorUserId),
    action: String(action).trim(),
    applyId: String(applyId ?? '').trim().toLowerCase(),
    offerId: String(offerId ?? '').trim().toLowerCase(),
    canonicalPayloadSha256
  }
  return createHash('sha256').update(JSON.stringify(envelope)).digest('hex').slice(0, 16)
}

export function validateTier2Confirmation({
  action,
  expectedHash,
  execute,
  confirmedByUser,
  confirmationHash
}) {
  if (!TIER2_OFFER_ACTIONS.has(action)) {
    throw new BeisenOfferError(
      'BEISEN_WEB_PREFLIGHT_FAILED',
      `不支持的 Tier 2 Offer 动作：${String(action)}`
    )
  }
  if (!execute) {
    return { allowed: false, mode: 'preview', blockedCode: null, blockedReason: null }
  }
  const cleanHash = typeof confirmationHash === 'string' ? confirmationHash.trim().toLowerCase() : ''
  if (confirmedByUser !== true || !cleanHash) {
    return {
      allowed: false,
      mode: 'hitl_blocked',
      blockedCode: 'BEISEN_OFFER_TIER2_CONFIRM_REQUIRED',
      blockedReason: `高风险 Offer 动作「${action}」受 Tier 2 HITL-2 硬门禁保护，必须先向 HR 展示确认卡片，获明确同意后同时传入 execute=true、confirmedByUser=true 与精确 confirmationHash（${expectedHash}）。`
    }
  }
  if (cleanHash !== expectedHash) {
    return {
      allowed: false,
      mode: 'hitl_blocked',
      blockedCode: 'BEISEN_OFFER_CONFIRM_HASH_MISMATCH',
      blockedReason: `confirmationHash 校验不匹配（期望 ${expectedHash}，收到 ${cleanHash}），说明目标或载荷已变化，请重新预览并向 HR 二次确认。`
    }
  }
  return { allowed: true, mode: 'executed', blockedCode: null, blockedReason: null }
}

/**
 * Prevents the CIQTEK HTTP 417 "所选Offer不在你的权限范围内" failure caused by sending a non-empty
 * SchoolOffer foreign key when OfferSource !== "4" (校招生提前实习).
 */
export function assertSchoolOfferFkValid(fields = {}) {
  const offerSource = String(fields.OfferSource ?? '2').trim()
  const schoolOfferRaw = fields.SchoolOffer
  const schoolOffer =
    schoolOfferRaw && typeof schoolOfferRaw === 'object'
      ? String(schoolOfferRaw.value ?? '').trim()
      : String(schoolOfferRaw ?? '').trim()

  if (offerSource !== '4' && schoolOffer.length > 0) {
    throw new BeisenOfferError(
      'BEISEN_OFFER_SCHOOL_FK_INVALID',
      '当 OfferSource !== "4"（非校招生提前实习）时，严禁填写 SchoolOffer 外键字段，否则北森服务端会报 417「所选Offer不在你的权限范围内」。',
      { remediation: '请清空 SchoolOffer 字段（仅在 OfferSource="4" 时传入真实校招 Offer GUID）。' }
    )
  }
  if (offerSource === '4' && schoolOffer.length > 0 && !GUID_RE.test(schoolOffer)) {
    throw new BeisenOfferError(
      'BEISEN_OFFER_SCHOOL_FK_INVALID',
      '当 OfferSource === "4" 时，SchoolOffer 必须为合法的校招 Offer GUID。'
    )
  }
}

/**
 * Anti-bypass guard: NEVER allow send_offer / resend_offer unless ApprovalStatus indicates approved.
 */
export function isOfferApprovalPassed(offerSummary) {
  const statusVal = String(offerSummary?.approvalStatusValue ?? '').trim().toLowerCase()
  const statusText = String(offerSummary?.approvalStatusText ?? '').trim()
  if (statusVal === 'approved' || statusVal === 'pass' || statusVal === '2') return true
  if (/审批通过|已通过|同意|无需审批/.test(statusText) && !/未通过|驳回|拒绝|审批中|未发起/.test(statusText)) {
    return true
  }
  return false
}

export function assertOfferApprovedForSend(offerSummary) {
  if (!isOfferApprovalPassed(offerSummary)) {
    throw new BeisenOfferError(
      'BEISEN_OFFER_APPROVAL_NOT_PASSED',
      `严禁绕过公司审批链发送 Offer：当前审批状态为「${offerSummary?.approvalStatusText || offerSummary?.approvalStatusValue || '未发起审批'}」，必须等待审批通过后方可正式发放。`,
      { remediation: '请先提交 Offer 审批并确认审批通过后再执行发送。' }
    )
  }
}

/**
 * Protects non-draft offers from accidental deletion via draft delete.
 */
export function assertOfferDraftDeletable(offerSummary) {
  const offerStatusVal = String(offerSummary?.offerStatusValue ?? '').trim()
  const offerStatusText = String(offerSummary?.offerStatusText ?? '').trim()
  const approvalText = String(offerSummary?.approvalStatusText ?? '').trim()
  const approvalVal = String(offerSummary?.approvalStatusValue ?? '').trim().toLowerCase()

  const isPendingOffer =
    offerStatusVal === '' || offerStatusVal === '1' || /待发/.test(offerStatusText)
  const isApprovingOrApproved =
    /审批中|审批通过|已通过/.test(approvalText) ||
    approvalVal === 'approving' ||
    approvalVal === 'approved' ||
    approvalVal === '1' ||
    approvalVal === '2'

  if (!isPendingOffer || isApprovingOrApproved) {
    throw new BeisenOfferError(
      'BEISEN_OFFER_DELETE_NON_DRAFT_BLOCKED',
      `禁止通过草稿删除接口删除非草稿态 Offer（OfferStatus=${offerStatusText || offerStatusVal || 'unknown'}，ApprovalStatus=${approvalText || approvalVal || 'unknown'}）。`,
      { remediation: '审批中 Offer 请走「撤回审批」，已审批/已发送 Offer 请走「作废/失效 Offer」。' }
    )
  }
}

export function computeOfferOperationDedupeKey({
  tenantId,
  action,
  offerId = '',
  applyId = '',
  confirmationHash = ''
}) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        Number(tenantId),
        String(action).trim(),
        String(offerId ?? '').trim().toLowerCase(),
        String(applyId ?? '').trim().toLowerCase(),
        String(confirmationHash ?? '').trim().toLowerCase()
      ])
    )
    .digest('hex')
}

export async function acquireOfferLedger({
  ledgerDir = defaultOfferLedgerDir(),
  dedupeKey,
  metadata
}) {
  const resolvedDir = path.resolve(ledgerDir)
  await fs.mkdir(resolvedDir, { recursive: true, mode: 0o700 })
  await fs.chmod(resolvedDir, 0o700).catch(() => undefined)
  const filePath = path.join(resolvedDir, `${dedupeKey}.json`)
  const record = {
    operationId: randomUUID(),
    dedupeKey,
    attemptedAt: new Date().toISOString(),
    status: 'outcome_unknown',
    maximumAttempts: 1,
    ...metadata
  }
  try {
    const handle = await fs.open(filePath, 'wx', 0o600)
    try {
      await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, 'utf8')
      await handle.sync().catch(() => undefined)
    } finally {
      await handle.close()
    }
    await fs.chmod(filePath, 0o600).catch(() => undefined)
    return { ledgerPath: filePath, record }
  } catch (err) {
    if (err?.code === 'EEXIST') {
      throw new BeisenOfferError(
        'BEISEN_WEB_DUPLICATE_BLOCKED',
        '本地 O_EXCL 防重账本已存在同一次 Offer 写操作记录，禁止重复提交；若此前请求超时请先只读回读核对。',
        { details: { ledgerPath: filePath, dedupeKey } }
      )
    }
    throw err
  }
}

export async function finalizeOfferLedger(ledgerPath, record, patch) {
  const updated = {
    ...record,
    ...patch,
    updatedAt: new Date().toISOString()
  }
  await writeJsonFileAtomically0600(ledgerPath, updated)
  return updated
}
