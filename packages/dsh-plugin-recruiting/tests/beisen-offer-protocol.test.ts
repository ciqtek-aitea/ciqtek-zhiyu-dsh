import { execFile } from 'node:child_process'
import { createCipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'

const execFileAsync = promisify(execFile)
import {
  ALL_RECRUITING_TOOL_NAMES,
  BeisenOfferProtocolService,
  BeisenWebProtocolError,
  BEISEN_OFFER_CHECKLIST_BUCKET_KEYS,
  BEISEN_OFFER_ENUM_DATASOURCES,
  BEISEN_OFFER_NEVER_FABRICATE_GROUPS,
  BEISEN_OFFER_ROUTES,
  BEISEN_OFFER_TYPE_CONFIGS,
  CommissionRuntimeManager,
  assertBeisenOfferApprovedForSend,
  assertBeisenOfferDraftDeletable,
  assertBeisenSchoolOfferFkValid,
  buildBeisenOfferConfirmationChecklist,
  buildRecruitingDshToolSpecs,
  checkBeisenNewContentType,
  classifyBeisenOfferFieldBucket,
  computeBeisenOfferConfirmationHash,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin,
  encodeBeisenOfferBody,
  evaluateDingTalkHmToolGuard,
  redactBeisenOfferText,
  unpackBeisenFormViewBizData,
  type QuarkTablePatch
} from '../src/host/index.js'
import { BeisenWebProtocolService } from '../src/host/services/beisen-web-protocol-service.js'
import { syncBrowserSnapshotToBeisenFile } from '../src/host/services/beisen-web-session-bridge.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')
const SKILL_LIB_DIR = path.join(REPO_ROOT, 'skills', 'beisen-offer', 'scripts', 'lib')

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-beisen-offer-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

const TENANT_ID = 999001
const OPERATOR_ID = 777001
const APPLY_ID = '11111111-2222-3333-4444-555555555501'
const APPLICANT_ID = '11111111-2222-3333-4444-555555555502'
const OFFER_ID = '11111111-2222-3333-4444-555555555509'
const VALID_SCHOOL_OFFER_ID = '11111111-2222-3333-4444-555555555588'
const PROCESS_ID = '11111111-2222-3333-4444-555555555503'
const PHASE_ID = '11111111-2222-3333-4444-555555555504'
const STATUS_ID = '11111111-2222-3333-4444-555555555505'
const TARGET_PHASE_ID = '11111111-2222-3333-4444-555555555506'
const TARGET_STATUS_ID = '11111111-2222-3333-4444-555555555507'

function makeQuarkPolicyBundle() {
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
    policyData: {
      tp: ct.toString('base64')
    }
  }
}

