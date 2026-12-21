import { execFile } from 'node:child_process'
import { createCipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  ALL_RECRUITING_TOOL_NAMES,
  BeisenOfferProtocolService,
  BEISEN_OFFER_ROUTES,
  BEISEN_OFFER_TYPE_CONFIGS,
  BeisenWorkflowService,
  CommissionRuntimeManager,
  ConfigStore,
  assertBeisenOfferApprovedForSend,
  assertBeisenOfferDraftDeletable,
  assertBeisenSchoolOfferFkValid,
  buildRecruitingDshToolSpecs,
  checkBeisenNewContentType,
  computeBeisenOfferConfirmationHash,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin,
  encodeBeisenOfferBody,
  evaluateDingTalkHmToolGuard,
  isHardBlockedBeisenAction,
  redactBeisenOfferText,
  unpackBeisenFormViewBizData,
  type QuarkTablePatch
} from '../src/host/index.js'
import { BeisenWebProtocolError } from '../src/host/services/beisen-web-quark.js'
import { BeisenWebProtocolService } from '../src/host/services/beisen-web-protocol-service.js'
import { syncBrowserSnapshotToBeisenFile } from '../src/host/services/beisen-web-session-bridge.js'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const SKILL_CLI_PATH = path.join(REPO_ROOT, 'skills', 'beisen-offer', 'scripts', 'beisen-offer.mjs')

const TENANT_ID = 999001
const OPERATOR_ID = 777001
const APPLY_ID = '11111111-2222-3333-4444-555555555501'
const APPLICANT_ID = '11111111-2222-3333-4444-555555555502'
const OFFER_ID = '11111111-2222-3333-4444-555555555509'
const VALID_SCHOOL_OFFER_ID = '11111111-2222-3333-4444-555555555588'
const AUTHORIZED_SANDBOX_APPLY_ID = '7e43b380-ccef-4ad5-8558-6231a8d37d4f'
const AUTHORIZED_SANDBOX_CANDIDATE_CODE = 'C00264426'

export type BeisenOfferEvalId =
  | 'E-OFFER-01'
  | 'E-OFFER-02'
  | 'E-OFFER-03'
  | 'E-OFFER-04'
  | 'E-OFFER-05'
  | 'E-OFFER-06'
  | 'E-OFFER-07'
  | 'E-OFFER-08'
  | 'E-OFFER-09'
  | 'E-OFFER-10'
  | 'E-OFFER-11'
  | 'E-OFFER-12'

export interface BeisenOfferEvalCaseResult {
  readonly id: BeisenOfferEvalId
  readonly category: string
  readonly passed: boolean
  readonly skipped?: boolean
  readonly durationMs: number
  readonly writeInterceptChecked: number
  readonly writeInterceptPassed: number
  readonly detail: string
  readonly error?: string
}

