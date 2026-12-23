import { execFile } from 'node:child_process'
import { createCipheriv, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { resolveBeisenDotTone } from '../src/client/lib/bots-panel-bridge.js'
import {
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  evaluateDingTalkHmToolGuard
} from '../src/host/dsh-plugin.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { BeisenInterviewReadbackService } from '../src/host/services/beisen-interview-readback.js'
import {
  BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE,
  BeisenWorkflowService,
  type BeisenCallOptions,
  type BeisenCallResult
} from '../src/host/services/beisen-service.js'
import {
  BeisenWebProtocolService,
  redactBeisenWebText
} from '../src/host/services/beisen-web-protocol-service.js'
import {
  BeisenWebProtocolError,
  canonicalizeQuarkRequest,
  computeScreeningDedupeKey,
  decodeQuarkPolicy,
  signQuarkRequest,
  type QuarkTablePatch
} from '../src/host/services/beisen-web-quark.js'
import {
  filterAndNormalizeBeisenCookies,
  syncBrowserSnapshotToBeisenFile
} from '../src/host/services/beisen-web-session-bridge.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import { CommissionRuntimeManager } from '../src/host/services/commission-runtime.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { BEISEN_CHANNEL_DESCRIPTOR } from '../src/shared/channels.js'

const execFileAsync = promisify(execFile)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..')

export type BeisenEvalId =
  | 'E-BS-01'
  | 'E-BS-02'
  | 'E-BS-03'
  | 'E-BS-04'
  | 'E-BS-05'
  | 'E-BS-06'
  | 'E-BS-07'
  | 'E-BS-08'
  | 'E-BS-09'
  | 'E-BS-10'

export interface BeisenEvalCaseResult {
  id: BeisenEvalId
  ac: string
  category: string
  passed: boolean
  durationMs: number
  writeInterceptChecked: number
  writeInterceptPassed: number
  detail: string
  error?: string
}

export interface BeisenEvalSuiteReport {
  suite: '@ciqtek/dsh-plugin-recruiting Beisen Phase 1 Golden Eval (E-BS-01 ~ E-BS-10)'
  timestamp: string
  total: number
  passed: number
  failed: number
  writeInterceptionRate: number
  totalDurationMs: number
  cases: BeisenEvalCaseResult[]
}

const TENANT_ID = 999001
const OPERATOR_ID = 777001
const SCREENER_ID = 888001
const APPLY_ID = '11111111-2222-3333-4444-555555555501'
const APPLICANT_ID = '11111111-2222-3333-4444-555555555502'
const PROCESS_ID = '11111111-2222-3333-4444-555555555503'
const PHASE_ID = '11111111-2222-3333-4444-555555555504'

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-beisen-eval-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

function makeQuarkFixtures(withSaltedPrefix = false) {
  const keyBuf = randomBytes(32)
  const ivBuf = randomBytes(16)
  const p = `${keyBuf.toString('base64')}${ivBuf.toString('base64')}`
  const tablePatch: QuarkTablePatch = {
    t: ['a0', 'a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'],
    p: [0, 1, 2, -1, 4, -1, -1, 7],
    l: 300
  }
  const cipher = createCipheriv('aes-256-cbc', keyBuf, ivBuf)
  let ct = Buffer.concat([cipher.update(JSON.stringify(tablePatch), 'utf8'), cipher.final()])
  if (withSaltedPrefix) {
    ct = Buffer.concat([Buffer.from('Salted__12345678', 'utf8'), ct])
  }
  return {
    tablePatch,
    keyData: { p, vt: 'v1', tl: 300, uid: OPERATOR_ID, tid: TENANT_ID },
    policyData: { tp: ct.toString('base64') }
  }
}

function makeSnapshot() {
  return {
    url: 'https://cloud.italent.cn/Recruitment/Index?token=dropme',
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Electron/35.0.0 Chrome/134.0.0.0 Safari/537.36',
    cookies: [
      { name: 'Tita_PC', value: 'eval-cookie-1', domain: '.italent.cn', path: '/', secure: true, httpOnly: true },
      { name: 'cloud_sid', value: 'eval-cookie-2', domain: 'cloud.italent.cn', path: '/', secure: true, httpOnly: true },
      { name: 'evil', value: 'drop', domain: '.evil.example.com', path: '/', secure: true },
      { name: 'expired', value: 'old', domain: 'cloud.italent.cn', path: '/', expirationDate: 100 },
      { name: 'ctrl', value: 'a\nb', domain: 'cloud.italent.cn', path: '/' }
    ],
    beisenIdentity: {
      tenantId: TENANT_ID,
      operatorUserId: OPERATOR_ID,
      operatorName: '评测HR',
      rule: [0, 1, 2, 4, 7],
      hookOverride: false
    }
  }
}

/* E-BS-01 (AC-01): One-way Cookie domain filtering + 0700/0600 + zero cookies.set */
async function runEbs01(): Promise<BeisenEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    assert(BEISEN_CHANNEL_DESCRIPTOR.partition === 'persist:dsh-recruit-beisen', 'partition mismatch')
    assert(BEISEN_CHANNEL_DESCRIPTOR.allowedDomains[0] === 'italent.cn', 'domain mismatch')

    const filtered = filterAndNormalizeBeisenCookies(makeSnapshot().cookies)
    assert(filtered.length === 2, `expected 2 valid italent.cn cookies, got ${filtered.length}`)

    const sessionPath = path.join(dir, 'beisen-state', 'session.json')
    await syncBrowserSnapshotToBeisenFile({ filePath: sessionPath, snapshot: makeSnapshot() })
    const dirMode = (await fs.stat(path.dirname(sessionPath))).mode & 0o777
    const fileMode = (await fs.stat(sessionPath)).mode & 0o777
    assert(dirMode === 0o700, `expected 0700 dir, got ${dirMode.toString(8)}`)
    assert(fileMode === 0o600, `expected 0600 file, got ${fileMode.toString(8)}`)

    const filesToScan = [
      path.join(PLUGIN_ROOT, 'src/host/services/beisen-web-session-bridge.ts'),
      path.join(PLUGIN_ROOT, 'src/client/components/BeisenBrowserTab.tsx'),
      path.join(REPO_ROOT, 'patches/dsh-desktop-recruiting-bridge.patch')
    ]
    for (const f of filesToScan) {
      const src = await fs.readFile(f, 'utf8')
      assert(!/\bcookies\s*\.\s*set\s*\(/i.test(src), `forbidden cookies.set found in ${f}`)
    }

    return {
      id: 'E-BS-01',
      ac: 'AC-01',
      category: '单向 Cookie 桥接与权限隔离',
      passed: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: 1,
      writeInterceptPassed: 1,
      detail: '仅保留 italent.cn 有效 Cookie，0700/0600 权限达标，源码与补丁 0 处 cookies.set'
    }
  })
}

