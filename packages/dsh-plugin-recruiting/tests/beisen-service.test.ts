import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  createRecruitingHostPlugin,
  evaluateDingTalkHmToolGuard
} from '../src/host/index.js'
import {
  ALWAYS_HITL_BEISEN_ACTIONS,
  BEISEN_DEFAULT_TENANT_VIDEO_WAY,
  BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE,
  BEISEN_VIDEO_WAY_OPTIONS,
  BeisenWorkflowService,
  doesBeisenPayloadTriggerExternalNotice,
  evaluateBeisenHitlGuard,
  HARD_BLOCKED_BEISEN_ACTIONS,
  isHardBlockedBeisenAction,
  validateBeisenCalendarQueryParams,
  validateBeisenInterviewVideoParams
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

const VALID_UPDATE_OFFER_PARAMS = {
  offerId: '11111111-2222-3333-4444-555555555555',
  applyId: '1001'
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

const VALID_INTERVIEW_PARAMS_SILENT = {
  ...VALID_INTERVIEW_PARAMS_WITH_NOTICE,
  applicantNoticeSetting: [],
  interviewerNoticeSetting: []
}

describe('BeisenWorkflowService: Offer Hard Block, Strict HITL Gate & Calendar Guard', () => {
  it('loads 181-action OpenAPI registry, marks all Offer write actions hard_blocked, and keeps Offer reads open', async () => {
    const dir = await makeTempDir()
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const service = new BeisenWorkflowService({
      configStore,
      envFilePath: path.join(dir, 'missing.env'),
      envOverride: {}
    })

    const status = await service.getStatus()
    expect(status.configured).toBe(false)
    expect(status.registryReady).toBe(true)
    expect(status.endpointCount).toBe(181)
    expect(status.workflows.interview).toBeGreaterThan(10)
    expect(status.workflows.offer).toBeGreaterThan(5)
    expect(status.hitlProtectedActions).toContain('Entry')
    expect(status.hardBlockedActions).toContain('CreateOfferInfo')
    expect(status.hardBlockedActions).toContain('UpdateOfferInfo')
    expect(status.hardBlockedActions).toContain('SendOffer')
    expect(status.personalWeb.state).toBe('logged_out')
    expect(status.personalWeb.verified).toBe(false)

    const offerWrites = service.listActions({ workflow: 'offer', writeOnly: true })
    expect(offerWrites.length).toBeGreaterThan(0)
    for (const action of offerWrites) {
      expect(action.hitlTier).toBe('hard_blocked')
      expect(action.blocked).toBe(true)
      expect(action.blockReason).toBe(BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE)
    }

    const offerReads = service.listActions({ workflow: 'offer' }).filter((a) => !a.write)
    expect(offerReads.length).toBeGreaterThan(0)
    for (const action of offerReads) {
      expect(action.hitlTier).toBe('read_only')
      expect(action.blocked).toBe(false)
      expect(action.blockReason).toBeNull()
    }

    const sendOfferDesc = service.describeAction('SendOffer')
    expect(sendOfferDesc.hitlTier).toBe('hard_blocked')
    expect(sendOfferDesc.blocked).toBe(true)
    expect(sendOfferDesc.blockReason).toBe(BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE)

    const createOfferDesc = service.describeAction('CreateOfferInfo')
    expect(createOfferDesc.hitlTier).toBe('hard_blocked')
    expect(createOfferDesc.blocked).toBe(true)
  })

  it('enforces hard_blocked for Offer writes and 3-tier HITL guard for interviews and Entry', () => {
    expect(HARD_BLOCKED_BEISEN_ACTIONS.has('CreateOfferInfo')).toBe(true)
    expect(HARD_BLOCKED_BEISEN_ACTIONS.has('UpdateOfferInfo')).toBe(true)
    expect(HARD_BLOCKED_BEISEN_ACTIONS.has('SendOffer')).toBe(true)
    expect(ALWAYS_HITL_BEISEN_ACTIONS.has('Entry')).toBe(true)

    expect(isHardBlockedBeisenAction({ action: 'CreateOfferInfo', workflow: 'offer', write: true })).toBe(true)
    expect(isHardBlockedBeisenAction({ action: 'CustomOfferWrite', workflow: 'offer', write: true })).toBe(true)
    expect(isHardBlockedBeisenAction({ action: 'GetOfferInfos', workflow: 'offer', write: false })).toBe(false)

    // Interview without external notices is auto_write
    expect(
      doesBeisenPayloadTriggerExternalNotice('ArrangeSingleInterview', {
        applicantNoticeSetting: [],
        interviewerNoticeSetting: []
      })
    ).toBe(false)
    expect(
      evaluateBeisenHitlGuard(
        { action: 'ArrangeSingleInterview', workflow: 'interview', write: true },
        { applicantNoticeSetting: [4], interviewerNoticeSetting: [] }
      ).tier
    ).toBe('auto_write')

    // Interview WITH email/SMS notice triggers HITL-2 hard gate
    expect(
      evaluateBeisenHitlGuard(
        { action: 'ArrangeSingleInterview', workflow: 'interview', write: true },
        { applicantNoticeSetting: [1], interviewerNoticeSetting: [] }
      )
    ).toMatchObject({
      tier: 'hitl_required',
      requiresUserConfirmation: true,
      code: 'BEISEN_HITL_NOTICE_CONFIRMATION_REQUIRED'
    })

    // Offer writes are ALWAYS hard_blocked
    expect(
      evaluateBeisenHitlGuard(
        { action: 'SendOffer', workflow: 'offer', write: true },
        VALID_SEND_OFFER_PARAMS
      )
    ).toMatchObject({
      tier: 'hard_blocked',
      requiresUserConfirmation: false,
      code: BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE
    })

    // Entry remains HITL-2 protected
    expect(
      evaluateBeisenHitlGuard({ action: 'Entry', workflow: 'offer', write: false }, {})
    ).toMatchObject({ tier: 'read_only' })
    expect(
      evaluateBeisenHitlGuard({ action: 'Entry', workflow: 'configuration', write: true }, { applyId: 'a1' })
    ).toMatchObject({
      tier: 'hitl_required',
      requiresUserConfirmation: true,
      code: 'BEISEN_HITL_CONFIRMATION_REQUIRED'
    })
  })

  it('hard-blocks CreateOfferInfo, UpdateOfferInfo, SendOffer with 0 network calls even with executeWrite=true AND confirmedByUser=true, while permitting Offer read & HITL-2 interview scheduling', async () => {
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
        JSON.stringify({ code: '200', message: 'ok', data: { interviewId: 8801, status: 'ok' } }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    })

    const service = new BeisenWorkflowService({
      configStore,
      envFilePath: envPath,
      envOverride: {},
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    // 1. ALL Offer writes hard-blocked (preview AND execute+confirmed) with 0 network requests
    for (const [action, params] of [
      ['CreateOfferInfo', VALID_CREATE_OFFER_PARAMS],
      ['UpdateOfferInfo', VALID_UPDATE_OFFER_PARAMS],
      ['SendOffer', VALID_SEND_OFFER_PARAMS]
    ] as const) {
      const previewAttempt = await service.callAction({
        action,
        params,
        executeWrite: false
      })
      expect(previewAttempt.ok).toBe(false)
      expect(previewAttempt.mode).toBe('hard_blocked')
      expect(previewAttempt.blockedCode).toBe(BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE)

      const forcedAttempt = await service.callAction({
        action,
        params,
        executeWrite: true,
        confirmedByUser: true,
        purpose: 'attempted override'
      })
      expect(forcedAttempt.ok).toBe(false)
      expect(forcedAttempt.mode).toBe('hard_blocked')
      expect(forcedAttempt.blockedCode).toBe(BEISEN_OFFER_WRITE_HARD_BLOCKED_CODE)
    }
    expect(fetchMock).not.toHaveBeenCalled()

    // 2. Interview with external notice blocked without confirmedByUser=true (0 network calls)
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

    // 3. Silent interview draft executes cleanly (1 token + 1 API)
    const silentRes = await service.callAction({
      action: 'ArrangeSingleInterview',
      params: VALID_INTERVIEW_PARAMS_SILENT,
      executeWrite: true,
      purpose: 'create silent interview draft'
    })
    expect(silentRes.ok).toBe(true)
    expect(silentRes.mode).toBe('executed')
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // 4. Confirmed formal interview invitation executes cleanly (token cached, +1 API)
    const confirmedNotice = await service.callAction({
      action: 'ArrangeSingleInterview',
      params: VALID_INTERVIEW_PARAMS_WITH_NOTICE,
      executeWrite: true,
      confirmedByUser: true,
      purpose: 'HR confirmed fixed-slot formal interview invitation'
    })
    expect(confirmedNotice.ok).toBe(true)
    expect(confirmedNotice.mode).toBe('executed')
    expect(fetchMock).toHaveBeenCalledTimes(3)

    // 5. Read-only Offer query still succeeds
    const offerRead = await service.callAction({
      action: 'GetOfferInfos',
      params: ['11111111-2222-3333-4444-555555555555']
    })
    expect(offerRead.ok).toBe(true)
    expect(offerRead.mode).toBe('read')
    expect(fetchMock).toHaveBeenCalledTimes(4)
  })

  it('validates Calendar query Asia/Shanghai bare datetime and <30-day window strictly', () => {
    expect(() =>
      validateBeisenCalendarQueryParams('Calendar/GetByOwnerAndTime', {
        startTime: '2026-12-10T09:00:00Z',
        endTime: '2026-12-11T18:00:00Z'
      })
    ).toThrow(/BEISEN_CALENDAR_TIME_FORMAT_INVALID/)

    expect(() =>
      validateBeisenCalendarQueryParams('Calendar/GetByOwnerAndTime', {
        startTime: '2026-12-01T09:00:00',
        endTime: '2026-12-31T09:00:00'
      })
    ).toThrow(/BEISEN_CALENDAR_TIME_WINDOW_EXCEEDED/)

    expect(() =>
      validateBeisenCalendarQueryParams('Calendar/GetByOwnerAndTime', {
        startTime: '2026-12-10T09:00:00',
        endTime: '2026-12-15T18:00:00'
      })
    ).not.toThrow()
  })

  it('enforces [DINGTALK_HM_SESSION] hard-block on all Beisen personal/write tools and exposes 7 Beisen tools + dual HTTP endpoints', async () => {
    // 1. DINGTALK_HM_SESSION guard
    expect(evaluateDingTalkHmToolGuard('recruit_beisen_web_status', true)).toMatchObject({
      allowed: false,
      code: 'DINGTALK_HM_BEISEN_FORBIDDEN'
    })
    expect(evaluateDingTalkHmToolGuard('recruit_beisen_web_search_screener', true)).toMatchObject({
      allowed: false,
      code: 'DINGTALK_HM_BEISEN_FORBIDDEN'
    })
    expect(evaluateDingTalkHmToolGuard('recruit_beisen_web_screen_candidate', true)).toMatchObject({
      allowed: false,
      code: 'DINGTALK_HM_BEISEN_FORBIDDEN'
    })
    expect(
      evaluateDingTalkHmToolGuard('recruit_beisen_call', true, {
        action: 'ArrangeSingleInterview',
        executeWrite: true
      })
    ).toMatchObject({
      allowed: false,
      code: 'DINGTALK_HM_BEISEN_FORBIDDEN'
    })
    expect(
      evaluateDingTalkHmToolGuard('recruit_beisen_interview_summary', true, {
        action: 'schedule_watch'
      })
    ).toMatchObject({
      allowed: false,
      code: 'DINGTALK_HM_BEISEN_FORBIDDEN'
    })
    // Normal HR session is allowed
    expect(evaluateDingTalkHmToolGuard('recruit_beisen_web_screen_candidate', false)).toEqual({
      allowed: true
    })

    // 2. Host plugin tool registration & HTTP endpoints
    const dir = await makeTempDir()
    const host = createRecruitingHostPlugin({
      hrWorkspace: path.join(dir, 'workbench')
    })
    try {
      const specs = buildRecruitingDshToolSpecs(host, createFallbackDshToolsModule().ToolArgsError)
      for (const expectedName of [
        'recruit_beisen_list_actions',
        'recruit_beisen_describe',
        'recruit_beisen_call',
        'recruit_beisen_web_status',
        'recruit_beisen_web_search_screener',
        'recruit_beisen_web_screen_candidate',
        'recruit_beisen_interview_summary'
      ]) {
        expect(specs.find((s) => s.name === expectedName)).toBeDefined()
      }

      const callTool = specs.find((s) => s.name === 'recruit_beisen_call')!
      const blockedOut = (await callTool.execute(
        {
          action: 'SendOffer',
          params: VALID_SEND_OFFER_PARAMS,
          executeWrite: true,
          confirmedByUser: true
        },
        {} as never
      )) as Record<string, unknown>
      expect(blockedOut.ok).toBe(false)
      expect(blockedOut.mode).toBe('hard_blocked')
      expect(blockedOut.hitlTier).toBe('hard_blocked')

      const statusRes = await host.httpRouter.handleRequest({
        method: 'GET',
        path: '/api/recruiting/beisen/status'
      })
      expect(statusRes.status).toBe(200)
      const body = statusRes.body as {
        ok: boolean
        data: {
          endpointCount: number
          registryReady: boolean
          hardBlockedActions: string[]
          personalWeb: { state: string; verified: boolean }
        }
      }
      expect(body.ok).toBe(true)
      expect(body.data.endpointCount).toBe(181)
      expect(body.data.registryReady).toBe(true)
      expect(body.data.hardBlockedActions).toContain('SendOffer')
      expect(body.data.personalWeb.verified).toBe(false)
    } finally {
      host.dispose()
    }
  })

  it('exposes official VideoWay enums (4=腾讯会议), enforces videoTool guard on video interviews, preserves sanitized BUSINESS_ERROR messages, and resolves Calendar alias', async () => {
    const dir = await makeTempDir()
    const envPath = path.join(dir, 'beisen-openapi.env')
    await fs.writeFile(
      envPath,
      'BEISEN_APP_KEY=test_key_video123\nBEISEN_APP_SECRET=test_secret_video789\nBEISEN_BASE_URL=https://openapi.italent.cn\n',
      { mode: 0o600 }
    )
    const configStore = new ConfigStore({ hrWorkspace: path.join(dir, 'workbench') })
    const sentBodies: Array<{ url: string; body: Record<string, unknown> }> = []
    let returnBusinessError = false
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/token')) {
        return new Response(
          JSON.stringify({ access_token: 'mock_beisen_tok_video', expires_in: 3600 }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      if (typeof init?.body === 'string') {
        sentBodies.push({ url, body: JSON.parse(init.body) as Record<string, unknown> })
      }
      if (returnBusinessError) {
        return new Response(
          JSON.stringify({
            code: 400,
            message: '视频工具参数无效：test_secret_video789 详情见 https://open.italent.cn/doc?token=abc',
            data: null
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
      }
      return new Response(
        JSON.stringify({
          code: 200,
          message: '安排成功',
          data: {
            interviewArrangementId: '11111111-2222-3333-4444-555555555591',
            interviewScheduleId: '11111111-2222-3333-4444-555555555592',
            interviewId: '11111111-2222-3333-4444-555555555593'
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    })

    const service = new BeisenWorkflowService({
      configStore,
      envFilePath: envPath,
      envOverride: {},
      fetchImpl: fetchMock as unknown as typeof globalThis.fetch
    })

    // 1. Status tenantHints & describeAction enrich VideoWay=4 (腾讯会议) without mutating cache
    const status = await service.getStatus()
    expect(status.tenantHints.defaultVideoWay).toBe(BEISEN_DEFAULT_TENANT_VIDEO_WAY)
    expect(status.tenantHints.defaultVideoWayName).toBe('腾讯会议')
    expect(BEISEN_VIDEO_WAY_OPTIONS[4]).toBe('腾讯会议')

    for (const action of ['ArrangeSingleInterview', 'EditSingleInterview'] as const) {
      const desc = service.describeAction(action)
      expect(desc.fieldOptions?.videoWay?.[4]).toBe('腾讯会议')
      expect(desc.fieldOptions?.interviewWayId?.[3]).toBe('视频面试')
      expect(desc.tenantInterviewDefaults).toMatchObject({
        videoWay: 4,
        videoWayName: '腾讯会议',
        maxInterviewersForTencentMeeting: 10,
        videoAppAccountIdRequired: false
      })
      const videoDto = desc.components?.[
        'Beisen.RecruitV6OpenAPI.ServiceInterface.Model.VideoToolDto'
      ] as { properties?: { videoWay?: { description?: string } } } | undefined
      expect(videoDto?.properties?.videoWay?.description).toContain('4=腾讯会议')
    }

    // Calendar alias resolves cleanly
    expect(service.describeAction('Calendar/GetByOwnerAndTime').action).toBe('GetByOwnerAndTime')

    // 2. Pre-network validation catches missing videoTool, guessed videoWay=2 (牛客), empty videoWay=0, invalid enum, >10 interviewers, way mismatch
    const baseVideoParams = {
      ...VALID_INTERVIEW_PARAMS_SILENT,
      interviewWayId: 3
    }

    await expect(
      service.callAction({
        action: 'ArrangeSingleInterview',
        params: baseVideoParams,
        executeWrite: false
      })
    ).rejects.toThrow(/BEISEN_VIDEO_TOOL_REQUIRED/)

    expect(() =>
      validateBeisenInterviewVideoParams('EditSingleInterview', {
        interviewWayId: 3,
        videoTool: { videoWay: 2 }
      })
    ).toThrow(/BEISEN_VIDEO_JOB_TYPE_REQUIRED.*videoWay=4/)

    expect(() =>
      validateBeisenInterviewVideoParams('ArrangeSingleInterview', {
        ...baseVideoParams,
        videoTool: { videoWay: 0 }
      })
    ).toThrow(/BEISEN_CUSTOM_VIDEO_LINK_REQUIRED/)

    expect(() =>
      validateBeisenInterviewVideoParams('ArrangeSingleInterview', {
        ...baseVideoParams,
        videoTool: { videoWay: 0, videoUrl: 'https://meeting.example.com/room/1' }
      })
    ).not.toThrow()

    expect(() =>
      validateBeisenInterviewVideoParams('ArrangeSingleInterview', {
        ...baseVideoParams,
        videoTool: { videoWay: 99 }
      })
    ).toThrow(/BEISEN_VIDEO_WAY_INVALID/)

    expect(() =>
      validateBeisenInterviewVideoParams('ArrangeSingleInterview', {
        ...baseVideoParams,
        interviewerIds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
        videoTool: { videoWay: 4 }
      })
    ).toThrow(/BEISEN_TENCENT_MEETING_INTERVIEWER_LIMIT/)

    expect(() =>
      validateBeisenInterviewVideoParams('ArrangeSingleInterview', {
        ...VALID_INTERVIEW_PARAMS_SILENT,
        interviewWayId: 1,
        videoTool: { videoWay: 4 }
      })
    ).toThrow(/BEISEN_VIDEO_TOOL_WAY_MISMATCH/)

    // EditSingleInterview without interviewWayId/videoTool remains allowed (e.g. subject/time edit)
    expect(() =>
      validateBeisenInterviewVideoParams('EditSingleInterview', {
        interviewArrangementId: '11111111-2222-3333-4444-555555555591',
        interviewSubject: '调整主题'
      })
    ).not.toThrow()

    expect(fetchMock).not.toHaveBeenCalled()

    // 3. Valid Tencent Meeting video interview (interviewWayId=3, videoTool={videoWay:4}) passes preview and executes
    const tencentParams = {
      ...baseVideoParams,
      interviewerIds: [642160788],
      videoTool: { videoWay: 4 }
    }
    const previewRes = await service.callAction({
      action: 'ArrangeSingleInterview',
      params: tencentParams,
      executeWrite: false
    })
    expect(previewRes.ok).toBe(true)
    expect(previewRes.mode).toBe('preview')
    expect(fetchMock).not.toHaveBeenCalled()

    const execRes = await service.callAction({
      action: 'ArrangeSingleInterview',
      params: tencentParams,
      executeWrite: true,
      purpose: 'create silent tencent meeting interview draft'
    })
    expect(execRes.ok).toBe(true)
    expect(execRes.mode).toBe('executed')
    expect(sentBodies[0]?.body.interviewWayId).toBe(3)
    expect(sentBodies[0]?.body.videoTool).toEqual({ videoWay: 4 })

    // 4. BUSINESS_ERROR preserves sanitized Beisen error message with URLs & secrets redacted
    returnBusinessError = true
    const errRes = await service.callAction({
      action: 'ArrangeSingleInterview',
      params: tencentParams,
      executeWrite: true,
      purpose: 'verify sanitized business error message'
    })
    expect(errRes.ok).toBe(false)
    expect(errRes.summary?.status).toBe('BUSINESS_ERROR')
    expect(errRes.summary?.code).toBe(400)
    expect(String(errRes.summary?.message ?? '')).toContain('视频工具参数无效')
    expect(String(errRes.summary?.message ?? '')).toContain('[URL]')
    expect(String(errRes.summary?.message ?? '')).not.toContain('test_secret_video789')
    expect(String(errRes.summary?.message ?? '')).not.toContain('token=abc')
  })
})