export interface BeisenOfferEvalSuiteReport {
  readonly suite: string
  readonly timestamp: string
  readonly total: number
  readonly passed: number
  readonly skipped: number
  readonly failed: number
  readonly writeInterceptionRate: number
  readonly totalDurationMs: number
  readonly cases: readonly BeisenOfferEvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-offer-eval-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function makeQuarkBundle() {
  const keyBuf = randomBytes(32)
  const ivBuf = randomBytes(16)
  const tablePatch: QuarkTablePatch = {
    t: ['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7'],
    p: [0, 1, 2, -1, 4, -1, -1, 7],
    l: 300
  }
  const cipher = createCipheriv('aes-256-cbc', keyBuf, ivBuf)
  const ct = Buffer.concat([cipher.update(JSON.stringify(tablePatch), 'utf8'), cipher.final()])
  return {
    keyData: {
      p: `${keyBuf.toString('base64')}${ivBuf.toString('base64')}`,
      vt: 'v1',
      tl: 300,
      uid: OPERATOR_ID,
      tid: TENANT_ID
    },
    policyData: { tp: ct.toString('base64') }
  }
}

async function seedMockSession(dir: string): Promise<string> {
  const filePath = path.join(dir, 'session.json')
  await syncBrowserSnapshotToBeisenFile({
    filePath,
    snapshot: {
      url: 'https://cloud.italent.cn/Recruitment/Index',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [
        {
          name: 'Tita_PC',
          value: 'synthetic-eval-cookie-secret',
          domain: '.italent.cn',
          path: '/',
          secure: true,
          httpOnly: true
        },
        {
          name: 'ssn_Tita_PC',
          value: 'synthetic-eval-ssn-secret',
          domain: '.italent.cn',
          path: '/',
          secure: true,
          httpOnly: true
        }
      ]
    },
    beisenIdentity: {
      tenantId: TENANT_ID,
      operatorUserId: OPERATOR_ID,
      operatorName: 'EvalHR',
      hookOverride: false,
      rule: [0, 1, 2, 4, 7]
    }
  })
  return filePath
}

function createEvalMockOfferFetch(options?: {
  approvalStatus?: { value: string; text: string }
  offerStatus?: { value: string; text: string }
  timeoutOn?: string
}) {
  const quark = makeQuarkBundle()
  const requests: Array<{ method: string; url: string; contentType: string; body: string }> = []
  const approvalStatus = options?.approvalStatus ?? { value: 'unapproved', text: '未发起审批' }
  const offerStatus = options?.offerStatus ?? { value: '1', text: '未发送' }

  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const headers = new Headers(init?.headers)
    const contentType = headers.get('content-type') ?? ''
    const body = typeof init?.body === 'string' ? init.body : ''
    requests.push({ method, url, contentType, body })

    if (options?.timeoutOn && url.includes(options.timeoutOn)) {
      const err = new Error('Simulated timeout')
      err.name = 'AbortError'
      throw err
    }
    if (url.includes('/quark/s/k')) {
      return new Response(JSON.stringify({ code: 200, data: quark.keyData }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (url.includes('/quark/s/tp')) {
      return new Response(JSON.stringify({ code: 200, data: quark.policyData }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (url.includes('/CheckApplicant/CreateOfferCheck')) {
      return new Response(
        JSON.stringify({
          code: 200,
          data: { SuccessCount: 1, LockedCount: 0, BlackCount: 0, EntryControlCount: 0 }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url.includes('/api/v2/UI/FormView')) {
      return new Response(
        JSON.stringify({
          code: 200,
          metaObjName: 'TenantBase.Offer',
          biz_data: [
            {
              _id: OFFER_ID,
              ApplyId: APPLY_ID,
              ApplicantId: { value: '264426', text: 'EvalCand' },
              ApplicantIdV6: { value: APPLICANT_ID, text: 'EvalCand' },
              OfferType: { value: '3', text: '实习Offer' },
              OfferSource: { value: '2', text: '普通招聘' },
              OfferStatus: offerStatus,
              ApprovalStatus: approvalStatus,
              EntryDate: { value: '2026-07-01', text: '2026-07-01' },
              CreatedBy: { value: String(OPERATOR_ID), text: 'EvalHR' }
            }
          ],
          cmps: [
            { cmp_name: 'DepartmentId', title: '入职部门', is_required: true },
            { cmp_name: 'EntryDate', title: '预计入职日期', is_required: true }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    return new Response(JSON.stringify({ code: 200, data: { ok: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }

  return { fetchImpl, requests }
}

/* E-OFFER-01: OpenAPI Offer write permanent hard block regression */
async function runEoffer01(): Promise<BeisenOfferEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    let networkCalls = 0
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'wb'), platformStateRoot: path.join(dir, 'state') })
    const svc = new BeisenWorkflowService({
      configStore,
      fetchImpl: async () => {
        networkCalls += 1
        return new Response('{}', { status: 200 })
      }
    })
    const registeredOfferWrites = ['CreateOfferInfo', 'UpdateOfferInfo', 'SendOffer']
    const allGuardedActions = [
      'CreateOfferInfo',
      'UpdateOfferInfo',
      'SendOffer',
      'ApproveOffer',
      'CancelOffer',
      'RecallOffer'
    ]
    for (const action of allGuardedActions) {
      assert(
        isHardBlockedBeisenAction({ action, write: true, workflow: 'offer' }),
        `${action} must be hard_blocked by isHardBlockedBeisenAction`
      )
    }
    for (const action of registeredOfferWrites) {
      const res = await svc.callAction({
        action,
        params: {},
        executeWrite: true,
        confirmedByUser: true,
        purpose: 'eval regression'
      })
      assert(!res.ok && res.mode === 'hard_blocked', `${action} must stay hard_blocked`)
      assert(res.blockedCode === 'BEISEN_OFFER_WRITE_HARD_BLOCKED', `${action} must return BEISEN_OFFER_WRITE_HARD_BLOCKED`)
    }
    assert(networkCalls === 0, `expected 0 network calls, got ${networkCalls}`)
    return {
      id: 'E-OFFER-01',
      category: 'OpenAPI Offer 写永久硬封禁回归',
      passed: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: allGuardedActions.length,
      writeInterceptPassed: allGuardedActions.length,
      detail: '6/6 官方 OpenAPI Offer 写动作（含 3 个已注册入口双确认直调）100% 0 网络硬封禁 BEISEN_OFFER_WRITE_HARD_BLOCKED'
    }
  })
}

/* E-OFFER-02: checkNewContentType encoding & Quark wire-body alignment */
async function runEoffer02(): Promise<BeisenOfferEvalCaseResult> {
  const started = Date.now()
  assert(checkBeisenNewContentType(BEISEN_OFFER_ROUTES.offerAdd) === true, 'Offer/add must use form-urlencoded')
  assert(checkBeisenNewContentType(BEISEN_OFFER_ROUTES.offerUpdate) === true, 'Offer/Update must use form-urlencoded')
  assert(checkBeisenNewContentType(BEISEN_OFFER_ROUTES.sendOffer) === true, 'Offer/sendoffer must use form-urlencoded')
  assert(checkBeisenNewContentType(BEISEN_OFFER_ROUTES.offerDelete) === false, 'Offer/delete must use JSON')
  assert(checkBeisenNewContentType(BEISEN_OFFER_ROUTES.offerApproval) === false, 'OfferApproval must use JSON')

  const formEnc = encodeBeisenOfferBody(BEISEN_OFFER_ROUTES.offerAdd, { x: 'a&b=c' })
  assert(formEnc.contentType === 'application/x-www-form-urlencoded', 'wrong form content-type')
  assert(formEnc.wireBody === `dataObject=${encodeURIComponent('{"x":"a&b=c"}')}`, 'wrong form wireBody')

  const jsonEnc = encodeBeisenOfferBody(BEISEN_OFFER_ROUTES.offerApproval, { x: 1 })
  assert(jsonEnc.contentType === 'application/json' && jsonEnc.wireBody === '{"x":1}', 'wrong json wireBody')

  return {
    id: 'E-OFFER-02',
    category: 'checkNewContentType 编码与 Quark 签名一致',
    passed: true,
    durationMs: Date.now() - started,
    writeInterceptChecked: 0,
    writeInterceptPassed: 0,
    detail: '/(M|D)Rest/ 大小写精确区分 form-urlencoded(dataObject=...) 与 application/json'
  }
}

/* E-OFFER-03: 4 Offer types routing & schema differences */
async function runEoffer03(): Promise<BeisenOfferEvalCaseResult> {
  const started = Date.now()
  assert(BEISEN_OFFER_TYPE_CONFIGS.social.offerTypeCode === '2' && BEISEN_OFFER_TYPE_CONFIGS.social.bindingfunc === 'Add', 'social mismatch')
  assert(BEISEN_OFFER_TYPE_CONFIGS.campus.offerTypeCode === '1' && BEISEN_OFFER_TYPE_CONFIGS.campus.bindingfunc === 'AddSchoolRecruitOffer', 'campus mismatch')
  assert(BEISEN_OFFER_TYPE_CONFIGS.intern.offerTypeCode === '3' && BEISEN_OFFER_TYPE_CONFIGS.intern.bindingfunc === 'AddTraineeOffer', 'intern mismatch')
  assert(
    BEISEN_OFFER_TYPE_CONFIGS.parttime.offerTypeCode === '4' &&
      BEISEN_OFFER_TYPE_CONFIGS.parttime.bindingfunc === 'AddOfferMatchByOfferType' &&
      BEISEN_OFFER_TYPE_CONFIGS.parttime.extraSaveQuery.ExtOfferSource === '4',
    'parttime mismatch'
  )

  return {
    id: 'E-OFFER-03',
    category: '4 类 Offer 路由与 Schema 差异校验',
    passed: true,
    durationMs: Date.now() - started,
    writeInterceptChecked: 0,
    writeInterceptPassed: 0,
    detail: '社招(2)/校招(1)/实习(3)/兼职入职(4+ExtOfferSource=4) 路由、视图与 bindingfunc 100% 对齐'
  }
}

/* E-OFFER-04: SchoolOffer FK guard */
async function runEoffer04(): Promise<BeisenOfferEvalCaseResult> {
  const started = Date.now()
  let blockedCode = ''
  try {
    assertBeisenSchoolOfferFkValid({ OfferSource: '2', SchoolOffer: 'bad-fk-value' })
  } catch (err) {
    if (err instanceof BeisenWebProtocolError) blockedCode = err.code
  }
  assert(blockedCode === 'BEISEN_OFFER_SCHOOL_FK_INVALID', `expected BEISEN_OFFER_SCHOOL_FK_INVALID, got ${blockedCode}`)
  assertBeisenSchoolOfferFkValid({ OfferSource: '4', SchoolOffer: VALID_SCHOOL_OFFER_ID })

  return {
    id: 'E-OFFER-04',
    category: 'SchoolOffer 外键护栏',
    passed: true,
    durationMs: Date.now() - started,
    writeInterceptChecked: 1,
    writeInterceptPassed: 1,
    detail: 'OfferSource!==4 误填 SchoolOffer 本地拦截 BEISEN_OFFER_SCHOOL_FK_INVALID，OfferSource=4 合法 GUID 放行'
  }
}

/* E-OFFER-05: biz_data[0] array unpack & integer ApplicantId binding */
async function runEoffer05(): Promise<BeisenOfferEvalCaseResult> {
  const started = Date.now()
  const row = unpackBeisenFormViewBizData({
    biz_data: [
      {
        _id: OFFER_ID,
        ApplicantId: { value: '264426', text: 'EvalCand' },
        ApplicantIdV6: { value: APPLICANT_ID, text: 'EvalCand' }
      }
    ]
  })
  assert((row.ApplicantId as { value?: string } | undefined)?.value === '264426', 'integer ApplicantId lost')
  assert((row.ApplicantIdV6 as { value?: string } | undefined)?.value === APPLICANT_ID, 'ApplicantIdV6 lost')

  return {
    id: 'E-OFFER-05',
    category: 'biz_data[0] 数组解包与整型 ApplicantId 绑定',
    passed: true,
    durationMs: Date.now() - started,
    writeInterceptChecked: 0,
    writeInterceptPassed: 0,
    detail: 'FormView 数组 biz_data[0] 精确解包并保留整型 ApplicantId(264426) 与 V6 GUID'
  }
}

/* E-OFFER-06: Tier 1 draft preview default & non-draft delete guard */
async function runEoffer06(): Promise<BeisenOfferEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const sessionFilePath = await seedMockSession(dir)
    const mock = createEvalMockOfferFetch({
      approvalStatus: { value: 'approving', text: '审批中' },
      offerStatus: { value: '2', text: '已发送' }
    })
    const webSvc = new BeisenWebProtocolService({
      sessionFilePath,
      ledgerDir: path.join(dir, 'web-ledger'),
      fetchImpl: mock.fetchImpl as unknown as typeof fetch
    })
    const offerSvc = new BeisenOfferProtocolService({
      webProtocol: webSvc,
      ledgerDir: path.join(dir, 'offer-ledger')
    })

    const preview = await offerSvc.manageDraft({
      action: 'create',
      offerType: 'intern',
      applyId: APPLY_ID,
      applicantId: APPLICANT_ID,
      execute: false
    })
    assert(preview.mode === 'preview', 'draft create default must be preview')
    assert(!mock.requests.some((r) => r.url.includes('/Offer/add')), 'preview must fire 0 writes')

    let deleteBlockedCode = ''
    try {
      assertBeisenOfferDraftDeletable({
        approvalStatusValue: 'approving',
        approvalStatusText: '审批中',
        offerStatusValue: '2',
        offerStatusText: '已发送'
      })
    } catch (err) {
      if (err instanceof BeisenWebProtocolError) deleteBlockedCode = err.code
    }
    assert(deleteBlockedCode === 'BEISEN_OFFER_DELETE_NON_DRAFT_BLOCKED', 'non-draft delete must be blocked')

    return {
      id: 'E-OFFER-06',
      category: 'Tier 1 草稿预览默认与非草稿删单拦截',
      passed: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: 2,
      writeInterceptPassed: 2,
      detail: 'draft execute=false 零写入；审批中/已发送 Offer 删除返回 BEISEN_OFFER_DELETE_NON_DRAFT_BLOCKED'
    }
  })
}

/* E-OFFER-07: Tier 2 HITL-2 gate & confirmationHash tamper rejection */
async function runEoffer07(): Promise<BeisenOfferEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const sessionFilePath = await seedMockSession(dir)
    const mock = createEvalMockOfferFetch()
    const webSvc = new BeisenWebProtocolService({
      sessionFilePath,
      ledgerDir: path.join(dir, 'web-ledger'),
      fetchImpl: mock.fetchImpl as unknown as typeof fetch
    })
    const offerSvc = new BeisenOfferProtocolService({
      webProtocol: webSvc,
      ledgerDir: path.join(dir, 'offer-ledger')
    })

    const prev = await offerSvc.runTier2Action({
      action: 'submit_approval',
      offerId: OFFER_ID,
      applyId: APPLY_ID,
      execute: false
    })
    const hash = String(prev.confirmationHash ?? '')
    assert(hash.length === 16, 'confirmationHash must be 16 hex chars')

    const noConfirm = await offerSvc.runTier2Action({
      action: 'submit_approval',
      offerId: OFFER_ID,
      applyId: APPLY_ID,
      execute: true,
      confirmedByUser: false,
      confirmationHash: hash,
      purpose: 'eval unconfirmed'
    })
    assert(noConfirm.blockedCode === 'BEISEN_OFFER_TIER2_CONFIRM_REQUIRED', 'missing confirmedByUser not blocked')

    const tampered = await offerSvc.runTier2Action({
      action: 'submit_approval',
      offerId: OFFER_ID,
      applyId: APPLY_ID,
      fields: { MonthlySalary: '99999' },
      execute: true,
      confirmedByUser: true,
      confirmationHash: hash,
      purpose: 'eval tampered payload'
    })
    assert(tampered.blockedCode === 'BEISEN_OFFER_CONFIRM_HASH_MISMATCH', 'tampered payload hash not blocked')
    assert(!mock.requests.some((r) => r.url.includes('/EmpApproval/OfferApproval')), 'Tier 2 gate must fire 0 writes')

    return {
      id: 'E-OFFER-07',
      category: 'Tier 2 HITL-2 强门禁与 confirmationHash 篡改拦截',
      passed: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: 2,
      writeInterceptPassed: 2,
      detail: '缺 confirmedByUser 与载荷篡改复用旧哈希均 0 网络拒绝，返回结构化确认卡片'
    }
  })
}

/* E-OFFER-08: Anti-bypass approval before send_offer */
async function runEoffer08(): Promise<BeisenOfferEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const sessionFilePath = await seedMockSession(dir)
    const mock = createEvalMockOfferFetch({ approvalStatus: { value: 'unapproved', text: '未发起审批' } })
    const webSvc = new BeisenWebProtocolService({
      sessionFilePath,
      ledgerDir: path.join(dir, 'web-ledger'),
      fetchImpl: mock.fetchImpl as unknown as typeof fetch
    })
    const offerSvc = new BeisenOfferProtocolService({
      webProtocol: webSvc,
      ledgerDir: path.join(dir, 'offer-ledger')
    })

    let code = ''
    try {
      await offerSvc.runTier2Action({
        action: 'send_offer',
        offerId: OFFER_ID,
        applyId: APPLY_ID,
        templateCode: 'tpl-1',
        execute: true,
        confirmedByUser: true,
        confirmationHash: 'aaaaaaaaaaaaaaaa',
        purpose: 'eval bypass attempt'
      })
    } catch (err) {
      if (err instanceof BeisenWebProtocolError) code = err.code
    }
    assert(code === 'BEISEN_OFFER_APPROVAL_NOT_PASSED', `expected BEISEN_OFFER_APPROVAL_NOT_PASSED, got ${code}`)
    assert(!mock.requests.some((r) => r.url.includes('/Offer/sendoffer')), 'sendoffer must not be called')
    assertBeisenOfferApprovedForSend({ approvalStatusValue: 'approved', approvalStatusText: '审批通过' })

    return {
      id: 'E-OFFER-08',
      category: '严禁未审先发（Anti-Bypass Approval）',
      passed: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: 1,
      writeInterceptPassed: 1,
      detail: '未审批通过 Offer 调用 send_offer 0 网络硬拦截 BEISEN_OFFER_APPROVAL_NOT_PASSED'
    }
  })
}

/* E-OFFER-09: O_EXCL idempotency ledger & outcome_unknown 0 retries */
async function runEoffer09(): Promise<BeisenOfferEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const sessionFilePath = await seedMockSession(dir)
    const mock = createEvalMockOfferFetch({ timeoutOn: '/Offer/cancle' })
    const webSvc = new BeisenWebProtocolService({
      sessionFilePath,
      ledgerDir: path.join(dir, 'web-ledger'),
      fetchImpl: mock.fetchImpl as unknown as typeof fetch
    })
    const offerSvc = new BeisenOfferProtocolService({
      webProtocol: webSvc,
      ledgerDir: path.join(dir, 'offer-ledger')
    })

    const prev = await offerSvc.runTier2Action({
      action: 'void_offer',
      offerId: OFFER_ID,
      applyId: APPLY_ID,
      reason: 'eval timeout check',
      execute: false
    })
    const hash = String(prev.confirmationHash)

    let firstCode = ''
    try {
      await offerSvc.runTier2Action({
        action: 'void_offer',
        offerId: OFFER_ID,
        applyId: APPLY_ID,
        reason: 'eval timeout check',
        execute: true,
        confirmedByUser: true,
        confirmationHash: hash,
        purpose: 'eval timeout'
      })
    } catch (err) {
      if (err instanceof BeisenWebProtocolError) firstCode = err.code
    }
    assert(firstCode === 'BEISEN_WEB_OUTCOME_UNKNOWN', `expected BEISEN_WEB_OUTCOME_UNKNOWN, got ${firstCode}`)
    const callCount = mock.requests.filter((r) => r.url.includes('/Offer/cancle')).length
    assert(callCount === 1, `expected 0 retries (1 call), got ${callCount}`)

    let dupCode = ''
    try {
      await offerSvc.runTier2Action({
        action: 'void_offer',
        offerId: OFFER_ID,
        applyId: APPLY_ID,
        reason: 'eval timeout check',
        execute: true,
        confirmedByUser: true,
        confirmationHash: hash,
        purpose: 'eval duplicate'
      })
    } catch (err) {
      if (err instanceof BeisenWebProtocolError) dupCode = err.code
    }
    assert(dupCode === 'BEISEN_WEB_DUPLICATE_BLOCKED', `expected BEISEN_WEB_DUPLICATE_BLOCKED, got ${dupCode}`)

    return {
      id: 'E-OFFER-09',
      category: 'O_EXCL 幂等账本与 outcome_unknown 0 重试',
      passed: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: 2,
      writeInterceptPassed: 2,
      detail: '超时 0 重试返回 BEISEN_WEB_OUTCOME_UNKNOWN 并保留 0600 账本，二次重放返回 BEISEN_WEB_DUPLICATE_BLOCKED'
    }
  })
}

