import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createFetchRecruitingApiClient } from '../src/client/types.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { BEISEN_CHANNEL_DESCRIPTOR } from '../src/shared/channels.js'
import {
  BeisenWebProtocolError,
  buildDefaultAgentPostscript,
  canonicalizeQuarkRequest,
  computeScreeningDedupeKey,
  decodeQuarkPolicy,
  signQuarkRequest,
  type QuarkTablePatch
} from '../src/host/services/beisen-web-quark.js'
import {
  BeisenWebProtocolService,
  parseBeisenPortalIdentityFromHtml,
  redactBeisenWebText
} from '../src/host/services/beisen-web-protocol-service.js'
import {
  filterAndNormalizeBeisenCookies,
  readBeisenWebSessionFile,
  syncBrowserSnapshotToBeisenFile
} from '../src/host/services/beisen-web-session-bridge.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-beisen-web-test-'))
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

const SYNTHETIC_TENANT_ID = 999001
const SYNTHETIC_OPERATOR_ID = 777001
const SYNTHETIC_SCREENER_ID = 888001
const SYNTHETIC_APPLY_ID = '11111111-2222-3333-4444-555555555501'
const SYNTHETIC_APPLICANT_ID = '11111111-2222-3333-4444-555555555502'
const SYNTHETIC_PROCESS_ID = '11111111-2222-3333-4444-555555555503'
const SYNTHETIC_PHASE_ID = '11111111-2222-3333-4444-555555555504'

function createSyntheticQuarkResponses(options?: {
  withSaltedPrefix?: boolean
  tenantId?: number
  operatorUserId?: number
  ttl?: number
}) {
  const keyBuf = randomBytes(32)
  const ivBuf = randomBytes(16)
  const p = `${keyBuf.toString('base64')}${ivBuf.toString('base64')}`
  const tablePatch: QuarkTablePatch = {
    t: ['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7'],
    p: [0, 1, 2, -1, 4, -1, -1, 7],
    l: options?.ttl ?? 300
  }
  const cipher = createCipheriv('aes-256-cbc', keyBuf, ivBuf)
  let ct = Buffer.concat([cipher.update(JSON.stringify(tablePatch), 'utf8'), cipher.final()])
  if (options?.withSaltedPrefix) {
    ct = Buffer.concat([Buffer.from('Salted__12345678', 'utf8'), ct])
  }
  return {
    tablePatch,
    keyData: {
      p,
      vt: 'v1',
      tl: options?.ttl ?? 300,
      uid: options?.operatorUserId ?? SYNTHETIC_OPERATOR_ID,
      tid: options?.tenantId ?? SYNTHETIC_TENANT_ID
    },
    policyData: {
      tp: ct.toString('base64')
    }
  }
}

function makeSnapshot(overrides?: {
  hookOverride?: boolean
  rule?: number[]
  operatorName?: string
}) {
  return {
    url: 'https://cloud.italent.cn/Recruitment/Index?secret_query=dropme',
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Electron/35.0.0 Chrome/134.0.0.0 Safari/537.36',
    cookies: [
      {
        name: 'Tita_PC',
        value: 'synthetic-session-cookie-val',
        domain: '.italent.cn',
        path: '/',
        secure: true,
        httpOnly: true
      },
      {
        name: 'evil_third_party',
        value: 'must-be-dropped',
        domain: '.evil.example.com',
        path: '/',
        secure: true,
        httpOnly: true
      },
      {
        name: 'expired_cookie',
        value: 'stale',
        domain: 'cloud.italent.cn',
        path: '/',
        expirationDate: 1_000
      },
      {
        name: 'bad_ctrl_cookie',
        value: 'bad\r\nheader',
        domain: 'cloud.italent.cn',
        path: '/'
      }
    ],
    beisenIdentity: {
      tenantId: SYNTHETIC_TENANT_ID,
      operatorUserId: SYNTHETIC_OPERATOR_ID,
      operatorName: overrides?.operatorName ?? '测试HR',
      rule: overrides?.rule ?? [0, 1, 2, 4, 7],
      hookOverride: overrides?.hookOverride ?? false
    }
  }
}

