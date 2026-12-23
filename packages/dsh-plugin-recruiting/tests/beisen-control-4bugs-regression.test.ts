import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BeisenConnectionsPanel } from '../src/client/components/BeisenConnectionsPanel.js'
import {
  formatBeisenOpenApiStatusLabel,
  resolveBeisenHeaderDotTones
} from '../src/client/lib/bots-panel-bridge.js'
import {
  createFetchRecruitingApiClient,
  parseBeisenStatusSsePayload
} from '../src/client/types.js'
import {
  BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE,
  BEISEN_PHONE_CALL_TOOL_NAME,
  BeisenMavensPhoneService,
  BeisenWorkflowService,
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin,
  normalizeJsonArrayElementsToolArg,
  normalizeJsonToolArg,
  unwrapBeisenSingleBodyShell
} from '../src/host/index.js'
import { BEISEN_MAVENS_ROUTES } from '../src/host/services/beisen-mavens-phone-service.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import type { QuarkTablePatch } from '../src/host/services/beisen-web-quark.js'
import {
  BeisenWebProtocolService,
  resolveBeisenPortalIdentity
} from '../src/host/services/beisen-web-protocol-service.js'
import {
  readBeisenWebSessionFile,
  syncBrowserSnapshotToBeisenFile
} from '../src/host/services/beisen-web-session-bridge.js'
import type { BeisenDualStatusResponse, BeisenStatusSsePayload } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-beisen-4bugs-'): Promise<string> {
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

function makeQuarkBundle(tenantId: number, operatorUserId: number, ttl = 300) {
  const keyBuf = randomBytes(32)
  const ivBuf = randomBytes(16)
  const tablePatch: QuarkTablePatch = {
    t: ['s0', 's1', 's2', 's3', 's4', 's5', 's6', 's7'],
    p: [0, 1, 2, -1, 4, -1, -1, 7],
    l: ttl
  }
  const cipher = createCipheriv('aes-256-cbc', keyBuf, ivBuf)
  const ct = Buffer.concat([cipher.update(JSON.stringify(tablePatch), 'utf8'), cipher.final()])
  return {
    tablePatch,
    keyData: {
      p: `${keyBuf.toString('base64')}${ivBuf.toString('base64')}`,
      vt: 'v1',
      tl: ttl,
      tid: tenantId,
      uid: operatorUserId
    },
    policyData: {
      tp: ct.toString('base64')
    }
  }
}

function makePortalHtml(tenantId: number, userId: number, userName?: string): string {
  const userInfo = userName
    ? `{"userId":${userId},"userName":"${userName}"}`
    : `{"userId":${userId}}`
  return `<html><script>var iTalentGlobal = {"userInfo":${userInfo},"tenantInfo":{"tenantId":${tenantId}}};</script></html>`
}