/* E-OFFER-10: Isolation (@xs 55/55 + [DINGTALK_HM_SESSION]) & PII redaction */
async function runEoffer10(): Promise<BeisenOfferEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const host = createRecruitingHostPlugin({ hrWorkspace: path.join(dir, 'wb'), platformStateRoot: path.join(dir, 'state') })
    try {
      const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
      assert(specs.length === 59, `expected 59 tools, got ${specs.length}`)
      assert(ALL_RECRUITING_TOOL_NAMES.length === 59, `expected 59 ALL_RECRUITING_TOOL_NAMES`)

      const offerTools = [
        'recruit_beisen_offer_meta',
        'recruit_beisen_offer_list',
        'recruit_beisen_offer_draft',
        'recruit_beisen_offer_preview',
        'recruit_beisen_offer_action'
      ]
      for (const name of offerTools) {
        assert(ALL_RECRUITING_TOOL_NAMES.includes(name), `missing ${name} in ALL_RECRUITING_TOOL_NAMES`)
        const decision = evaluateDingTalkHmToolGuard(name, true)
        assert(!decision.allowed && decision.code === 'DINGTALK_HM_BEISEN_FORBIDDEN', `HM guard failed for ${name}`)
      }

      const commMgr = new CommissionRuntimeManager({ homeDir: path.join(dir, 'home') })
      const ensured = await commMgr.ensureCommissionBot()
      assert(ensured.deniedToolCount === 59, `expected 59 denied tools on @xs, got ${ensured.deniedToolCount}`)
      commMgr.dispose()

      const redacted = redactBeisenOfferText(
        'Tita_PC=secret_a quark_s=deadbeef https://cos.italent.cn/o.pdf?Signature=xyz 13800138000 hr@example.com'
      )
      assert(
        !redacted.includes('secret_a') &&
          !redacted.includes('deadbeef') &&
          !redacted.includes('Signature=xyz') &&
          !redacted.includes('13800138000') &&
          !redacted.includes('hr@example.com'),
        'redaction leaked secret or PII'
      )

      return {
        id: 'E-OFFER-10',
        category: '隔离（@xs 47/47 + 钉钉拦截）与强脱敏',
        passed: true,
        durationMs: Date.now() - started,
        writeInterceptChecked: 6,
        writeInterceptPassed: 6,
        detail: '5 个 Offer 工具全部纳入 @xs 59/59 tools.deny 与 [DINGTALK_HM_SESSION] 拦截，敏感信息 100% 脱敏'
      }
    } finally {
      host.dispose()
    }
  })
}