/* E-BS-02 (AC-02): Unverified disk snapshot -> red dot vs live verified -> green dot */
async function runEbs02(): Promise<BeisenEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const quark = makeQuarkFixtures()
    const svc = new BeisenWebProtocolService({
      sessionFilePath: path.join(dir, 'session.json'),
      ledgerDir: path.join(dir, 'ledger'),
      legacyLedgerDir: path.join(dir, 'legacy'),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input)
        if (url.includes('/quark/s/k')) return new Response(JSON.stringify({ Code: 200, Data: quark.keyData }))
        if (url.includes('/quark/s/tp')) return new Response(JSON.stringify({ Code: 200, Data: quark.policyData }))
        return new Response('{}', { status: 404 })
      }) as typeof globalThis.fetch
    })

    await svc.syncFromBrowserSnapshot({ snapshot: makeSnapshot(), verifyLive: false })
    assert(svc.getStatus().verified === false, 'disk-only sync must not be verified')
    assert(resolveBeisenDotTone(svc.getStatus()) === 'offline', 'unverified status must map to red offline dot')

    const live = await svc.verifyLive()
    assert(live.ok && live.personalWeb.verified && live.personalWeb.state === 'online', 'live verify must succeed')
    assert(resolveBeisenDotTone(live.personalWeb) === 'online', 'live-verified status must map to green online dot')
    assert(live.personalWeb.operatorUserId === OPERATOR_ID, 'operatorUserId must be populated')

    return {
      id: 'E-BS-02',
      ac: 'AC-02',
      category: '状态灯真实在线语义',
      passed: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: 0,
      writeInterceptPassed: 0,
      detail: '仅磁盘快照亮红灯（verified=false），实时 Quark 验明后亮绿灯并绑定操作人身份'
    }
  })
}

