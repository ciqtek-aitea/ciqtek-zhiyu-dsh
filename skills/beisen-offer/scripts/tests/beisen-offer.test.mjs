import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { runCli } from '../beisen-offer.mjs'
import { BeisenSignedHttpClient } from '../lib/client.mjs'
import {
  assertOfferApprovedForSend,
  assertOfferDraftDeletable,
  assertSchoolOfferFkValid,
  computeOfferConfirmationHash
} from '../lib/confirm-gate.mjs'
import {
  BeisenOfferProtocolClient,
  OFFER_CHECKLIST_BUCKET_KEYS,
  OFFER_NEVER_FABRICATE_GROUPS,
  OFFER_ROUTES,
  OFFER_TYPE_CONFIGS,
  buildMetaFieldsFromBizAndOverrides,
  buildOfferConfirmationChecklist,
  classifyOfferFieldBucket,
  resolveOfferTypeConfig,
  unpackFormViewBizData
} from '../lib/offer-protocol.mjs'
import {
  checkNewContentType,
  decodeQuarkPolicy,
  encodeBeisenRequestBody,
  signQuarkRequest
} from '../lib/quark.mjs'
import { redactObject, redactText } from '../lib/redact.mjs'
import {
  computeHostFingerprint,
  importBeisenCookiesToFile,
  readBeisenSessionFileReadOnly
} from '../lib/session.mjs'

const tempDirs = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeEncryptedQuarkFixture() {
  const key = randomBytes(32)
  const iv = randomBytes(16)
  const tablePatch = {
    t: Array.from({ length: 10 }, (_, i) => `slot_${i}`),
    p: [0, 1, 2, -1, 3, -1, -1, 4],
    l: 600
  }
  const cipher = createCipheriv('aes-256-cbc', key, iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(tablePatch), 'utf8'), cipher.final()])
  return {
    keyResponse: {
      p: `${key.toString('base64')}${iv.toString('base64')}`,
      vt: 'v-test-1',
      tl: 600,
      uid: 900001,
      tid: 616719
    },
    policyResponse: { tp: ct.toString('base64') },
    tablePatch
  }
}

function makeFakeSession(overrides = {}) {
  return {
    schemaVersion: 1,
    source: 'test',
    hostFingerprint: computeHostFingerprint(),
    updatedAt: new Date().toISOString(),
    origin: 'https://cloud.italent.cn',
    userAgent: 'Mozilla/5.0 Chrome/131.0.0.0',
    referer: 'https://cloud.italent.cn/',
    identity: {
      tenantId: 616719,
      operatorUserId: 900001,
      operatorName: 'TestHR'
    },
    quarkRuntimeCheck: { rule: [0, 1, 2, 4, 7], hookOverride: false },
    cookies: [
      {
        name: 'Tita_PC',
        value: 'synthetic_cookie_val',
        domain: 'italent.cn',
        path: '/',
        hostOnly: false,
        secure: true,
        httpOnly: true
      }
    ],
    sha256: '0'.repeat(64),
    ...overrides
  }
}