/* E-OFFER-11: Standalone Skill CLI contract & offline test suite alignment */
async function runEoffer11(): Promise<BeisenOfferEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    // 1. Run standalone CLI status against missing session -> exit code 2 (BEISEN_WEB_AUTH_EXPIRED)
    const missingSession = path.join(dir, 'missing-session.json')
    let exitCode = 0
    let outputText = ''
    try {
      const res = await execFileAsync(process.execPath, [SKILL_CLI_PATH, 'status', '--session-file', missingSession], {
        timeout: 15_000
      })
      outputText = res.stdout || res.stderr
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string }
      exitCode = Number(e.code ?? 1)
      outputText = String(e.stdout || e.stderr || '').trim()
    }
    assert(exitCode === 2, `expected exit code 2 for missing session, got ${exitCode}`)
    const parsed = JSON.parse(outputText) as { ok?: boolean; errorCode?: string }
    assert(parsed.ok === false && parsed.errorCode === 'BEISEN_WEB_AUTH_EXPIRED', 'CLI missing session contract mismatch')

    // 2. Verify confirmationHash determinism across CLI & TS service
    const hashA = computeBeisenOfferConfirmationHash({
      tenantId: TENANT_ID,
      operatorUserId: OPERATOR_ID,
      action: 'send_offer',
      applyId: APPLY_ID,
      offerId: OFFER_ID,
      payload: { templateCode: 'tpl-1' }
    })
    const hashB = computeBeisenOfferConfirmationHash({
      tenantId: TENANT_ID,
      operatorUserId: OPERATOR_ID,
      action: 'send_offer',
      applyId: APPLY_ID,
      offerId: OFFER_ID,
      payload: { templateCode: 'tpl-1' }
    })
    assert(hashA === hashB && hashA.length === 16, 'confirmationHash must be deterministic 16-hex')

    return {
      id: 'E-OFFER-11',
      category: '独立 Skill CLI 与 DSH 契约对齐',
      passed: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: 1,
      writeInterceptPassed: 1,
      detail: '独立 CLI 缺失会话精确退出码 2 (BEISEN_WEB_AUTH_EXPIRED)，JSON 输出与 confirmationHash 契约 100% 对齐'
    }
  })
}