async function seedSessionFile(stateDir: string): Promise<string> {
  const sessionFilePath = path.join(stateDir, 'session.json')
  await syncBrowserSnapshotToBeisenFile({
    filePath: sessionFilePath,
    snapshot: {
      url: 'https://cloud.italent.cn/Recruitment/Index',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [
        {
          name: 'Tita_PC',
          value: 'synthetic-cookie-secret-val',
          domain: '.italent.cn',
          path: '/',
          secure: true,
          httpOnly: true
        },
        {
          name: 'ssn_Tita_PC',
          value: 'synthetic-ssn-secret-val',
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
      operatorName: 'SyntheticHR',
      hookOverride: false,
      rule: [0, 1, 2, 4, 7]
    }
  })
  return sessionFilePath
}

interface MockOfferEnvOptions {
  initialApprovalStatus?: { value: string; text: string }
  initialOfferStatus?: { value: string; text: string }
  timeoutOnUrlSubstring?: string
  initialOffersPresent?: boolean
}

function createMockOfferFetch(options: MockOfferEnvOptions = {}) {
  const quark = makeQuarkPolicyBundle()
  const requests: Array<{ method: string; url: string; contentType: string; body: string }> = []
  let hasDraft = options.initialOffersPresent ?? false
  let approvalStatus = options.initialApprovalStatus ?? { value: 'unapproved', text: '未发起审批' }
  let offerStatus = options.initialOfferStatus ?? { value: '1', text: '未发送' }
  let currentEntryDate = '2026-07-01'
  const currentSalary = '8000'

  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const method = (init?.method ?? 'GET').toUpperCase()
    const headersObj = new Headers(init?.headers)
    const contentType = headersObj.get('content-type') ?? ''
    const body = typeof init?.body === 'string' ? init.body : ''
    requests.push({ method, url, contentType, body })

    if (options.timeoutOnUrlSubstring && url.includes(options.timeoutOnUrlSubstring)) {
      const abortErr = new Error('The operation was aborted due to timeout')
      abortErr.name = 'AbortError'
      throw abortErr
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
    if (url.includes('/Offer/CreateOfferPageInfo')) {
      return new Response(
        JSON.stringify({
          code: 200,
          data: {
            AppName: 'TenantBase',
            IsOpenRecruitOnBoarding: false,
            CreateOfferPageConfig: {
              MetaObjName: 'TenantBase.Offer'
            }
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url.includes('/CoreHrOffer/OfferTableList')) {
      return new Response(
        JSON.stringify({
          code: 200,
          data: {
            total: hasDraft ? 1 : 0,
            biz_data: hasDraft
              ? [
                  {
                    _id: { value: OFFER_ID, text: OFFER_ID },
                    ApplyId: { value: APPLY_ID, text: APPLY_ID },
                    ApplicantId: { value: '264426', text: 'SyntheticCandidate' },
                    ApplicantIdV6: { value: APPLICANT_ID, text: 'SyntheticCandidate' },
                    OfferType: { value: '3', text: '实习Offer' },
                    OfferStatus: offerStatus,
                    ApprovalStatus: approvalStatus,
                    EntryDate: { value: currentEntryDate, text: currentEntryDate },
                    CreatedBy: { value: String(OPERATOR_ID), text: 'SyntheticHR' }
                  }
                ]
              : []
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url.includes('/CheckApplicant/CreateOfferCheck')) {
      return new Response(
        JSON.stringify({
          code: 200,
          data: {
            SuccessCount: 1,
            LockedCount: 0,
            BlackCount: 0,
            EntryControlCount: 0
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url.includes('/CoreHrOffer/CreateDeletedOffer')) {
      return new Response(JSON.stringify({ code: 200, data: { OfferId: OFFER_ID } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (url.includes('/api/v2/UI/FormView')) {
      return new Response(
        JSON.stringify({
          code: 200,
          metaObjName: 'TenantBase.Offer',
          biz_data: [
            {
              _id: OFFER_ID,
              ObjectId: OFFER_ID,
              ApplyId: APPLY_ID,
              ApplicantId: { value: '264426', text: 'SyntheticCandidate' },
              ApplicantIdV6: { value: APPLICANT_ID, text: 'SyntheticCandidate' },
              OfferType: { value: '3', text: '实习Offer' },
              OfferSource: { value: '2', text: '普通招聘' },
              EmployType: { value: '2', text: '实习' },
              OfferStatus: offerStatus,
              ApprovalStatus: approvalStatus,
              EntryDate: { value: currentEntryDate, text: currentEntryDate },
              DepartmentId: { value: '1001', text: '研发中心' },
              MonthlySalary: { value: currentSalary, text: currentSalary },
              MobilePhone: '13800138000',
              Email: 'cand.leak@example.com',
              CreatedBy: { value: String(OPERATOR_ID), text: 'SyntheticHR' }
            }
          ],
          cmps: [
            { cmp_name: 'DepartmentId', title: '入职部门', is_required: true },
            { cmp_name: 'EntryDate', title: '预计入职日期', is_required: true },
            { cmp_name: 'MonthlySalary', title: '实习薪资', is_required: true }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url.includes('/TenantBaseMRest/100000/Offer/add')) {
      hasDraft = true
      const decoded = decodeURIComponent(body.replace(/^dataObject=/, ''))
      const parsed = JSON.parse(decoded) as { metaFields?: Array<{ name: string; value: string }> }
      const ed = parsed.metaFields?.find((f) => f.name === 'EntryDate')?.value
      if (ed) currentEntryDate = ed
      return new Response(JSON.stringify({ code: 200, data: { _id: OFFER_ID } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (url.includes('/TenantBaseMRest/100000/Offer/Update')) {
      const decoded = decodeURIComponent(body.replace(/^dataObject=/, ''))
      const parsed = JSON.parse(decoded) as { metaFields?: Array<{ name: string; value: string }> }
      const ed = parsed.metaFields?.find((f) => f.name === 'EntryDate')?.value
      if (ed) currentEntryDate = ed
      return new Response(JSON.stringify({ code: 200, data: { _id: OFFER_ID } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (url.includes('/mrest/TenantBase/OnBoarding/100000/Offer/delete')) {
      hasDraft = false
      return new Response(JSON.stringify({ code: 200, message: '删除Offer成功', data: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (url.includes('/OfferFrontExt/SendOfferTranslateFormData')) {
      return new Response(
        JSON.stringify({
          code: 200,
          data: {
            OfferTemplateName: '实习生录用通知书',
            CandidateEmail: 'cand.leak@example.com',
            CandidatePhone: '13800138000',
            EntryDate: currentEntryDate,
            DepartmentName: '研发中心'
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url.includes('/TenantBaseMRest/100000/Offer/AutoGeneratePdf')) {
      return new Response(
        JSON.stringify({
          Code: 200,
          PdfFileName: 'offer_preview.pdf',
          ClientUrl: 'https://cos.italent.cn/tmp/offer.pdf?Signature=secret_sig_999&Expires=1999999999',
          DownloadUrl: 'https://cos.italent.cn/tmp/download.pdf?Signature=secret_dl_888'
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url.includes('/ProcessPrediction/StartProcessBeforePrediction')) {
      return new Response(
        JSON.stringify({
          code: 200,
          data: {
            hasProcess: true,
            nodes: [
              { nodeName: '用人部门主管审批', approvers: [{ name: 'DeptLeader' }] },
              { nodeName: 'HRBP复核', approvers: [{ name: 'HrbpReviewer' }] }
            ]
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url.includes('/EmpApproval/OfferApproval')) {
      approvalStatus = { value: 'approving', text: '审批中' }
      return new Response(JSON.stringify({ code: 200, data: { approvalId: 'appr-001' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (url.includes('/TenantBaseMRest/100000/Offer/sendoffer')) {
      offerStatus = { value: '2', text: '已发送' }
      return new Response(JSON.stringify({ code: 200, data: { sent: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (url.includes('/Offer/cancle')) {
      offerStatus = { value: '5', text: '已作废' }
      return new Response(JSON.stringify({ code: 200, data: { voided: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (url.includes('/Offer/transferstatus')) {
      offerStatus = { value: '3', text: '已接受' }
      return new Response(JSON.stringify({ code: 200, data: { transferred: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (url.includes('/TransferPhase/TransferPhaseCheck')) {
      return new Response(JSON.stringify({ code: 200, data: { allow: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (url.includes('/TransferPhase/TransferBatchApply')) {
      return new Response(JSON.stringify({ code: 200, data: { moved: true } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (url.includes('/api/v2/data/datasource')) {
      return new Response(
        JSON.stringify({
          code: 200,
          data: [
            {
              fieldName: 'OfferType',
              data: [
                { value: '1', text: '校招Offer' },
                { value: '2', text: '社招Offer' },
                { value: '3', text: '实习Offer' },
                { value: '4', text: '兼职入职Offer' }
              ]
            }
          ]
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    return new Response(JSON.stringify({ code: 200, data: {} }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  })

  return {
    fetchMock,
    requests,
    setApprovalPassed() {
      approvalStatus = { value: 'approved', text: '审批通过' }
    }
  }
}

describe('BeisenOfferProtocolService & Single-Source Parity (Item #266)', () => {
  it('maintains 100% single-source parity with standalone skills/beisen-offer protocol core', async () => {
    const hashInput = {
      tenantId: TENANT_ID,
      operatorUserId: OPERATOR_ID,
      action: 'send_offer',
      applyId: APPLY_ID,
      offerId: OFFER_ID,
      payload: { templateId: 'tpl-1', notifyEmail: true, monthlySalary: '15000' }
    }
    const samplePaths = [
      BEISEN_OFFER_ROUTES.offerAdd,
      BEISEN_OFFER_ROUTES.offerUpdate,
      BEISEN_OFFER_ROUTES.sendOffer,
      BEISEN_OFFER_ROUTES.offerDelete,
      BEISEN_OFFER_ROUTES.offerApproval,
      BEISEN_OFFER_ROUTES.voidOffer
    ]
    const script = [
      `const proto = await import(${JSON.stringify(pathToFileURL(path.join(SKILL_LIB_DIR, 'offer-protocol.mjs')).href)});`,
      `const quark = await import(${JSON.stringify(pathToFileURL(path.join(SKILL_LIB_DIR, 'quark.mjs')).href)});`,
      `const gate = await import(${JSON.stringify(pathToFileURL(path.join(SKILL_LIB_DIR, 'confirm-gate.mjs')).href)});`,
      `const samplePaths = ${JSON.stringify(samplePaths)};`,
      `const hashInput = ${JSON.stringify(hashInput)};`,
      `process.stdout.write(JSON.stringify({`,
      `  OFFER_ROUTES: proto.OFFER_ROUTES,`,
      `  OFFER_TYPE_CONFIGS: proto.OFFER_TYPE_CONFIGS,`,
      `  OFFER_ENUM_DATASOURCES: proto.OFFER_ENUM_DATASOURCES,`,
      `  OFFER_CHECKLIST_BUCKET_KEYS: proto.OFFER_CHECKLIST_BUCKET_KEYS,`,
      `  OFFER_NEVER_FABRICATE_GROUPS: proto.OFFER_NEVER_FABRICATE_GROUPS,`,
      `  sampleChecklist: proto.buildOfferConfirmationChecklist({ offerType: 'social', fields: [{ name: 'SalaryAmount2AfterFullTime', title: '转正后综合工资', type: 'BC_DigitText', part: '薪酬信息' }, { name: 'POIdEmpAdmin', title: '直线上级', type: 'BC_UserSelect', part: '任职信息' }, { name: 'EntryDate', title: '报道日期', type: 'BC_DateTime', part: '任职信息' }, { name: 'extrenzizonghepingjia_616719_335205929', title: '人资综合评价', type: 'BC_TextArea', part: '人力资源评价' }, { name: 'extsfxygw_616719_848941629', title: '是否需要工位', type: 'BC_RadioList', part: '入职信息' }, { name: 'Name', title: '姓名', type: 'BC_TextBox', part: '基本信息' }] }),`,
      `  contentTypes: samplePaths.map((p) => quark.checkNewContentType(p)),`,
      `  hash: gate.computeOfferConfirmationHash(hashInput)`,
      `}));`
    ].join('\n')

    const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
      timeout: 15_000
    })
    const skillData = JSON.parse(stdout) as {
      OFFER_ROUTES: Record<string, string>
      OFFER_TYPE_CONFIGS: Record<string, Record<string, unknown>>
      OFFER_ENUM_DATASOURCES: Array<Record<string, unknown>>
      OFFER_CHECKLIST_BUCKET_KEYS: string[]
      OFFER_NEVER_FABRICATE_GROUPS: string[]
      sampleChecklist: Record<string, unknown>
      contentTypes: boolean[]
      hash: string
    }

    expect(BEISEN_OFFER_ROUTES).toEqual(skillData.OFFER_ROUTES)
    expect(BEISEN_OFFER_TYPE_CONFIGS).toEqual(skillData.OFFER_TYPE_CONFIGS)
    expect(BEISEN_OFFER_ENUM_DATASOURCES).toEqual(skillData.OFFER_ENUM_DATASOURCES)
    expect(BEISEN_OFFER_CHECKLIST_BUCKET_KEYS).toEqual(skillData.OFFER_CHECKLIST_BUCKET_KEYS)
    expect(BEISEN_OFFER_NEVER_FABRICATE_GROUPS).toEqual(skillData.OFFER_NEVER_FABRICATE_GROUPS)
    expect(
      buildBeisenOfferConfirmationChecklist({
        offerType: 'social',
        fields: [
          { name: 'SalaryAmount2AfterFullTime', title: '转正后综合工资', type: 'BC_DigitText', part: '薪酬信息' },
          { name: 'POIdEmpAdmin', title: '直线上级', type: 'BC_UserSelect', part: '任职信息' },
          { name: 'EntryDate', title: '报道日期', type: 'BC_DateTime', part: '任职信息' },
          { name: 'extrenzizonghepingjia_616719_335205929', title: '人资综合评价', type: 'BC_TextArea', part: '人力资源评价' },
          { name: 'extsfxygw_616719_848941629', title: '是否需要工位', type: 'BC_RadioList', part: '入职信息' },
          { name: 'Name', title: '姓名', type: 'BC_TextBox', part: '基本信息' }
        ]
      })
    ).toEqual(skillData.sampleChecklist)
    expect(samplePaths.map((p) => checkBeisenNewContentType(p))).toEqual(skillData.contentTypes)
    expect(computeBeisenOfferConfirmationHash(hashInput)).toBe(skillData.hash)
  })

  it('enforces checkNewContentType encoding, 4 Offer types, SchoolOffer FK guard, and biz_data[0] array unpack', () => {
    // 1. checkNewContentType case-sensitive regex /(M|D)Rest/
    expect(checkBeisenNewContentType('/TenantBaseMRest/100000/Offer/add')).toBe(true)
    expect(checkBeisenNewContentType('/TenantBaseMRest/100000/Offer/sendoffer')).toBe(true)
    expect(checkBeisenNewContentType('/mrest/TenantBase/OnBoarding/100000/Offer/delete')).toBe(false)
    expect(checkBeisenNewContentType('/tenantbasemrest/100000/EmpApproval/OfferApproval')).toBe(false)

    const encodedForm = encodeBeisenOfferBody('/TenantBaseMRest/100000/Offer/add', { a: 1 })
    expect(encodedForm.contentType).toBe('application/x-www-form-urlencoded')
    expect(encodedForm.wireBody).toBe(`dataObject=${encodeURIComponent('{"a":1}')}`)

    const encodedJson = encodeBeisenOfferBody('/tenantbasemrest/100000/EmpApproval/OfferApproval', { a: 1 })
    expect(encodedJson.contentType).toBe('application/json')
    expect(encodedJson.wireBody).toBe('{"a":1}')

    // 2. 4 Offer types config
    expect(BEISEN_OFFER_TYPE_CONFIGS.social.offerTypeCode).toBe('2')
    expect(BEISEN_OFFER_TYPE_CONFIGS.campus.offerTypeCode).toBe('1')
    expect(BEISEN_OFFER_TYPE_CONFIGS.intern.offerTypeCode).toBe('3')
    expect(BEISEN_OFFER_TYPE_CONFIGS.parttime.offerTypeCode).toBe('4')
    expect(BEISEN_OFFER_TYPE_CONFIGS.parttime.extraSaveQuery).toEqual({ ExtOfferSource: '4' })

    // 3. SchoolOffer FK guard
    expect(() =>
      assertBeisenSchoolOfferFkValid({ OfferSource: '2', SchoolOffer: 'anything' })
    ).toThrowError(BeisenWebProtocolError)
    try {
      assertBeisenSchoolOfferFkValid({ OfferSource: '2', SchoolOffer: VALID_SCHOOL_OFFER_ID })
    } catch (err) {
      expect((err as BeisenWebProtocolError).code).toBe('BEISEN_OFFER_SCHOOL_FK_INVALID')
    }
    expect(() =>
      assertBeisenSchoolOfferFkValid({ OfferSource: '4', SchoolOffer: VALID_SCHOOL_OFFER_ID })
    ).not.toThrow()

    // 4. biz_data[0] array unpack preserves integer ApplicantId
    const unpacked = unpackBeisenFormViewBizData({
      biz_data: [
        {
          _id: OFFER_ID,
          ApplicantId: { value: '264426', text: 'Cand' },
          ApplicantIdV6: { value: APPLICANT_ID, text: 'Cand' }
        }
      ]
    })
    expect(unpacked._id).toBe(OFFER_ID)
    expect((unpacked.ApplicantId as { value: string }).value).toBe('264426')
  })

  it('runs Tier 1 draft create/update/preview/delete with preview-first default, non-draft delete guard, and redaction', async () => {
    const dir = await makeTempDir()
    const sessionFilePath = await seedSessionFile(dir)
    const { fetchMock, requests } = createMockOfferFetch()

    const webSvc = new BeisenWebProtocolService({
      sessionFilePath,
      ledgerDir: path.join(dir, 'web-ledger'),
      fetchImpl: fetchMock as unknown as typeof fetch
    })
    const offerSvc = new BeisenOfferProtocolService({
      webProtocol: webSvc,
      ledgerDir: path.join(dir, 'offer-ledger')
    })

    // Preview draft create (execute=false) => 0 write calls + grouped confirmationChecklist
    const previewRes = await offerSvc.manageDraft({
      action: 'create',
      offerType: 'intern',
      applyId: APPLY_ID,
      applicantId: APPLICANT_ID,
      fields: { EntryDate: '2026-07-15', MonthlySalary: '6000' },
      execute: false
    })
    expect(previewRes.mode).toBe('preview')
    expect(previewRes.confirmationChecklist).toBeDefined()
    expect(
      (previewRes.confirmationChecklist as { neverFabricateGroups?: string[] }).neverFabricateGroups
    ).toEqual([...BEISEN_OFFER_NEVER_FABRICATE_GROUPS])
    expect(requests.some((r) => r.url.includes('/Offer/add'))).toBe(false)
    expect(requests.some((r) => r.url.includes('/CreateDeletedOffer'))).toBe(false)

    // Execute draft create => CreateDeletedOffer -> FormView -> Offer/add (form-urlencoded + quark_s) -> readback
    const created = await offerSvc.manageDraft({
      action: 'create',
      offerType: 'intern',
      applyId: APPLY_ID,
      applicantId: APPLICANT_ID,
      fields: { EntryDate: '2026-07-15', MonthlySalary: '6000' },
      execute: true,
      purpose: 'unit test draft create'
    })
    expect(created.mode).toBe('executed')
    expect(created.offerId).toBe(OFFER_ID)
    expect(
      (created.readback as { createdByMatchesCurrentHR?: boolean } | undefined)
        ?.createdByMatchesCurrentHR
    ).toBe(true)

    const addReq = requests.find((r) => r.url.includes('/TenantBaseMRest/100000/Offer/add'))
    expect(addReq).toBeDefined()
    expect(addReq?.contentType).toBe('application/x-www-form-urlencoded')
    expect(addReq?.url).toContain('quark_s=')
    expect(addReq?.body.startsWith('dataObject=')).toBe(true)

    // Update draft
    const updated = await offerSvc.manageDraft({
      action: 'update',
      offerId: OFFER_ID,
      offerType: 'intern',
      fields: { EntryDate: '2026-08-01' },
      execute: true,
      purpose: 'unit test draft update'
    })
    expect(updated.mode).toBe('executed')
    expect(
      (updated.readback as { summary?: { entryDate?: string } } | undefined)?.summary?.entryDate
    ).toBe('2026-08-01')

    // Preview letter vars + PDF preview => zero temp signed URL or PII leaks
    const letterPreview = await offerSvc.previewOrPredict({
      action: 'letter_vars',
      offerId: OFFER_ID
    })
    expect(Number(letterPreview.translatedVariableCount ?? 0)).toBeGreaterThan(0)
    expect(JSON.stringify(letterPreview)).not.toContain('cand.leak@example.com')
    expect(JSON.stringify(letterPreview)).not.toContain('13800138000')

    const pdfPreview = await offerSvc.previewOrPredict({
      action: 'pdf_preview',
      offerId: OFFER_ID
    })
    expect(pdfPreview.ok).toBe(true)
    expect(JSON.stringify(pdfPreview)).not.toContain('secret_sig_999')
    expect(JSON.stringify(pdfPreview)).not.toContain('Signature=')

    // Approver prediction
    const predicted = await offerSvc.previewOrPredict({
      action: 'predict_approvers',
      offerId: OFFER_ID
    })
    expect(predicted.ok).toBe(true)
    expect(
      (predicted.prediction as { readOnly?: boolean } | undefined)?.readOnly
    ).toBe(true)

    // Guard: non-draft delete must be blocked locally
    expect(() =>
      assertBeisenOfferDraftDeletable({
        approvalStatusValue: 'approving',
        approvalStatusText: '审批中',
        offerStatusValue: '1',
        offerStatusText: '未发送'
      })
    ).toThrowError(BeisenWebProtocolError)

    // Delete draft cleanly and verify Offer 0
    const deleted = await offerSvc.manageDraft({
      action: 'delete',
      offerId: OFFER_ID,
      applyId: APPLY_ID,
      applicantId: APPLICANT_ID,
      execute: true,
      purpose: 'unit test cleanup'
    })
    expect(deleted.mode).toBe('executed')
    expect(
      (deleted.readback as { offerListTotal?: number } | undefined)?.offerListTotal
    ).toBe(0)
  })

  it('enforces Tier 2 HITL-2 confirmationHash, anti-bypass approval gate, O_EXCL duplicate block, and 0-retry timeout', async () => {
    const dir = await makeTempDir()
    const sessionFilePath = await seedSessionFile(dir)
    const mockEnv = createMockOfferFetch({ initialOffersPresent: true })

    const webSvc = new BeisenWebProtocolService({
      sessionFilePath,
      ledgerDir: path.join(dir, 'web-ledger'),
      fetchImpl: mockEnv.fetchMock as unknown as typeof fetch
    })
    const offerSvc = new BeisenOfferProtocolService({
      webProtocol: webSvc,
      ledgerDir: path.join(dir, 'offer-ledger')
    })

    // 1. Preview submit_approval -> returns deterministic confirmationHash, 0 writes
    const previewSubmit = await offerSvc.runTier2Action({
      action: 'submit_approval',
      offerId: OFFER_ID,
      applyId: APPLY_ID,
      execute: false
    })
    expect(previewSubmit.mode).toBe('preview')
    expect(String(previewSubmit.confirmationHash ?? '')).toHaveLength(16)
    expect(mockEnv.requests.some((r) => r.url.includes('/EmpApproval/OfferApproval'))).toBe(false)

    // 2. Execute without confirmedByUser=true -> BEISEN_OFFER_TIER2_CONFIRM_REQUIRED (0 writes)
    const unconfirmed = await offerSvc.runTier2Action({
      action: 'submit_approval',
      offerId: OFFER_ID,
      applyId: APPLY_ID,
      execute: true,
      confirmedByUser: false,
      confirmationHash: String(previewSubmit.confirmationHash),
      purpose: 'test unconfirmed'
    })
    expect(unconfirmed.ok).toBe(false)
    expect(unconfirmed.mode).toBe('hitl_blocked')
    expect(unconfirmed.blockedCode).toBe('BEISEN_OFFER_TIER2_CONFIRM_REQUIRED')

    // 3. Tampered payload / wrong hash -> BEISEN_OFFER_CONFIRM_HASH_MISMATCH (0 writes)
    const mismatch = await offerSvc.runTier2Action({
      action: 'submit_approval',
      offerId: OFFER_ID,
      applyId: APPLY_ID,
      execute: true,
      confirmedByUser: true,
      confirmationHash: '0000000000000000',
      purpose: 'test hash mismatch'
    })
    expect(mismatch.ok).toBe(false)
    expect(mismatch.mode).toBe('hitl_blocked')
    expect(mismatch.blockedCode).toBe('BEISEN_OFFER_CONFIRM_HASH_MISMATCH')
    expect(mockEnv.requests.some((r) => r.url.includes('/EmpApproval/OfferApproval'))).toBe(false)

    // 4. Anti-bypass: send_offer before approval passed MUST fail on both preview & execute
    expect(() =>
      assertBeisenOfferApprovedForSend({
        approvalStatusValue: 'unapproved',
        approvalStatusText: '未发起审批'
      })
    ).toThrowError(BeisenWebProtocolError)
    await expect(
      offerSvc.runTier2Action({
        action: 'send_offer',
        offerId: OFFER_ID,
        applyId: APPLY_ID,
        templateCode: 'tpl-001',
        execute: false
      })
    ).rejects.toMatchObject({ code: 'BEISEN_OFFER_APPROVAL_NOT_PASSED' })
    await expect(
      offerSvc.runTier2Action({
        action: 'send_offer',
        offerId: OFFER_ID,
        applyId: APPLY_ID,
        templateCode: 'tpl-001',
        execute: true,
        confirmedByUser: true,
        confirmationHash: 'aaaaaaaaaaaaaaaa',
        purpose: 'test unapproved send'
      })
    ).rejects.toMatchObject({ code: 'BEISEN_OFFER_APPROVAL_NOT_PASSED' })

    // 5. After approval passes, send_offer executes ONCE; second call hits O_EXCL BEISEN_WEB_DUPLICATE_BLOCKED
    mockEnv.setApprovalPassed()
    const previewSendApproved = await offerSvc.runTier2Action({
      action: 'send_offer',
      offerId: OFFER_ID,
      applyId: APPLY_ID,
      templateCode: 'tpl-001',
      execute: false
    })
    const sent = await offerSvc.runTier2Action({
      action: 'send_offer',
      offerId: OFFER_ID,
      applyId: APPLY_ID,
      templateCode: 'tpl-001',
      execute: true,
      confirmedByUser: true,
      confirmationHash: String(previewSendApproved.confirmationHash),
      purpose: 'unit test send approved offer'
    })
    expect(sent.mode).toBe('executed')
    const ledgerFiles = await fs.readdir(offerSvc.getLedgerDir())
    expect(ledgerFiles.length).toBeGreaterThanOrEqual(1)
    const stat = await fs.stat(path.join(offerSvc.getLedgerDir(), ledgerFiles[0]!))
    expect(stat.mode & 0o777).toBe(0o600)

    await expect(
      offerSvc.runTier2Action({
        action: 'send_offer',
        offerId: OFFER_ID,
        applyId: APPLY_ID,
        templateCode: 'tpl-001',
        execute: true,
        confirmedByUser: true,
        confirmationHash: String(previewSendApproved.confirmationHash),
        purpose: 'duplicate send attempt'
      })
    ).rejects.toMatchObject({ code: 'BEISEN_WEB_DUPLICATE_BLOCKED' })

    // 6. Timeout on Tier 2 write => BEISEN_WEB_OUTCOME_UNKNOWN with 0 retries + ledger preserved
    const timeoutDir = await makeTempDir('dsh-offer-timeout-')
    const timeoutSession = await seedSessionFile(timeoutDir)
    const timeoutMock = createMockOfferFetch({
      initialOffersPresent: true,
      timeoutOnUrlSubstring: '/Offer/cancle'
    })
    const timeoutWeb = new BeisenWebProtocolService({
      sessionFilePath: timeoutSession,
      ledgerDir: path.join(timeoutDir, 'web-ledger'),
      fetchImpl: timeoutMock.fetchMock as unknown as typeof fetch
    })
    const timeoutOffer = new BeisenOfferProtocolService({
      webProtocol: timeoutWeb,
      ledgerDir: path.join(timeoutDir, 'offer-ledger')
    })
    const voidPreview = await timeoutOffer.runTier2Action({
      action: 'void_offer',
      offerId: OFFER_ID,
      applyId: APPLY_ID,
      reason: 'candidate withdrew',
      execute: false
    })
    await expect(
      timeoutOffer.runTier2Action({
        action: 'void_offer',
        offerId: OFFER_ID,
        applyId: APPLY_ID,
        reason: 'candidate withdrew',
        execute: true,
        confirmedByUser: true,
        confirmationHash: String(voidPreview.confirmationHash),
        purpose: 'test void timeout'
      })
    ).rejects.toMatchObject({ code: 'BEISEN_WEB_OUTCOME_UNKNOWN' })
    const voidCalls = timeoutMock.requests.filter((r) => r.url.includes('/Offer/cancle'))
    expect(voidCalls).toHaveLength(1)

    // Repeat after timeout must be blocked by preserved ledger
    await expect(
      timeoutOffer.runTier2Action({
        action: 'void_offer',
        offerId: OFFER_ID,
        applyId: APPLY_ID,
        reason: 'candidate withdrew',
        execute: true,
        confirmedByUser: true,
        confirmationHash: String(voidPreview.confirmationHash),
        purpose: 'test void timeout repeat'
      })
    ).rejects.toMatchObject({ code: 'BEISEN_WEB_DUPLICATE_BLOCKED' })

    // 7. enter_official_hire preview builds hash without firing TransferBatchApply
    const hirePreview = await offerSvc.runTier2Action({
      action: 'enter_official_hire',
      applyId: APPLY_ID,
      applicantId: APPLICANT_ID,
      processId: PROCESS_ID,
      beforePhaseId: PHASE_ID,
      beforeStatusId: STATUS_ID,
      targetPhaseId: TARGET_PHASE_ID,
      targetStatusId: TARGET_STATUS_ID,
      execute: false
    })
    expect(hirePreview.mode).toBe('preview')
    expect(String(hirePreview.confirmationHash ?? '')).toHaveLength(16)
    expect(mockEnv.requests.some((r) => r.url.includes('/TransferBatchApply'))).toBe(false)
  })

  it('registers all 5 Offer tools in DSH with 55-tool @xs isolation, [DINGTALK_HM_SESSION] hard block, and OpenAPI Offer block intact', async () => {
    const dir = await makeTempDir('dsh-offer-isolation-')
    const host = createRecruitingHostPlugin({ hrWorkspace: path.join(dir, 'wb') })
    try {
      const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
      const offerTools = [
        'recruit_beisen_offer_meta',
        'recruit_beisen_offer_list',
        'recruit_beisen_offer_draft',
        'recruit_beisen_offer_preview',
        'recruit_beisen_offer_action'
      ]
      expect(specs).toHaveLength(55)
      expect(ALL_RECRUITING_TOOL_NAMES).toHaveLength(55)
      for (const toolName of offerTools) {
        expect(specs.find((t) => t.name === toolName)).toBeDefined()
        expect(ALL_RECRUITING_TOOL_NAMES).toContain(toolName)
        expect(evaluateDingTalkHmToolGuard(toolName, true)).toMatchObject({
          allowed: false,
          code: 'DINGTALK_HM_BEISEN_FORBIDDEN'
        })
      }

      const commMgr = new CommissionRuntimeManager({ homeDir: path.join(dir, 'home') })
      const ensured = await commMgr.ensureCommissionBot()
      expect(ensured.deniedToolCount).toBe(55)
      commMgr.dispose()

      // OpenAPI Offer write remains permanently hard-blocked
      const beisenCall = specs.find((t) => t.name === 'recruit_beisen_call')!
      const blocked = (await beisenCall.execute(
        {
          action: 'CreateOfferInfo',
          params: {},
          executeWrite: true,
          confirmedByUser: true
        },
        {} as never
      )) as Record<string, unknown>
      expect(blocked.ok).toBe(false)
      expect(blocked.mode).toBe('hard_blocked')
      expect(JSON.stringify(blocked)).toContain('recruit_beisen_offer_')

      // Text redaction removes cookies, quark_s, signed URLs, phones, emails
      const redacted = redactBeisenOfferText(
        'Tita_PC=secret123 quark_s=deadbeef https://cos.italent.cn/x.pdf?Signature=abc&Expires=999 13800138000 user@example.com'
      )
      expect(redacted).not.toContain('secret123')
      expect(redacted).not.toContain('deadbeef')
      expect(redacted).not.toContain('Signature=abc')
      expect(redacted).not.toContain('13800138000')
      expect(redacted).not.toContain('user@example.com')
    } finally {
      host.dispose()
    }
  })

  it('buckets all 43 social Offer required fields and all 4 Offer types cleanly with neverFabricateGroups', () => {
    const social43 = [
      { part: '招聘信息', name: 'ApplicantPosition', title: '应聘职位', type: 'BC_TextBox' },
      { part: '招聘信息', name: 'RecruitmentRequirement', title: '招聘需求', type: 'BC_LookUpV2' },
      { part: '基本信息', name: 'UserID', title: '实习生', type: 'BC_UserSelect' },
      { part: '基本信息', name: 'Name', title: '姓名', type: 'BC_TextBox' },
      { part: '基本信息', name: 'BackupMail', title: '个人邮箱', type: 'BC_TextBox' },
      { part: '基本信息', name: 'Age', title: '年龄', type: 'BC_DigitText' },
      { part: '基本信息', name: 'WorkYearTotal', title: '工龄（年）', type: 'BC_DigitText' },
      { part: '基本信息', name: 'EducationLevel', title: '最高学历', type: 'BC_DropDownList' },
      { part: '基本信息', name: 'Major', title: '专业', type: 'BC_TextBox' },
      { part: '基本信息', name: 'RegistAddress', title: '籍贯', type: 'BC_PopArea' },
      { part: '基本信息', name: 'MarryCategory', title: '婚姻状况', type: 'BC_DropDownList' },
      { part: '基本信息', name: 'extneituidengji_616719_1972059539', title: '内推等级', type: 'BC_DropDownList' },
      { part: '人力资源评价', name: 'extlizhiyuanyin_616719_1477523536', title: '离职原因', type: 'BC_TextBox' },
      { part: '人力资源评价', name: 'extxianyouxinchou_616719_1118704457', title: '现有薪酬', type: 'BC_TextBox' },
      { part: '人力资源评价', name: 'extqiwangxinchou_616719_195199113', title: '期望薪酬', type: 'BC_TextBox' },
      { part: '人力资源评价', name: 'extxianjuzhudi_616719_2001659651', title: '现居住地', type: 'BC_TextBox' },
      { part: '人力资源评价', name: 'extjianlizhenshixing_616719_1733041538', title: '简历真实性', type: 'BC_TextBox' },
      { part: '人力资源评价', name: 'extpinhangpanduan_616719_1669275576', title: '品行判断', type: 'BC_TextBox' },
      { part: '人力资源评价', name: 'extWJJHGTZHPD_616719_1405065452', title: '问卷结合沟通综合判断', type: 'BC_TextBox' },
      { part: '人力资源评价', name: 'extqiuzhiyixiangdu_616719_15684572', title: '求职意向度', type: 'BC_TextBox' },
      { part: '人力资源评价', name: 'exthouxuanrenhexinguanzhudian_616719_1313120667', title: '候选人核心关注点', type: 'BC_TextBox' },
      { part: '人力资源评价', name: 'extyugongsijuli_616719_1988188302', title: '与公司距离', type: 'BC_DropDownList' },
      { part: '人力资源评价', name: 'extZZSFYXJHXZ_616719_700036829', title: '住址是否影响机会选择', type: 'BC_RadioList' },
      { part: '人力资源评价', name: 'extrenzizonghepingjia_616719_335205929', title: '人资综合评价', type: 'BC_TextArea' },
      { part: '用人部门面试', name: 'extyongrenbumenmianshipingjiaguan_616719_845758259', title: '用人部门面试评价官', type: 'BC_UserSelect' },
      { part: '任职信息', name: 'OIdDepartment', title: '录用部门', type: 'BC_SingleDepartment' },
      { part: '任职信息', name: 'EntryDate', title: '报道日期', type: 'BC_DateTime' },
      { part: '任职信息', name: 'OIdJobPost', title: '职务', type: 'BC_DropDownList' },
      { part: '任职信息', name: 'Place', title: '工作地点', type: 'BC_PopArea' },
      { part: '任职信息', name: 'extbaodaodizhi_616719_1724608404', title: '报到地址', type: 'BC_DropDownList' },
      { part: '任职信息', name: 'IsHaveProbation', title: '是否有试用期', type: 'BC_DropDownList' },
      { part: '任职信息', name: 'POIdEmpAdmin', title: '直线上级', type: 'BC_UserSelect' },
      { part: '任职信息', name: 'extxfxybd_616719_1878736585', title: '是否需要内审背调', type: 'BC_RadioList' },
      { part: '任职信息', name: 'extbumenfuzeren_616719_1864949347', title: '部门负责人', type: 'BC_UserSelect' },
      { part: '任职信息', name: 'extyijibumenfuzeren1_616719_1136864328', title: '一级部门负责人', type: 'BC_UserSelect' },
      { part: '任职信息', name: 'extfenguanlingdao_616719_1534770376', title: '分管领导', type: 'BC_UserSelect' },
      { part: '任职信息', name: 'extkaohezhouqi_616719_1308383453', title: '转正后考核周期', type: 'BC_DropDownList' },
      { part: '薪酬信息', name: 'extshifouyounianzhongjiang_616719_733382948', title: '是否有年终奖', type: 'BC_RadioList' },
      { part: '薪酬信息', name: 'SalaryAmount2BeforeFullTime', title: '转正前综合工资', type: 'BC_DigitText' },
      { part: '薪酬信息', name: 'SalaryAmount2AfterFullTime', title: '转正后综合工资', type: 'BC_DigitText' },
      { part: '入职信息', name: 'extsfxygw_616719_848941629', title: '是否需要工位', type: 'BC_RadioList' },
      { part: '入职信息', name: 'extsfxydn_616719_934304774', title: '是否需要电脑', type: 'BC_RadioList' },
      { part: '入职信息', name: 'extsfxyxsq_616719_341030094', title: '是否需要显示器', type: 'BC_RadioList' }
    ]

    const socialChecklist = buildBeisenOfferConfirmationChecklist({ offerType: 'social', fields: social43 })
    expect(socialChecklist.totalFields).toBe(43)
    expect(socialChecklist.neverFabricateGroups).toEqual([
      'compensation_must_confirm',
      'approvers_reporting_must_confirm',
      'onboarding_terms_must_confirm'
    ])
    expect(socialChecklist.counts).toEqual({
      auto_prefilled_verify: 14,
      compensation_must_confirm: 3,
      approvers_reporting_must_confirm: 5,
      onboarding_terms_must_confirm: 6,
      hr_evaluation_ai_draftable: 12,
      it_resources_default_confirm: 3
    })
    expect(socialChecklist.summaryLines[0]).toContain('社招Offer')
    expect(socialChecklist.summaryLines.length).toBe(7)

    // Verify campus / intern / parttime specific fields
    expect(classifyBeisenOfferFieldBucket({ name: 'Gender', title: '性别' })).toBe('auto_prefilled_verify')
    expect(classifyBeisenOfferFieldBucket({ name: 'SchoolOffer', title: '校招Offer' })).toBe('auto_prefilled_verify')
    expect(classifyBeisenOfferFieldBucket({ name: 'SalaryAmount4', title: '日薪' })).toBe('compensation_must_confirm')
    expect(classifyBeisenOfferFieldBucket({ name: 'OfferType', title: 'Offer类型' })).toBe('onboarding_terms_must_confirm')
    expect(classifyBeisenOfferFieldBucket({ name: 'ContactLength', title: '合同期限（月）' })).toBe('onboarding_terms_must_confirm')
  })
})
