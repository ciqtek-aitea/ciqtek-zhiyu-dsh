import fs from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { createElement, type ComponentType } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  apply as applyHostPlugin,
  assertExplicitAdditionalProperties,
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  createRecruitingDshTools,
  createRecruitingHostPlugin,
  inject as hostInject,
  name as hostName,
  RECRUITING_SYSTEM_PROMPT,
  type CommandExecutor,
  type DshCordisContext,
  type DshPeerScopeLike,
  type DshPreToolDecision,
  type DshToolDefinition,
  type DshToolExecution
} from '../src/index.js'
import {
  apply as applyClientPlugin,
  inject as clientInject,
  name as clientName,
  RECRUITING_CHANNEL_51JOB_PANEL_ID,
  RECRUITING_CHANNEL_BEISEN_PANEL_ID,
  RECRUITING_CHANNEL_BOSS_PANEL_ID,
  RECRUITING_CHANNEL_LIEPIN_PANEL_ID,
  RECRUITING_CHANNEL_ZHILIAN_PANEL_ID,
  RECRUITING_CHANNELS_PANEL_ID,
  RECRUITING_CHANNELS_TAB_ID,
  RECRUITING_CHANNELS_TAB_KIND,
  RECRUITING_COMMISSION_PANEL_ID,
  RECRUITING_REVIEW_PANEL_ID,
  RECRUITING_REVIEW_TAB_ID,
  RECRUITING_REVIEW_TAB_KIND,
  RECRUITING_ZHIYU_PANEL_ID,
  RECRUITING_ZHIYU_TAB_ID,
  RECRUITING_ZHIYU_TAB_KIND,
  type DshClientContext,
  type DshSidebarRightTabDefinition,
  type DshSlotDescriptor
} from '../src/client/dsh-client-plugin.js'