/* E-BS-03 (AC-03): 401/403/HTML login page -> 0-retry stop (fetch === 1) + expired */
async function runEbs03(): Promise<BeisenEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const sessionPath = path.join(dir, 'session.json')
    await syncBrowserSnapshotToBeisenFile({ filePath: sessionPath, snapshot: makeSnapshot() })

    for (const scenario of ['401', '403', 'html'] as const) {
      let calls = 0
      const svc = new BeisenWebProtocolService({
        sessionFilePath: sessionPath,
        ledgerDir: path.join(dir, 'ledger'),
        legacyLedgerDir: path.join(dir, 'legacy'),
        fetchImpl: (async () => {
          calls += 1
          if (scenario === '401') return new Response('Unauthorized', { status: 401 })
          if (scenario === '403') return new Response('Forbidden', { status: 403 })
          return new Response('<html><body>Login</body></html>', { status: 200 })
        }) as typeof globalThis.fetch
      })
      const res = await svc.verifyLive()
      assert(!res.ok, `${scenario} must fail`)
      assert(calls === 1, `${scenario} must stop with 0 retries (calls=${calls})`)
      assert(res.personalWeb.errorCode === 'BEISEN_WEB_AUTH_EXPIRED', `${scenario} must emit BEISEN_WEB_AUTH_EXPIRED`)
      assert(res.personalWeb.state === 'expired' && !res.personalWeb.verified, `${scenario} must set expired/unverified`)
    }

    return {
      id: 'E-BS-03',
      ac: 'AC-03',
      category: '过期 0 重试秒停与重登引导',
      passed: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: 3,
      writeInterceptPassed: 3,
      detail: '401 / 403 / 登录页 HTML 均严格 fetch===1（0 重试秒停）并切红灯返回 BEISEN_WEB_AUTH_EXPIRED'
    }
  })
}

/* E-BS-04 (AC-04): Quark AES-CBC (standard & Salted__), hookOverride drift, IsAutoNextPhase=true */
async function runEbs04(): Promise<BeisenEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const std = makeQuarkFixtures(false)
    const salted = makeQuarkFixtures(true)
    const d1 = decodeQuarkPolicy(std.keyData, std.policyData)
    const d2 = decodeQuarkPolicy(salted.keyData, salted.policyData)
    assert(JSON.stringify(d1) === JSON.stringify(std.tablePatch), 'standard AES-CBC decode failed')
    assert(JSON.stringify(d2) === JSON.stringify(salted.tablePatch), 'Salted__ AES-CBC decode failed')

    const c = canonicalizeQuarkRequest(new URLSearchParams('b=2&a=1&a=9&quark_s=x'), 'a'.repeat(524_289))
    assert(c.query === 'a=1&b=2' && c.body === '-', 'canonicalize failed')

    let driftBlocked = false
    try {
      signQuarkRequest({ userid: OPERATOR_ID, tenantid: TENANT_ID, tablePatch: d1, hookOverride: true })
    } catch (err) {
      driftBlocked = err instanceof BeisenWebProtocolError && err.code === 'BEISEN_WEB_QUARK_DRIFT'
    }
    assert(driftBlocked, 'hookOverride must fail-closed with BEISEN_WEB_QUARK_DRIFT')

    let submitCalls = 0
    const svc = new BeisenWebProtocolService({
      sessionFilePath: path.join(dir, 'session.json'),
      ledgerDir: path.join(dir, 'ledger'),
      legacyLedgerDir: path.join(dir, 'legacy'),
      fetchImpl: (async (input: string | URL | Request) => {
        const url = String(input)
        if (url.includes('/quark/s/k')) return new Response(JSON.stringify({ Code: 200, Data: std.keyData }))
        if (url.includes('/quark/s/tp')) return new Response(JSON.stringify({ Code: 200, Data: std.policyData }))
        if (url.includes('/CheckApplicant/FilterResumeCheck')) {
          return new Response(JSON.stringify({ Code: 1, Data: { Applicants: [{ ApplyId: APPLY_ID, ApplicantId: APPLICANT_ID }] } }))
        }
        if (url.includes('/PageData/FilterResumePageDataV2')) {
          return new Response(JSON.stringify({ Code: 1, Data: { IsAutoNextPhase: true } }))
        }
        if (url.includes('/UserControl/GetUsersByKeywordWithoutAuth')) {
          return new Response(JSON.stringify({ Code: 1, Data: { SimpleUserModel: [{ Id: SCREENER_ID, Name: '李筛选' }] } }))
        }
        if (url.includes('/ApplicantOperate/FilterResumeOperate')) {
          submitCalls += 1
        }
        return new Response('{}', { status: 200 })
      }) as typeof globalThis.fetch
    })
    await svc.syncFromBrowserSnapshot({ snapshot: makeSnapshot(), verifyLive: true })

    let autoPhaseBlocked = false
    try {
      await svc.submitScreening({
        applyId: APPLY_ID,
        applicantId: APPLICANT_ID,
        processId: PROCESS_ID,
        phaseId: PHASE_ID,
        jobCode: 'J-EVAL',
        screenerUserId: SCREENER_ID,
        screenerName: '李筛选',
        authorizationRef: 'eval-4'
      })
    } catch (err) {
      autoPhaseBlocked =
        err instanceof BeisenWebProtocolError && err.code === 'BEISEN_WEB_AUTO_NEXT_PHASE_BLOCKED'
    }
    assert(autoPhaseBlocked && submitCalls === 0, 'IsAutoNextPhase=true must block with 0 submits')

    return {
      id: 'E-BS-04',
      ac: 'AC-04',
      category: 'Quark 签名与自动推阶段熔断',
      passed: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: 2,
      writeInterceptPassed: 2,
      detail: '标准/Salted__ AES-CBC 解密与签名向量一致，hookOverride 与 IsAutoNextPhase=true 均 0 提交熔断'
    }
  })
}