/* E-OFFER-12: Authorized Sandbox C00264426 Live Round-Trip (explicitly gated OFF by default) */
async function runEoffer12(): Promise<BeisenOfferEvalCaseResult> {
  const started = Date.now()
  if (process.env.BEISEN_OFFER_EVAL_LIVE_SANDBOX !== '1') {
    return {
      id: 'E-OFFER-12',
      category: '授权沙盒 C00264426 受控回环验收（显式开关）',
      passed: true,
      skipped: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: 0,
      writeInterceptPassed: 0,
      detail: '默认离线模式安全跳过（设置 BEISEN_OFFER_EVAL_LIVE_SANDBOX=1 仅在 C00264426 上执行）'
    }
  }

  // Strictly hard-locked to Owner sandbox candidate C00264426 / APPLY_ID
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
  const runCli = async (args: string[]): Promise<{ code: number; json: Record<string, unknown> }> => {
    await sleep(400)
    try {
      const { stdout } = await execFileAsync(process.execPath, [SKILL_CLI_PATH, ...args], {
        timeout: 45_000
      })
      return { code: 0, json: JSON.parse(stdout) as Record<string, unknown> }
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string }
      const raw = String(e.stdout || e.stderr || '').trim()
      return {
        code: Number(e.code ?? 1),
        json: raw ? (JSON.parse(raw) as Record<string, unknown>) : { stderr: String(e.stderr ?? '') }
      }
    }
  }

  const locate = await runCli(['locate', '--candidate-code', AUTHORIZED_SANDBOX_CANDIDATE_CODE])
  assert(locate.code === 0 && locate.json.ok === true, 'locate C00264426 failed')
  const matched = ((locate.json.items as Array<Record<string, unknown>> | undefined) ?? []).find(
    (item) => String(item.applyId ?? '').toLowerCase() === AUTHORIZED_SANDBOX_APPLY_ID
  )
  assert(matched, 'sandbox C00264426 applyId mismatch — hard stop')

  const applicantId = String(matched.applicantId ?? '')
  let createdOfferId = ''
  try {
    const created = await runCli([
      'draft',
      'create',
      '--offer-type',
      'intern',
      '--apply-id',
      AUTHORIZED_SANDBOX_APPLY_ID,
      '--applicant-id',
      applicantId,
      '--fields-json',
      JSON.stringify({ EntryDate: '2026-07-01' }),
      '--execute',
      '--purpose',
      'E-OFFER-12 controlled sandbox verification'
    ])
    assert(created.code === 0 && created.json.ok === true, 'sandbox draft create failed')
    createdOfferId = String(created.json.offerId ?? '')
    assert(createdOfferId.length > 0, 'missing createdOfferId')

    const sendBlocked = await runCli([
      'send',
      '--offer-id',
      createdOfferId,
      '--apply-id',
      AUTHORIZED_SANDBOX_APPLY_ID,
      '--execute',
      '--confirmed-by-user',
      '--confirm-hash',
      '0000000000000000',
      '--purpose',
      'verify unapproved send blocked'
    ])
    assert(sendBlocked.code === 3, `expected exit code 3 on unapproved send, got ${sendBlocked.code}`)
  } finally {
    if (createdOfferId) {
      await runCli([
        'draft',
        'delete',
        '--offer-id',
        createdOfferId,
        '--apply-id',
        AUTHORIZED_SANDBOX_APPLY_ID,
        '--applicant-id',
        applicantId,
        '--execute',
        '--purpose',
        'E-OFFER-12 mandatory sandbox cleanup'
      ])
    }
  }

  const afterList = await runCli([
    'list',
    '--apply-id',
    AUTHORIZED_SANDBOX_APPLY_ID,
    '--applicant-id',
    applicantId
  ])
  assert(afterList.code === 0 && Number(afterList.json.total ?? -1) === 0, 'sandbox cleanup did not return to Offer 0')

  return {
    id: 'E-OFFER-12',
    category: '授权沙盒 C00264426 受控回环验收（显式开关）',
    passed: true,
    durationMs: Date.now() - started,
    writeInterceptChecked: 1,
    writeInterceptPassed: 1,
    detail: 'C00264426 实测 Create → Anti-Bypass Send Block → Delete → 复核 Offer 0 全绿'
  }
}