describe('DSH Cordis Host & Client Adapter', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-recruiting-cordis-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('exports standard named Cordis Host plugin metadata and strict DSH defineTool schemas', () => {
    expect(hostName).toBe('recruiting')
    expect(hostInject).toEqual(['tools'])
    expect(typeof applyHostPlugin).toBe('function')

    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      liepinSessionPath: path.join(tmpDir, 'liepin.json'),
      cliExecutor: vi.fn()
    })

    const fallbackTools = createFallbackDshToolsModule()
    const specs = buildRecruitingDshToolSpecs(host, fallbackTools.ToolArgsError)
    expect(specs.map((s) => s.name)).toEqual([
      'recruit_channel_accounts',
      'recruit_account_bot_provision',
      'recruit_liepin_whoami',
      'recruit_liepin_jobs',
      'recruit_liepin_quota',
      'recruit_liepin_recommend',
      'recruit_liepin_search',
      'recruit_liepin_resume',
      'recruit_liepin_attachments',
      'recruit_round_save_review',
      'recruit_job_prompt_get',
      'recruit_liepin_cursors',
      'recruit_channel_whoami',
      'recruit_channel_jobs',
      'recruit_channel_quota',
      'recruit_channel_recommend',
      'recruit_channel_search',
      'recruit_channel_resume',
      'recruit_channel_attachments',
      'recruit_channel_cursors',
      'recruit_channel_inbox',
      'recruit_workbench_import_resumes',
      'recruit_channel_conversations',
      'recruit_channel_history',
      'recruit_channel_download',
      'recruit_channel_request_attachment',
      'recruit_channel_accept_attachment',
      'recruit_channel_send',
      'recruit_channel_greet',
      'recruit_channel_mark_read',
      'recruit_cli_update',
      'recruit_beisen_list_actions',
      'recruit_beisen_describe',
      'recruit_beisen_call',
      'recruit_beisen_web_status',
      'recruit_beisen_web_search_screener',
      'recruit_beisen_web_screen_candidate',
      'recruit_beisen_offer_meta',
      'recruit_beisen_offer_list',
      'recruit_beisen_offer_draft',
      'recruit_beisen_offer_preview',
      'recruit_beisen_offer_action',
      'recruit_beisen_interview_summary',
      'recruit_beisen_phone_status',
      'recruit_beisen_phone_readback',
      'recruit_beisen_phone_call',
      'recruit_dingtalk_ask_hm',
      'recruit_job_prompt_save',
      'recruit_zhiyu_reviewers',
      'recruit_zhiyu_push',
      'recruit_calibration_list',
      'recruit_calibration_get',
      'recruit_channel_clear_dead_lock',
      'recruit_channel_handover_control',
      'recruit_ops_control',
      'recruit_local_ledger_summary',
      'recruit_local_candidate_lookup',
      'recruit_calibration_manage',
      'recruit_zhiyu_query'
    ])

    for (const spec of specs) {
      expect(spec.environment).toBe('independent')
      if (
        spec.name === 'recruit_channel_accounts' ||
        spec.name === 'recruit_job_prompt_get' ||
        spec.name === 'recruit_liepin_cursors' ||
        spec.name === 'recruit_channel_cursors' ||
        spec.name === 'recruit_workbench_import_resumes' ||
        spec.name === 'recruit_beisen_list_actions' ||
        spec.name === 'recruit_beisen_describe' ||
        spec.name === 'recruit_beisen_web_status' ||
        spec.name === 'recruit_beisen_web_search_screener' ||
        spec.name === 'recruit_beisen_offer_meta' ||
        spec.name === 'recruit_beisen_offer_list' ||
        spec.name === 'recruit_beisen_offer_preview' ||
        spec.name === 'recruit_beisen_interview_summary' ||
        spec.name === 'recruit_beisen_phone_status' ||
        spec.name === 'recruit_beisen_phone_readback' ||
        spec.name === 'recruit_zhiyu_reviewers' ||
        spec.name === 'recruit_calibration_list' ||
        spec.name === 'recruit_calibration_get' ||
        spec.name === 'recruit_local_ledger_summary' ||
        spec.name === 'recruit_local_candidate_lookup' ||
        spec.name === 'recruit_zhiyu_query'
      ) {
        expect(spec.isConcurrencySafe?.()).toBe(true)
      } else {
        expect(spec.isConcurrencySafe?.()).toBe(false)
      }
      expect(() => assertExplicitAdditionalProperties(spec.output.schema, spec.name)).not.toThrow()
    }

    const recommendSpec = specs.find((s) => s.name === 'recruit_liepin_recommend')
    expect(recommendSpec?.parameters).toHaveProperty('resume')
    const searchSpec = specs.find((s) => s.name === 'recruit_liepin_search')
    expect(searchSpec?.parameters).toHaveProperty('resume')
    expect(searchSpec?.description).toContain('keywords')
    expect(searchSpec?.description).toContain('curPage')
    const saveReviewSpec = specs.find((s) => s.name === 'recruit_round_save_review')
    expect(saveReviewSpec?.parameters).toHaveProperty('mergeMode')
    expect(saveReviewSpec?.description).toContain('最多落盘 5 位')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('recruit_liepin_cursors')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('resume: true')
    expect(RECRUITING_SYSTEM_PROMPT).toContain('最多落盘 5 位')
    const resumeSpec = specs.find((s) => s.name === 'recruit_liepin_resume')
    expect(resumeSpec?.description).toContain('ACTION_AUTHORIZATION_REQUIRED')
    expect(resumeSpec?.description).toContain('authorization')
    const attachmentsSpec = specs.find((s) => s.name === 'recruit_liepin_attachments')
    expect(attachmentsSpec?.description).toContain('attachments')
    expect(attachmentsSpec?.description).not.toContain('attachment-info')

    const compiled = createRecruitingDshTools(host, fallbackTools)
    expect(compiled).toHaveLength(59)
    for (const tool of compiled) {
      expect(tool.output.schema).toHaveProperty('additionalProperties', false)
      const blocks = tool.output.render({}, { ok: true, roundId: 'r1', candidateCount: 0, filePath: '/tmp/x', grounding: {}, hasPrompt: false, matched: null, items: [], count: 0, platform: 'zhilian', batchId: null, importedCount: 0, skippedCount: 0, uids: [] })
      expect(Array.isArray(blocks)).toBe(true)
      expect(blocks[0]?.type).toBe('text')
    }

    // Verify cursor progress rendering on recommend/search (both resumable and exhausted states)
    const recTool = compiled.find((t) => t.name === 'recruit_liepin_recommend')!
    const resumableText =
      recTool.output.render(
        { jobId: 'j-1' },
        {
          ok: true,
          exitCode: 0,
          category: 'success',
          data: {
            items: [{ candidateRef: 'lp_1' }],
            hasMore: true,
            cursor: { pagesScannedTotal: 2, totalItemsSeen: 20, exhausted: false }
          },
          errorCode: null,
          errorMessage: null,
          signal: {},
          durationMs: 10
        }
      )[0]?.text ?? ''
    expect(resumableText).toContain('【翻页游标进度】累计已翻 2 页（累计见 20 人），hasMore=true')
    expect(resumableText).toContain('resume: true')

    const searchTool = compiled.find((t) => t.name === 'recruit_liepin_search')!
    const exhaustedText =
      searchTool.output.render(
        { jobId: 'j-1', resume: true },
        {
          ok: true,
          exitCode: 0,
          category: 'success',
          data: {
            items: [],
            exhausted: true,
            hasMore: false,
            cursor: { pagesScannedTotal: 5, totalItemsSeen: 68, exhausted: true }
          },
          errorCode: null,
          errorMessage: null,
          signal: {},
          durationMs: 5
        }
      )[0]?.text ?? ''
    expect(exhaustedText).toContain('【翻页游标进度】本条件已翻至末页（累计已翻 5 页 / 见 68 人，exhausted=true），停止继续翻页。')

    // Verify recruit_round_save_review render stays ultra-compact and NEVER echoes massive originalResumeText/rawResumeText
    const saveReviewTool = compiled.find((t) => t.name === 'recruit_round_save_review')!
    const hugeMarker = 'HUGE_ORIGINAL_RESUME_DO_NOT_ECHO_' + 'X'.repeat(12_000)
    const renderedSave =
      saveReviewTool.output.render(
        {},
        {
          ok: true,
          roundId: 'round-compact-1',
          filePath: '/tmp/round-compact-1/review-candidates.json',
          mergeMode: 'merge',
          batchSavedCount: 2,
          totalRoundCandidateCount: 5,
          candidateCount: 5,
          batchCandidates: [
            { uid: 'u-1', name: '张一', decision: 'recommend', score: 91 },
            { uid: 'u-2', name: '李二', decision: 'review', score: 77 }
          ],
          round: {
            candidates: [{ uid: 'u-1', rawResumeText: hugeMarker, originalResumeText: hugeMarker }]
          },
          grounding: {
            totalQuotesChecked: 3,
            totalQuotesMatched: 3,
            totalStrippedQuotes: 0,
            downgradedUids: []
          }
        }
      )[0]?.text ?? ''
    expect(renderedSave).toContain('模式：merge｜本批保存 2 人｜本轮累计 5 人')
    expect(renderedSave).toContain('u-1 | 张一 | recommend | 91分')
    expect(renderedSave).toContain('u-2 | 李二 | review | 77分')
    expect(renderedSave).toContain('原文溯源：3/3 命中')
    expect(renderedSave).not.toContain('HUGE_ORIGINAL_RESUME_DO_NOT_ECHO_')
    expect(renderedSave.length).toBeLessThan(800)

    host.dispose()
  })

  it('registers 10 tools, monotonic guard, pre-execute/result mutex hooks, owner-only webServer route, and systemPrompt', async () => {
    const registeredTools = new Map<string, DshToolDefinition>()
    const guards: Array<(exec: DshToolExecution) => unknown> = []
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const webRoutes: Array<{
      kind: string
      path: string
      auth: string
      handler: (req: IncomingMessage, res: ServerResponse, peer?: { principal: { kind: string } }) => Promise<void> | void
    }> = []
    const promptSections: Array<{ name: string; order: number; text: string }> = []
    const disposers: Array<() => void> = []

    const ctx: DshCordisContext = {
      tools: {
        register: (tool) => {
          registeredTools.set(tool.name, tool)
          return () => registeredTools.delete(tool.name)
        },
        guard: (fn) => {
          guards.push(fn)
          return () => {
            const idx = guards.indexOf(fn)
            if (idx >= 0) guards.splice(idx, 1)
          }
        }
      },
      webServer: {
        register: (route) => {
          webRoutes.push(route)
          return () => undefined
        }
      },
      systemPrompt: {
        section: (sec) => {
          promptSections.push(sec)
          return () => undefined
        }
      },
      effect: (cb) => {
        const dispose = cb()
        if (typeof dispose === 'function') disposers.push(dispose)
        return () => dispose?.()
      },
      inject: (_deps, cb) => {
        void cb(ctx)
      },
      on: (event, listener) => {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => undefined
      }
    }

    // Create a valid disk session cache so startup hydration transitions liepin -> human_gui
    const sessionFile = path.join(tmpDir, 'liepin-session.json')
    await fs.writeFile(
      sessionFile,
      JSON.stringify({
        cookies: [
          { name: 'lt_auth', value: 'tok', domain: '.liepin.com', path: '/' },
          { name: 'UniqueKey', value: 'uk', domain: '.liepin.com', path: '/' },
          { name: 'XSRF-TOKEN', value: 'xsrf', domain: '.liepin.com', path: '/' }
        ],
        userAgent: 'Mozilla/5.0 Chrome/142.0.0.0 Safari/537.36'
      }),
      'utf8'
    )

    const cliExecutor = vi.fn(async (params: { args: string[] }) => {
      const cmd = params.args.join(' ')
      if (cmd.includes('doctor')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              workspace: { configured: true },
              session: { file: sessionFile, exists: true },
              account: { bound: true, expectedUserId: 'u1', companyId: 'c1' },
              issues: []
            }
          }),
          stderr: '',
          timedOut: false,
          aborted: false,
          durationMs: 12
        }
      }
      if (cmd.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { userName: '朱鹏', userId: 'u1', companyName: '国仪量子' }
          }),
          stderr: '',
          timedOut: false,
          aborted: false,
          durationMs: 15
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { chatCredits: 100, resumeViewCredits: 50 } }),
        stderr: '',
        timedOut: false,
        aborted: false,
        durationMs: 10
      }
    })

    await applyHostPlugin(ctx, {
      hrWorkspace: tmpDir,
      liepinSessionPath: sessionFile,
      cliExecutor,
      dshToolsModule: createFallbackDshToolsModule(),
      turnLockFallbackMs: 120
    })

    expect(registeredTools.size).toBe(59)
    expect(guards).toHaveLength(1)
    expect(webRoutes).toHaveLength(1)
    expect(webRoutes[0]?.path).toBe('/api/recruiting')
    expect(webRoutes[0]?.auth).toBe('required')
    expect(promptSections).toHaveLength(1)
    expect(promptSections[0]?.name).toBe('recruiting:policy')
    expect(promptSections[0]?.text).toBe(RECRUITING_SYSTEM_PROMPT)

    // Monotonic guard preserves Zhiyu write & cookies.set hard blocks while allowing Liepin CLI writes (governed by pre-execute mutex)
    const signal = new AbortController().signal
    expect(
      guards[0]!({
        callId: 'c1',
        name: 'bash',
        arguments: { command: 'node cli.mjs recruit-liepin greet --id 1' },
        signal
      })
    ).toBeUndefined()
    expect(
      guards[0]!({
        callId: 'c2',
        name: 'bash_persistent',
        arguments: { command: 'screening_upload_batch --round r1' },
        signal
      })
    ).toBeTruthy()
    expect(
      guards[0]!({
        callId: 'c3',
        name: 'run_code',
        arguments: { code: 'session.cookies.set({ name: "lt_auth" })' },
        signal
      })
    ).toBeTruthy()
    expect(
      guards[0]!({
        callId: 'c4',
        name: 'recruit_liepin_whoami',
        arguments: {},
        signal
      })
    ).toBeUndefined()

    const preExec = listeners.get('tools/pre-execute')?.[0]
    const onResult = listeners.get('tools/result')?.[0]
    const onSessionEvent = listeners.get('session/event')?.[0]
    expect(preExec).toBeDefined()
    expect(onResult).toBeDefined()
    expect(onSessionEvent).toBeDefined()

    const mockRequest = (url: string, method = 'GET', body?: unknown) => {
      const payloadBuf = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null
      const emitter = Object.assign(new EventEmitter(), { method, url }) as IncomingMessage & {
        [Symbol.asyncIterator]: () => AsyncIterator<Buffer>
      }
      emitter[Symbol.asyncIterator] = async function* () {
        if (payloadBuf) yield payloadBuf
      }
      return emitter
    }
    const mockResponse = () => {
      let status = 0
      let headers: Record<string, string | number | string[]> = {}
      const chunks: string[] = []
      let ended = false
      const res = {
        writeHead: (code: number, hdrs?: Record<string, string | number | string[]>) => {
          status = code
          headers = hdrs ?? {}
          return res
        },
        write: (chunk: string | Buffer) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk)
          return true
        },
        end: (chunk?: string | Buffer) => {
          if (chunk !== undefined) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk)
          }
          ended = true
          return res
        }
      } as unknown as ServerResponse
      return {
        res,
        getStatus: () => status,
        getHeaders: () => headers,
        getChunks: () => chunks,
        isEnded: () => ended,
        getBody: () => JSON.parse(chunks.join('')) as Record<string, unknown>
      }
    }

    const fetchLiepinStatus = async () => {
      const r = mockResponse()
      await webRoutes[0]!.handler(mockRequest('/api/recruiting/channels'), r.res, {
        principal: { kind: 'owner' }
      })
      const statuses = (
        r.getBody().data as { statuses: Array<Record<string, unknown>> }
      ).statuses
      return statuses.find((s) => s.platform === 'liepin')!
    }

    // SSE endpoint rejects non-owner peer with 403
    const viewerSseRes = mockResponse()
    await webRoutes[0]!.handler(
      mockRequest('/api/recruiting/channels/events'),
      viewerSseRes.res,
      { principal: { kind: 'viewer' } }
    )
    expect(viewerSseRes.getStatus()).toBe(403)

    // SSE endpoint serves owner peer with immediate snapshot + live status updates
    const sseReq = mockRequest('/api/recruiting/channels/events')
    const sseRes = mockResponse()
    await webRoutes[0]!.handler(sseReq, sseRes.res, { principal: { kind: 'owner' } })
    expect(sseRes.getStatus()).toBe(200)
    expect(String(sseRes.getHeaders()['content-type'])).toContain('text/event-stream')
    expect(sseRes.getChunks().join('')).toContain('event: snapshot')

    // 1. Pre-execute acquires turn-level auto_turn lock; single tools/result keeps lock until turn/end!
    const preDecision = (await preExec!(
      { callId: 'call-quota-1', name: 'recruit_liepin_quota', arguments: {}, signal },
      async (): Promise<DshPreToolDecision> => ({ kind: 'allow' })
    )) as DshPreToolDecision
    expect(preDecision.kind).toBe('allow')

    const statusDuringCall = await fetchLiepinStatus()
    expect(statusDuringCall.state).toBe('ai_running')
    expect(statusDuringCall.lockMode).toBe('auto_turn')
    expect(statusDuringCall.officialViewLocked).toBe(true)
    expect(String(statusDuringCall.activeActionLabel)).toContain('额度')
    expect(sseRes.getChunks().join('')).toContain('"state":"ai_running"')

    // Single tool result finishes -> MUST stay locked in auto_turn while AI thinks!
    onResult!({ callId: 'call-quota-1', name: 'recruit_liepin_quota', arguments: {}, signal })
    await new Promise((r) => setTimeout(r, 20))
    const statusBetweenTools = await fetchLiepinStatus()
    expect(statusBetweenTools.state).toBe('ai_running')
    expect(statusBetweenTools.lockMode).toBe('auto_turn')
    expect(statusBetweenTools.officialViewLocked).toBe(true)
    expect(String(statusBetweenTools.activeActionLabel)).toContain('保持浏览器锁定')

    // session/event turn/end immediately releases auto_turn lock back to human_gui (idle)!
    onSessionEvent!({ id: 'sess-1' }, { type: 'turn/end' })
    await new Promise((r) => setTimeout(r, 20))
    const statusAfterTurnEnd = await fetchLiepinStatus()
    expect(statusAfterTurnEnd.state).toBe('human_gui')
    expect(statusAfterTurnEnd.lockMode).toBe('idle')
    expect(statusAfterTurnEnd.officialViewLocked).toBe(false)
    expect(sseRes.getChunks().join('')).toContain('"state":"human_gui"')

    // 2. Fallback timeout auto-releases if turn/end never arrives
    await preExec!(
      { callId: 'call-whoami-fallback', name: 'recruit_liepin_whoami', arguments: {}, signal },
      async (): Promise<DshPreToolDecision> => ({ kind: 'allow' })
    )
    onResult!({
      callId: 'call-whoami-fallback',
      name: 'recruit_liepin_whoami',
      arguments: {},
      signal
    })
    expect((await fetchLiepinStatus()).state).toBe('ai_running')
    await new Promise((r) => setTimeout(r, 170))
    expect((await fetchLiepinStatus()).state).toBe('human_gui')

    // 3. HR clicks "立即人工接管" -> manual_human_takeover blocks AI tools until released
    const takeoverRes = mockResponse()
    await webRoutes[0]!.handler(
      mockRequest('/api/recruiting/channels/liepin/mode', 'POST', { mode: 'human_gui' }),
      takeoverRes.res,
      { principal: { kind: 'owner' } }
    )
    expect(takeoverRes.getStatus()).toBe(200)
    expect((takeoverRes.getBody().data as { lockMode: string }).lockMode).toBe(
      'manual_human_takeover'
    )

    const blockedByTakeover = (await preExec!(
      { callId: 'call-blocked-1', name: 'recruit_liepin_jobs', arguments: {}, signal },
      async (): Promise<DshPreToolDecision> => ({ kind: 'allow' })
    )) as DshPreToolDecision
    expect(blockedByTakeover.kind).toBe('deny')
    if (blockedByTakeover.kind === 'deny') {
      expect(blockedByTakeover.info?.code).toBe('CHANNEL_HUMAN_TAKEOVER_ACTIVE')
    }

    // Releasing manual takeover restores AI availability (including Shell recruit-liepin CLI writes under turn-level mutex)
    const releaseRes = mockResponse()
    await webRoutes[0]!.handler(
      mockRequest('/api/recruiting/channels/liepin/mode', 'POST', {
        mode: 'release_human_takeover'
      }),
      releaseRes.res,
      { principal: { kind: 'owner' } }
    )
    expect(releaseRes.getStatus()).toBe(200)
    expect((releaseRes.getBody().data as { lockMode: string }).lockMode).toBe('idle')

    const shellWriteDecision = (await preExec!(
      {
        callId: 'call-shell-send-1',
        name: 'bash',
        arguments: { command: 'node recruit-liepin.mjs send --input msg.json --execute' },
        signal
      },
      async (): Promise<DshPreToolDecision> => ({ kind: 'allow' })
    )) as DshPreToolDecision
    expect(shellWriteDecision.kind).toBe('allow')
    const statusDuringShellCli = await fetchLiepinStatus()
    expect(statusDuringShellCli.state).toBe('ai_running')
    expect(statusDuringShellCli.lockMode).toBe('auto_turn')
    expect(statusDuringShellCli.officialViewLocked).toBe(true)
    expect(String(statusDuringShellCli.activeActionLabel)).toContain('沟通发消息')
    onResult!({
      callId: 'call-shell-send-1',
      name: 'bash',
      arguments: { command: 'node recruit-liepin.mjs send --input msg.json --execute' },
      signal
    })
    onSessionEvent!({ id: 'sess-1' }, { type: 'turn/end' })
    await new Promise((r) => setTimeout(r, 20))
    expect((await fetchLiepinStatus()).state).toBe('human_gui')

    // Closing SSE request cleans up cleanly
    sseReq.emit('close')
    expect(sseRes.isEnded()).toBe(true)

    // Verify regular API route rejects non-owner peer with 403 and serves owner peer with 200
    const viewerRes = mockResponse()
    await webRoutes[0]!.handler(mockRequest('/api/recruiting/channels'), viewerRes.res, {
      principal: { kind: 'viewer' }
    })
    expect(viewerRes.getStatus()).toBe(403)

    const ownerRes = mockResponse()
    await webRoutes[0]!.handler(mockRequest('/api/recruiting/channels'), ownerRes.res, {
      principal: { kind: 'owner' }
    })
    expect(ownerRes.getStatus()).toBe(200)
    expect(ownerRes.getBody().ok).toBe(true)

    // Clean disposal
    for (const dispose of disposers) dispose()
    expect(registeredTools.size).toBe(0)
  })

  it('immediately registers 3 left-sidebar panellist entries + main panels with only slots (without waiting for sidebarRight)', () => {
    expect(clientName).toBe('recruiting-client')
    expect(clientInject).toEqual(['slots'])

    const registeredSlots: DshSlotDescriptor[] = []
    const deferredInjects: Array<readonly string[]> = []

    const slotsOnlyRaw: DshClientContext = {
      slots: {
        inject: (_slotName, factory) => factory(),
        register: (desc) => {
          registeredSlots.push(desc)
          return () => undefined
        }
      },
      effect: (cb) => {
        const d = cb()
        return () => d?.()
      },
      inject: (deps) => {
        // Simulate sidebarRight / layout not ready yet
        deferredInjects.push(deps)
      }
    }
    // Mirror Cordis strict service-injection proxy: accessing undeclared services throws!
    const slotsOnlyCtx = new Proxy(slotsOnlyRaw, {
      get(target, prop, receiver) {
        if (prop === 'layout' || prop === 'sidebarRight' || prop === 'sidebarRightTabs' || prop === 'shortcuts') {
          throw new Error(`cannot get property "${String(prop)}" without inject`)
        }
        return Reflect.get(target, prop, receiver)
      }
    })

    applyClientPlugin(slotsOnlyCtx)

    const mainEntries = registeredSlots.filter((s) => s.name === 'main')
    const sidebarEntries = registeredSlots.filter((s) => s.name === 'sidebar.panellist')

    expect(mainEntries.map((s) => s.key)).toEqual([
      RECRUITING_ZHIYU_PANEL_ID,
      RECRUITING_CHANNEL_LIEPIN_PANEL_ID,
      RECRUITING_CHANNEL_BOSS_PANEL_ID,
      RECRUITING_CHANNEL_ZHILIAN_PANEL_ID,
      RECRUITING_CHANNEL_51JOB_PANEL_ID,
      RECRUITING_CHANNEL_BEISEN_PANEL_ID,
      RECRUITING_REVIEW_PANEL_ID,
      RECRUITING_COMMISSION_PANEL_ID,
      RECRUITING_CHANNELS_PANEL_ID
    ])
    expect(
      sidebarEntries.map((s) => ({ id: s.id, order: s.order, label: s.label }))
    ).toEqual([
      { id: RECRUITING_ZHIYU_PANEL_ID, order: 80, label: '知遇平台' },
      { id: RECRUITING_CHANNEL_LIEPIN_PANEL_ID, order: 81, label: '猎聘' },
      { id: RECRUITING_CHANNEL_BOSS_PANEL_ID, order: 82, label: 'BOSS直聘' },
      { id: RECRUITING_CHANNEL_ZHILIAN_PANEL_ID, order: 83, label: '智联招聘' },
      { id: RECRUITING_CHANNEL_51JOB_PANEL_ID, order: 84, label: '前程无忧' },
      { id: RECRUITING_CHANNEL_BEISEN_PANEL_ID, order: 85, label: '北森' },
      { id: RECRUITING_REVIEW_PANEL_ID, order: 86, label: '招聘审阅台' },
      { id: RECRUITING_COMMISSION_PANEL_ID, order: 87, label: '提成中台' }
    ])
    expect(deferredInjects).toEqual([['layout'], ['sidebarRight', 'sidebarRightTabs']])
  })

  it('registers left-sidebar panels plus 3 keepMounted right-sidebar tabs, slot bodies, and commands in Client plugin and builds valid ModuleLoader bundle', async () => {
    expect(clientName).toBe('recruiting-client')
    expect(clientInject).toEqual(['slots'])

    const registeredTabs: DshSidebarRightTabDefinition[] = []
    const registeredSlots: DshSlotDescriptor[] = []
    const registeredSlotComponents = new Map<string, ComponentType>()
    const registeredCommands: string[] = []
    const selectPanelSpy = vi.fn()

    const clientCtx: DshClientContext = {
      slots: {
        inject: (_slotName, factory) => factory(),
        register: (desc, component) => {
          registeredSlots.push(desc)
          registeredSlotComponents.set(`${desc.name}:${desc.key ?? desc.id ?? ''}`, component as ComponentType)
          return () => undefined
        }
      },
      layout: {
        selectPanel: selectPanelSpy
      },
      sidebarRight: {
        openTab: vi.fn()
      },
      sidebarRightTabs: {
        register: (def) => {
          registeredTabs.push(def)
          return () => undefined
        }
      },
      shortcuts: {
        register: (cmd) => {
          registeredCommands.push(cmd.id)
          return () => undefined
        }
      },
      effect: (cb) => {
        const d = cb()
        return () => d?.()
      },
      inject: (_deps, cb) => cb(clientCtx)
    }

    applyClientPlugin(clientCtx)

    expect(registeredSlots.filter((s) => s.name === 'sidebar.panellist').map((s) => s.id)).toEqual([
      RECRUITING_ZHIYU_PANEL_ID,
      RECRUITING_CHANNEL_LIEPIN_PANEL_ID,
      RECRUITING_CHANNEL_BOSS_PANEL_ID,
      RECRUITING_CHANNEL_ZHILIAN_PANEL_ID,
      RECRUITING_CHANNEL_51JOB_PANEL_ID,
      RECRUITING_CHANNEL_BEISEN_PANEL_ID,
      RECRUITING_REVIEW_PANEL_ID,
      RECRUITING_COMMISSION_PANEL_ID
    ])
    expect(registeredSlots.filter((s) => s.name === 'main').map((s) => s.key)).toEqual([
      RECRUITING_ZHIYU_PANEL_ID,
      RECRUITING_CHANNEL_LIEPIN_PANEL_ID,
      RECRUITING_CHANNEL_BOSS_PANEL_ID,
      RECRUITING_CHANNEL_ZHILIAN_PANEL_ID,
      RECRUITING_CHANNEL_51JOB_PANEL_ID,
      RECRUITING_CHANNEL_BEISEN_PANEL_ID,
      RECRUITING_REVIEW_PANEL_ID,
      RECRUITING_COMMISSION_PANEL_ID,
      RECRUITING_CHANNELS_PANEL_ID
    ])
    // Right sidebar guide menus ONLY expose zhiyu & review; all 4 recruiting platforms live solely in the left sidebar!
    const guideTabs = registeredTabs.filter((t) => (t.guide?.length ?? 0) > 0)
    expect(guideTabs.map((t) => t.kind)).toEqual([
      RECRUITING_ZHIYU_TAB_KIND,
      RECRUITING_REVIEW_TAB_KIND
    ])
    expect(guideTabs.every((t) => t.keepMounted === true)).toBe(true)

    const legacyChannelsTab = registeredTabs.find((t) => t.kind === RECRUITING_CHANNELS_TAB_KIND)
    expect(legacyChannelsTab?.guide).toBeUndefined()
    expect(legacyChannelsTab?.keepMounted).toBe(false)

    expect(
      registeredSlots.filter((s) => s.name === 'sidebar.right.pane.tab').map((s) => s.key)
    ).toEqual([
      RECRUITING_ZHIYU_TAB_ID,
      RECRUITING_CHANNELS_TAB_ID,
      RECRUITING_REVIEW_TAB_ID
    ])
    expect(registeredCommands).toEqual([
      'recruiting.open-zhiyu',
      'recruiting.open-review'
    ])

    // Legacy right-sidebar `recruiting-channels` tab renders ONLY a pure static redirect card with 4 direct platform buttons (0 `<webview>`!)
    const LegacyChannelsComp = registeredSlotComponents.get(
      `sidebar.right.pane.tab:${RECRUITING_CHANNELS_TAB_ID}`
    )
    expect(LegacyChannelsComp).toBeDefined()
    const legacyHtml = renderToStaticMarkup(createElement(LegacyChannelsComp!))
    expect(legacyHtml).toContain('招聘渠道已统一收口至左侧全局导航栏（防多会话并发风控）')
    expect(legacyHtml).toContain('前往猎聘')
    expect(legacyHtml).toContain('前往BOSS直聘')
    expect(legacyHtml).toContain('前往智联招聘')
    expect(legacyHtml).toContain('前往前程无忧')
    expect(legacyHtml).not.toContain('<webview')
    expect(legacyHtml).not.toContain('channel-pane-')

    // Left-sidebar `main` direct-access BOSS panel uses singlePlatform mode: shows BOSS identity header, hides 4-tab switcher, no dock-right button, 0 preloaded webview
    const MainBossComp = registeredSlotComponents.get(`main:${RECRUITING_CHANNEL_BOSS_PANEL_ID}`)
    expect(MainBossComp).toBeDefined()
    const mainBossHtml = renderToStaticMarkup(createElement(MainBossComp!))
    expect(mainBossHtml).toContain('channel-single-header-boss')
    expect(mainBossHtml).toContain('BOSS直聘')
    expect(mainBossHtml).not.toContain('channel-tab-liepin')
    expect(mainBossHtml).not.toContain('channel-tab-zhilian')
    expect(mainBossHtml).not.toContain('channel-tab-51job')
    expect(mainBossHtml).not.toContain('<webview')
    expect(mainBossHtml).not.toContain('dock-right-recruiting-channels')
    expect(mainBossHtml).not.toContain('右侧并排打开')

    // Verify built dist/client.js conforms to DSH `window.__ModuleLoader__.load` contract
    const bundlePath = path.resolve(import.meta.dirname, '../dist/client.js')
    const bundleCode = await fs.readFile(bundlePath, 'utf8')
    expect(bundleCode).toMatch(/^window\.__ModuleLoader__\.load\(\{/)
    expect(bundleCode).not.toMatch(/\bcookies\s*\.\s*set\b/)

    let capturedManifest: {
      id: string
      factory: (req: (id: string) => unknown) => Record<string, unknown>
      meta?: () => { stylesheets?: Record<string, { text: () => string }> }
    } | null = null

    const mockWindow = {
      __ModuleLoader__: {
        load: (manifest: typeof capturedManifest) => {
          capturedManifest = manifest
        }
      }
    }

    const evaluator = new Function('window', bundleCode)
    evaluator(mockWindow)

    expect(capturedManifest).not.toBeNull()
    expect(capturedManifest!.id).toBe('@ciqtek/dsh-plugin-recruiting')
    const css = capturedManifest!.meta?.()?.stylesheets?.['src/client/recruiting.css']?.text() ?? ''
    expect(css).toContain('.dsh-recruiting-root')
    expect(css).toContain('.bg-bg-canvas')

    const reactMod = await import('react')
    const jsxRuntimeMod = await import('react/jsx-runtime')
    const reactDomClientMod = await import('react-dom/client')
    const exportsObj = capturedManifest!.factory((specifier: string) => {
      if (specifier === 'react') return reactMod
      if (specifier === 'react/jsx-runtime') return jsxRuntimeMod
      if (specifier === 'react-dom/client') return reactDomClientMod
      throw new Error(`Unexpected external require: ${specifier}`)
    })

    expect(exportsObj.name).toBe('recruiting-client')
    expect(exportsObj.inject).toEqual(['slots'])
    expect(typeof exportsObj.apply).toBe('function')
  })

  it('locks immediately on session turn/start, releases on turn/end, respects manual_human_takeover & manual_ai, and hard-blocks greet --execute without verified full online resume', async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const webRoutes: Array<{
      handler: (
        req: IncomingMessage,
        res: ServerResponse,
        peer?: { principal: { kind: string } }
      ) => Promise<void> | void
    }> = []
    const registeredTools = new Map<string, DshToolDefinition>()
    const disposers: Array<() => void> = []

    const ctx: DshCordisContext = {
      tools: {
        register: (tool) => {
          registeredTools.set(tool.name, tool)
          return () => registeredTools.delete(tool.name)
        },
        guard: () => () => undefined
      },
      webServer: {
        register: (route) => {
          webRoutes.push(route)
          return () => undefined
        }
      },
      effect: (cb) => {
        const d = cb()
        if (typeof d === 'function') disposers.push(d)
        return () => d?.()
      },
      inject: (_deps, cb) => {
        void cb(ctx)
      },
      on: (event, listener) => {
        const list = listeners.get(event) ?? []
        list.push(listener)
        listeners.set(event, list)
        return () => undefined
      }
    }

    const sessionFile = path.join(tmpDir, 'liepin-session.json')
    await fs.writeFile(
      sessionFile,
      JSON.stringify({
        cookies: [
          { name: 'lt_auth', value: 'tok', domain: '.liepin.com', path: '/' },
          { name: 'UniqueKey', value: 'uk', domain: '.liepin.com', path: '/' },
          { name: 'XSRF-TOKEN', value: 'xsrf', domain: '.liepin.com', path: '/' }
        ],
        userAgent: 'Mozilla/5.0 Chrome/142.0.0.0 Safari/537.36'
      }),
      'utf8'
    )

    const cliExecutor = vi.fn(async (params: { args: string[] }) => {
      const sub = params.args[1]
      if (sub === 'whoami') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { accountName: 'HR-安全加固', accountId: 'acc-sec-1' }
          }),
          stderr: ''
        }
      }
      if (sub === 'resume') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              candidateId: 'cid-ok-1',
              resumeId: 'rid-ok-1',
              detail: {
                resumeDetailVo: {
                  encodeUsercId: 'okresume123456',
                  resId: 'rid-ok-1',
                  baseInfo: {
                    name: '赵完整',
                    company: '国仪量子',
                    title: '高级硬件工程师',
                    workYearsDescr: '7年'
                  },
                  eduExperiences: [{ school: '中国科学技术大学', special: '电子工程', degreeName: '硕士' }],
                  workExperiences: [
                    {
                      companyName: '精密仪器公司',
                      title: '资深硬件工程师',
                      duty: '负责高精度恒流源和高速采集电路研发与量产交付。'
                    }
                  ]
                }
              }
            }
          }),
          stderr: ''
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { chatCredits: 30 } }),
        stderr: ''
      }
    })

    await applyHostPlugin(ctx, {
      hrWorkspace: tmpDir,
      liepinSessionPath: sessionFile,
      cliExecutor,
      dshToolsModule: createFallbackDshToolsModule(),
      turnLockFallbackMs: 80
    })

    const mockReq = (url: string, method = 'GET', body?: unknown) => {
      const payloadBuf = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : null
      const emitter = Object.assign(new EventEmitter(), { method, url }) as IncomingMessage & {
        [Symbol.asyncIterator]: () => AsyncIterator<Buffer>
      }
      emitter[Symbol.asyncIterator] = async function* () {
        if (payloadBuf) yield payloadBuf
      }
      return emitter
    }
    const mockRes = () => {
      const chunks: string[] = []
      const res = {
        writeHead: () => res,
        write: (c: string | Buffer) => {
          chunks.push(Buffer.isBuffer(c) ? c.toString('utf8') : c)
          return true
        },
        end: (c?: string | Buffer) => {
          if (c !== undefined) chunks.push(Buffer.isBuffer(c) ? c.toString('utf8') : c)
          return res
        }
      } as unknown as ServerResponse
      return {
        res,
        getChunks: () => chunks,
        getBody: () => JSON.parse(chunks.join('')) as Record<string, unknown>
      }
    }

    const getLiepinStatus = async () => {
      const r = mockRes()
      await webRoutes[0]!.handler(mockReq('/api/recruiting/channels'), r.res, {
        principal: { kind: 'owner' }
      })
      const statuses = (r.getBody().data as { statuses: Array<Record<string, unknown>> }).statuses
      return statuses.find((s) => s.platform === 'liepin')!
    }

    const sseRes = mockRes()
    await webRoutes[0]!.handler(mockReq('/api/recruiting/channels/events'), sseRes.res, {
      principal: { kind: 'owner' }
    })

    const preExec = listeners.get('tools/pre-execute')?.[0]
    const onResult = listeners.get('tools/result')?.[0]
    const onSessionEvent = listeners.get('session/event')?.[0]
    const onAgentDisposed = listeners.get('agent/disposed')?.[0]
    expect(preExec).toBeDefined()
    expect(onResult).toBeDefined()
    expect(onSessionEvent).toBeDefined()
    expect(onAgentDisposed).toBeDefined()
    if (!preExec || !onResult || !onSessionEvent || !onAgentDisposed) {
      throw new Error('Expected lifecycle listeners to be registered')
    }
    const signal = new AbortController().signal

    // 1. `turn/start` does NOT blind-lock idle platforms (surgical multi-account locking);
    //    locking happens ONLY on the targeted slot when a tool executes!
    expect((await getLiepinStatus()).state).toBe('human_gui')
    onSessionEvent({ id: 'turn-sess-1' }, { type: 'turn/start' })
    await new Promise((r) => setTimeout(r, 30))
    expect((await getLiepinStatus()).state).toBe('human_gui')

    // 2. Tool call inside active turn surgically locks `liepin:default` -> `ai_running` (`auto_turn`), emits SSE,
    //    and keeps lock well past turnLockFallbackMs (80ms) until `turn/end`
    const quotaAllowed = (await preExec(
      { callId: 'call-in-turn-1', name: 'recruit_liepin_quota', arguments: {}, signal },
      async (): Promise<DshPreToolDecision> => ({ kind: 'allow' })
    )) as DshPreToolDecision
    expect(quotaAllowed.kind).toBe('allow')
    const lockedOnTool = await getLiepinStatus()
    expect(lockedOnTool.state).toBe('ai_running')
    expect(lockedOnTool.lockMode).toBe('auto_turn')
    expect(lockedOnTool.officialViewLocked).toBe(true)
    expect(String(lockedOnTool.activeActionLabel)).toContain('猎聘')
    expect(sseRes.getChunks().join('')).toContain('"state":"ai_running"')

    onResult({ callId: 'call-in-turn-1', name: 'recruit_liepin_quota', arguments: {}, signal })
    await new Promise((r) => setTimeout(r, 130))
    expect((await getLiepinStatus()).state).toBe('ai_running')

    // 3. Hard gate on `greet --execute` inside active turn:
    // 3a. Blocked when candidate has NOT read full online resume (--candidate-ref)
    const blockedRef = (await preExec(
      {
        callId: 'call-greet-block-1',
        name: 'bash',
        arguments: {
          command: 'node recruit-liepin.mjs greet --candidate-ref lp_unread_1 --execute'
        },
        signal
      },
      async (): Promise<DshPreToolDecision> => ({ kind: 'allow' })
    )) as DshPreToolDecision
    expect(blockedRef.kind).toBe('deny')
    if (blockedRef.kind === 'deny') {
      expect(blockedRef.info?.code).toBe('LIEPIN_FULL_RESUME_REQUIRED_BEFORE_GREET')
      expect(blockedRef.reason).toContain('lp_unread_1')
      expect(blockedRef.reason).toContain('recruit_liepin_resume')
    }
    // Denying a tool inside an active `turn/start` MUST NOT release the session-level lock!
    expect((await getLiepinStatus()).state).toBe('ai_running')

    // 3b. Blocked when using `--input greet.json --execute` for unread candidate
    const unreadGreetJson = path.join(tmpDir, 'greet-unread.json')
    await fs.writeFile(
      unreadGreetJson,
      JSON.stringify({ candidateRef: 'lp_unread_file_2', jobId: '87201815' }),
      'utf8'
    )
    const blockedInputFile = (await preExec(
      {
        callId: 'call-greet-block-2',
        name: 'bash',
        arguments: {
          command: `node recruit-liepin.mjs greet --input "${unreadGreetJson}" --execute`
        },
        signal
      },
      async (): Promise<DshPreToolDecision> => ({ kind: 'allow' })
    )) as DshPreToolDecision
    expect(blockedInputFile.kind).toBe('deny')
    if (blockedInputFile.kind === 'deny') {
      expect(blockedInputFile.info?.code).toBe('LIEPIN_FULL_RESUME_REQUIRED_BEFORE_GREET')
      expect(blockedInputFile.reason).toContain('lp_unread_file_2')
    }

    // 3c. Preview without `--execute` IS allowed!
    const previewAllowed = (await preExec(
      {
        callId: 'call-greet-preview',
        name: 'bash',
        arguments: {
          command: 'node recruit-liepin.mjs greet --candidate-ref lp_unread_1'
        },
        signal
      },
      async (): Promise<DshPreToolDecision> => ({ kind: 'allow' })
    )) as DshPreToolDecision
    expect(previewAllowed.kind).toBe('allow')
    onResult({ callId: 'call-greet-preview', name: 'bash', arguments: {}, signal })

    // 3d. After calling `recruit_liepin_resume` (execute: true) -> auto-archived -> `greet --execute` IS ALLOWED!
    const resumeTool = registeredTools.get('recruit_liepin_resume')!
    await resumeTool.execute(
      { input: { requestId: 'req-ok-1', jobId: '87201815', candidateRef: 'lp_read_ok_1' }, execute: true },
      { callId: 'c-res-ok', name: 'recruit_liepin_resume', arguments: {}, signal }
    )

    const allowedAfterResume = (await preExec(
      {
        callId: 'call-greet-ok',
        name: 'bash',
        arguments: {
          command: 'node recruit-liepin.mjs greet --candidate-ref lp_read_ok_1 --execute'
        },
        signal
      },
      async (): Promise<DshPreToolDecision> => ({ kind: 'allow' })
    )) as DshPreToolDecision
    expect(allowedAfterResume.kind).toBe('allow')
    onResult({ callId: 'call-greet-ok', name: 'bash', arguments: {}, signal })

    // 4. `turn/end` immediately releases `auto_turn` back to `human_gui`
    onSessionEvent({ id: 'turn-sess-1' }, { type: 'turn/end', outcome: 'completed' })
    await new Promise((r) => setTimeout(r, 30))
    const afterEnd = await getLiepinStatus()
    expect(afterEnd.state).toBe('human_gui')
    expect(afterEnd.lockMode).toBe('idle')
    expect(afterEnd.officialViewLocked).toBe(false)

    // 5. `manual_human_takeover` is NEVER overridden by `turn/start`
    await webRoutes[0]!.handler(
      mockReq('/api/recruiting/channels/liepin/mode', 'POST', { mode: 'human_gui' }),
      mockRes().res,
      { principal: { kind: 'owner' } }
    )
    expect((await getLiepinStatus()).lockMode).toBe('manual_human_takeover')
    onSessionEvent({ id: 'turn-sess-2' }, { type: 'turn/start' })
    await new Promise((r) => setTimeout(r, 30))
    expect((await getLiepinStatus()).state).toBe('human_gui')
    expect((await getLiepinStatus()).lockMode).toBe('manual_human_takeover')
    onSessionEvent({ id: 'turn-sess-2' }, { type: 'turn/end' })

    // Release takeover, enter `manual_ai` -> `turn/end` MUST NOT release `manual_ai`
    await webRoutes[0]!.handler(
      mockReq('/api/recruiting/channels/liepin/mode', 'POST', { mode: 'release_human_takeover' }),
      mockRes().res,
      { principal: { kind: 'owner' } }
    )
    await webRoutes[0]!.handler(
      mockReq('/api/recruiting/channels/liepin/mode', 'POST', { mode: 'ai_running' }),
      mockRes().res,
      { principal: { kind: 'owner' } }
    )
    expect((await getLiepinStatus()).lockMode).toBe('manual_ai')
    onSessionEvent({ id: 'turn-sess-3' }, { type: 'turn/start' })
    onSessionEvent({ id: 'turn-sess-3' }, { type: 'turn/end' })
    await new Promise((r) => setTimeout(r, 30))
    expect((await getLiepinStatus()).state).toBe('ai_running')
    expect((await getLiepinStatus()).lockMode).toBe('manual_ai')

    // 6. `agent/disposed` cleans up active session turn and releases `auto_turn`
    await webRoutes[0]!.handler(
      mockReq('/api/recruiting/channels/liepin/mode', 'POST', { mode: 'human_gui' }),
      mockRes().res,
      { principal: { kind: 'owner' } }
    )
    await webRoutes[0]!.handler(
      mockReq('/api/recruiting/channels/liepin/mode', 'POST', { mode: 'release_human_takeover' }),
      mockRes().res,
      { principal: { kind: 'owner' } }
    )
    onSessionEvent({ id: 'turn-sess-4' }, { type: 'turn/start' })
    await preExec(
      {
        callId: 'call-dispose-lp-4',
        name: 'recruit_liepin_quota',
        arguments: {},
        signal,
        sessionId: 'turn-sess-4'
      },
      async (): Promise<DshPreToolDecision> => ({ kind: 'allow' })
    )
    await new Promise((r) => setTimeout(r, 30))
    expect((await getLiepinStatus()).state).toBe('ai_running')
    onAgentDisposed({ id: 'turn-sess-4' })
    await new Promise((r) => setTimeout(r, 30))
    expect((await getLiepinStatus()).state).toBe('human_gui')

    expect(RECRUITING_SYSTEM_PROMPT).toContain('LIEPIN_FULL_RESUME_REQUIRED_BEFORE_GREET')

    for (const d of disposers) d()
  })

  it('0ms-locks all enabled platforms on turn/start without network calls, blocks manual takeover with 409 CHANNEL_SESSION_TURN_ACTIVE during active turn, and unconditionally releases on turn/end even with dangling activeChannelCalls', async () => {
    const sessionsDir = path.join(tmpDir, 'sessions')
    const liepinSession = path.join(sessionsDir, 'liepin.json')
    const bossSession = path.join(sessionsDir, 'boss.json')
    const zlSession = path.join(sessionsDir, 'zhilian.json')
    const job51Session = path.join(sessionsDir, '51job.json')
    await fs.mkdir(sessionsDir, { recursive: true })
    await fs.writeFile(
      liepinSession,
      JSON.stringify({ schemaVersion: 1, cookieJar: [{ name: 'UniqueKey', value: 'u1', domain: '.liepin.com' }] }),
      'utf8'
    )
    await fs.writeFile(
      bossSession,
      JSON.stringify({ source: 'dsh-browser-oneway-sync', cookie: 'wt2=boss_live', userAgent: 'UA', hasBst: true }),
      'utf8'
    )
    await fs.writeFile(
      zlSession,
      JSON.stringify({
        source: 'dsh-browser-oneway-sync',
        userAgent: 'UA',
        cookies: { at: 'at_live', rt: 'rt_live', 'x-zp-device-id': 'd1', 'x-zp-device-sn': 'd1', cookieHeader: 'at=at_live; rt=rt_live' }
      }),
      'utf8'
    )
    await fs.writeFile(
      job51Session,
      JSON.stringify({
        schemaVersion: 1,
        platform: '51job',
        source: 'dsh-browser-oneway-sync',
        userAgent: 'UA',
        cookies: [{ name: 'FormalT', value: 'ft_live', domain: '.51job.com', path: '/', hostOnly: false, secure: true, httpOnly: false }]
      }),
      'utf8'
    )

    let whoamiCalls = 0
    const cliExecutor: CommandExecutor = async ({ args }) => {
      const cmd = args[1]
      if (cmd === 'whoami') {
        whoamiCalls += 1
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accountName: '测试', accountId: 'u1' } }), stderr: '' }
      }
      if (cmd === 'doctor') {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { workspace: { configured: true }, account: { bound: true }, session: { present: true }, ready: true, issues: [] } }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { chatCredits: 10 } }), stderr: '' }
    }

    const webRoutes: Array<{ handler: (req: IncomingMessage, res: ServerResponse, peer?: DshPeerScopeLike) => Promise<void> | void }> = []
    const eventListeners = new Map<string, (...args: unknown[]) => unknown>()
    const disposers: Array<() => void> = []

    const ctx: DshCordisContext = {
      tools: { register: () => () => undefined, guard: () => () => undefined },
      webServer: {
        register: (route) => {
          webRoutes.push(route)
          return () => undefined
        }
      },
      effect: (cb) => {
        const cleanup = cb()
        if (cleanup) disposers.push(cleanup)
        return () => cleanup?.()
      },
      inject: (deps, cb) => {
        if (deps.includes('webServer')) void cb(ctx)
      },
      on: (event, listener) => {
        eventListeners.set(event, listener)
        return () => eventListeners.delete(event)
      }
    }

    await applyHostPlugin(ctx, {
      hrWorkspace: tmpDir,
      liepinSessionPath: liepinSession,
      platformSessionPaths: { boss: bossSession, zhilian: zlSession, '51job': job51Session },
      cliExecutor,
      dshToolsModule: createFallbackDshToolsModule(),
      turnLockFallbackMs: 500
    })

    const mockReq = (reqPath: string, method = 'GET', body?: unknown): IncomingMessage => {
      const chunks = body !== undefined ? [Buffer.from(JSON.stringify(body), 'utf8')] : []
      return {
        method,
        url: reqPath,
        headers: {},
        [Symbol.asyncIterator]: async function* () {
          for (const c of chunks) yield c
        }
      } as unknown as IncomingMessage
    }
    const mockRes = () => {
      let status = 200
      let raw = ''
      const res = {
        writeHead: (code: number) => {
          status = code
          return res
        },
        end: (chunk?: string | Buffer) => {
          if (chunk) raw += chunk.toString()
        }
      } as unknown as ServerResponse
      return {
        res,
        getStatus: () => status,
        getBody: () => JSON.parse(raw || '{}') as Record<string, unknown>
      }
    }

    const getStatuses = async () => {
      const r = mockRes()
      await webRoutes[0]!.handler(mockReq('/api/recruiting/channels'), r.res, { principal: { kind: 'owner' } })
      const data = r.getBody().data as {
        statuses: Array<{
          platform: string
          state: string
          lockMode?: string
          officialViewLocked: boolean
          sessionTurnActive: boolean
          aiStartedAt: string | null
        }>
      }
      return Object.fromEntries(data.statuses.map((s) => [s.platform, s]))
    }

    const onSessionEvent = eventListeners.get('session/event')!
    const onSessionDisposed = eventListeners.get('session/disposed')!
    const preExec = eventListeners.get('tools/pre-execute')!
    const signal = new AbortController().signal

    // 1. Fire `turn/start` -> surgical multi-account locking: 0ms and ZERO blind lock on untouched platforms!
    onSessionEvent({ id: 'sess-zero-ms' }, { type: 'turn/start' })
    expect(whoamiCalls).toBe(0)
    const afterStart = await getStatuses()
    for (const p of ['liepin', 'boss', 'zhilian', '51job'] as const) {
      expect(afterStart[p]!.state).toBe('human_gui')
      expect(afterStart[p]!.officialViewLocked).toBe(false)
    }

    // 2. Invoke a Zhilian tool (and keep it dangling without `tools/result`):
    //    ONLY `zhilian` locks -> `ai_running` (`auto_turn`), while `liepin`/`boss`/`51job` stay 100% unlocked!
    const preDecision = (await preExec(
      {
        callId: 'call-dangling-zl-1',
        name: 'recruit_channel_quota',
        arguments: { platform: 'zhilian' },
        signal,
        sessionId: 'sess-zero-ms'
      },
      async (): Promise<DshPreToolDecision> => ({ kind: 'allow' })
    )) as DshPreToolDecision
    expect(preDecision.kind).toBe('allow')

    const duringTurn = await getStatuses()
    expect(duringTurn.zhilian!.state).toBe('ai_running')
    expect(duringTurn.zhilian!.lockMode).toBe('auto_turn')
    expect(duringTurn.zhilian!.officialViewLocked).toBe(true)
    expect(duringTurn.zhilian!.sessionTurnActive).toBe(true)
    expect(duringTurn.zhilian!.aiStartedAt).not.toBeNull()
    for (const untouched of ['liepin', 'boss', '51job'] as const) {
      expect(duringTurn[untouched]!.state).toBe('human_gui')
      expect(duringTurn[untouched]!.officialViewLocked).toBe(false)
    }

    // 3. While Zhilian slot is locked by active turn, manual takeover (`mode: 'human_gui'`) MUST be rejected with 409 CHANNEL_SESSION_TURN_ACTIVE!
    const blockedTakeover = mockRes()
    await webRoutes[0]!.handler(
      mockReq('/api/recruiting/channels/zhilian/mode', 'POST', { mode: 'human_gui' }),
      blockedTakeover.res,
      { principal: { kind: 'owner' } }
    )
    expect(blockedTakeover.getStatus()).toBe(409)
    expect((blockedTakeover.getBody().error as { code: string }).code).toBe(
      'CHANNEL_SESSION_TURN_ACTIVE'
    )
    expect((await getStatuses()).zhilian!.state).toBe('ai_running')
    expect((await getStatuses()).zhilian!.sessionTurnActive).toBe(true)

    // 4. Fire `turn/end` -> MUST unconditionally clear dangling activeChannelCalls & 0ms-release Zhilian auto_turn lock!
    onSessionEvent({ id: 'sess-zero-ms' }, { type: 'turn/end', outcome: 'completed' })
    const afterEnd = await getStatuses()
    for (const p of ['liepin', 'boss', 'zhilian', '51job'] as const) {
      expect(afterEnd[p]!.state).toBe('human_gui')
      expect(afterEnd[p]!.lockMode).toBe('idle')
      expect(afterEnd[p]!.officialViewLocked).toBe(false)
      expect(afterEnd[p]!.sessionTurnActive).toBe(false)
      expect(afterEnd[p]!.aiStartedAt).toBeNull()
    }

    // 5. After turn ends, HR manual AI takeover -> manual human takeover works normally (200 OK)
    const manualAiRes = mockRes()
    await webRoutes[0]!.handler(
      mockReq('/api/recruiting/channels/zhilian/mode', 'POST', { mode: 'ai_running' }),
      manualAiRes.res,
      { principal: { kind: 'owner' } }
    )
    expect(manualAiRes.getStatus()).toBe(200)
    const manualHumanRes = mockRes()
    await webRoutes[0]!.handler(
      mockReq('/api/recruiting/channels/zhilian/mode', 'POST', { mode: 'human_gui' }),
      manualHumanRes.res,
      { principal: { kind: 'owner' } }
    )
    expect(manualHumanRes.getStatus()).toBe(200)
    expect((await getStatuses()).zhilian!.state).toBe('human_gui')

    // 6. `session/disposed` also unconditionally unlocks active turn's locked slot
    onSessionEvent({ id: 'sess-dispose-1' }, { type: 'turn/start' })
    await preExec(
      {
        callId: 'call-dispose-boss-1',
        name: 'recruit_channel_quota',
        arguments: { platform: 'boss' },
        signal,
        sessionId: 'sess-dispose-1'
      },
      async (): Promise<DshPreToolDecision> => ({ kind: 'allow' })
    )
    expect((await getStatuses()).boss!.sessionTurnActive).toBe(true)
    onSessionDisposed({ id: 'sess-dispose-1' })
    expect((await getStatuses()).boss!.state).toBe('human_gui')
    expect((await getStatuses()).boss!.sessionTurnActive).toBe(false)

    for (const d of disposers) d()
  })

  it('declares pacing-aligned outer defineTool.timeoutMs budgets and propagates exec.signal into NodeCliRunner', async () => {
    const observedSignals: Array<AbortSignal | undefined> = []
    let releaseExec!: () => void
    const execStarted = new Promise<void>((resolve) => {
      releaseExec = resolve
    })

    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      cliExecutor: async ({ args, signal }) => {
        if (!args.includes('mark-read')) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                configured: true,
                ready: true,
                accountBound: true,
                accountName: 'SignalTester',
                accountId: 'lp-sig-1',
                issues: []
              }
            }),
            stderr: ''
          }
        }
        observedSignals.push(signal)
        releaseExec()
        if (signal?.aborted) {
          throw Object.assign(new Error('CLI_ABORTED'), { code: 'CLI_ABORTED' })
        }
        return await new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(Object.assign(new Error('CLI_ABORTED'), { code: 'CLI_ABORTED' })),
            { once: true }
          )
        })
      }
    })

    try {
      const tools = createRecruitingDshTools(host, createFallbackDshToolsModule())
      const byName = new Map(tools.map((t) => [t.name, t]))

      for (const name of [
        'recruit_channel_history',
        'recruit_channel_download',
        'recruit_channel_request_attachment',
        'recruit_channel_send',
        'recruit_channel_attachments',
        'recruit_liepin_attachments'
      ]) {
        expect(byName.get(name)?.timeoutMs, `${name} timeoutMs`).toBeGreaterThanOrEqual(780_000)
      }

      for (const name of [
        'recruit_channel_mark_read',
        'recruit_channel_greet',
        'recruit_channel_inbox',
        'recruit_channel_conversations',
        'recruit_channel_recommend',
        'recruit_channel_search',
        'recruit_channel_resume',
        'recruit_channel_quota',
        'recruit_channel_jobs',
        'recruit_liepin_jobs',
        'recruit_liepin_quota',
        'recruit_liepin_recommend',
        'recruit_liepin_search',
        'recruit_liepin_resume'
      ]) {
        expect(byName.get(name)?.timeoutMs, `${name} timeoutMs`).toBeGreaterThanOrEqual(750_000)
      }

      // #215 invariant: whoami defineTool timeoutMs MUST remain at 90_000ms (never bloated to 300_000ms)
      for (const name of ['recruit_channel_whoami', 'recruit_liepin_whoami']) {
        expect(byName.get(name)?.timeoutMs, `${name} timeoutMs`).toBe(90_000)
      }

      // Put liepin slot into human_gui directly (zero network calls) so pre-execute guard allows mark_read
      const lpSession = path.join(tmpDir, 'liepin-sig.json')
      await fs.writeFile(
        lpSession,
        JSON.stringify({ cookieHeader: 'UniqueKey=uk-sig-1; XSRF-TOKEN=xsrf-sig-1' }),
        'utf8'
      )
      host.coordinator.updatePlatformSessionPath('liepin', lpSession)
      await host.coordinator.hydrateFromExistingSession('liepin')

      const ac = new AbortController()
      const markReadTool = byName.get('recruit_channel_mark_read')!
      const callPromise = markReadTool.execute(
        { platform: 'liepin', execute: true, candidateRef: 'lp_sig_1' },
        {
          callId: 'call-sig-prop-1',
          name: 'recruit_channel_mark_read',
          arguments: { platform: 'liepin', execute: true },
          signal: ac.signal
        }
      )

      await execStarted
      expect(observedSignals.length).toBeGreaterThan(0)
      expect(observedSignals[observedSignals.length - 1]?.aborted).toBe(false)

      ac.abort(new Error('OUTER_TOOL_TIMEOUT'))
      const out = (await callPromise) as { ok: boolean; errorCode: string | null }
      expect(out.ok).toBe(false)
      expect(out.errorCode).toBe('CLI_ABORTED')
      expect(observedSignals[observedSignals.length - 1]?.aborted).toBe(true)
    } finally {
      host.dispose()
    }
  })
})