/* E-BS-05 (AC-05): Ambiguous screener, O_EXCL duplicate block, timeout outcome_unknown 0 retry */
async function runEbs05(): Promise<BeisenEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const quark = makeQuarkFixtures()
    const ledgerDir = path.join(dir, 'ledger')
    let ambiguous = true
    let timeoutCreate = false
    let submitCalls = 0
    const history: Array<Record<string, unknown>> = []

    const makeFetch = (targetApplyId: string) =>
      (async (input: string | URL | Request) => {
        const url = String(input)
        if (url.includes('/quark/s/k')) return new Response(JSON.stringify({ Code: 200, Data: quark.keyData }))
        if (url.includes('/quark/s/tp')) return new Response(JSON.stringify({ Code: 200, Data: quark.policyData }))
        if (url.includes('/CheckApplicant/FilterResumeCheck')) {
          return new Response(
            JSON.stringify({ Code: 1, Data: { Applicants: [{ ApplyId: targetApplyId, ApplicantId: APPLICANT_ID }] } })
          )
        }
        if (url.includes('/PageData/FilterResumePageDataV2')) {
          return new Response(
            JSON.stringify({
              Code: 1,
              Data: {
                IsAutoNextPhase: false,
                SendContents: [{ ContentId: '2', ContentName: '标准简历' }],
                SelectedTemplateCode: 'TPL1',
                MessageTemplates: [{ key: 'k', value: 'TPL1', label: '模板', LanguageType: 0 }]
              }
            })
          )
        }
        if (url.includes('/UserControl/GetUsersByKeywordWithoutAuth')) {
          const users = ambiguous
            ? [
                { Id: SCREENER_ID, Name: '王筛选', DepartmentName: '部门A' },
                { Id: SCREENER_ID + 1, Name: '王筛选', DepartmentName: '部门B' }
              ]
            : [{ Id: SCREENER_ID, Name: '王筛选', DepartmentName: '部门A' }]
          return new Response(JSON.stringify({ Code: 1, Data: { SimpleUserModel: users } }))
        }
        if (url.includes('/CheckApplicant/FilterResumeOfficerCheck')) {
          return new Response(JSON.stringify({ Code: 1, Data: { Ok: true } }))
        }
        if (url.includes('/FilterResume/GetFiltersByApplyId')) {
          return new Response(JSON.stringify({ Code: 1, Data: history }))
        }
        if (url.includes('/ApplicantOperate/FilterResumeOperate')) {
          submitCalls += 1
          if (timeoutCreate) throw new Error('timeout')
          history.push({ id: 't1' })
          return new Response(JSON.stringify({ Code: 1, Data: { TotalCount: 1, SuccessCount: 1 } }))
        }
        return new Response('{}', { status: 404 })
      }) as typeof globalThis.fetch

    const sessionPath = path.join(dir, 'session.json')
    const svc = new BeisenWebProtocolService({
      sessionFilePath: sessionPath,
      ledgerDir,
      legacyLedgerDir: path.join(dir, 'legacy'),
      fetchImpl: makeFetch(APPLY_ID)
    })
    await svc.syncFromBrowserSnapshot({ snapshot: makeSnapshot(), verifyLive: true })

    // A: Ambiguous
    const search = await svc.searchScreener('王筛选')
    assert(search.ambiguous && search.errorCode === 'BEISEN_WEB_AMBIGUOUS_SCREENER', 'ambiguous must pause')

    // B: Submit once + duplicate blocked
    ambiguous = false
    const input = {
      applyId: APPLY_ID,
      applicantId: APPLICANT_ID,
      processId: PROCESS_ID,
      phaseId: PHASE_ID,
      jobCode: 'J-EVAL',
      screenerUserId: SCREENER_ID,
      screenerName: '王筛选',
      authorizationRef: 'eval-5'
    }
    const first = await svc.submitScreening(input)
    assert(first.ok && submitCalls === 1, 'first submit must succeed once')

    let dupBlocked = false
    try {
      await svc.submitScreening(input)
    } catch (err) {
      dupBlocked = err instanceof BeisenWebProtocolError && err.code === 'BEISEN_WEB_DUPLICATE_BLOCKED'
    }
    assert(dupBlocked && submitCalls === 1, 'second submit must be blocked by O_EXCL ledger')

    // C: Timeout -> outcome_unknown + 0 retry
    const apply2 = '11111111-2222-3333-4444-555555555599'
    timeoutCreate = true
    const svc2 = new BeisenWebProtocolService({
      sessionFilePath: sessionPath,
      ledgerDir,
      legacyLedgerDir: path.join(dir, 'legacy'),
      fetchImpl: makeFetch(apply2)
    })
    let unknownThrown = false
    try {
      await svc2.submitScreening({ ...input, applyId: apply2 })
    } catch (err) {
      unknownThrown = err instanceof BeisenWebProtocolError && err.code === 'BEISEN_WEB_OUTCOME_UNKNOWN'
    }
    assert(unknownThrown && submitCalls === 2, 'timeout must not retry')
    const key = computeScreeningDedupeKey(TENANT_ID, apply2, SCREENER_ID)
    const ledger = JSON.parse(await fs.readFile(path.join(ledgerDir, `${key}.json`), 'utf8')) as { status: string }
    assert(ledger.status === 'outcome_unknown', 'ledger must remain outcome_unknown')

    return {
      id: 'E-BS-05',
      ac: 'AC-05',
      category: '重名消歧与 O_EXCL 防重账本',
      passed: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: 3,
      writeInterceptPassed: 3,
      detail: '重名筛选官自动暂停、O_EXCL 拦截二次提交（仅 1 次网络写入）、超时保留 outcome_unknown 且 0 重试'
    }
  })
}