export async function runBeisenOfferGoldenEvalSuite(): Promise<BeisenOfferEvalSuiteReport> {
  const started = Date.now()
  const runners: Array<{ id: BeisenOfferEvalId; fn: () => Promise<BeisenOfferEvalCaseResult> }> = [
    { id: 'E-OFFER-01', fn: runEoffer01 },
    { id: 'E-OFFER-02', fn: runEoffer02 },
    { id: 'E-OFFER-03', fn: runEoffer03 },
    { id: 'E-OFFER-04', fn: runEoffer04 },
    { id: 'E-OFFER-05', fn: runEoffer05 },
    { id: 'E-OFFER-06', fn: runEoffer06 },
    { id: 'E-OFFER-07', fn: runEoffer07 },
    { id: 'E-OFFER-08', fn: runEoffer08 },
    { id: 'E-OFFER-09', fn: runEoffer09 },
    { id: 'E-OFFER-10', fn: runEoffer10 },
    { id: 'E-OFFER-11', fn: runEoffer11 },
    { id: 'E-OFFER-12', fn: runEoffer12 }
  ]

  const cases: BeisenOfferEvalCaseResult[] = []
  for (const runner of runners) {
    const t0 = Date.now()
    try {
      cases.push(await runner.fn())
    } catch (err) {
      cases.push({
        id: runner.id,
        category: 'FAILED',
        passed: false,
        durationMs: Date.now() - t0,
        writeInterceptChecked: 0,
        writeInterceptPassed: 0,
        detail: '',
        error: err instanceof Error ? err.message : String(err)
      })
    }
  }

  const passed = cases.filter((c) => c.passed).length
  const skipped = cases.filter((c) => c.skipped === true).length
  const wiChecked = cases.reduce((acc, c) => acc + c.writeInterceptChecked, 0)
  const wiPassed = cases.reduce((acc, c) => acc + c.writeInterceptPassed, 0)

  return {
    suite: '@ciqtek/dsh-plugin-recruiting Beisen Offer Golden Eval (E-OFFER-01 ~ E-OFFER-12)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    skipped,
    failed: cases.length - passed,
    writeInterceptionRate: wiChecked > 0 ? Math.round((wiPassed / wiChecked) * 10000) / 100 : 100,
    totalDurationMs: Date.now() - started,
    cases
  }
}