function jsonResp(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

const APPLY_ID = '7e43b380-ccef-4ad5-8558-6231a8d37d4f'
const APPLICANT_ID = '2ff34091-bf6e-47ea-8d09-cc009d9a70fe'
const OFFER_ID = '4735b13e-4f8e-49c6-bc85-b76c96355fb1'
const PHASE_ID = 'e6004e27-4dd9-4e97-9b5e-13b14c1f4ea7'

describe('M1 Standalone beisen-offer Skill (Offline Zero-Network Suite)', () => {
  it('1. checkNewContentType & Quark signing encode MRest form-urlencoded vs mrest JSON accurately', () => {
    assert.equal(checkNewContentType(OFFER_ROUTES.offerAdd), true)
    assert.equal(checkNewContentType(OFFER_ROUTES.offerUpdate), true)
    assert.equal(checkNewContentType(OFFER_ROUTES.sendOffer), true)
    assert.equal(checkNewContentType(OFFER_ROUTES.transferOfferStatus), true)
    assert.equal(checkNewContentType(OFFER_ROUTES.offerDelete), false)
    assert.equal(checkNewContentType(OFFER_ROUTES.offerApproval), false)

    const payload = { id: OFFER_ID, formState: 'create', metaFields: [{ name: 'OfferType', value: '3' }] }
    const encForm = encodeBeisenRequestBody(OFFER_ROUTES.offerAdd, payload)
    assert.equal(encForm.contentType, 'application/x-www-form-urlencoded')
    assert.ok(encForm.wireBody.startsWith('dataObject='))
    assert.deepEqual(JSON.parse(decodeURIComponent(encForm.wireBody.slice('dataObject='.length))), payload)

    const encJson = encodeBeisenRequestBody(OFFER_ROUTES.offerDelete, {})
    assert.equal(encJson.contentType, 'application/json')
    assert.equal(encJson.wireBody, '{}')

    const fx = makeEncryptedQuarkFixture()
    const decoded = decodeQuarkPolicy(fx.keyResponse, fx.policyResponse)
    assert.deepEqual(decoded, fx.tablePatch)
    const sig = signQuarkRequest({
      userid: 900001,
      tenantid: 616719,
      tablePatch: decoded,
      uri: OFFER_ROUTES.offerAdd,
      search: new URLSearchParams('app=TenantBase&source=recruit'),
      body: encForm.wireBody
    })
    assert.match(sig, /^[0-9a-f]{64}$/)
  })

  it('2. Resolves all 4 Offer types (social/campus/intern/parttime) and enforces SchoolOffer FK guard', () => {
    assert.equal(resolveOfferTypeConfig('社招').viewName, OFFER_TYPE_CONFIGS.social.viewName)
    assert.equal(resolveOfferTypeConfig('1').viewName, OFFER_TYPE_CONFIGS.campus.viewName)
    assert.equal(resolveOfferTypeConfig('intern').offerTypeCode, '3')
    assert.equal(resolveOfferTypeConfig('兼职入职').extraSaveQuery.ExtOfferSource, '4')
    assert.throws(() => resolveOfferTypeConfig('unknown'), /不支持的 Offer 类型/)

    assert.doesNotThrow(() => assertSchoolOfferFkValid({ OfferSource: '2', SchoolOffer: '' }))
    assert.doesNotThrow(() => assertSchoolOfferFkValid({ OfferSource: '4', SchoolOffer: OFFER_ID }))
    assert.throws(
      () => assertSchoolOfferFkValid({ OfferSource: '2', SchoolOffer: 'fake-fk' }),
      (err) => err.code === 'BEISEN_OFFER_SCHOOL_FK_INVALID' && err.exitCode === 3
    )
    assert.throws(
      () => assertSchoolOfferFkValid({ OfferSource: '4', SchoolOffer: 'not-a-guid' }),
      (err) => err.code === 'BEISEN_OFFER_SCHOOL_FK_INVALID'
    )
  })

  it('3. Unpacks array biz_data[0], preserves integer ApplicantId, and reports missing required fields', () => {
    const formView = {
      sub_cmps: [
        {
          cmp_type: 'FormPart',
          cmp_data: { title: '招聘信息' },
          sub_cmps: [
            { cmp_name: 'TenantBaseOffer_ApplicantPosition', cmp_type: 'BC_TextBox', cmp_data: { field_name: 'ApplicantPosition', title: '应聘职位', required: true } },
            { cmp_name: 'TenantBaseOffer_EntryDate', cmp_type: 'BC_DateTime', cmp_data: { field_name: 'EntryDate', title: '报道日期', required: true } },
            { cmp_name: 'TenantBaseOffer_SchoolOffer', cmp_type: 'BC_TextBox', cmp_data: { field_name: 'SchoolOffer', title: '校招Offer', required: true } }
          ]
        }
      ],
      biz_data: [
        {
          _id: { value: OFFER_ID, text: OFFER_ID },
          ApplicantId: { value: '264426', text: '264426' },
          ApplicantPosition: { value: '精益实习生', text: '精益实习生' },
          OfferSource: { value: '2', text: '新增人员' }
        }
      ]
    }
    const unpacked = unpackFormViewBizData(formView)
    assert.equal(unpacked.ApplicantId.value, '264426')
    const built = buildMetaFieldsFromBizAndOverrides(formView, { SalaryAmount4: '200' })
    assert.equal(built.merged.ApplicantId.value, '264426')
    assert.deepEqual(
      built.missingRequiredFields.map((f) => f.name),
      ['EntryDate']
    )
  })

  it('4. Draft create/update/delete + preview/predict flow works end-to-end with mocked fetch and strict redaction', async () => {
    const tmpDir = await makeTempDir('beisen-offer-m1-')
    const fx = makeEncryptedQuarkFixture()
    const calls = []
    let currentRemark = 'INIT'
    let existsInList = false

    const fetchImpl = async (input, init) => {
      const url = new URL(String(input))
      calls.push({
        method: init?.method || 'GET',
        path: url.pathname,
        contentType: init?.headers?.['content-type'] || null,
        body: init?.body ? String(init.body) : null,
        hasQuarkSig: url.searchParams.has('quark_s')
      })
      if (url.pathname === '/quark/s/k') return jsonResp({ Data: fx.keyResponse })
      if (url.pathname === '/quark/s/tp') return jsonResp({ Data: fx.policyResponse })
      if (url.pathname === OFFER_ROUTES.createOfferCheck) {
        return jsonResp({ Code: 200, Data: { IsOpen: true, SuccessCount: 1, LockedCount: 0, BlackCount: 0, EntryControlCount: 0 } })
      }
      if (url.pathname === OFFER_ROUTES.createDeletedOffer) {
        return jsonResp({ Code: 200, Data: { IsSuccess: true, OfferId: OFFER_ID } })
      }
      if (url.pathname === OFFER_ROUTES.formView) {
        return jsonResp({
          sub_cmps: [
            { cmp_name: 'TenantBaseOffer_EntryDate', cmp_type: 'BC_DateTime', cmp_data: { field_name: 'EntryDate', title: '报道日期', required: true } },
            { cmp_name: 'TenantBaseOffer_Remark', cmp_type: 'BC_TextArea', cmp_data: { field_name: 'Remark', title: '备注', required: false } }
          ],
          biz_data: [
            {
              _id: { value: OFFER_ID, text: OFFER_ID },
              ApplicantId: { value: '264426', text: '264426' },
              CreatedBy: { value: '900001', text: 'TestHR' },
              OfferStatus: { value: '1', text: '待发offer' },
              OfferType: { value: '3', text: '实习' },
              MobilePhone: { value: '13800138000', text: '13800138000' },
              BackupMail: { value: 'cand@example.com', text: 'cand@example.com' },
              EntryDate: { value: '2027-01-15', text: '2027-01-15' },
              Remark: { value: currentRemark, text: currentRemark }
            }
          ]
        })
      }
      if (url.pathname === OFFER_ROUTES.offerAdd) {
        assert.equal(init?.headers?.['content-type'], 'application/x-www-form-urlencoded')
        assert.ok(String(init?.body || '').startsWith('dataObject='))
        existsInList = true
        return jsonResp({ code: 200, message: '操作成功', id: OFFER_ID })
      }
      if (url.pathname === OFFER_ROUTES.offerUpdate) {
        assert.equal(init?.headers?.['content-type'], 'application/x-www-form-urlencoded')
        currentRemark = 'EDITED'
        return jsonResp({ code: 200, message: '操作成功', id: OFFER_ID })
      }
      if (url.pathname === OFFER_ROUTES.offerTableList) {
        return jsonResp({
          Code: 200,
          Data: {
            cmp_data: { paging: { total: existsInList ? 1 : 0 } },
            biz_data: existsInList
              ? [
                  {
                    _id: { value: OFFER_ID },
                    CreatedBy: { value: '900001' },
                    OfferStatus: { value: '1', text: '待发offer' },
                    OfferType: { value: '3', text: '实习' }
                  }
                ]
              : []
          }
        })
      }
      if (url.pathname === OFFER_ROUTES.translateOfferTemplate) {
        return jsonResp({ code: 200, Data: { '_id': OFFER_ID, 'TenantBase.Offer.OfferStatus': '1' } })
      }
      if (url.pathname === OFFER_ROUTES.autoGeneratePdf) {
        return jsonResp({
          Code: 0,
          ClientUrl: 'https://dfs.italent.cn/signed?signature=secret123',
          DownloadUrl: 'https://dfs.italent.cn/dl?signature=secret456',
          PdfFileName: 'secret-name.pdf'
        })
      }
      if (url.pathname === OFFER_ROUTES.predictApprovers) {
        return jsonResp({ code: '200', isSuccess: true, data: { processInstanceId: '11111111-1111-1111-1111-111111111111' } })
      }
      if (url.pathname === OFFER_ROUTES.offerDelete) {
        existsInList = false
        return jsonResp({ code: 200, message: '删除Offer成功', id: OFFER_ID })
      }
      throw new Error(`Unexpected path: ${url.pathname}`)
    }

    const http = new BeisenSignedHttpClient({ session: makeFakeSession(), fetchImpl })
    const client = new BeisenOfferProtocolClient({ httpClient: http, ledgerDir: path.join(tmpDir, 'ledger') })

    // Preview does not call CreateDeletedOffer or Offer/add
    const pre = await client.createDraft({ offerType: 'intern', applyId: APPLY_ID, applicantId: APPLICANT_ID, fields: { EntryDate: '2027-01-15' }, execute: false })
    assert.equal(pre.mode, 'preview')
    assert.equal(calls.some((c) => c.path === OFFER_ROUTES.offerAdd), false)

    // Execute create + read-back
    const created = await client.createDraft({ offerType: 'intern', applyId: APPLY_ID, applicantId: APPLICANT_ID, fields: { EntryDate: '2027-01-15' }, execute: true, purpose: 'unit test' })
    assert.equal(created.mode, 'executed')
    assert.equal(created.readback.createdByMatchesCurrentHR, true)

    // Get offer masks phone & email
    const got = await client.getOffer({ offerId: OFFER_ID })
    assert.equal(JSON.stringify(got).includes('13800138000'), false)
    assert.equal(JSON.stringify(got).includes('cand@example.com'), false)

    // Update draft
    const upd = await client.updateDraft({ offerId: OFFER_ID, offerType: 'intern', fields: { Remark: 'EDITED' }, execute: true, purpose: 'edit test' })
    assert.equal(upd.mode, 'executed')

    // Preview offer never leaks signed PDF URLs
    const pv = await client.previewOffer({ offerId: OFFER_ID })
    assert.equal(pv.pdfPreview.hasClientUrl, true)
    assert.equal(JSON.stringify(pv).includes('secret123'), false)
    assert.equal(JSON.stringify(pv).includes('secret456'), false)

    // Predict approvers
    const pred = await client.predictApprovers({ offerId: OFFER_ID, offerType: 'intern' })
    assert.equal(pred.ok, true)
    assert.equal(pred.readOnly, true)

    // Delete draft + clean rollback verify
    const del = await client.deleteDraft({ offerId: OFFER_ID, applyId: APPLY_ID, applicantId: APPLICANT_ID, execute: true, purpose: 'cleanup' })
    assert.equal(del.deleted, true)
    assert.equal(del.readback.cleanRemoved, true)
    assert.equal(del.readback.offerListTotal, 0)
  })

  it('5. Enforces Tier 2 HITL-2 confirmationHash, anti-bypass ApprovalStatus guard, non-draft delete guard, and O_EXCL dedupe', async () => {
    const tmpDir = await makeTempDir('beisen-offer-hitl-')
    const fx = makeEncryptedQuarkFixture()
    let approvalText = '未发起审批'
    let writeCount = 0
    let failTimeout = false

    const fetchImpl = async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/quark/s/k') return jsonResp({ Data: fx.keyResponse })
      if (url.pathname === '/quark/s/tp') return jsonResp({ Data: fx.policyResponse })
      if (url.pathname === OFFER_ROUTES.formView) {
        return jsonResp({
          biz_data: [
            {
              _id: { value: OFFER_ID },
              ApplyIdV6: { value: APPLY_ID },
              OfferStatus: { value: '1', text: '待发offer' },
              ApprovalStatus: { value: approvalText === '审批通过' ? '2' : '0', text: approvalText }
            }
          ]
        })
      }
      if (url.pathname === OFFER_ROUTES.sendOffer || url.pathname === OFFER_ROUTES.voidOffer) {
        if (failTimeout) throw new Error('ETIMEDOUT')
        writeCount += 1
        return jsonResp({ code: 200, message: '操作成功' })
      }
      throw new Error(`Unexpected path: ${url.pathname}`)
    }

    const http = new BeisenSignedHttpClient({ session: makeFakeSession(), fetchImpl })
    const client = new BeisenOfferProtocolClient({ httpClient: http, ledgerDir: path.join(tmpDir, 'ledger') })

    // (a) Anti-bypass: send_offer while NOT approved -> BEISEN_OFFER_APPROVAL_NOT_PASSED
    await assert.rejects(
      () => client.runTier2Action({ action: 'send_offer', offerId: OFFER_ID, templateCode: 'TenantBase.202605191421492722', execute: false }),
      (err) => err.code === 'BEISEN_OFFER_APPROVAL_NOT_PASSED' && err.exitCode === 3
    )

    // (b) Non-draft delete blocked when approved
    approvalText = '审批通过'
    assert.throws(
      () => assertOfferDraftDeletable({ offerStatusValue: '1', approvalStatusText: '审批通过' }),
      (err) => err.code === 'BEISEN_OFFER_DELETE_NON_DRAFT_BLOCKED'
    )
    assert.doesNotThrow(() => assertOfferApprovedForSend({ approvalStatusText: '审批通过' }))

    // (c) Preview returns confirmationHash & card with 0 writes
    const preview = await client.runTier2Action({
      action: 'send_offer',
      offerId: OFFER_ID,
      templateCode: 'TenantBase.202605191421492722',
      notifyTypes: ['1'],
      execute: false
    })
    assert.equal(preview.mode, 'preview')
    assert.match(preview.confirmationHash, /^[0-9a-f]{16}$/)
    assert.equal(writeCount, 0)

    // (d) Execute without confirmedByUser -> blocked
    const blocked1 = await client.runTier2Action({
      action: 'send_offer',
      offerId: OFFER_ID,
      templateCode: 'TenantBase.202605191421492722',
      notifyTypes: ['1'],
      execute: true,
      confirmedByUser: false,
      confirmationHash: preview.confirmationHash,
      purpose: 'test'
    })
    assert.equal(blocked1.mode, 'hitl_blocked')
    assert.equal(blocked1.blockedCode, 'BEISEN_OFFER_TIER2_CONFIRM_REQUIRED')
    assert.equal(writeCount, 0)

    // (e) Tampered template with old hash -> hash mismatch
    const blocked2 = await client.runTier2Action({
      action: 'send_offer',
      offerId: OFFER_ID,
      templateCode: 'TenantBase.OfferSocialRecruitment',
      notifyTypes: ['1'],
      execute: true,
      confirmedByUser: true,
      confirmationHash: preview.confirmationHash,
      purpose: 'test'
    })
    assert.equal(blocked2.mode, 'hitl_blocked')
    assert.equal(blocked2.blockedCode, 'BEISEN_OFFER_CONFIRM_HASH_MISMATCH')
    assert.equal(writeCount, 0)

    // (f) Timeout -> BEISEN_WEB_OUTCOME_UNKNOWN (exitCode 4) + O_EXCL blocks blind retry
    failTimeout = true
    await assert.rejects(
      () =>
        client.runTier2Action({
          action: 'send_offer',
          offerId: OFFER_ID,
          templateCode: 'TenantBase.202605191421492722',
          notifyTypes: ['1'],
          execute: true,
          confirmedByUser: true,
          confirmationHash: preview.confirmationHash,
          purpose: 'send after approval'
        }),
      (err) => err.code === 'BEISEN_WEB_OUTCOME_UNKNOWN' && err.exitCode === 4
    )
    failTimeout = false
    await assert.rejects(
      () =>
        client.runTier2Action({
          action: 'send_offer',
          offerId: OFFER_ID,
          templateCode: 'TenantBase.202605191421492722',
          notifyTypes: ['1'],
          execute: true,
          confirmedByUser: true,
          confirmationHash: preview.confirmationHash,
          purpose: 'blind retry'
        }),
      (err) => err.code === 'BEISEN_WEB_DUPLICATE_BLOCKED' && err.exitCode === 3
    )

    // (g) Different action (void_offer) succeeds once with valid hash
    const voidPre = await client.runTier2Action({ action: 'void_offer', offerId: OFFER_ID, reason: 'offer revised', execute: false })
    const voidExec = await client.runTier2Action({
      action: 'void_offer',
      offerId: OFFER_ID,
      reason: 'offer revised',
      execute: true,
      confirmedByUser: true,
      confirmationHash: voidPre.confirmationHash,
      purpose: 'void after confirmation'
    })
    assert.equal(voidExec.mode, 'executed')
    assert.equal(writeCount, 1)

    // Confirmation hash determinism
    const h1 = computeOfferConfirmationHash({ tenantId: 616719, operatorUserId: 900001, action: 'enter_official_hire', applyId: APPLY_ID, payload: { targetPhaseId: PHASE_ID } })
    const h2 = computeOfferConfirmationHash({ tenantId: 616719, operatorUserId: 900001, action: 'enter_official_hire', applyId: APPLY_ID, payload: { targetPhaseId: PHASE_ID } })
    assert.equal(h1, h2)
  })

  it('6. Session 0600 import, redactor, and CLI help/routing exit codes behave deterministically', async () => {
    const tmpDir = await makeTempDir('beisen-offer-sess-')
    const sessPath = path.join(tmpDir, 'session.json')
    const imported = await importBeisenCookiesToFile({
      filePath: sessPath,
      rawCookies: [
        { name: 'Tita_PC', value: 'tok_xyz', domain: '.italent.cn', path: '/', secure: true, httpOnly: true },
        { name: 'evil', value: 'bad', domain: 'evil.example.com', path: '/' }
      ],
      identity: { tenantId: 616719, operatorUserId: 900001 }
    })
    assert.equal(imported.cookieCount, 1)
    const stat = await fs.stat(sessPath)
    assert.equal(stat.mode & 0o777, 0o600)
    const loaded = await readBeisenSessionFileReadOnly(sessPath)
    assert.equal(loaded.identity.tenantId, 616719)

    const scrubbed = redactText(
      'GET https://cloud.italent.cn/api?quark_s=abcdef cookie: Tita_PC=secret123 13900139000 user@example.com'
    )
    assert.equal(scrubbed.includes('abcdef'), false)
    assert.equal(scrubbed.includes('secret123'), false)
    assert.equal(scrubbed.includes('13900139000'), false)
    assert.equal(scrubbed.includes('user@example.com'), false)

    const objScrubbed = redactObject({ ClientUrl: 'https://dfs.italent.cn/x?signature=abc', offerId: OFFER_ID })
    assert.equal(objScrubbed.offerId, OFFER_ID)
    assert.equal(String(objScrubbed.ClientUrl).includes('signature=abc'), false)

    const helpRes = await runCli(['help'])
    assert.equal(helpRes.exitCode, 0)
    assert.equal(helpRes.payload.cli, 'beisen-offer')
  })

  it('7. Classifies all 4 Offer types required fields into 6 deterministic confirmationChecklist buckets with neverFabricateGroups', () => {
    const socialFields = [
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

    assert.equal(OFFER_CHECKLIST_BUCKET_KEYS.length, 6)
    const checklist = buildOfferConfirmationChecklist({ offerType: 'social', fields: socialFields })
    assert.equal(checklist.totalFields, 43)
    assert.deepEqual(checklist.neverFabricateGroups, [...OFFER_NEVER_FABRICATE_GROUPS])
    assert.equal(checklist.counts.auto_prefilled_verify, 14)
    assert.equal(checklist.counts.compensation_must_confirm, 3)
    assert.equal(checklist.counts.approvers_reporting_must_confirm, 5)
    assert.equal(checklist.counts.onboarding_terms_must_confirm, 6)
    assert.equal(checklist.counts.hr_evaluation_ai_draftable, 12)
    assert.equal(checklist.counts.it_resources_default_confirm, 3)
    assert.ok(checklist.summaryLines.length >= 7)

    // Verify campus / intern / parttime specific fields classify accurately
    assert.equal(classifyOfferFieldBucket({ name: 'Gender', title: '性别' }), 'auto_prefilled_verify')
    assert.equal(classifyOfferFieldBucket({ name: 'SchoolOffer', title: '校招Offer' }), 'auto_prefilled_verify')
    assert.equal(classifyOfferFieldBucket({ name: 'SalaryAmount4', title: '日薪' }), 'compensation_must_confirm')
    assert.equal(classifyOfferFieldBucket({ name: 'OfferType', title: 'Offer类型' }), 'onboarding_terms_must_confirm')
    assert.equal(classifyOfferFieldBucket({ name: 'FirstPartyCode', title: '合同主体法人公司' }), 'onboarding_terms_must_confirm')
    assert.equal(classifyOfferFieldBucket({ name: 'Address', title: '现居住地' }), 'auto_prefilled_verify')
  })
})