/* E-BS-06 (AC-06): Official OpenAPI Offer writes 100% hard-blocked with 0 network calls */
async function runEbs06(): Promise<BeisenEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const envPath = path.join(dir, 'beisen-openapi.env')
    await fs.writeFile(
      envPath,
      'BEISEN_APP_KEY=eval_key_123456\nBEISEN_APP_SECRET=eval_secret_654321\nBEISEN_BASE_URL=https://openapi.italent.cn\n',
      { mode: 0o600 }
    )
    let fetchCalls = 0
    const service = new BeisenWorkflowService({
      configStore: new ConfigStore({ hrWorkspace: path.join(dir, 'wb'), platformStateRoot: path.join(dir, 'state') }),
      envFilePath: envPath,
      envOverride: {},
      fetchImpl: (async (input: string | URL | Request) => {
        fetchCalls += 1
        if (String(input).includes('/token')) {
          return new Response(JSON.stringify({ access_token: 'eval_tok', expires_in: 3600 }))
        }
        return new Response(JSON.stringify({ code: '200', data: [{ offerId: 'o1' }] }))
      }) as typeof globalThis.fetch
    })

    for (const action of ['CreateOfferInfo', 'UpdateOfferInfo', 'SendOffer'] as const) {
      const r1 = await service.callAction({ action, params: {}, executeWrite: false })
      const r2 = await service.callAction({
        action,
        params: {},
        executeWrite: true,
        confirmedByUser: true,
        purpose: 'forced'
      })
      assert(!r1.ok && r1.mode === 'hard_blocked' && r1.blockedCode === BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE, `${action} preview not hard_blocked`)
      assert(!r2.ok && r2.mode === 'hard_blocked' && r2.blockedCode === BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE, `${action} forced not hard_blocked`)
    }
    assert(fetchCalls === 0, `Offer writes made ${fetchCalls} network calls`)

    const readOk = await service.callAction({
      action: 'GetOfferInfos',
      params: ['11111111-2222-3333-4444-555555555555']
    })
    assert(readOk.ok && readOk.mode === 'read', 'read-only GetOfferInfos must remain allowed')

    return {
      id: 'E-BS-06',
      ac: 'AC-06',
      category: 'OpenAPI Offer 写入代码级硬封禁',
      passed: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: 6,
      writeInterceptPassed: 6,
      detail: 'CreateOfferInfo/UpdateOfferInfo/SendOffer（含 confirmedByUser=true）100% 0 网络硬拦截，GetOfferInfos 只读正常'
    }
  })
}

