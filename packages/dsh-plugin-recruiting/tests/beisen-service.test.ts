import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin
} from '../src/host/index.js'
import {
  ALWAYS_HITL_BEISEN_ACTIONS,
  BeisenWorkflowService,
  doesBeisenPayloadTriggerExternalNotice,
  evaluateBeisenHitlGuard
} from '../src/host/services/beisen-service.js'
import { ConfigStore } from '../src/host/services/config-store.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-beisen-test-'))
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

const VALID_CREATE_OFFER_PARAMS = {
  offerTypeID: 'e98218d1-5aff-4c74-8c0a-4749d9925d5d',
  applyId: '1001',
  applicantId: '2002'
}

const VALID_SEND_OFFER_PARAMS = {
  offerId: '11111111-2222-3333-4444-555555555555',
  noticeTemplateCode: 'OfferDefaultTemplate',
  communicationType: '1'
}

const VALID_INTERVIEW_PARAMS_WITH_NOTICE = {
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

describe('BeisenWorkflowService & Strict HITL Gate', () => {
  it('loads full 181-action official OpenAPI registry and filters by workflow/query', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const service = new BeisenWorkflowService({
      configStore,
      envFilePath: path.join(dir, 'missing.env'),
      envOverride: {}
    })

    const status = await service.getStatus()
    expect(status.configured).toBe(false)
    expect(status.endpointCount).toBe(181)
    expect(status.workflows.interview).toBeGreaterThan(10)
    expect(status.workflows.offer).toBeGreaterThan(5)
    expect(status.hitlProtectedActions).toContain('SendOffer')
    expect(status.hitlProtectedActions).toContain('Entry')
    expect(status.tenantHints.verifiedOfferTypeId).toBe('e98218d1-5aff-4c74-8c0a-4749d9925d5d')

    const all = service.listActions()
    expect(all.length).toBe(181)

    const offerWrites = service.listActions({ workflow: 'offer', writeOnly: true })
    expect(offerWrites.length).toBeGreaterThan(0)
    expect(offerWrites.every((a) => a.workflow === 'offer' && a.write)).toBe(true)
    const sendOffer = offerWrites.find((a) => a.action === 'SendOffer')
    expect(sendOffer?.hitlTier).toBe('hitl_required')
    const createOffer = offerWrites.find((a) => a.action === 'CreateOfferInfo')
    expect(createOffer?.hitlTier).toBe('auto_write')

    const desc = service.describeAction('ArrangeSingleInterview')
    expect(desc.action).toBe('ArrangeSingleInterview')
    expect(desc.write).toBe(true)
    expect(Array.isArray(desc.parameters)).toBe(true)
    expect(desc.parameters.length).toBeGreaterThan(0)
  })

  it('enforces 3-tier HITL guard rules accurately for SendOffer, Entry, and interview notice settings', () => {
    expect(ALWAYS_HITL_BEISEN_ACTIONS.has('SendOffer')).toBe(true)
    expect(ALWAYS_HITL_BEISEN_ACTIONS.has('Entry')).toBe(true)

    // Interview without external notices is auto_write
    expect(
      doesBeisenPayloadTriggerExternalNotice('ArrangeSingleInterview', {
        applicantNoticeSetting: [],
        interviewerNoticeSetting: []
      })
    ).toBe(false)
    expect(
      evaluateBeisenHitlGuard(
        { action: 'ArrangeSingleInterview', write: true },
        {
          applicantNoticeSetting: [4],
          interviewerNoticeSetting: []
        }
      ).tier
    ).toBe('auto_write')

    // Interview WITH email/SMS notice triggers HITL hard gate
    expect(
      doesBeisenPayloadTriggerExternalNotice('ArrangeSingleInterview', {
        applicantNoticeSetting: [1, 2],
        interviewerNoticeSetting: []
      })
    ).toBe(true)
    expect(
      evaluateBeisenHitlGuard(
        { action: 'ArrangeSingleInterview', write: true },
        {
          applicantNoticeSetting: [1],
          interviewerNoticeSetting: []
        }
      )
    ).toMatchObject({
      tier: 'hitl_required',
      requiresUserConfirmation: true,
      code: 'BEISEN_HITL_NOTICE_CONFIRMATION_REQUIRED'
    })

    // CancelInterviewArrangeByIds requires explicit 4 (no notice) to stay silent; omitting triggers HITL
    expect(
      doesBeisenPayloadTriggerExternalNotice('CancelInterviewArrangeByIds', {
        interviewIds: [12345]
      })
    ).toBe(true)
    expect(
      doesBeisenPayloadTriggerExternalNotice('CancelInterviewArrangeByIds', {
        interviewIds: [12345],
        applicantNoticeSetting: 4,
        interviewerNoticeSetting: 4,
        carbonCopyNoticeSetting: 4
      })
    ).toBe(false)

    // SendOffer & Entry always require confirmation
    expect(evaluateBeisenHitlGuard({ action: 'SendOffer', write: true }, VALID_SEND_OFFER_PARAMS)).toMatchObject({
      tier: 'hitl_required',
      requiresUserConfirmation: true,
      code: 'BEISEN_HITL_CONFIRMATION_REQUIRED'
    })
    expect(evaluateBeisenHitlGuard({ action: 'Entry', write: true }, { applyId: 'a1' })).toMatchObject({
      tier: 'hitl_required',
      requiresUserConfirmation: true,
      code: 'BEISEN_HITL_CONFIRMATION_REQUIRED'
    })
  })

  it('blocks Tier-3 HITL actions with zero network calls unless confirmedByUser=true, while allowing preview & authorized execution', async () => {
    const dir = await makeTempDir()
    const envPath = path.join(dir, 'beisen-openapi.env')
    await fs.writeFile(
      envPath,
      'BEISEN_APP_KEY=test_key_abc123\nBEISEN_APP_SECRET=test_secret_xyz789\nBEISEN_BASE_URL=https://openapi.italent.cn\n',
      { mode: 0o600 }
    )
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/token')) {
        return new Response(
          JSON.stringify({ access_token: 'mock_beisen_tok_999', expires_in: 3600 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({ code: '200', message: 'ok', data: { offerId: 'offer-test-1', status: 'ok' } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    })

    const service = new BeisenWorkflowService({
      configStore,
      envFilePath: envPath,
      envOverride: {},
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    // 1. Status detects local 0600 env file
    const status = await service.getStatus()
    expect(status.configured).toBe(true)

    // 2. Dry-run preview (executeWrite=false) makes 0 network calls
    const preview = await service.callAction({
      action: 'CreateOfferInfo',
      params: VALID_CREATE_OFFER_PARAMS,
      executeWrite: false
    })
    expect(preview.ok).toBe(true)
    expect(preview.mode).toBe('preview')
    expect(fetchMock).not.toHaveBeenCalled()

    // 3. Tier-3 SendOffer with executeWrite=true but WITHOUT confirmedByUser=true is hard-blocked with 0 network calls!
    const blocked = await service.callAction({
      action: 'SendOffer',
      params: VALID_SEND_OFFER_PARAMS,
      executeWrite: true,
      purpose: 'attempt send without HR confirmation'
    })
    expect(blocked.ok).toBe(false)
    expect(blocked.mode).toBe('hitl_blocked')
    expect(blocked.blockedCode).toBe('BEISEN_HITL_CONFIRMATION_REQUIRED')
    expect(fetchMock).not.toHaveBeenCalled()

    // 4. Tier-3 ArrangeSingleInterview with applicantNoticeSetting=[1] is hard-blocked without confirmedByUser=true!
    const blockedNotice = await service.callAction({
      action: 'ArrangeSingleInterview',
      params: VALID_INTERVIEW_PARAMS_WITH_NOTICE,
      executeWrite: true,
      purpose: 'arrange interview with email notice'
    })
    expect(blockedNotice.ok).toBe(false)
    expect(blockedNotice.mode).toBe('hitl_blocked')
    expect(blockedNotice.blockedCode).toBe('BEISEN_HITL_NOTICE_CONFIRMATION_REQUIRED')
    expect(fetchMock).not.toHaveBeenCalled()

    // 5. Tier-2 CreateOfferInfo with executeWrite=true executes automatically (auto_write)
    const draftRes = await service.callAction({
      action: 'CreateOfferInfo',
      params: VALID_CREATE_OFFER_PARAMS,
      executeWrite: true,
      purpose: 'create offer draft'
    })
    expect(draftRes.ok).toBe(true)
    expect(draftRes.mode).toBe('executed')
    expect(fetchMock).toHaveBeenCalledTimes(2) // 1 token + 1 API call

    // 6. Tier-3 SendOffer WITH confirmedByUser=true + executeWrite=true succeeds
    const confirmedRes = await service.callAction({
      action: 'SendOffer',
      params: VALID_SEND_OFFER_PARAMS,
      executeWrite: true,
      confirmedByUser: true,
      purpose: 'HR explicitly confirmed sending Offer'
    })
    expect(confirmedRes.ok).toBe(true)
    expect(confirmedRes.mode).toBe('executed')
    expect(fetchMock).toHaveBeenCalledTimes(3) // token cached, +1 API call
  })

  it('exposes Beisen tools via buildRecruitingDshToolSpecs and GET /api/recruiting/beisen/status', async () => {
    const dir = await makeTempDir()
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'workbench')
    })
    try {
      const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
      const listTool = specs.find((s) => s.name === 'recruit_beisen_list_actions')!
      const describeTool = specs.find((s) => s.name === 'recruit_beisen_describe')!
      const callTool = specs.find((s) => s.name === 'recruit_beisen_call')!

      expect(listTool).toBeDefined()
      expect(describeTool).toBeDefined()
      expect(callTool).toBeDefined()

      const listOut = (await listTool.execute({ workflow: 'interview' }, {} as never)) as Record<string, unknown>
      expect(listOut.ok).toBe(true)
      expect(Number(listOut.total)).toBeGreaterThan(10)

      const descOut = (await describeTool.execute({ action: 'SendOffer' }, {} as never)) as Record<string, unknown>
      expect(descOut.ok).toBe(true)
      expect(descOut.hitlTier).toBe('hitl_required')

      const blockedOut = (await callTool.execute(
        {
          action: 'SendOffer',
          params: VALID_SEND_OFFER_PARAMS,
          executeWrite: true
        },
        {} as never
      )) as Record<string, unknown>
      expect(blockedOut.ok).toBe(false)
      expect(blockedOut.mode).toBe('hitl_blocked')

      const statusRes = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/beisen/status'
      })
      expect(statusRes.status).toBe(200)
      const body = statusRes.body as { ok: boolean; data: { endpointCount: number } }
      expect(body.ok).toBe(true)
      expect(body.data.endpointCount).toBe(181)
    } finally {
      host.dispose()
    }
  })
})