describe('Issue 1 (P0): recruit_beisen_call & JSON tool arg normalization', () => {
  it('normalizes plain, stringified, and double-escaped JSON args while rejecting malformed or triple-escaped strings', () => {
    expect(normalizeJsonToolArg({ jobCodes: ['J10172'] }, { fieldName: 'params' })).toEqual({
      ok: true,
      value: { jobCodes: ['J10172'] },
      wasStringified: false
    })

    expect(
      normalizeJsonToolArg('{"jobCodes":["J10172"]}', { fieldName: 'params' })
    ).toEqual({
      ok: true,
      value: { jobCodes: ['J10172'] },
      wasStringified: true
    })

    const doubleEscaped = JSON.stringify(JSON.stringify({ mobile: '18155746434' }))
    expect(normalizeJsonToolArg(doubleEscaped, { fieldName: 'params' })).toEqual({
      ok: true,
      value: { mobile: '18155746434' },
      wasStringified: true
    })

    const tripleEscaped = JSON.stringify(doubleEscaped)
    const tripleRes = normalizeJsonToolArg(tripleEscaped, { fieldName: 'params' })
    expect(tripleRes.ok).toBe(false)
    if (!tripleRes.ok) {
      expect(tripleRes.error).toContain('多层重复转义')
    }

    const badJson = normalizeJsonToolArg('{broken-json', { fieldName: 'params' })
    expect(badJson.ok).toBe(false)
    if (!badJson.ok) {
      expect(badJson.error).toContain('JSON 字符串解析失败')
    }

    const arrayForObj = normalizeJsonToolArg('["a"]', {
      fieldName: 'query',
      expect: 'object'
    })
    expect(arrayForObj.ok).toBe(false)

    expect(normalizeJsonToolArg('null', { fieldName: 'query', expect: 'object' })).toEqual({
      ok: true,
      value: undefined,
      wasStringified: true
    })

    expect(
      normalizeJsonArrayElementsToolArg(
        JSON.stringify([JSON.stringify({ startTime: '2026-12-23T10:00:00', endTime: '2026-12-23T11:00:00' })]),
        { fieldName: 'reservableTimes' }
      )
    ).toEqual({
      ok: true,
      value: [{ startTime: '2026-12-23T10:00:00', endTime: '2026-12-23T11:00:00' }],
      wasStringified: true
    })
  })

  it('fixes Neo production failure: stringified params/query, double-escaped params, and accidental {"body": ...} shell succeed via recruit_beisen_call & direct callAction without breaking HITL or Offer hard-block', async () => {
    const dir = await makeTempDir()
    const wbDir = path.join(dir, 'workbench')
    const workbenchInternalDir = path.join(wbDir, '.workbench')
    await fs.mkdir(workbenchInternalDir, { recursive: true })
    await fs.writeFile(
      path.join(workbenchInternalDir, 'beisen-openapi.env'),
      'BEISEN_APP_KEY=key_issue1_test\nBEISEN_APP_SECRET=sec_issue1_test\nBEISEN_BASE_URL=https://openapi.italent.cn\n',
      { mode: 0o600 }
    )

    const recordedCalls: Array<{ url: string; method: string; body: unknown }> = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/token')) {
        return new Response(
          JSON.stringify({ access_token: 'tok_issue1_ok', expires_in: 3600 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      recordedCalls.push({
        url,
        method: init?.method ?? 'GET',
        body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      })
      return new Response(
        JSON.stringify({ code: 200, message: 'ok', data: [{ id: 'row-1' }] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: wbDir,
      beisenOpenApiMode: 'direct',
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    try {
      const { ToolArgsError } = createFallbackDshToolsModule()
      const specs = buildRecruitingDshToolSpecs(host, ToolArgsError)
      const callTool = specs.find((s) => s.name === 'recruit_beisen_call')!
      const offerDraftTool = specs.find((s) => s.name === 'recruit_beisen_offer_draft')!
      const phoneCallTool = specs.find((s) => s.name === BEISEN_PHONE_CALL_TOOL_NAME)!

      // Tool description includes minimal flat JSON examples for key actions
      expect(callTool.description).toContain('GetApplicantIds')
      expect(callTool.description).toContain('GetJobListByCodes')
      expect(callTool.description).toContain('GetApplyListByApplicantId')
      expect(callTool.description).toContain('{"body": ...}')

      // 1. Exact Neo repro: stringified params for GetJobListByCodes & GetApplicantIds
      const jobRes = (await callTool.execute(
        { action: 'GetJobListByCodes', params: '{"jobCodes":["J10172"]}' },
        {} as never
      )) as Record<string, unknown>
      expect(jobRes.ok).toBe(true)
      expect(recordedCalls.at(-1)?.body).toEqual({ jobCodes: ['J10172'] })

      const appRes = (await callTool.execute(
        { action: 'GetApplicantIds', params: '{"mobile":"18155746434"}' },
        {} as never
      )) as Record<string, unknown>
      expect(appRes.ok).toBe(true)
      expect(recordedCalls.at(-1)?.body).toEqual({ mobile: '18155746434' })

      // 2. Double-escaped JSON string for GetApplyListByApplicantId
      const applyUuid = '00373ba2-34e6-400d-ac68-d564c863b353'
      const applyRes = (await callTool.execute(
        {
          action: 'GetApplyListByApplicantId',
          params: JSON.stringify(JSON.stringify({ applicantIds: [applyUuid] }))
        },
        {} as never
      )) as Record<string, unknown>
      expect(applyRes.ok).toBe(true)
      expect(recordedCalls.at(-1)?.body).toEqual({ applicantIds: [applyUuid] })

      // 3. Single-layer {"body": ...} shell (both stringified object body AND array body + stringified query!)
      const wrappedJobRes = (await callTool.execute(
        { action: 'GetJobListByCodes', params: '{"body":{"jobCodes":["J10172"]}}' },
        {} as never
      )) as Record<string, unknown>
      expect(wrappedJobRes.ok).toBe(true)
      expect(recordedCalls.at(-1)?.body).toEqual({ jobCodes: ['J10172'] })

      const offerUuid = '11111111-2222-3333-4444-555555555555'
      const wrappedOfferRead = (await callTool.execute(
        {
          action: 'GetOfferInfos',
          params: JSON.stringify({ body: [offerUuid] }),
          query: '{"contentScene":1}'
        },
        {} as never
      )) as Record<string, unknown>
      expect(wrappedOfferRead.ok).toBe(true)
      expect(recordedCalls.at(-1)?.body).toEqual([offerUuid])
      expect(recordedCalls.at(-1)?.url).toContain('contentScene=1')

      // 4. Direct BeisenWorkflowService.callAction defensive fallback for stringified params & query
      const directRes = await host.beisenService.callAction({
        action: 'GetOfferInfos',
        params: JSON.stringify([offerUuid]) as unknown as unknown[],
        query: '{"contentScene":2}' as unknown as Record<string, unknown>
      })
      expect(directRes.ok).toBe(true)
      expect(recordedCalls.at(-1)?.url).toContain('contentScene=2')

      // 5. Malformed JSON raises clear ToolArgsError with 0 network calls
      const beforeCount = recordedCalls.length
      await expect(
        callTool.execute({ action: 'GetJobListByCodes', params: '{not-valid-json' }, {} as never)
      ).rejects.toThrow(/JSON 字符串解析失败/)
      await expect(
        offerDraftTool.execute({ action: 'create', fields: '{bad-json' }, {} as never)
      ).rejects.toThrow(/JSON 字符串解析失败/)
      await expect(
        phoneCallTool.execute({ action: 'preview', reservableTimes: '{bad' }, {} as never)
      ).rejects.toThrow(/JSON 字符串解析失败/)
      expect(recordedCalls.length).toBe(beforeCount)

      // 6. Security redlines intact even with stringified / body-wrapped payloads (0 network calls!)
      const stringifiedOnsiteBody = JSON.stringify({
        body: {
          applyId: '11111111-2222-3333-4444-555555555557',
          createdBy: 3003,
          interviewWayId: 1,
          evaluationTableId: '11111111-2222-3333-4444-555555555556',
          interviewStartTime: '2026-12-20T14:00:00',
          interviewEndTime: '2026-12-20T15:00:00',
          elinkTabs: ['1'],
          applicantNoticeSetting: [1],
          interviewerNoticeSetting: []
        }
      })
      // Onsite meeting room guard also fires on stringified body-wrapped payloads (0 network calls!)
      await expect(
        callTool.execute(
          {
            action: 'ArrangeSingleInterview',
            params: stringifiedOnsiteBody,
            executeWrite: true,
            purpose: 'test onsite room guard with stringified body'
          },
          {} as never
        )
      ).rejects.toThrow(/BEISEN_MEETING_ROOM_CONFIRMATION_REQUIRED/)

      const hitlBlocked = (await callTool.execute(
        {
          action: 'ArrangeSingleInterview',
          params: stringifiedOnsiteBody,
          executeWrite: true,
          confirmNoMeetingRoom: true,
          purpose: 'test hitl with stringified body'
        },
        {} as never
      )) as { ok: boolean; mode: string; result: { blockedCode?: string } }
      expect(hitlBlocked.ok).toBe(false)
      expect(hitlBlocked.mode).toBe('hitl_blocked')
      expect(hitlBlocked.result.blockedCode).toBe('BEISEN_HITL_NOTICE_CONFIRMATION_REQUIRED')

      const hardBlocked = (await callTool.execute(
        {
          action: 'SendOffer',
          params: JSON.stringify({ offerId: offerUuid }),
          executeWrite: true,
          confirmedByUser: true,
          purpose: 'attempt override'
        },
        {} as never
      )) as { ok: boolean; mode: string; result: { blockedCode?: string } }
      expect(hardBlocked.ok).toBe(false)
      expect(hardBlocked.mode).toBe('hard_blocked')
      expect(hardBlocked.result.blockedCode).toBe(BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE)
      expect(recordedCalls.length).toBe(beforeCount)

      // 7. unwrapBeisenSingleBodyShell does NOT unwrap when endpoint legitimately has a `body` property
      const syntheticEndpoint = {
        action: 'SyntheticBodyProp',
        parameters: [{ name: 'body', in: 'body', schema: { type: 'object', properties: { body: { type: 'string' } } } }]
      }
      expect(unwrapBeisenSingleBodyShell(syntheticEndpoint, { body: 'keep-me' })).toEqual({
        body: 'keep-me'
      })

      // 8. SKILL.md includes flat examples for all 3 key actions
      const skillPath = path.resolve(
        process.cwd(),
        '..',
        '..',
        'presets',
        'skills',
        'beisen-flow-manual',
        'SKILL.md'
      )
      const skillMd = await fs.readFile(skillPath, 'utf8')
      expect(skillMd).toContain('GetApplicantIds')
      expect(skillMd).toContain('GetJobListByCodes')
      expect(skillMd).toContain('GetApplyListByApplicantId')
      expect(skillMd).toContain('{"body": ...}')
    } finally {
      host.dispose()
    }
  })
})

describe('Issue 2 (P0): BEISEN_WEB_IDENTITY_MISMATCH false alarms & account-switch self-healing', () => {
  const TENANT_ID = 616719
  const OLD_UID = 642603526
  const NEW_UID = 642999999

  it('clears stale cached identity when cookies change without beisenIdentity, never pairs old name with new uid, and prioritizes portal identity over stale cache', async () => {
    const dir = await makeTempDir()
    const sessionPath = path.join(dir, 'session.json')

    // 1. Initial sync for 蔡梦晴
    await syncBrowserSnapshotToBeisenFile({
      filePath: sessionPath,
      hostFingerprint: 'host-local',
      snapshot: {
        url: 'https://cloud.italent.cn/Recruitment/Index',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0',
        cookies: [{ name: 'Tita_PC', value: 'cookie-cai-v1', domain: '.italent.cn', path: '/', secure: true }]
      },
      beisenIdentity: {
        tenantId: TENANT_ID,
        operatorUserId: OLD_UID,
        operatorName: '蔡梦晴'
      }
    })

    // 2. Unchanged cookies without beisenIdentity -> keeps existing identity
    const unchanged = await syncBrowserSnapshotToBeisenFile({
      filePath: sessionPath,
      hostFingerprint: 'host-local',
      snapshot: {
        url: 'https://cloud.italent.cn/Recruitment/Index',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0',
        cookies: [{ name: 'Tita_PC', value: 'cookie-cai-v1', domain: '.italent.cn', path: '/', secure: true }]
      }
    })
    expect(unchanged.cookiesChanged).toBe(false)
    expect(unchanged.session.identity).toEqual({
      tenantId: TENANT_ID,
      operatorUserId: OLD_UID,
      operatorName: '蔡梦晴'
    })

    // 3. Changed cookies without beisenIdentity -> clears stale identity so live verify resolves true user
    const switchedNoIdentity = await syncBrowserSnapshotToBeisenFile({
      filePath: sessionPath,
      hostFingerprint: 'host-local',
      snapshot: {
        url: 'https://cloud.italent.cn/Recruitment/Index',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0',
        cookies: [{ name: 'Tita_PC', value: 'cookie-new-hr-v2', domain: '.italent.cn', path: '/', secure: true }]
      }
    })
    expect(switchedNoIdentity.cookiesChanged).toBe(true)
    expect(switchedNoIdentity.session.identity).toEqual({
      tenantId: null,
      operatorUserId: null,
      operatorName: null
    })

    // 4. Re-seed old identity, then sync new uid without operatorName -> NEVER pairs '蔡梦晴' with NEW_UID
    await syncBrowserSnapshotToBeisenFile({
      filePath: sessionPath,
      hostFingerprint: 'host-local',
      snapshot: {
        url: 'https://cloud.italent.cn/Recruitment/Index',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0',
        cookies: [{ name: 'Tita_PC', value: 'cookie-cai-v1', domain: '.italent.cn', path: '/', secure: true }]
      },
      beisenIdentity: { tenantId: TENANT_ID, operatorUserId: OLD_UID, operatorName: '蔡梦晴' }
    })
    const switchedPartial = await syncBrowserSnapshotToBeisenFile({
      filePath: sessionPath,
      hostFingerprint: 'host-local',
      snapshot: {
        url: 'https://cloud.italent.cn/Recruitment/Index',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0',
        cookies: [{ name: 'Tita_PC', value: 'cookie-new-hr-v2', domain: '.italent.cn', path: '/', secure: true }]
      },
      beisenIdentity: { tenantId: TENANT_ID, operatorUserId: NEW_UID }
    })
    expect(switchedPartial.session.identity.operatorUserId).toBe(NEW_UID)
    expect(switchedPartial.session.identity.operatorName).toBeNull()

    // 5. resolveBeisenPortalIdentity prioritizes portal-parsed identity over stale cached identity
    //    and drops old cached name when portal omits userName for a different uid
    const staleSession = (await readBeisenWebSessionFile(sessionPath, {
      expectedHostFingerprint: 'host-local'
    }))!
    const withStale = {
      ...staleSession,
      identity: { tenantId: TENANT_ID, operatorUserId: OLD_UID, operatorName: '蔡梦晴' }
    }
    const resolvedNoName = await resolveBeisenPortalIdentity({
      session: withStale,
      sessionFilePath: sessionPath,
      hostFingerprint: 'host-local',
      timeoutMs: 5_000,
      nowFn: () => Date.now(),
      fetchImpl: (async () =>
        new Response(makePortalHtml(TENANT_ID, NEW_UID), {
          status: 200,
          headers: { 'content-type': 'text/html' }
        })) as unknown as typeof globalThis.fetch
    })
    expect(resolvedNoName.identity).toEqual({
      tenantId: TENANT_ID,
      operatorUserId: NEW_UID,
      operatorName: null
    })
  })

  it('BeisenWebProtocolService: treats empty/0 /quark/s/k tid/uid as BEISEN_WEB_AUTH_EXPIRED, self-heals local account switch in 1 retry, stops on persistent conflict, and keeps cross-host hard-blocked', async () => {
    const dir = await makeTempDir()
    const sessionPath = path.join(dir, 'session.json')
    const newQuark = makeQuarkBundle(TENANT_ID, NEW_UID)

    let mode: 'zero_uid' | 'null_data' | 'switch_heal' | 'persistent_conflict' = 'zero_uid'
    let portalCalls = 0
    let quarkKeyCalls = 0

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('www.italent.cn/portal/iTalentHome')) {
        portalCalls += 1
        const portalUid = mode === 'persistent_conflict' ? 642111111 : NEW_UID
        const portalName = mode === 'persistent_conflict' ? '冲突账号' : '王新同事'
        return new Response(makePortalHtml(TENANT_ID, portalUid, portalName), {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' }
        })
      }
      if (url.includes('/quark/s/k')) {
        quarkKeyCalls += 1
        if (mode === 'zero_uid') {
          return new Response(JSON.stringify({ code: 200, data: { tid: 0, uid: 0 } }), { status: 200 })
        }
        if (mode === 'null_data') {
          return new Response(JSON.stringify({ code: 200, data: null }), { status: 200 })
        }
        return new Response(JSON.stringify({ code: 200, data: newQuark.keyData }), { status: 200 })
      }
      if (url.includes('/quark/s/tp')) {
        return new Response(JSON.stringify({ code: 200, data: newQuark.policyData }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })

    // Seed stale disk session (old 蔡梦晴 stuck on new cookie, same host)
    const seedStaleDisk = async (fp = 'host-local') => {
      await syncBrowserSnapshotToBeisenFile({
        filePath: sessionPath,
        hostFingerprint: fp,
        snapshot: {
          url: 'https://cloud.italent.cn/Recruitment/Index',
          userAgent: 'Mozilla/5.0 Chrome/134.0.0.0',
          cookies: [{ name: 'Tita_PC', value: 'cookie-new-hr', domain: '.italent.cn', path: '/', secure: true }]
        },
        beisenIdentity: { tenantId: TENANT_ID, operatorUserId: OLD_UID, operatorName: '蔡梦晴' }
      })
    }

    const svc = new BeisenWebProtocolService({
      sessionFilePath: sessionPath,
      ledgerDir: path.join(dir, 'ledger'),
      legacyLedgerDir: path.join(dir, 'legacy-ledger'),
      hostFingerprint: 'host-local',
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    // 1. /quark/s/k returns tid=0/uid=0 -> BEISEN_WEB_AUTH_EXPIRED (0 portal retries!)
    await seedStaleDisk()
    mode = 'zero_uid'
    portalCalls = 0
    quarkKeyCalls = 0
    const resZero = await svc.verifyLive()
    expect(resZero.ok).toBe(false)
    expect(resZero.personalWeb.errorCode).toBe('BEISEN_WEB_AUTH_EXPIRED')
    expect(portalCalls).toBe(0)
    expect(quarkKeyCalls).toBe(1)

    // 2. /quark/s/k returns data: null -> BEISEN_WEB_AUTH_EXPIRED (0 portal retries!)
    mode = 'null_data'
    portalCalls = 0
    quarkKeyCalls = 0
    const resNull = await svc.verifyLive()
    expect(resNull.ok).toBe(false)
    expect(resNull.personalWeb.errorCode).toBe('BEISEN_WEB_AUTH_EXPIRED')
    expect(portalCalls).toBe(0)
    expect(quarkKeyCalls).toBe(1)

    // 3. Account switch on same host -> 1 forced portal refresh + 1 /quark/s/k retry -> self-healed online!
    await seedStaleDisk()
    mode = 'switch_heal'
    portalCalls = 0
    quarkKeyCalls = 0
    const resHeal = await svc.verifyLive()
    expect(resHeal.ok).toBe(true)
    expect(resHeal.personalWeb.state).toBe('online')
    expect(resHeal.personalWeb.verified).toBe(true)
    expect(resHeal.personalWeb.tenantId).toBe(TENANT_ID)
    expect(resHeal.personalWeb.operatorUserId).toBe(NEW_UID)
    expect(resHeal.personalWeb.operatorName).toBe('王新同事')
    expect(portalCalls).toBe(1)
    expect(quarkKeyCalls).toBe(2)

    const updatedFile = await readBeisenWebSessionFile(sessionPath, { expectedHostFingerprint: 'host-local' })
    expect(updatedFile?.identity).toEqual({
      tenantId: TENANT_ID,
      operatorUserId: NEW_UID,
      operatorName: '王新同事'
    })

    // 4. Persistent contradiction (portal says 642111111, /quark/s/k says 642999999) -> max 1 retry -> BEISEN_WEB_IDENTITY_MISMATCH
    await seedStaleDisk()
    mode = 'persistent_conflict'
    portalCalls = 0
    quarkKeyCalls = 0
    const resConflict = await svc.verifyLive()
    expect(resConflict.ok).toBe(false)
    expect(resConflict.personalWeb.errorCode).toBe('BEISEN_WEB_IDENTITY_MISMATCH')
    expect(resConflict.personalWeb.remediation).toContain(String(NEW_UID))
    expect(resConflict.personalWeb.remediation).toContain('642111111')
    expect(portalCalls).toBe(1)
    expect(quarkKeyCalls).toBe(2)

    // 5. Cross-host session.json remains strictly hard-blocked with 0 network calls
    await seedStaleDisk('other-machine-host-fp')
    portalCalls = 0
    quarkKeyCalls = 0
    const resCrossHost = await svc.verifyLive()
    expect(resCrossHost.ok).toBe(false)
    expect(resCrossHost.personalWeb.errorCode).toBe('BEISEN_WEB_IDENTITY_MISMATCH')
    expect(portalCalls).toBe(0)
    expect(quarkKeyCalls).toBe(0)

    // 6. BeisenOfferProtocolService (via withControlledSerialLock) receives self-healed operatorUserId
    await seedStaleDisk('host-local')
    mode = 'switch_heal'
    portalCalls = 0
    quarkKeyCalls = 0
    const offerFetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/Offer/CreateOfferPageInfo')) {
        return new Response(
          JSON.stringify({ code: 200, data: { AppName: 'TenantBase', CanCreateOffer: true } }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return fetchMock(input)
    })
    const offerHost = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'offer-wb'),
      fetchImpl: offerFetchMock as unknown as typeof globalThis.fetch
    })
    try {
      const offerSvc = new BeisenWorkflowService({
        configStore: new ConfigStore({ hrWorkspace: path.join(dir, 'offer-wb-2') }),
        envFilePath: path.join(dir, 'missing.env'),
        envOverride: {},
        fetchImpl: offerFetchMock as unknown as typeof globalThis.fetch,
        webProtocolOptions: {
          sessionFilePath: sessionPath,
          ledgerDir: path.join(dir, 'offer-ledger'),
          legacyLedgerDir: path.join(dir, 'offer-legacy-ledger'),
          hostFingerprint: 'host-local'
        }
      })
      const meta = await offerSvc.offerWeb.getMeta({ action: 'page_info' })
      expect(meta.ok).toBe(true)
      expect(meta.operatorUserId).toBe(NEW_UID)
      expect(meta.tenantId).toBe(TENANT_ID)
    } finally {
      offerHost.dispose()
    }
  })

  it('BeisenMavensPhoneService: horizontal parity for empty/0 /quark/s/k -> AUTH_EXPIRED, single-shot account switch self-healing, and persistent mismatch stop', async () => {
    const dir = await makeTempDir()
    const sessionPath = path.join(dir, 'session.json')
    const newQuark = makeQuarkBundle(TENANT_ID, NEW_UID)

    let mode: 'zero_uid' | 'switch_heal' | 'persistent_conflict' = 'zero_uid'
    let portalCalls = 0
    let quarkKeyCalls = 0

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('www.italent.cn/portal/iTalentHome')) {
        portalCalls += 1
        const portalUid = mode === 'persistent_conflict' ? 642111111 : NEW_UID
        return new Response(makePortalHtml(TENANT_ID, portalUid, '王新同事'), {
          status: 200,
          headers: { 'content-type': 'text/html' }
        })
      }
      if (url.includes(BEISEN_MAVENS_ROUTES.quarkKey)) {
        quarkKeyCalls += 1
        if (mode === 'zero_uid') {
          return new Response(JSON.stringify({ code: 200, data: { tid: 0, uid: 0 } }), { status: 200 })
        }
        return new Response(JSON.stringify({ code: 200, data: newQuark.keyData }), { status: 200 })
      }
      if (url.includes(BEISEN_MAVENS_ROUTES.quarkPolicy)) {
        return new Response(JSON.stringify({ code: 200, data: newQuark.policyData }), { status: 200 })
      }
      if (url.includes(BEISEN_MAVENS_ROUTES.agents)) {
        return new Response(
          JSON.stringify({ code: '0', data: [{ id: 'AIRecruiter', agentResource: { version: '1.6.16' } }] }),
          { status: 200 }
        )
      }
      if (url.includes(BEISEN_MAVENS_ROUTES.skills)) {
        return new Response(JSON.stringify({ code: '0', data: [{ name: 'AutoInterviewScheduler' }] }), { status: 200 })
      }
      if (url.includes(BEISEN_MAVENS_ROUTES.userTasks)) {
        return new Response(JSON.stringify({ code: '0', data: { items: [] } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: '0', data: [] }), { status: 200 })
    })

    const seedStaleDisk = async () => {
      await syncBrowserSnapshotToBeisenFile({
        filePath: sessionPath,
        hostFingerprint: 'host-mavens',
        snapshot: {
          url: 'https://cloud.italent.cn/Recruitment/Index',
          userAgent: 'Mozilla/5.0 Chrome/134.0.0.0',
          cookies: [{ name: 'Tita_PC', value: 'cookie-new-hr', domain: '.italent.cn', path: '/', secure: true }]
        },
        beisenIdentity: { tenantId: TENANT_ID, operatorUserId: OLD_UID, operatorName: '蔡梦晴' }
      })
    }

    const phoneSvc = new BeisenMavensPhoneService({
      sessionFilePath: sessionPath,
      ledgerDir: path.join(dir, 'phone-ledger'),
      hostFingerprint: 'host-mavens',
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    // 1. Empty/0 tid/uid -> BEISEN_WEB_AUTH_EXPIRED (0 portal retries)
    await seedStaleDisk()
    mode = 'zero_uid'
    portalCalls = 0
    quarkKeyCalls = 0
    const expiredStatus = await phoneSvc.getStatus()
    expect(expiredStatus.ok).toBe(false)
    expect(expiredStatus.errorCode).toBe('BEISEN_WEB_AUTH_EXPIRED')
    expect(portalCalls).toBe(0)
    expect(quarkKeyCalls).toBe(1)

    // 2. Account switch -> single-shot self-heal succeeds with new operator
    await seedStaleDisk()
    mode = 'switch_heal'
    portalCalls = 0
    quarkKeyCalls = 0
    const healedStatus = await phoneSvc.getStatus()
    expect(healedStatus.ok).toBe(true)
    expect(healedStatus.operatorUserId).toBe(NEW_UID)
    expect(healedStatus.operatorName).toBe('王新同事')
    expect(portalCalls).toBe(1)
    expect(quarkKeyCalls).toBe(2)

    // 3. Persistent conflict -> max 1 retry -> BEISEN_WEB_IDENTITY_MISMATCH
    await seedStaleDisk()
    mode = 'persistent_conflict'
    portalCalls = 0
    quarkKeyCalls = 0
    const conflictStatus = await phoneSvc.getStatus()
    expect(conflictStatus.ok).toBe(false)
    expect(conflictStatus.errorCode).toBe('BEISEN_WEB_IDENTITY_MISMATCH')
    expect(conflictStatus.remediation).toContain(String(NEW_UID))
    expect(conflictStatus.remediation).toContain('642111111')
    expect(portalCalls).toBe(1)
    expect(quarkKeyCalls).toBe(2)
  })
})

describe('Issue 3 (P1): credential precedence (envOverride > beisen-openapi.env > process.env) & token cache fingerprint isolation', () => {
  const prevKey = process.env.BEISEN_APP_KEY
  const prevSecret = process.env.BEISEN_APP_SECRET
  const prevBase = process.env.BEISEN_BASE_URL

  afterEach(() => {
    if (prevKey === undefined) delete process.env.BEISEN_APP_KEY
    else process.env.BEISEN_APP_KEY = prevKey
    if (prevSecret === undefined) delete process.env.BEISEN_APP_SECRET
    else process.env.BEISEN_APP_SECRET = prevSecret
    if (prevBase === undefined) delete process.env.BEISEN_BASE_URL
    else process.env.BEISEN_BASE_URL = prevBase
  })

  it('prefers managed beisen-openapi.env over polluted process.env, prefers explicit envOverride over file, falls back to process.env when file is absent, and isolates token cache by credential fingerprint', async () => {
    const dir = await makeTempDir()
    const wbDir = path.join(dir, 'workbench')
    await fs.mkdir(wbDir, { recursive: true })
    const envPath = path.join(wbDir, 'beisen-openapi.env')
    const configStore = new ConfigStore({ hrWorkspace: wbDir })

    // Simulate legacy ~/.zshenv pollution in process.env
    process.env.BEISEN_APP_KEY = 'polluted_zshenv_key'
    process.env.BEISEN_APP_SECRET = 'polluted_zshenv_secret'
    process.env.BEISEN_BASE_URL = 'https://openapi.italent.cn'

    // Pre-seed token cache for the OLD polluted key to verify fingerprint isolation
    const staleFp = createHash('sha256')
      .update('polluted_zshenv_key\0polluted_zshenv_secret')
      .digest('hex')
    await fs.writeFile(
      path.join(wbDir, 'beisen-token-cache.json'),
      JSON.stringify({
        fingerprint: staleFp,
        token: 'stale_polluted_token_must_not_be_used',
        expiresAt: Date.now() + 3_600_000
      }),
      { mode: 0o600 }
    )

    // Write valid managed beisen-openapi.env
    await fs.writeFile(
      envPath,
      'BEISEN_APP_KEY=managed_good_key\nBEISEN_APP_SECRET=managed_good_secret\nBEISEN_BASE_URL=https://openapi.italent.cn\n',
      { mode: 0o600 }
    )

    const tokenRequests: Array<{ appKey: string | null; appSecret: string | null }> = []
    const authHeaders: string[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/token')) {
        const params = new URLSearchParams(String(init?.body ?? ''))
        const ak = params.get('app_key')
        const as = params.get('app_secret')
        tokenRequests.push({ appKey: ak, appSecret: as })
        return new Response(
          JSON.stringify({ access_token: `tok_for_${ak}`, expires_in: 3600 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      const hdrs = new Headers(init?.headers)
      authHeaders.push(hdrs.get('authorization') ?? '')
      return new Response(JSON.stringify({ code: 200, message: 'ok', data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })

    // 1. Managed file overrides polluted process.env AND ignores stale token cache
    const svcManaged = new BeisenWorkflowService({
      configStore,
      envFilePath: envPath,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })
    const managedRes = await svcManaged.callAction({
      action: 'GetJobListByCodes',
      params: { jobCodes: ['J10172'] }
    })
    expect(managedRes.ok).toBe(true)
    expect(tokenRequests[0]).toEqual({
      appKey: 'managed_good_key',
      appSecret: 'managed_good_secret'
    })
    expect(authHeaders[0]).toBe('Bearer tok_for_managed_good_key')

    // 2. Explicit envOverride overrides managed file
    const svcOverride = new BeisenWorkflowService({
      configStore,
      envFilePath: envPath,
      envOverride: {
        BEISEN_APP_KEY: 'explicit_override_key',
        BEISEN_APP_SECRET: 'explicit_override_secret'
      },
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })
    await svcOverride.callAction({
      action: 'GetJobListByCodes',
      params: { jobCodes: ['J10172'] }
    })
    expect(tokenRequests[1]).toEqual({
      appKey: 'explicit_override_key',
      appSecret: 'explicit_override_secret'
    })

    // 3. When managed file does not exist, falls back to process.env
    const svcFallback = new BeisenWorkflowService({
      configStore,
      envFilePath: path.join(wbDir, 'nonexistent.env'),
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })
    await svcFallback.callAction({
      action: 'GetJobListByCodes',
      params: { jobCodes: ['J10172'] }
    })
    expect(tokenRequests[2]).toEqual({
      appKey: 'polluted_zshenv_key',
      appSecret: 'polluted_zshenv_secret'
    })
  })
})

describe('Issue 4 (P1): OpenAPI real health tracking, SSE broadcast, and zero false green UI', () => {
  it('tracks unknown -> auth_failed (401) -> ip_blocked (403) -> healthy (200), broadcasts SSE without leaking secrets, resets on credential change, and renders honest UI alert states', async () => {
    const dir = await makeTempDir()
    const wbDir = path.join(dir, 'workbench')
    const workbenchInternalDir = path.join(wbDir, '.workbench')
    await fs.mkdir(workbenchInternalDir, { recursive: true })
    const envPath = path.join(workbenchInternalDir, 'beisen-openapi.env')
    await fs.writeFile(
      envPath,
      'BEISEN_APP_KEY=secret_key_alpha_999\nBEISEN_APP_SECRET=secret_val_beta_999\nBEISEN_BASE_URL=https://openapi.italent.cn\n',
      { mode: 0o600 }
    )

    let mode: 'token_401' | 'api_403_ip' | 'ok_200' = 'token_401'
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/token')) {
        if (mode === 'token_401') {
          return new Response(
            JSON.stringify({ error: 'invalid_client', error_description: 'bad secret_val_beta_999' }),
            { status: 401, headers: { 'content-type': 'application/json' } }
          )
        }
        return new Response(
          JSON.stringify({ access_token: 'tok_health_secret_123', expires_in: 3600 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (mode === 'api_403_ip') {
        return new Response(
          JSON.stringify({ code: 403, message: '请求来源IP不在受信IP白名单中', data: null }),
          { status: 403, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(JSON.stringify({ code: 200, message: 'ok', data: [{ code: 'J10172' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: wbDir,
      beisenOpenApiMode: 'direct',
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    const sseEvents: BeisenStatusSsePayload[] = []
    const unsub = host.beisenService.subscribeWebStatus((payload) => {
      sseEvents.push(payload)
    })

    try {
      // 1. Initial configured status is `unknown` (amber, NOT false green!)
      const initStatus = await host.beisenService.getStatus()
      expect(initStatus.configured).toBe(true)
      expect(initStatus.openApiHealth).toBe('unknown')
      expect(resolveBeisenHeaderDotTones(initStatus).openApi).toBe('amber')
      expect(formatBeisenOpenApiStatusLabel(initStatus)).toContain('待调用验证')

      // 2. 401 auth failure -> auth_failed + red dot + SSE broadcast + zero secret leaks
      mode = 'token_401'
      await expect(
        host.beisenService.callAction({
          action: 'GetJobListByCodes',
          params: { jobCodes: ['J10172'] }
        })
      ).rejects.toThrow(/TOKEN_AUTH_FAILED:http=401/)

      const st401 = await host.beisenService.getStatus()
      expect(st401.openApiHealth).toBe('auth_failed')
      expect(st401.openApiLastErrorCode).toBe('BEISEN_OPENAPI_AUTH_FAILED')
      expect(st401.openApiLastErrorSummary).toContain('401')
      expect(st401.openApiLastCheckedAt).toBeTruthy()
      expect(JSON.stringify(st401)).not.toContain('secret_val_beta_999')
      expect(JSON.stringify(st401)).not.toContain('tok_health_secret_123')
      expect(sseEvents.at(-1)?.openApiHealth).toBe('auth_failed')
      expect(resolveBeisenHeaderDotTones(st401).openApi).toBe('red')
      expect(formatBeisenOpenApiStatusLabel(st401)).toContain('401')

      // Readiness API reflects OpenAPI unhealthy
      const readinessRes = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/guide/readiness'
      })
      const readinessBody = readinessRes.body as {
        data?: { beisen?: { openApiReady?: boolean } }
      }
      expect(readinessBody.data?.beisen?.openApiReady).toBe(false)

      // 3. 403 trusted IP whitelist block -> ip_blocked + red dot + plain-language UI alert
      mode = 'api_403_ip'
      const res403 = await host.beisenService.callAction({
        action: 'GetJobListByCodes',
        params: { jobCodes: ['J10172'] }
      })
      expect(res403.ok).toBe(false)
      const st403 = await host.beisenService.getStatus()
      expect(st403.openApiHealth).toBe('ip_blocked')
      expect(st403.openApiLastErrorCode).toBe('BEISEN_OPENAPI_IP_BLOCKED')
      expect(st403.openApiLastErrorSummary).toContain('白名单')
      expect(st403.openApiLastErrorSummary).toContain('403')
      expect(sseEvents.at(-1)?.openApiHealth).toBe('ip_blocked')
      expect(resolveBeisenHeaderDotTones(st403).openApi).toBe('red')

      // 4. SSE payload parser preserves openApiHealth & error summary cleanly
      const parsedSse = parseBeisenStatusSsePayload(JSON.stringify(sseEvents.at(-1)))
      expect(parsedSse?.openApiHealth).toBe('ip_blocked')
      expect(parsedSse?.openApiLastErrorCode).toBe('BEISEN_OPENAPI_IP_BLOCKED')
      expect(parsedSse?.openApiLastErrorSummary).toContain('白名单')

      // 5. BeisenConnectionsPanel renders explicit alert states for 401 & 403, and green only on healthy
      const dummyClient = createFetchRecruitingApiClient('http://127.0.0.1:4100')
      const html401 = renderToStaticMarkup(
        createElement(BeisenConnectionsPanel, {
          apiClient: dummyClient,
          initialStatus: st401 as BeisenDualStatusResponse
        })
      )
      expect(html401).toContain('鉴权失败 (401)')
      expect(html401).toContain('data-beisen-openapi-error="true"')
      expect(html401).toContain('北森 OpenAPI 鉴权失败（401）')

      const html403 = renderToStaticMarkup(
        createElement(BeisenConnectionsPanel, {
          apiClient: dummyClient,
          initialStatus: st403 as BeisenDualStatusResponse
        })
      )
      expect(html403).toContain('IP 受限 (403)')
      expect(html403).toContain('data-beisen-openapi-error="true"')
      expect(html403).toContain('当前网络出口 IP 不在北森受信白名单（403）')

      // 6. Successful 200 call recovers health -> healthy + green dot + SSE broadcast
      mode = 'ok_200'
      const okRes = await host.beisenService.callAction({
        action: 'GetJobListByCodes',
        params: { jobCodes: ['J10172'] }
      })
      expect(okRes.ok).toBe(true)
      const st200 = await host.beisenService.getStatus()
      expect(st200.openApiHealth).toBe('healthy')
      expect(st200.openApiLastErrorCode).toBeNull()
      expect(st200.openApiLastErrorSummary).toBeNull()
      expect(sseEvents.at(-1)?.openApiHealth).toBe('healthy')
      expect(resolveBeisenHeaderDotTones(st200).openApi).toBe('green')

      const html200 = renderToStaticMarkup(
        createElement(BeisenConnectionsPanel, {
          apiClient: dummyClient,
          initialStatus: st200 as BeisenDualStatusResponse
        })
      )
      expect(html200).toContain('已连接')
      expect(html200).not.toContain('data-beisen-openapi-error="true"')

      // 6b. recruit_beisen_web_status tool exposes openApiHealth & error summary cleanly with strict output schema
      const { ToolArgsError } = createFallbackDshToolsModule()
      const specs = buildRecruitingDshToolSpecs(host, ToolArgsError)
      const webStatusTool = specs.find((s) => s.name === 'recruit_beisen_web_status')!
      const toolOut = (await webStatusTool.execute({ verifyLive: false }, {} as never)) as Record<
        string,
        unknown
      >
      expect(toolOut.openApiConfigured).toBe(true)
      expect(toolOut.openApiHealth).toBe('healthy')
      expect(toolOut.openApiLastErrorCode).toBeNull()
      expect(toolOut.openApiLastErrorSummary).toBeNull()
      expect(toolOut.openApiLastCheckedAt).toBeTruthy()
      const schemaProps = Object.keys(
        (webStatusTool.output.schema as { properties?: Record<string, unknown> }).properties ?? {}
      )
      for (const k of Object.keys(toolOut)) {
        expect(schemaProps).toContain(k)
      }

      // 7. Replacing credentials in beisen-openapi.env resets stale health back to `unknown`
      mode = 'token_401'
      await fs.writeFile(
        envPath,
        'BEISEN_APP_KEY=rotated_new_key\nBEISEN_APP_SECRET=rotated_new_secret\nBEISEN_BASE_URL=https://openapi.italent.cn\n',
        { mode: 0o600 }
      )
      const stRotated = await host.beisenService.getStatus()
      expect(stRotated.configured).toBe(true)
      expect(stRotated.openApiHealth).toBe('unknown')
      expect(stRotated.openApiLastErrorCode).toBeNull()
    } finally {
      unsub()
      host.dispose()
    }
  })
})

describe('Blind Review Round 1 Fixes (P1-1..P1-3 & P2-1..P2-3)', () => {
  const prevKey = process.env.BEISEN_APP_KEY
  const prevSecret = process.env.BEISEN_APP_SECRET
  const prevBase = process.env.BEISEN_BASE_URL

  afterEach(() => {
    if (prevKey === undefined) delete process.env.BEISEN_APP_KEY
    else process.env.BEISEN_APP_KEY = prevKey
    if (prevSecret === undefined) delete process.env.BEISEN_APP_SECRET
    else process.env.BEISEN_APP_SECRET = prevSecret
    if (prevBase === undefined) delete process.env.BEISEN_BASE_URL
    else process.env.BEISEN_BASE_URL = prevBase
  })

  it('P1-1: resolves (BEISEN_APP_KEY, BEISEN_APP_SECRET) as an atomic pair and never mixes half-file or half-override credentials with process.env/fileEnv', async () => {
    const dir = await makeTempDir()
    const wbDir = path.join(dir, 'workbench')
    await fs.mkdir(wbDir, { recursive: true })
    const configStore = new ConfigStore({ hrWorkspace: wbDir })
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))

    process.env.BEISEN_APP_KEY = 'ambient_proc_key'
    process.env.BEISEN_APP_SECRET = 'ambient_proc_secret'
    process.env.BEISEN_BASE_URL = 'https://openapi.italent.cn'

    // 1. Half beisen-openapi.env (key only) must NOT mix with process.env.BEISEN_APP_SECRET
    const keyOnlyEnv = path.join(wbDir, 'key-only.env')
    await fs.writeFile(keyOnlyEnv, 'BEISEN_APP_KEY=half_file_key\n', { mode: 0o600 })
    const svcKeyOnly = new BeisenWorkflowService({
      configStore,
      envFilePath: keyOnlyEnv,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })
    expect((await svcKeyOnly.getStatus()).configured).toBe(false)
    await expect(
      svcKeyOnly.callAction({ action: 'GetJobListByCodes', params: { jobCodes: ['J10172'] } })
    ).rejects.toThrow(/BEISEN_CREDENTIALS_MISSING/)

    // 2. Half beisen-openapi.env (secret only) must NOT mix with process.env.BEISEN_APP_KEY
    const secretOnlyEnv = path.join(wbDir, 'secret-only.env')
    await fs.writeFile(secretOnlyEnv, 'BEISEN_APP_SECRET=half_file_secret\n', { mode: 0o600 })
    const svcSecretOnly = new BeisenWorkflowService({
      configStore,
      envFilePath: secretOnlyEnv,
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })
    expect((await svcSecretOnly.getStatus()).configured).toBe(false)
    await expect(
      svcSecretOnly.callAction({ action: 'GetJobListByCodes', params: { jobCodes: ['J10172'] } })
    ).rejects.toThrow(/BEISEN_CREDENTIALS_MISSING/)

    // 3. Half envOverride (key only or secret only) with full managed file + full process.env must NOT mix!
    const fullFileEnv = path.join(wbDir, 'full.env')
    await fs.writeFile(
      fullFileEnv,
      'BEISEN_APP_KEY=file_good_key\nBEISEN_APP_SECRET=file_good_secret\nBEISEN_BASE_URL=https://openapi.italent.cn\n',
      { mode: 0o600 }
    )
    const svcHalfOverrideKey = new BeisenWorkflowService({
      configStore,
      envFilePath: fullFileEnv,
      envOverride: { BEISEN_APP_KEY: 'override_half_key' },
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })
    expect((await svcHalfOverrideKey.getStatus()).configured).toBe(false)
    await expect(
      svcHalfOverrideKey.callAction({ action: 'GetJobListByCodes', params: { jobCodes: ['J10172'] } })
    ).rejects.toThrow(/BEISEN_CREDENTIALS_MISSING/)

    const svcHalfOverrideSecret = new BeisenWorkflowService({
      configStore,
      envFilePath: fullFileEnv,
      envOverride: { BEISEN_APP_SECRET: 'override_half_secret' },
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })
    expect((await svcHalfOverrideSecret.getStatus()).configured).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('P1-2: syncFromBrowserSnapshot never pairs previous operatorName with a new operatorUserId when cookies change and live verify fails', async () => {
    const dir = await makeTempDir()
    const sessionPath = path.join(dir, 'session.json')
    const TENANT_ID = 616719
    const OLD_UID = 642603526
    const NEW_UID = 642999999
    const oldQuark = makeQuarkBundle(TENANT_ID, OLD_UID)

    let failQuarkWith401 = false
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/quark/s/k')) {
        if (failQuarkWith401) {
          return new Response('Unauthorized', { status: 401 })
        }
        return new Response(JSON.stringify({ code: 200, data: oldQuark.keyData }), { status: 200 })
      }
      if (url.includes('/quark/s/tp')) {
        return new Response(JSON.stringify({ code: 200, data: oldQuark.policyData }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })

    const svc = new BeisenWebProtocolService({
      sessionFilePath: sessionPath,
      ledgerDir: path.join(dir, 'ledger'),
      legacyLedgerDir: path.join(dir, 'legacy-ledger'),
      hostFingerprint: 'host-p1-2',
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    // 1. Online as 蔡梦晴 (OLD_UID)
    const onlineRes = await svc.syncFromBrowserSnapshot({
      snapshot: {
        url: 'https://cloud.italent.cn/Recruitment/Index',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0',
        cookies: [{ name: 'Tita_PC', value: 'cookie-old-cai', domain: '.italent.cn', path: '/', secure: true }]
      },
      beisenIdentity: { tenantId: TENANT_ID, operatorUserId: OLD_UID, operatorName: '蔡梦晴' },
      verifyLive: true
    })
    expect(onlineRes.ok).toBe(true)
    expect(onlineRes.personalWeb.operatorUserId).toBe(OLD_UID)
    expect(onlineRes.personalWeb.operatorName).toBe('蔡梦晴')

    // 2. Switch cookies + new operatorUserId WITHOUT operatorName, while verifyLive fails (401)
    const broadcasts: Array<{ operatorUserId: number | null; operatorName: string | null }> = []
    const unsub = svc.subscribe((st) => {
      broadcasts.push({ operatorUserId: st.operatorUserId, operatorName: st.operatorName })
    })
    try {
      failQuarkWith401 = true
      const switchedFailed = await svc.syncFromBrowserSnapshot({
        snapshot: {
          url: 'https://cloud.italent.cn/Recruitment/Index',
          userAgent: 'Mozilla/5.0 Chrome/134.0.0.0',
          cookies: [{ name: 'Tita_PC', value: 'cookie-new-hr', domain: '.italent.cn', path: '/', secure: true }]
        },
        beisenIdentity: { tenantId: TENANT_ID, operatorUserId: NEW_UID },
        verifyLive: true
      })
      expect(switchedFailed.ok).toBe(false)
      expect(switchedFailed.personalWeb.operatorUserId).toBe(NEW_UID)
      expect(switchedFailed.personalWeb.operatorName).toBeNull()
      // No broadcast may EVER attach old name '蔡梦晴' to NEW_UID
      expect(
        broadcasts.some((b) => b.operatorUserId === NEW_UID && b.operatorName === '蔡梦晴')
      ).toBe(false)
      expect(broadcasts.at(-1)).toEqual({ operatorUserId: NEW_UID, operatorName: null })
    } finally {
      unsub()
    }
  })

  it('P1-3: /quark/s/k HTTP 200 business codes 401 and "403" throw BEISEN_WEB_AUTH_EXPIRED immediately without calling /quark/s/tp', async () => {
    const dir = await makeTempDir()
    const sessionPath = path.join(dir, 'session.json')
    const TENANT_ID = 616719
    const UID = 642603526

    await syncBrowserSnapshotToBeisenFile({
      filePath: sessionPath,
      hostFingerprint: 'host-p1-3',
      snapshot: {
        url: 'https://cloud.italent.cn/Recruitment/Index',
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0',
        cookies: [{ name: 'Tita_PC', value: 'cookie-expired-body-code', domain: '.italent.cn', path: '/', secure: true }]
      },
      beisenIdentity: { tenantId: TENANT_ID, operatorUserId: UID, operatorName: '测试HR' }
    })

    let bodyMode: 'num_401' | 'str_403' = 'num_401'
    let tpCalls = 0
    let portalCalls = 0

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('www.italent.cn/portal/iTalentHome')) {
        portalCalls += 1
        return new Response(makePortalHtml(TENANT_ID, UID, '测试HR'), { status: 200 })
      }
      if (url.includes('/quark/s/k')) {
        if (bodyMode === 'num_401') {
          return new Response(
            JSON.stringify({ code: 401, data: { tid: TENANT_ID, uid: UID, p: 'bad', vt: 'v1', tl: 300 } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        return new Response(JSON.stringify({ code: '403' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      if (url.includes('/quark/s/tp')) {
        tpCalls += 1
        return new Response(JSON.stringify({ code: 200, data: { tp: 'unused' } }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    })

    const svc = new BeisenWebProtocolService({
      sessionFilePath: sessionPath,
      ledgerDir: path.join(dir, 'ledger'),
      legacyLedgerDir: path.join(dir, 'legacy-ledger'),
      hostFingerprint: 'host-p1-3',
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    bodyMode = 'num_401'
    const res401 = await svc.verifyLive()
    expect(res401.ok).toBe(false)
    expect(res401.personalWeb.state).toBe('expired')
    expect(res401.personalWeb.errorCode).toBe('BEISEN_WEB_AUTH_EXPIRED')
    expect(tpCalls).toBe(0)
    expect(portalCalls).toBe(0)

    bodyMode = 'str_403'
    const res403 = await svc.verifyLive()
    expect(res403.ok).toBe(false)
    expect(res403.personalWeb.state).toBe('expired')
    expect(res403.personalWeb.errorCode).toBe('BEISEN_WEB_AUTH_EXPIRED')
    expect(tpCalls).toBe(0)
    expect(portalCalls).toBe(0)
  })

  it('P2-1, P2-2 & P2-3: classifies non-IP mapped readonly 403 as BEISEN_OPENAPI_FORBIDDEN, renders "权限不足 (403)" pill, and redacts URL query/token/cookie secrets in callAction catch', async () => {
    const dir = await makeTempDir()
    const wbDir = path.join(dir, 'workbench')
    const workbenchInternalDir = path.join(wbDir, '.workbench')
    await fs.mkdir(workbenchInternalDir, { recursive: true })
    await fs.writeFile(
      path.join(workbenchInternalDir, 'beisen-openapi.env'),
      'BEISEN_APP_KEY=key_p2_check_123\nBEISEN_APP_SECRET=sec_p2_check_456\nBEISEN_BASE_URL=https://openapi.italent.cn\n',
      { mode: 0o600 }
    )

    let mode: 'mapped_403_perm' | 'throw_secret_url' = 'mapped_403_perm'
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/token')) {
        return new Response(
          JSON.stringify({ access_token: 'tok_p2_valid', expires_in: 3600 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (mode === 'mapped_403_perm') {
        // Mapped readonly query (GetApplicantIds -> applicants.search) returns non-IP 403 permission error
        return new Response(
          JSON.stringify({ code: 403, message: '当前应用缺少该接口实体字段授权', data: null }),
          { status: 403, headers: { 'content-type': 'application/json' } }
        )
      }
      throw new Error(
        'request failed for https://openapi.italent.cn/api?access_token=tok_leak_999&app_secret=sec_leak_888&quark_s=qs_leak_777 cookie: Tita_PC=ck_leak_666'
      )
    })

    const service = new BeisenWorkflowService({
      configStore: new ConfigStore({ hrWorkspace: wbDir }),
      envOverride: {},
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    // P2-1: mapped readonly non-IP 403 with reason CHECK_EXACT_INTERFACE_ENTITY_FIELDS_AND_TOKEN -> BEISEN_OPENAPI_FORBIDDEN (NOT ip_blocked!)
    const resPerm403 = await service.callAction({
      action: 'GetApplicantIds',
      params: { mobile: '18155746434' }
    })
    expect(resPerm403.ok).toBe(false)
    expect(resPerm403.summary?.reason).toBe('CHECK_EXACT_INTERFACE_ENTITY_FIELDS_AND_TOKEN')

    const stPerm403 = await service.getStatus()
    expect(stPerm403.openApiHealth).toBe('auth_failed')
    expect(stPerm403.openApiLastErrorCode).toBe('BEISEN_OPENAPI_FORBIDDEN')
    expect(stPerm403.openApiLastErrorSummary).toContain('权限不足（403）')

    // P2-2: BeisenConnectionsPanel renders "权限不足 (403)" instead of "鉴权失败 (401)"
    const dummyClient = createFetchRecruitingApiClient('http://127.0.0.1:4100')
    const htmlPerm403 = renderToStaticMarkup(
      createElement(BeisenConnectionsPanel, {
        apiClient: dummyClient,
        initialStatus: stPerm403 as BeisenDualStatusResponse
      })
    )
    expect(htmlPerm403).toContain('权限不足 (403)')
    expect(htmlPerm403).not.toContain('鉴权失败 (401)')
    expect(htmlPerm403).toContain('北森 OpenAPI 接口权限不足（403）')

    // P2-3: callAction catch defense-in-depth redacts access_token, app_secret, quark_s, cookie, and URL query strings
    mode = 'throw_secret_url'
    let caughtMsg = ''
    try {
      await service.callAction({
        action: 'GetJobListByCodes',
        params: { jobCodes: ['J10172'] }
      })
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err)
    }
    expect(caughtMsg).toContain('BEISEN_CALL_FAILED (GetJobListByCodes)')
    expect(caughtMsg).toContain('https://openapi.italent.cn/api?[REDACTED]')
    expect(caughtMsg).not.toContain('tok_leak_999')
    expect(caughtMsg).not.toContain('sec_leak_888')
    expect(caughtMsg).not.toContain('qs_leak_777')
    expect(caughtMsg).not.toContain('ck_leak_666')
  })
})