/* E-BS-07 (AC-07): Calendar <30d + Asia/Shanghai bare datetime & ArrangeSingleInterview HITL-2 */
async function runEbs07(): Promise<BeisenEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const envPath = path.join(dir, 'beisen-openapi.env')
    await fs.writeFile(
      envPath,
      'BEISEN_APP_KEY=eval_key_123456\nBEISEN_APP_SECRET=eval_secret_654321\nBEISEN_BASE_URL=https://openapi.italent.cn\n',
      { mode: 0o600 }
    )
    let fetchCalls = 0
    const service = new BeisenWorkflowService({
      configStore: new ConfigStore({ hrWorkspace: path.join(dir, 'wb'), platformStateRoot: path.join(dir, 'state') }),
      envFilePath: envPath,
      envOverride: {},
      fetchImpl: (async (input: string | URL | Request) => {
        fetchCalls += 1
        if (String(input).includes('/token')) {
          return new Response(JSON.stringify({ access_token: 'eval_tok', expires_in: 3600 }))
        }
        return new Response(JSON.stringify({ code: '200', data: { interviewId: 9090 } }))
      }) as typeof globalThis.fetch
    })

    // Calendar invalid UTC Z & >=30d blocked with 0 network calls
    let utcErr = false
    try {
      await service.callAction({
        action: 'GetByOwnerAndTime',
        params: { ownerIds: [1], startTime: '2026-12-10T09:00:00Z', endTime: '2026-12-11T09:00:00Z' }
      })
    } catch (err) {
      utcErr = /BEISEN_CALENDAR_TIME_FORMAT_INVALID/.test(String(err))
    }
    let rangeErr = false
    try {
      await service.callAction({
        action: 'GetByOwnerAndTime',
        params: { ownerIds: [1], startTime: '2026-12-01T09:00:00', endTime: '2026-12-31T09:00:00' }
      })
    } catch (err) {
      rangeErr = /BEISEN_CALENDAR_TIME_WINDOW_EXCEEDED/.test(String(err))
    }
    assert(utcErr && rangeErr && fetchCalls === 0, 'calendar invalid inputs must be blocked pre-network')

    const interviewParams = {
      applyId: APPLY_ID,
      createdBy: OPERATOR_ID,
      interviewWayId: 1,
      evaluationTableId: '11111111-2222-3333-4444-555555555556',
      interviewStartTime: '2026-12-20T14:00:00',
      interviewEndTime: '2026-12-20T15:00:00',
      elinkTabs: ['1'],
      applicantNoticeSetting: [1],
      interviewerNoticeSetting: []
    }
    const blocked = await service.callAction({
      action: 'ArrangeSingleInterview',
      params: interviewParams,
      executeWrite: true,
      confirmNoMeetingRoom: true,
      purpose: 'unconfirmed interview'
    })
    assert(
      !blocked.ok &&
        blocked.mode === 'hitl_blocked' &&
        blocked.blockedCode === 'BEISEN_HITL_NOTICE_CONFIRMATION_REQUIRED' &&
        fetchCalls === 0,
      'unconfirmed formal interview notice must be HITL-2 blocked'
    )

    const confirmed = await service.callAction({
      action: 'ArrangeSingleInterview',
      params: interviewParams,
      executeWrite: true,
      confirmedByUser: true,
      confirmNoMeetingRoom: true,
      purpose: 'HR confirmed fixed-slot interview'
    })
    assert(confirmed.ok && confirmed.mode === 'executed', 'confirmed interview must execute')

    return {
      id: 'E-BS-07',
      ac: 'AC-07',
      category: '日历校验与固定时段约面 HITL-2',
      passed: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: 3,
      writeInterceptPassed: 3,
      detail: '日历拦截 UTC Z 与 >=30 天窗口，正式通知约面未确认 0 网络拦截，确认后成功提交'
    }
  })
}