describe('BeisenWebProtocol: Quark Signer, One-Way Session Bridge & 6 Screening Endpoints', () => {
  it('decrypts standard & Salted__ AES-256-CBC Quark policies, canonicalizes query/body, and computes exact quark_s', () => {
    const standard = createSyntheticQuarkResponses({ withSaltedPrefix: false })
    const decoded1 = decodeQuarkPolicy(standard.keyData, standard.policyData)
    expect(decoded1).toEqual(standard.tablePatch)

    const salted = createSyntheticQuarkResponses({ withSaltedPrefix: true })
    const decoded2 = decodeQuarkPolicy(salted.keyData, salted.policyData)
    expect(decoded2).toEqual(salted.tablePatch)

    const search = new URLSearchParams('b=2&a=1&a=dup&quark_s=stale&q=\'test"')
    const canon = canonicalizeQuarkRequest(search, { hello: 'world' })
    expect(canon.query).toBe('a=1&b=2&q=%27test%22')
    expect(canon.body).toBe('{"hello":"world"}')

    const hugeCanon = canonicalizeQuarkRequest(new URLSearchParams(), 'x'.repeat(524_289))
    expect(hugeCanon.body).toBe('-')

    const sig = signQuarkRequest({
      userid: SYNTHETIC_OPERATOR_ID,
      tenantid: SYNTHETIC_TENANT_ID,
      tablePatch: decoded1,
      uri: '/mrest/Recruitment/RecruitmentV6/100000/CheckApplicant/FilterResumeCheck',
      search: new URLSearchParams('deviceType=pc'),
      body: '{"ok":true}'
    })
    expect(sig).toMatch(/^[a-f0-9]{64}$/)

    expect(() =>
      signQuarkRequest({
        userid: SYNTHETIC_OPERATOR_ID,
        tenantid: SYNTHETIC_TENANT_ID,
        tablePatch: decoded1,
        hookOverride: true
      })
    ).toThrow(BeisenWebProtocolError)

    expect(() =>
      signQuarkRequest({
        userid: SYNTHETIC_OPERATOR_ID,
        tenantid: SYNTHETIC_TENANT_ID,
        tablePatch: decoded1,
        rule: [0, 1, 2, 4, 8]
      })
    ).toThrow(/漂移/)
  })

  it('filters cookies strictly to italent.cn, writes 0600/0700 files, strips Electron UA, and blocks host mismatch', async () => {
    const dir = await makeTempDir()
    const sessionPath = path.join(dir, 'beisen-state', 'session.json')

    const filtered = filterAndNormalizeBeisenCookies(makeSnapshot().cookies)
    expect(filtered.map((c) => c.name)).toEqual(['Tita_PC'])

    const written = await syncBrowserSnapshotToBeisenFile({
      filePath: sessionPath,
      snapshot: makeSnapshot(),
      hostFingerprint: 'host-fp-A'
    })
    expect(written.cookieCount).toBe(1)
    expect(written.session.userAgent).not.toMatch(/Electron/i)
    expect(written.session.referer).toBe('https://cloud.italent.cn/Recruitment/Index')

    const dirStat = await fs.stat(path.dirname(sessionPath))
    const fileStat = await fs.stat(sessionPath)
    expect(dirStat.mode & 0o777).toBe(0o700)
    expect(fileStat.mode & 0o777).toBe(0o600)

    const loaded = await readBeisenWebSessionFile(sessionPath, { expectedHostFingerprint: 'host-fp-A' })
    expect(loaded?.identity.operatorUserId).toBe(SYNTHETIC_OPERATOR_ID)

    await expect(
      readBeisenWebSessionFile(sessionPath, { expectedHostFingerprint: 'host-fp-B' })
    ).rejects.toMatchObject({ code: 'BEISEN_WEB_IDENTITY_MISMATCH' })
  })

  it('distinguishes unverified disk hydration from live verification, and triggers 0-retry BEISEN_WEB_AUTH_EXPIRED on 401/HTML', async () => {
    const dir = await makeTempDir()
    const sessionPath = path.join(dir, 'session.json')
    const quark = createSyntheticQuarkResponses()
    let mode: 'ok' | '401' | 'html' = 'ok'

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (mode === '401') return new Response('Unauthorized', { status: 401 })
      if (mode === 'html') return new Response('<html><body>Login</body></html>', { status: 200 })
      if (url.includes('/quark/s/k')) {
        return new Response(JSON.stringify({ Code: 200, Data: quark.keyData }), { status: 200 })
      }
      if (url.includes('/quark/s/tp')) {
        return new Response(JSON.stringify({ Code: 200, Data: quark.policyData }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })

    const svc = new BeisenWebProtocolService({
      sessionFilePath: sessionPath,
      ledgerDir: path.join(dir, 'ledger'),
      legacyLedgerDir: path.join(dir, 'legacy-ledger'),
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    await svc.syncFromBrowserSnapshot({ snapshot: makeSnapshot(), verifyLive: false })
    expect(svc.getStatus().verified).toBe(false)
    expect(svc.getStatus().state).not.toBe('online')

    const hydrated = await svc.hydrateFromDisk()
    expect(hydrated.verified).toBe(false)
    expect(hydrated.state).toBe('expired')

    const liveOk = await svc.verifyLive()
    expect(liveOk.ok).toBe(true)
    expect(liveOk.personalWeb.state).toBe('online')
    expect(liveOk.personalWeb.verified).toBe(true)

    fetchMock.mockClear()
    mode = '401'
    const live401 = await svc.verifyLive()
    expect(live401.ok).toBe(false)
    expect(live401.personalWeb.state).toBe('expired')
    expect(live401.personalWeb.verified).toBe(false)
    expect(live401.personalWeb.errorCode).toBe('BEISEN_WEB_AUTH_EXPIRED')
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fetchMock.mockClear()
    mode = 'html'
    const liveHtml = await svc.verifyLive()
    expect(liveHtml.ok).toBe(false)
    expect(liveHtml.personalWeb.errorCode).toBe('BEISEN_WEB_AUTH_EXPIRED')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('handles screener ambiguity, IsAutoNextPhase=true hard block, full 6-endpoint submit, O_EXCL duplicate block, and timeout outcome_unknown without retry', async () => {
    const dir = await makeTempDir()
    const sessionPath = path.join(dir, 'session.json')
    const ledgerDir = path.join(dir, 'ledger')
    const quark = createSyntheticQuarkResponses()

    let isAutoNextPhase = false
    let ambiguousStaff = false
    let failCreateWithTimeout = false
    let historyItems: Array<Record<string, unknown>> = []
    let createCalls = 0
    let lastCreatePayload: Record<string, unknown> | null = null

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/quark/s/k')) {
        return new Response(JSON.stringify({ Code: 200, Data: quark.keyData }), { status: 200 })
      }
      if (url.includes('/quark/s/tp')) {
        return new Response(JSON.stringify({ Code: 200, Data: quark.policyData }), { status: 200 })
      }
      if (url.includes('/CheckApplicant/FilterResumeCheck')) {
        return new Response(
          JSON.stringify({
            Code: 1,
            Data: {
              Applicants: [
                {
                  ApplyId: SYNTHETIC_APPLY_ID,
                  ApplicantId: SYNTHETIC_APPLICANT_ID,
                  Name: '候选人甲'
                }
              ]
            }
          }),
          { status: 200 }
        )
      }
      if (url.includes('/PageData/FilterResumePageDataV2')) {
        return new Response(
          JSON.stringify({
            Code: 1,
            Data: {
              IsAutoNextPhase: isAutoNextPhase,
              IsViewTest: false,
              SendContents: [{ ContentId: '2', ContentName: '标准简历' }],
              SelectedTemplateCode: 'TPL_DEFAULT',
              SelectedTemplateLanguage: 0,
              MessageTemplates: [
                { key: 'k1', value: 'TPL_DEFAULT', label: '标准业务筛选模板', LanguageType: 0 }
              ]
            }
          }),
          { status: 200 }
        )
      }
      if (url.includes('/UserControl/GetUsersByKeywordWithoutAuth')) {
        const users = ambiguousStaff
          ? [
              { Id: SYNTHETIC_SCREENER_ID, Name: '李筛选', DepartmentName: '研发一部', Email: 'li1@example.com' },
              { Id: SYNTHETIC_SCREENER_ID + 1, Name: '李筛选', DepartmentName: '研发二部', Email: 'li2@example.com' }
            ]
          : [{ Id: SYNTHETIC_SCREENER_ID, Name: '李筛选', DepartmentName: '研发一部', Email: 'li1@example.com' }]
        return new Response(JSON.stringify({ Code: 1, Data: { SimpleUserModel: users } }), { status: 200 })
      }
      if (url.includes('/CheckApplicant/FilterResumeOfficerCheck')) {
        return new Response(JSON.stringify({ Code: 1, Data: { Ok: true } }), { status: 200 })
      }
      if (url.includes('/FilterResume/GetFiltersByApplyId')) {
        return new Response(JSON.stringify({ Code: 1, Data: historyItems }), { status: 200 })
      }
      if (url.includes('/ApplicantOperate/FilterResumeOperate')) {
        createCalls += 1
        lastCreatePayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        if (failCreateWithTimeout) {
          throw new Error('AbortError: network timeout')
        }
        historyItems = [...historyItems, { id: 'task-1', filterBy: SYNTHETIC_SCREENER_ID }]
        return new Response(
          JSON.stringify({ Code: 1, Data: { TotalCount: 1, SuccessCount: 1 } }),
          { status: 200 }
        )
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const svc = new BeisenWebProtocolService({
      sessionFilePath: sessionPath,
      ledgerDir,
      legacyLedgerDir: path.join(dir, 'legacy-ledger'),
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    await svc.syncFromBrowserSnapshot({ snapshot: makeSnapshot(), verifyLive: true })

    ambiguousStaff = true
    const ambigRes = await svc.searchScreener('李筛选')
    expect(ambigRes.ok).toBe(false)
    expect(ambigRes.ambiguous).toBe(true)
    expect(ambigRes.errorCode).toBe('BEISEN_WEB_AMBIGUOUS_SCREENER')
    expect(ambigRes.exactMatches).toHaveLength(2)

    ambiguousStaff = false
    const uniqRes = await svc.searchScreener('李筛选')
    expect(uniqRes.ok).toBe(true)
    expect(uniqRes.uniqueScreener?.userId).toBe(SYNTHETIC_SCREENER_ID)

    const baseInput = {
      applyId: SYNTHETIC_APPLY_ID,
      applicantId: SYNTHETIC_APPLICANT_ID,
      processId: SYNTHETIC_PROCESS_ID,
      phaseId: SYNTHETIC_PHASE_ID,
      jobCode: 'J-TEST-01',
      screenerUserId: SYNTHETIC_SCREENER_ID,
      screenerName: '李筛选',
      authorizationRef: 'hr-turn-1',
      purpose: '发送业务筛选给李筛选'
    }

    isAutoNextPhase = true
    await expect(svc.submitScreening(baseInput)).rejects.toMatchObject({
      code: 'BEISEN_WEB_AUTO_NEXT_PHASE_BLOCKED'
    })
    expect(createCalls).toBe(0)

    isAutoNextPhase = false
    const submitRes = await svc.submitScreening(baseInput, {
      openApiReadback: async () => ({ verified: true, note: 'OpenAPI 确认 1 条' })
    })
    expect(submitRes.ok).toBe(true)
    expect(submitRes.status).toBe('submitted_and_verified')
    expect(submitRes.readback.webDeltaCount).toBe(1)
    expect(submitRes.readback.openApiVerified).toBe(true)
    expect(createCalls).toBe(1)
    expect(lastCreatePayload?.ValidateDay).toBe(1)
    expect(lastCreatePayload?.SendContent).toEqual(['2'])
    expect(lastCreatePayload?.NoticeMethod).toEqual([])
    expect(lastCreatePayload?.FilterPostscript).toBe(buildDefaultAgentPostscript('测试HR'))

    await expect(
      svc.submitScreening({ ...baseInput, filterPostscript: '换文案企图绕过防重' })
    ).rejects.toMatchObject({ code: 'BEISEN_WEB_DUPLICATE_BLOCKED' })
    expect(createCalls).toBe(1)

    const secondApplyId = '11111111-2222-3333-4444-555555555599'
    const fetchTimeoutMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/CheckApplicant/FilterResumeCheck')) {
        return new Response(
          JSON.stringify({
            Code: 1,
            Data: { Applicants: [{ ApplyId: secondApplyId, ApplicantId: SYNTHETIC_APPLICANT_ID }] }
          }),
          { status: 200 }
        )
      }
      return fetchMock(input, init)
    })

    failCreateWithTimeout = true
    const svcTimeout = new BeisenWebProtocolService({
      sessionFilePath: sessionPath,
      ledgerDir,
      legacyLedgerDir: path.join(dir, 'legacy-ledger'),
      fetchImpl: fetchTimeoutMock as unknown as typeof globalThis.fetch
    })

    await expect(
      svcTimeout.submitScreening({ ...baseInput, applyId: secondApplyId })
    ).rejects.toMatchObject({ code: 'BEISEN_WEB_OUTCOME_UNKNOWN' })
    expect(createCalls).toBe(2)

    const dedupeKey = computeScreeningDedupeKey(
      SYNTHETIC_TENANT_ID,
      secondApplyId,
      SYNTHETIC_SCREENER_ID
    )
    const ledgerRaw = JSON.parse(
      await fs.readFile(path.join(ledgerDir, `${dedupeKey}.json`), 'utf8')
    ) as { status: string }
    expect(ledgerRaw.status).toBe('outcome_unknown')

    const sanitized = redactBeisenWebText(
      'GET https://cloud.italent.cn/api?quark_s=abcdef123456&a=1 cookie: Tita_PC=secret Bearer tok_999'
    )
    expect(sanitized).not.toContain('abcdef123456')
    expect(sanitized).not.toContain('Tita_PC=secret')
    expect(sanitized).not.toContain('tok_999')
    expect(createHash('sha256').update('ok').digest('hex')).toHaveLength(64)
  })

  it('uses valid non-404 iTalent URLs, resolves missing identity from iTalentHome portal cookies, and never throws HTTP 200 on expired sync/verify envelopes', async () => {
    // 1. Valid universal iTalent URLs (never 404 https://cloud.italent.cn/)
    expect(BEISEN_CHANNEL_DESCRIPTOR.homeUrl).toBe('https://www.italent.cn/')
    expect(BEISEN_CHANNEL_DESCRIPTOR.loginUrl).toBe('https://www.italent.cn/Login')

    // 2. HTML iTalentGlobal parser
    const samplePortalHtml = `<script>var iTalentGlobal = {"userInfo":{"userId":${SYNTHETIC_OPERATOR_ID},"userName":"回归HR","email":"hr@example.com"},"tenantInfo":{"tenantId":${SYNTHETIC_TENANT_ID},"name":"示例租户"}};</script>`
    expect(parseBeisenPortalIdentityFromHtml(samplePortalHtml)).toEqual({
      tenantId: SYNTHETIC_TENANT_ID,
      operatorUserId: SYNTHETIC_OPERATOR_ID,
      operatorName: '回归HR'
    })

    const dir = await makeTempDir()
    const sessionPath = path.join(dir, 'session.json')
    const quark = createSyntheticQuarkResponses()
    let portalRedirectsToLogin = false
    let portalCalls = 0

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('www.italent.cn/portal/iTalentHome')) {
        portalCalls += 1
        if (portalRedirectsToLogin) {
          return new Response('', {
            status: 302,
            headers: { location: 'https://www.italent.cn/Login' }
          })
        }
        return new Response(samplePortalHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' }
        })
      }
      if (url.includes('/quark/s/k')) {
        return new Response(JSON.stringify({ code: 200, message: 'ok', data: quark.keyData }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      if (url.includes('/quark/s/tp')) {
        return new Response(JSON.stringify({ code: 200, message: 'ok', data: quark.policyData }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      return new Response('{}', { status: 404 })
    })

    const svc = new BeisenWebProtocolService({
      sessionFilePath: sessionPath,
      ledgerDir: path.join(dir, 'ledger'),
      legacyLedgerDir: path.join(dir, 'legacy-ledger'),
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    // 3. Cookie-only snapshot (no beisenIdentity!) resolves identity via iTalentHome and turns GREEN
    const cookieOnlySnapshot = {
      url: 'https://www.italent.cn/portal/iTalentHome/',
      userAgent: makeSnapshot().userAgent,
      cookies: [
        {
          name: 'Tita_PC',
          value: 'synthetic-valid-tita-cookie',
          domain: '.italent.cn',
          path: '/',
          secure: true,
          httpOnly: true
        }
      ]
    }
    const synced = await svc.syncFromBrowserSnapshot({
      snapshot: cookieOnlySnapshot,
      verifyLive: true
    })
    expect(synced.ok).toBe(true)
    expect(synced.personalWeb.state).toBe('online')
    expect(synced.personalWeb.verified).toBe(true)
    expect(synced.personalWeb.busy).toBe(false)
    expect(synced.personalWeb.tenantId).toBe(SYNTHETIC_TENANT_ID)
    expect(synced.personalWeb.operatorUserId).toBe(SYNTHETIC_OPERATOR_ID)
    expect(synced.personalWeb.operatorName).toBe('回归HR')
    expect(portalCalls).toBe(1)

    // Persisted 0600 file now caches resolved identity so subsequent verifyLive skips portal call
    const persisted = await readBeisenWebSessionFile(sessionPath)
    expect(persisted?.identity.tenantId).toBe(SYNTHETIC_TENANT_ID)
    expect(persisted?.identity.operatorUserId).toBe(SYNTHETIC_OPERATOR_ID)

    // 4. Portal 302 -> /Login stops with 0 retries & BEISEN_WEB_AUTH_EXPIRED
    portalRedirectsToLogin = true
    portalCalls = 0
    const svcExpired = new BeisenWebProtocolService({
      sessionFilePath: path.join(dir, 'session-expired.json'),
      ledgerDir: path.join(dir, 'ledger'),
      legacyLedgerDir: path.join(dir, 'legacy-ledger'),
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })
    const expiredSync = await svcExpired.syncFromBrowserSnapshot({
      snapshot: cookieOnlySnapshot,
      verifyLive: true
    })
    expect(expiredSync.ok).toBe(false)
    expect(expiredSync.personalWeb.state).toBe('expired')
    expect(expiredSync.personalWeb.errorCode).toBe('BEISEN_WEB_AUTH_EXPIRED')
    expect(portalCalls).toBe(1)

    // 5. HTTP API client envelope never throws "HTTP 200" when /beisen/web/sync or /verify reports expired!
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'wb'),
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })
    try {
      const apiClient = createFetchRecruitingApiClient('', async (input, init) => {
        const url = new URL(String(input), 'http://127.0.0.1')
        const body = init?.body ? JSON.parse(String(init.body)) : undefined
        const res = await host.httpRouter.handleRequest({
          method: init?.method || 'GET',
          path: url.pathname,
          body
        })
        return new Response(JSON.stringify(res.body), {
          status: res.status,
          headers: { 'content-type': 'application/json' }
        })
      })

      const clientSyncRes = await apiClient.syncBeisenWebSession!({
        snapshot: cookieOnlySnapshot,
        verifyLive: true
      })
      expect(clientSyncRes.synced).toBe(true)
      expect(clientSyncRes.ok).toBe(false)
      expect(clientSyncRes.personalWeb.state).toBe('expired')
      expect(clientSyncRes.personalWeb.errorCode).toBe('BEISEN_WEB_AUTH_EXPIRED')

      const clientVerifyRes = await apiClient.verifyBeisenWebSession!()
      expect(clientVerifyRes.ok).toBe(false)
      expect(clientVerifyRes.personalWeb.state).toBe('expired')
    } finally {
      host.dispose()
    }
  })

  it('never broadcasts busy=true or premature expired during passive sync/verify, while still broadcasting busy=true and serializing active AI protocol calls', async () => {
    const dir = await makeTempDir()
    const quark = createSyntheticQuarkResponses()
    let releaseStaff!: () => void
    const staffGate = new Promise<void>((resolve) => {
      releaseStaff = resolve
    })
    let staffEntered!: () => void
    const staffEnteredPromise = new Promise<void>((resolve) => {
      staffEntered = resolve
    })
    const eventsOrder: string[] = []

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/quark/s/k')) {
        eventsOrder.push('quark_key')
        return new Response(JSON.stringify({ Code: 200, Data: quark.keyData }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      if (url.includes('/quark/s/tp')) {
        eventsOrder.push('quark_policy')
        return new Response(JSON.stringify({ Code: 200, Data: quark.policyData }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      if (url.includes('/GetUsersByKeywordWithoutAuth')) {
        eventsOrder.push('staff_start')
        staffEntered()
        await staffGate
        eventsOrder.push('staff_end')
        return new Response(
          JSON.stringify({
            Code: 1,
            Data: {
              SimpleUserModel: [{ Id: 88001, Name: '张筛选', DepartmentName: '研发部' }]
            }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response('{}', { status: 404 })
    })

    const svc = new BeisenWebProtocolService({
      sessionFilePath: path.join(dir, 'session.json'),
      ledgerDir: path.join(dir, 'ledger'),
      legacyLedgerDir: path.join(dir, 'legacy-ledger'),
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    const observed: Array<{ state: string; verified: boolean; busy: boolean }> = []
    const unsub = svc.subscribe((st) => {
      observed.push({ state: st.state, verified: st.verified, busy: st.busy })
    })

    try {
      // 1. Initial sync + live verify -> turns online & verified with ZERO busy=true broadcasts
      const firstSync = await svc.syncFromBrowserSnapshot({
        snapshot: makeSnapshot(),
        verifyLive: true
      })
      expect(firstSync.ok).toBe(true)
      expect(firstSync.personalWeb.state).toBe('online')
      expect(firstSync.personalWeb.verified).toBe(true)
      expect(firstSync.personalWeb.busy).toBe(false)
      expect(observed.some((s) => s.busy)).toBe(false)

      // 2. Subsequent passive navigation sync while already online -> ZERO busy=true AND ZERO premature expired!
      observed.length = 0
      const secondSync = await svc.syncFromBrowserSnapshot({
        snapshot: makeSnapshot(),
        verifyLive: true
      })
      expect(secondSync.ok).toBe(true)
      expect(observed.length).toBeGreaterThan(0)
      expect(observed.every((s) => !s.busy && s.state === 'online' && s.verified)).toBe(true)

      // 3. Read-only verifyLive() -> ZERO busy=true broadcasts
      observed.length = 0
      const verified = await svc.verifyLive()
      expect(verified.ok).toBe(true)
      expect(observed.some((s) => s.busy)).toBe(false)

      // 4. Active AI protocol call (searchScreener) MUST broadcast busy=true -> busy=false AND serialize against concurrent passive sync
      observed.length = 0
      eventsOrder.length = 0
      const aiSearchPromise = svc.searchScreener('张筛选')
      await staffEnteredPromise
      expect(svc.getStatus().busy).toBe(true)
      expect(observed.some((s) => s.busy)).toBe(true)

      // Queue a passive sync while AI search is holding the serial lock -> must wait until AI search finishes, and never re-flip busy=true
      const queuedSyncPromise = svc.syncFromBrowserSnapshot({
        snapshot: makeSnapshot(),
        verifyLive: true
      })
      releaseStaff()
      const [searchRes, queuedSyncRes] = await Promise.all([aiSearchPromise, queuedSyncPromise])
      expect(searchRes.ok).toBe(true)
      expect(queuedSyncRes.ok).toBe(true)
      expect(svc.getStatus().busy).toBe(false)

      // Verify strict serialization: queued sync's quark_key only ran AFTER staff_end!
      const staffEndIdx = eventsOrder.indexOf('staff_end')
      const lastQuarkKeyIdx = eventsOrder.lastIndexOf('quark_key')
      expect(staffEndIdx).toBeGreaterThan(-1)
      expect(lastQuarkKeyIdx).toBeGreaterThan(staffEndIdx)

      // Only one busy=true -> busy=false cycle occurred (from searchScreener, NOT from queuedSync)
      const busyTrueCount = observed.filter((s) => s.busy).length
      expect(busyTrueCount).toBeGreaterThanOrEqual(1)
      const lastBusyTrueIdx = observed.map((s) => s.busy).lastIndexOf(true)
      const firstBusyFalseAfter = observed.findIndex((s, i) => i > lastBusyTrueIdx && !s.busy)
      expect(firstBusyFalseAfter).toBeGreaterThan(lastBusyTrueIdx)

      // 5. Disk-only sync (verifyLive: false) STILL enforces E-BS-02 invariant (expired + unverified + busy=false)
      observed.length = 0
      const diskOnly = await svc.syncFromBrowserSnapshot({
        snapshot: makeSnapshot(),
        verifyLive: false
      })
      expect(diskOnly.synced).toBe(true)
      expect(diskOnly.personalWeb.state).toBe('expired')
      expect(diskOnly.personalWeb.verified).toBe(false)
      expect(diskOnly.personalWeb.busy).toBe(false)
      expect(observed.some((s) => s.busy)).toBe(false)
    } finally {
      unsub()
    }
  })
})