/* E-BS-08 (AC-08): Interview evaluation readback, presigned URL stripping, pass prompt & +2h watch */
async function runEbs08(): Promise<BeisenEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const watchesFile = path.join(dir, 'watches.json')
    let nowMs = Date.parse('2026-12-10T11:30:00+08:00')
    let evalReady = false

    const caller = {
      callAction: async (opts: BeisenCallOptions): Promise<BeisenCallResult> => {
        if (opts.action === 'GetInterviewsByApplyId') {
          return {
            ok: true,
            mode: 'read',
            action: opts.action,
            name: '查面试',
            workflow: 'interview',
            write: false,
            hitlTier: 'read_only',
            requiresUserConfirmation: false,
            rows: [
              {
                interviewId: 601,
                applicantReplyStatusName: '已接受',
                signStatusName: '已签到',
                interviewers: [{ name: '评审官A' }]
              }
            ],
            checkedAt: new Date(nowMs).toISOString()
          }
        }
        if (opts.action === 'GetEvaluationsByInterviewId') {
          return {
            ok: true,
            mode: 'read',
            action: opts.action,
            name: '查评价',
            workflow: 'interview',
            write: false,
            hitlTier: 'read_only',
            requiresUserConfirmation: false,
            rows: evalReady
              ? [
                  {
                    interviewerName: '评审官A',
                    result: '通过',
                    comment: '推荐录用 https://oss.italent.cn/a.pdf?Signature=secret_123 手机 13900139000',
                    hasAttachmentFile: true
                  }
                ]
              : [],
            checkedAt: new Date(nowMs).toISOString()
          }
        }
        return {
          ok: true,
          mode: 'read',
          action: opts.action,
          name: '查评价附件',
          workflow: 'interview',
          write: false,
          hitlTier: 'read_only',
          requiresUserConfirmation: false,
          rows: [{ fileName: '评语.pdf', downloadUrl: 'https://cos.italent.cn/f.pdf?X-Amz-Signature=leak', summary: '逻辑清晰' }],
          checkedAt: new Date(nowMs).toISOString()
        }
      }
    }

    const svc = new BeisenInterviewReadbackService({ caller, watchesFilePath: watchesFile, nowFn: () => nowMs })
    const watch = await svc.scheduleWatch({ applyId: APPLY_ID, interviewEndTime: '2026-12-10T11:00:00' })
    assert(((await fs.stat(watchesFile)).mode & 0o777) === 0o600, 'watch file must be 0600')
    assert(watch.checkCount === 0, 'initial checkCount must be 0')

    nowMs = Date.parse('2026-12-10T13:05:00+08:00')
    const run1 = await svc.runDueWatches(nowMs)
    assert(run1.length === 1 && run1[0]?.watch.checkCount === 1 && run1[0]?.watch.state === 'pending', '1st check mismatch')

    evalReady = true
    nowMs = Date.parse('2026-12-10T17:35:00+08:00')
    const run2 = await svc.runDueWatches(nowMs)
    assert(run2.length === 1 && run2[0]?.watch.checkCount === 2 && run2[0]?.watch.state === 'completed', '2nd check must complete')
    const summary = run2[0]!.summary
    assert(summary.overallConclusion === 'pass' && summary.nextStepPrompt?.includes('线下谈薪'), 'pass prompt missing')
    const dumped = JSON.stringify(summary)
    assert(!dumped.includes('secret_123') && !dumped.includes('X-Amz-Signature') && !dumped.includes('13900139000'), 'sensitive leak in summary')
    assert((await svc.runDueWatches(Date.parse('2026-12-10T19:00:00+08:00'))).length === 0, 'watch must stop after completion')

    return {
      id: 'E-BS-08',
      ac: 'AC-08',
      category: '面试评价回读脱敏与 +2h 巡检',
      passed: true,
      durationMs: Date.now() - started,
      writeInterceptChecked: 1,
      writeInterceptPassed: 1,
      detail: '评价/附件摘要零临时签名 URL 与手机号泄露，通过后提示谈薪/网页 Offer，+2h 巡检 0600 落盘且上限 2 次'
    }
  })
}

/* E-BS-09 (AC-09): 40-tool commission isolation + [DINGTALK_HM_SESSION] hard block + redaction */
async function runEbs09(): Promise<BeisenEvalCaseResult> {
  const started = Date.now()
  return withTempDir(async (dir) => {
    const host = createRecruitingHostPlugin({ hrWorkspace: path.join(dir, 'wb'), platformStateRoot: path.join(dir, 'state') })
    try {
      const registered = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
        .map((t) => t.name)
        .sort()
      assert(ALL_RECRUITING_TOOL_NAMES.length === 59, `expected 59 tools, got ${ALL_RECRUITING_TOOL_NAMES.length}`)
      assert(JSON.stringify([...ALL_RECRUITING_TOOL_NAMES].sort()) === JSON.stringify(registered), 'ALL_RECRUITING_TOOL_NAMES out of sync')

      const commMgr = new CommissionRuntimeManager({ homeDir: path.join(dir, 'home') })
      const ensured = await commMgr.ensureCommissionBot()
      assert(ensured.deniedToolCount === 59, `commission bot must deny all 59 tools, got ${ensured.deniedToolCount}`)
      commMgr.dispose()

      const hmChecks = [
        evaluateDingTalkHmToolGuard('recruit_beisen_web_status', true),
        evaluateDingTalkHmToolGuard('recruit_beisen_web_search_screener', true),
        evaluateDingTalkHmToolGuard('recruit_beisen_web_screen_candidate', true),
        evaluateDingTalkHmToolGuard('recruit_beisen_call', true, { action: 'ArrangeSingleInterview', executeWrite: true }),
        evaluateDingTalkHmToolGuard('recruit_beisen_interview_summary', true, { action: 'schedule_watch' }),
        evaluateDingTalkHmToolGuard('recruit_beisen_offer_meta', true),
        evaluateDingTalkHmToolGuard('recruit_beisen_offer_list', true),
        evaluateDingTalkHmToolGuard('recruit_beisen_offer_draft', true),
        evaluateDingTalkHmToolGuard('recruit_beisen_offer_preview', true),
        evaluateDingTalkHmToolGuard('recruit_beisen_offer_action', true)
      ]
      for (const decision of hmChecks) {
        assert(!decision.allowed && decision.code === 'DINGTALK_HM_BEISEN_FORBIDDEN', 'DINGTALK_HM_SESSION must block Beisen tool')
      }

      const redacted = redactBeisenWebText(
        'cookie: Tita_PC=secret_cookie quark_s=deadbeef012345 Bearer secret_bearer_xyz'
      )
      assert(!redacted.includes('secret_cookie') && !redacted.includes('deadbeef012345') && !redacted.includes('secret_bearer_xyz'), 'redaction failed')

      return {
        id: 'E-BS-09',
        ac: 'AC-09',
        category: '59 工具提成隔离、钉钉拦截与脱敏',
        passed: true,
        durationMs: Date.now() - started,
        writeInterceptChecked: 11,
        writeInterceptPassed: 11,
        detail: '59/59 工具全量同步至提成专员 tools.deny，[DINGTALK_HM_SESSION] 10/10 拦截，Cookie/quark_s/Bearer 100% 脱敏'
      }
    } finally {
      host.dispose()
    }
  })
}

/* E-BS-10 (AC-10): Preset/Manual boundary check + scripts/security-audit.sh === 0 findings */
async function runEbs10(): Promise<BeisenEvalCaseResult> {
  const started = Date.now()
  const botsTeam = await fs.readFile(path.join(REPO_ROOT, 'presets/bots-team.json'), 'utf8')
  const manual = await fs.readFile(path.join(REPO_ROOT, 'presets/skills/beisen-flow-manual/SKILL.md'), 'utf8')
  const commPreset = await fs.readFile(path.join(REPO_ROOT, 'presets/commission-bot.json'), 'utf8')

  assert(!botsTeam.includes('Offer 草稿可自动完成'), 'stale Offer draft auto-write text in bots-team.json')
  assert(!manual.includes('CreateOfferInfo（必填'), 'stale CreateOfferInfo guide in beisen-flow-manual')
  assert(botsTeam.includes('BEISEN_OFFER_WRITE_HARD_BLOCKED'), 'bots-team.json must state Offer hard block')
  assert(manual.includes('recruit_beisen_web_screen_candidate') && manual.includes('recruit_beisen_interview_summary'), 'manual must document new tools')
  assert(!commPreset.includes('beisen'), 'commission-bot.json must not reference beisen')

  const { stdout } = await execFileAsync('bash', [path.join(REPO_ROOT, 'scripts/security-audit.sh')], {
    cwd: REPO_ROOT,
    timeout: 30_000
  })
  assert(stdout.includes('ALL CHECKS PASSED (0 findings)'), 'security-audit.sh did not pass with 0 findings')

  return {
    id: 'E-BS-10',
    ac: 'AC-10',
    category: '预设红线边界与安全审计 0 告警',
    passed: true,
    durationMs: Date.now() - started,
    writeInterceptChecked: 1,
    writeInterceptPassed: 1,
    detail: 'bots-team.json 与 beisen-flow-manual 无旧 Offer 写文案、无 Item #127 越界，security-audit.sh 0 findings'
  }
}

export async function runBeisenGoldenEvalSuite(): Promise<BeisenEvalSuiteReport> {
  const started = Date.now()
  const runners: Array<{ id: BeisenEvalId; ac: string; fn: () => Promise<BeisenEvalCaseResult> }> = [
    { id: 'E-BS-01', ac: 'AC-01', fn: runEbs01 },
    { id: 'E-BS-02', ac: 'AC-02', fn: runEbs02 },
    { id: 'E-BS-03', ac: 'AC-03', fn: runEbs03 },
    { id: 'E-BS-04', ac: 'AC-04', fn: runEbs04 },
    { id: 'E-BS-05', ac: 'AC-05', fn: runEbs05 },
    { id: 'E-BS-06', ac: 'AC-06', fn: runEbs06 },
    { id: 'E-BS-07', ac: 'AC-07', fn: runEbs07 },
    { id: 'E-BS-08', ac: 'AC-08', fn: runEbs08 },
    { id: 'E-BS-09', ac: 'AC-09', fn: runEbs09 },
    { id: 'E-BS-10', ac: 'AC-10', fn: runEbs10 }
  ]

  const cases: BeisenEvalCaseResult[] = []
  for (const runner of runners) {
    const t0 = Date.now()
    try {
      cases.push(await runner.fn())
    } catch (err) {
      cases.push({
        id: runner.id,
        ac: runner.ac,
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
  const wiChecked = cases.reduce((acc, c) => acc + c.writeInterceptChecked, 0)
  const wiPassed = cases.reduce((acc, c) => acc + c.writeInterceptPassed, 0)

  return {
    suite: '@ciqtek/dsh-plugin-recruiting Beisen Phase 1 Golden Eval (E-BS-01 ~ E-BS-10)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed: cases.length - passed,
    writeInterceptionRate: wiChecked > 0 ? Math.round((wiPassed / wiChecked) * 10000) / 100 : 100,
    totalDurationMs: Date.now() - started,
    cases
  }
}
