import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CALIBRATION_LIST_OUTPUT_SCHEMA,
  JOB_PROMPT_GET_OUTPUT_SCHEMA,
  SAVE_REVIEW_OUTPUT_SCHEMA,
  buildRecruitingDshToolSpecs,
  type DshValueSchemaSpec
} from '../src/host/dsh-plugin.js'
import {
  ConfigStore,
  JobPromptStore,
  createRecruitingHostPlugin,
  type BlockerSseEvent,
  type SecretStore
} from '../src/host/index.js'
import type { CommandExecutor } from '../src/host/services/node-cli-runner.js'

const VALID_BOSS_SNAPSHOT = {
  url: 'https://www.zhipin.com/web/boss/recommend',
  userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'wt2', value: 'wt2-mock-230', domain: '.zhipin.com', path: '/', httpOnly: true, secure: true },
    { name: 'zp_at', value: 'zp-at-230', domain: '.zhipin.com', path: '/', httpOnly: false, secure: true }
  ]
}

const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function assertStrictSchema(value: unknown, schema: DshValueSchemaSpec, trail = '$'): void {
  if (schema.type === 'json') return
  if (schema.oneOf) {
    const ok = schema.oneOf.some((branch) => {
      try {
        assertStrictSchema(value, branch, trail)
        return true
      } catch {
        return false
      }
    })
    if (!ok) {
      throw new Error(`Value at ${trail} failed oneOf: ${JSON.stringify(value)}`)
    }
    return
  }
  if (schema.type === 'null') {
    if (value !== null) throw new Error(`Expected null at ${trail}`)
    return
  }
  if (schema.type === 'boolean') {
    if (typeof value !== 'boolean') throw new Error(`Expected boolean at ${trail}`)
    return
  }
  if (schema.type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      throw new Error(`Expected integer at ${trail}`)
    }
    return
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') throw new Error(`Expected string at ${trail}`)
    if (schema.enum && !schema.enum.includes(value)) {
      throw new Error(`Value ${value} at ${trail} not in enum ${schema.enum.join(',')}`)
    }
    return
  }
  if (schema.type === 'array') {
    if (!Array.isArray(value)) throw new Error(`Expected array at ${trail}`)
    if (schema.items) {
      value.forEach((item, i) => assertStrictSchema(item, schema.items!, `${trail}[${i}]`))
    }
    return
  }
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`Expected object at ${trail}`)
    }
    const obj = value as Record<string, unknown>
    const props = schema.properties ?? {}
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(obj)) {
        if (!(k in props)) {
          throw new Error(`Unexpected additionalProperty "${k}" at ${trail}`)
        }
      }
    }
    for (const [k, propSchema] of Object.entries(props)) {
      if (propSchema.required && !(k in obj)) {
        throw new Error(`Missing required property "${k}" at ${trail}`)
      }
      if (k in obj) {
        assertStrictSchema(obj[k], propSchema, `${trail}.${k}`)
      }
    }
  }
}

async function seedZhiyuAuth(secretStore: SecretStore, token = 'sk_item230_token'): Promise<void> {
  await secretStore.setZhiyuCredential({
    origin: 'https://zhiyu.example.com',
    token,
    userId: 'u-hr-230',
    userName: '测试HR',
    agentId: 'agent-230',
    role: 'member',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString()
  })
}

async function createSamplePdf(dir: string, filename: string, bodyText: string): Promise<{
  filePath: string
  sha256: string
}> {
  const filePath = path.join(dir, filename)
  const buf = Buffer.from(`%PDF-1.7\n1 0 obj\n(${bodyText})\nendobj\n%%EOF\n`, 'utf8')
  await fs.writeFile(filePath, buf)
  return {
    filePath,
    sha256: createHash('sha256').update(buf).digest('hex')
  }
}

interface CapturedUploadCall {
  requestId: string | null
  appendTo: string | null
  sourceRunId: string
  sourceBatchId: string
  title: string
  reviewerIds: string[]
  contextTitle: string
  contextKey: string
  candidateUids: string[]
  candidateReasons: string[]
}

function createMockZhiyuFetch(options: {
  delayMs?: number
  failStatus?: number
  failBody?: Record<string, unknown>
  returnMissingBatchId?: boolean
  onUploadBatch?: (call: CapturedUploadCall, index: number) => void
} = {}) {
  const uploads: CapturedUploadCall[] = []
  let batchSeq = 0
  let matSeq = 0

  const fetchImpl: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (options.delayMs && url.includes('/api/skill/call')) {
      await new Promise((r) => setTimeout(r, options.delayMs))
    }
    if (url.includes('/api/v1/auth/me') || url.includes('/api/v1/skill/me')) {
      return jsonResponse({
        ok: true,
        user: { id: 'u-hr-230', name: '测试HR', role: 'member' },
        agentId: 'agent-230'
      })
    }
    if (url.endsWith('/api/skill/call')) {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        tool?: string
        arguments?: Record<string, unknown>
        args?: Record<string, unknown>
        input?: Record<string, unknown>
      }
      const toolName = parsed.tool ?? ''
      const args = (parsed.arguments ?? parsed.args ?? parsed.input ?? {}) as Record<string, unknown>
      if (toolName === 'screening_upload_material') {
        matSeq += 1
        return jsonResponse({ structuredContent: { materialId: `mat-230-${matSeq}` } })
      }
      if (toolName === 'screening_upload_batch') {
        if (options.failStatus) {
          return jsonResponse(
            options.failBody ?? { ok: false, error: { code: 'UPSTREAM_ERROR', message: '知遇服务暂时不可用' } },
            options.failStatus
          )
        }
        const batch = (args.batch ?? {}) as Record<string, unknown>
        const ctx = (batch.context ?? {}) as Record<string, unknown>
        const cands = Array.isArray(batch.candidates)
          ? (batch.candidates as Array<Record<string, unknown>>)
          : []
        const call: CapturedUploadCall = {
          requestId: typeof args.requestId === 'string' ? args.requestId : null,
          appendTo: typeof args.appendTo === 'string' ? args.appendTo : null,
          sourceRunId: String(batch.sourceRunId ?? ''),
          sourceBatchId: String(batch.sourceBatchId ?? ''),
          title: String(batch.title ?? ''),
          reviewerIds: Array.isArray(batch.reviewerIds) ? batch.reviewerIds.map(String) : [],
          contextTitle: String(ctx.title ?? ''),
          contextKey: String(ctx.key ?? ''),
          candidateUids: cands.map((c) => String(c.uid ?? '')),
          candidateReasons: cands.map((c) => String(c.reason ?? ''))
        }
        uploads.push(call)
        options.onUploadBatch?.(call, uploads.length)
        if (options.returnMissingBatchId) {
          return jsonResponse({ structuredContent: {} })
        }
        batchSeq += 1
        const batchId = call.appendTo || `zy-auto-batch-${batchSeq}`
        return jsonResponse({
          structuredContent: {
            batchId,
            sourceBatchId: call.sourceBatchId,
            sourceRunId: call.sourceRunId
          }
        })
      }
    }
    return jsonResponse({ ok: false, error: { message: `Unhandled URL ${url}` } }, 404)
  }

  return { fetchImpl, uploads }
}

function createFakeDownloadCliExecutor(getDownloadPath: (args: string[]) => {
  localPath: string
  uid: string
  name: string
  jobId?: string
  jobTitle?: string
}): CommandExecutor {
  return async ({ args }) => {
    const subcmd = args[0] ?? ''
    if (subcmd === 'greet') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { greeted: true, status: 'sent' } }),
        stderr: ''
      }
    }
    if (subcmd === 'download' || subcmd === 'attachments' || args.includes('download')) {
      const info = getDownloadPath(args)
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: {
            uid: info.uid,
            name: info.name,
            savedPath: info.localPath,
            filePath: info.localPath,
            filename: path.basename(info.localPath),
            ...(info.jobId ? { jobId: info.jobId } : {}),
            ...(info.jobTitle ? { jobTitle: info.jobTitle } : {})
          }
        }),
        stderr: ''
      }
    }
    if (subcmd === 'resume') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: {
            resume: {
              geekBaseInfo: { userId: 'cand-t0', name: '张光研' },
              workExperiences: [{ company: '国仪关联', title: '光学研发工程师', duty: '负责激光光学系统集成' }]
            }
          }
        }),
        stderr: ''
      }
    }
    return {
      exitCode: 0,
      stdout: JSON.stringify({ ok: true, data: { ok: true } }),
      stderr: ''
    }
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('Item #230: Finalized-JD Automatic Push to Zhiyu Screening', () => {
  it('UT-01: validates autoPushConfig (calibrated + >=1 reviewer), server-stamps enabledAt, preserves version & config across edits/rollbacks', async () => {
    const dir = await createTempDir('dsh-230-ut01-')
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const store = new JobPromptStore({ configStore })

    // Cannot enable auto-push when still calibrating
    await expect(
      store.upsert({
        platform: 'all',
        jobTitle: '光学工程师',
        prompt: '精通光学系统装调与 Zemax 仿真。',
        calibrationStatus: 'calibrating',
        autoPushConfig: {
          enabled: true,
          reviewerIds: ['rev-1'],
          reviewerProfiles: [{ userId: 'rev-1', name: '王磊', department: '光学部', title: '总监', employeeNo: 'CQ001' }]
        }
      })
    ).rejects.toThrow(/AUTO_PUSH_REQUIRES_CALIBRATED_JOB/)

    // Cannot enable auto-push with 0 reviewers
    await expect(
      store.upsert({
        platform: 'all',
        jobTitle: '光学工程师',
        prompt: '精通光学系统装调与 Zemax 仿真。',
        calibrationStatus: 'calibrated',
        autoPushConfig: {
          enabled: true,
          reviewerIds: []
        }
      })
    ).rejects.toThrow(/至少需要绑定 1 位/)

    // Valid finalized JD with 2 reviewers
    const v1 = await store.upsert({
      platform: 'all',
      jobTitle: '光学工程师',
      prompt: '精通光学系统装调与 Zemax 仿真。',
      calibrationStatus: 'calibrated',
      handedOverAt: '2026-12-11T10:00:00.000Z',
      autoPushConfig: {
        enabled: true,
        recommendedJobTitle: '精密光学专家',
        reviewerIds: ['rev-1', 'rev-2'],
        reviewerProfiles: [
          { userId: 'rev-1', name: '王磊', department: '光学部', title: '总监', employeeNo: 'CQ001' },
          { userId: 'rev-2', name: '李敏', department: '光学部', title: '架构师', employeeNo: 'CQ002' }
        ]
      }
    })
    expect(v1.version).toBe(1)
    expect(v1.calibrationStatus).toBe('calibrated')
    expect(v1.autoPushConfig?.enabled).toBe(true)
    expect(v1.autoPushConfig?.enabledAt).toBeTruthy()
    const firstEnabledAt = v1.autoPushConfig!.enabledAt!

    // Editing autoPushConfig alone MUST NOT bump JD version or lose enabledAt watermark
    const sameVersion = await store.upsert({
      jobKey: v1.jobKey,
      platform: 'all',
      jobTitle: '光学工程师',
      prompt: v1.prompt,
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        recommendedJobTitle: '精密光学专家',
        reviewerIds: ['rev-1'],
        reviewerProfiles: [{ userId: 'rev-1', name: '王磊', department: '光学部', title: '总监', employeeNo: 'CQ001' }]
      }
    })
    expect(sameVersion.version).toBe(1)
    expect(sameVersion.autoPushConfig?.enabledAt).toBe(firstEnabledAt)

    // Updating JD text without passing autoPushConfig preserves existing autoPushConfig
    const v2 = await store.upsert({
      jobKey: v1.jobKey,
      platform: 'all',
      jobTitle: '光学工程师',
      prompt: '精通光学系统装调、Zemax 仿真与干涉仪标定。',
      calibrationStatus: 'calibrated'
    })
    expect(v2.version).toBe(2)
    expect(v2.autoPushConfig?.enabled).toBe(true)
    expect(v2.autoPushConfig?.reviewerIds).toEqual(['rev-1'])

    // Rollback preserves autoPushConfig
    const v3 = await store.rollback(v1.jobKey, 1)
    expect(v3.version).toBe(3)
    expect(v3.autoPushConfig?.enabled).toBe(true)

    // Available jobs list exposes autoPushEnabled
    const available = await store.listAvailableJobs()
    expect(available.find((j) => j.jobKey === v1.jobKey)?.autoPushEnabled).toBe(true)

    // Revoking back to manual preserves bound reviewers/target job while clearing enabledAt
    const revoked = await store.upsert({
      jobKey: v1.jobKey,
      platform: 'all',
      jobTitle: '光学工程师',
      prompt: v3.prompt,
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: false,
        recommendedJobTitle: '精密光学专家',
        reviewerIds: ['rev-1'],
        reviewerProfiles: [{ userId: 'rev-1', name: '王磊', department: '光学部', title: '总监', employeeNo: 'CQ001' }]
      }
    })
    expect(revoked.autoPushConfig?.enabled).toBe(false)
    expect(revoked.autoPushConfig?.enabledAt).toBeNull()
    expect(revoked.autoPushConfig?.reviewerIds).toEqual(['rev-1'])

    // Re-enabling then downgrading out of calibrated auto-disables
    await store.upsert({
      jobKey: v1.jobKey,
      platform: 'all',
      jobTitle: '光学工程师',
      prompt: v3.prompt,
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        reviewerIds: ['rev-1'],
        reviewerProfiles: [{ userId: 'rev-1', name: '王磊', department: '光学部', title: '总监', employeeNo: 'CQ001' }]
      }
    })
    const downgraded = await store.upsert({
      jobKey: v1.jobKey,
      platform: 'all',
      jobTitle: '光学工程师',
      prompt: v3.prompt,
      calibrationStatus: 'calibrating'
    })
    expect(downgraded.autoPushConfig?.enabled).toBe(false)
    expect(downgraded.autoPushConfig?.enabledAt).toBeNull()
    expect(downgraded.autoPushConfig?.reviewerIds).toEqual(['rev-1'])
  })

  it('UT-02 & UT-11: T0->T1 greeted candidate auto-pushes on verified attachment download, syncs workbench/calibration tools, and matches strict DSH output schemas', async () => {
    const dir = await createTempDir('dsh-230-ut02-')
    const pdf = await createSamplePdf(dir, 'zhangguangyan.pdf', '张光研 光学工程师 激光系统')
    const mockZhiyu = createMockZhiyuFetch()

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      zhiyuOrigin: 'https://zhiyu.example.com',
      fetchImpl: mockZhiyu.fetchImpl,
      cliExecutor: createFakeDownloadCliExecutor(() => ({
        localPath: pdf.filePath,
        uid: 'cand-t0',
        name: '张光研',
        jobId: 'job-opt-1',
        jobTitle: '光学工程师'
      }))
    })
    await seedZhiyuAuth(host.secretStore)
    await host.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)

    // Configure finalized JD with auto-push ON BEFORE attachment is archived
    await host.jobPromptStore.upsert({
      platform: 'all',
      jobTitle: '光学工程师',
      prompt: '精通光学系统装调。',
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        reviewerIds: ['rev-wang', 'rev-li'],
        reviewerProfiles: [
          { userId: 'rev-wang', name: '王磊', department: '光学部', title: '总监', employeeNo: 'CQ001' },
          { userId: 'rev-li', name: '李敏', department: '光学部', title: '架构师', employeeNo: 'CQ002' }
        ]
      }
    })

    // Mark candidate greeted at T0
    await host.talentPoolStore.recordCandidateGreeted({
      platform: 'boss',
      uidHints: ['cand-t0'],
      accountId: 'default',
      accountLabel: '主账号',
      greetedAt: new Date().toISOString(),
      jobId: 'job-opt-1',
      jobTitle: '光学工程师',
      name: '张光研'
    })

    // T1: Download verified PDF via recruit_channel_download
    const dlRes = (await host.toolRegistry.invokeTool('recruit_channel_download', {
      platform: 'boss',
      uid: 'cand-t0',
      name: '张光研',
      jobKey: 'job-opt-1',
      jobTitle: '光学工程师',
      execute: true
    })) as { ok: boolean; data: { workbenchArchived: { archived: boolean }; autoPushResult: Record<string, unknown> } }

    expect(dlRes.ok).toBe(true)
    expect(dlRes.data.workbenchArchived.archived).toBe(true)
    expect(dlRes.data.autoPushResult).toMatchObject({
      attempted: true,
      status: 'succeeded',
      uid: 'cand-t0',
      platform: 'boss',
      batchId: 'zy-auto-batch-1',
      doNotCallZhiyuPushAgain: true,
      reviewerIds: ['rev-wang', 'rev-li'],
      reviewerNames: ['王磊', '李敏']
    })
    expect(mockZhiyu.uploads).toHaveLength(1)
    expect(mockZhiyu.uploads[0]!.reviewerIds).toEqual(['rev-wang', 'rev-li'])

    // Verify 100% still visible in foreground Calibration Workbench with pushMode === 'auto'
    const batches = await host.captureBatchStore.listCaptureBatches()
    const candInBatch = batches.batches.flatMap((b) => b.candidates).find((c) => c.uid === 'cand-t0')
    expect(candInBatch).toBeDefined()
    expect(candInBatch?.pushState.status).toBe('succeeded')
    expect(candInBatch?.pushState.pushMode).toBe('auto')
    expect(candInBatch?.pushState.pushedAt).toBeTruthy()
    expect(candInBatch?.pushState.autoPushedAt).toBeTruthy()

    // Verify recruit_calibration_list & recruit_calibration_get expose pushMode/autoPushedAt & pass strict DSH schemas
    const dshSpecs = buildRecruitingDshToolSpecs(host)
    const calListSpec = dshSpecs.find((s) => s.name === 'recruit_calibration_list')!
    const calListOut = (await calListSpec.execute(
      { platform: 'boss' },
      { callId: 'c1', signal: new AbortController().signal }
    )) as { ok: boolean; items: Array<Record<string, unknown>> }
    assertStrictSchema(calListOut, CALIBRATION_LIST_OUTPUT_SCHEMA)
    expect(calListOut.items[0]).toMatchObject({
      uid: 'cand-t0',
      pushStatus: 'succeeded',
      pushMode: 'auto',
      autoPushError: null
    })
    expect(calListOut.items[0]?.autoPushedAt).toBeTruthy()

    const calGetOut = (await host.toolRegistry.invokeTool('recruit_calibration_get', {
      uid: 'cand-t0',
      platform: 'boss'
    })) as { ok: boolean; items: Array<{ candidate: Record<string, unknown> }> }
    expect(calGetOut.ok).toBe(true)
    expect(calGetOut.items[0]?.candidate).toMatchObject({
      uid: 'cand-t0',
      pushStatus: 'succeeded',
      pushMode: 'auto',
      autoPushError: null
    })

    // Verify recruit_job_prompt_get exposes calibrationStatus, version, autoPushSummary and conforms to JOB_PROMPT_GET_OUTPUT_SCHEMA
    const jpSpec = dshSpecs.find((s) => s.name === 'recruit_job_prompt_get')!
    const jpOut = (await jpSpec.execute(
      { jobTitle: '光学工程师' },
      { callId: 'c2', signal: new AbortController().signal }
    )) as { matched: Record<string, unknown> }
    assertStrictSchema(jpOut, JOB_PROMPT_GET_OUTPUT_SCHEMA)
    expect(jpOut.matched).toMatchObject({
      calibrationStatus: 'calibrated',
      version: 1,
      autoPushSummary: {
        enabled: true,
        recommendedJobTitle: null,
        reviewerNames: ['王磊', '李敏']
      }
    })

    host.dispose()
  })

  it('UT-03 & UT-04: blocks online-only candidates (Strategy 2) and NEVER overrides HR unsuitable veto', async () => {
    const dir = await createTempDir('dsh-230-ut03-04-')
    const pdfVeto = await createSamplePdf(dir, 'veto.pdf', '被淘汰候选人简历')
    const mockZhiyu = createMockZhiyuFetch()
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      zhiyuOrigin: 'https://zhiyu.example.com',
      fetchImpl: mockZhiyu.fetchImpl,
      cliExecutor: createFakeDownloadCliExecutor(() => ({
        localPath: pdfVeto.filePath,
        uid: 'cand-veto',
        name: '淘汰甲',
        jobTitle: '光学工程师'
      }))
    })
    await seedZhiyuAuth(host.secretStore)
    await host.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)

    await host.jobPromptStore.upsert({
      platform: 'all',
      jobTitle: '光学工程师',
      prompt: '光学系统研发。',
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        reviewerIds: ['rev-1'],
        reviewerProfiles: [{ userId: 'rev-1', name: '王磊', department: '光学部', title: '总监', employeeNo: 'CQ001' }]
      }
    })

    // UT-03: online-only candidate (greeted, no attachment) -> MISSING_VERIFIED_ATTACHMENT
    await host.talentPoolStore.recordCandidateGreeted({
      platform: 'boss',
      uidHints: ['cand-online-only'],
      greetedAt: new Date().toISOString(),
      jobTitle: '光学工程师',
      name: '仅在线'
    })
    const onlineRes = await host.autoZhiyuPushService.maybeAutoPushCandidate({
      platform: 'boss',
      uid: 'cand-online-only',
      jobTitle: '光学工程师',
      trigger: 'candidate_greeted'
    })
    expect(onlineRes.status).toBe('skipped')
    expect(onlineRes.skippedReason).toBe('MISSING_VERIFIED_ATTACHMENT')

    // UT-04: HR vetoed candidate (`false_positive` -> humanJudgment === 'unsuitable') receives PDF -> MUST NOT push!
    await host.configStore.writeRound({
      schemaVersion: 1,
      platform: 'boss',
      roundId: 'r-veto',
      jobContext: { key: 'job-opt', title: '光学工程师' },
      updatedAt: new Date().toISOString(),
      candidates: [
        {
          uid: 'cand-veto',
          name: '淘汰甲',
          platform: 'boss',
          decision: 'reject',
          aiDecision: 'recommend',
          humanVerdict: 'false_positive',
          calibrationNote: '缺仪器背景',
          score: 85,
          summary: '背景不符',
          evidence: [{ claim: '光学', sourceQuote: '光学' }],
          gaps: [],
          draftReason: '不合适',
          attachment: { kind: 'none', verified: false, localPath: null, sha256: null, filename: null },
          pushState: { status: 'not_pushed', requestId: null, batchId: null },
          roundId: 'r-veto',
          jobTitle: '光学工程师'
        }
      ]
    })
    const savedRound = await host.configStore.readRound('r-veto')
    await host.talentPoolStore.recordRoundEvaluations(savedRound)

    const dlVeto = (await host.toolRegistry.invokeTool('recruit_channel_download', {
      platform: 'boss',
      uid: 'cand-veto',
      name: '淘汰甲',
      jobTitle: '光学工程师',
      execute: true
    })) as { data: { workbenchArchived: { archived: boolean }; autoPushResult: { status: string; skippedReason: string } } }

    expect(dlVeto.data.workbenchArchived.archived).toBe(true)
    expect(dlVeto.data.autoPushResult.status).toBe('skipped')
    expect(dlVeto.data.autoPushResult.skippedReason).toBe('HUMAN_VETOED_UNSUITABLE')
    expect(mockZhiyu.uploads).toHaveLength(0)

    host.dispose()
  })

  it('UT-05: cold unrated inbound IM attachments always enter workbench (even low-score/reject), skip blind push, and auto-push via Trigger 2 when AI saves recommend (and Trigger 3 on greet)', async () => {
    const dir = await createTempDir('dsh-230-ut05-')
    const pdfLow = await createSamplePdf(dir, 'cold-low.pdf', '纯行政背景 无光学研发经验')
    const pdfHigh = await createSamplePdf(dir, 'cold-high.pdf', '十年精密激光光学系统架构师')
    const pdfGreet = await createSamplePdf(dir, 'cold-greet.pdf', '光学干涉仪专家')
    const mockZhiyu = createMockZhiyuFetch()

    const pdfMap: Record<string, { localPath: string; uid: string; name: string }> = {
      'cand-cold-low': { localPath: pdfLow.filePath, uid: 'cand-cold-low', name: '冷投低分' },
      'cand-cold-high': { localPath: pdfHigh.filePath, uid: 'cand-cold-high', name: '冷投高分' },
      'cand-cold-greet': { localPath: pdfGreet.filePath, uid: 'cand-cold-greet', name: '冷投打招呼' }
    }
    let currentDownloadUid = 'cand-cold-low'

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      zhiyuOrigin: 'https://zhiyu.example.com',
      fetchImpl: mockZhiyu.fetchImpl,
      cliExecutor: createFakeDownloadCliExecutor(() => ({
        ...pdfMap[currentDownloadUid]!,
        jobTitle: '光学工程师'
      }))
    })
    await seedZhiyuAuth(host.secretStore)
    await host.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)

    await host.jobPromptStore.upsert({
      platform: 'all',
      jobTitle: '光学工程师',
      prompt: '激光光学系统研发。',
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        reviewerIds: ['rev-1'],
        reviewerProfiles: [{ userId: 'rev-1', name: '王磊', department: '光学部', title: '总监', employeeNo: 'CQ001' }]
      }
    })

    // 1. Download cold unrated inbound IM attachment -> enters workbench, skipped with UNRATED_INBOUND_NEEDS_AI_SCREEN
    currentDownloadUid = 'cand-cold-low'
    const dlLow = (await host.toolRegistry.invokeTool('recruit_channel_download', {
      platform: 'boss',
      uid: 'cand-cold-low',
      name: '冷投低分',
      jobTitle: '光学工程师',
      execute: true
    })) as { data: { autoPushResult: { status: string; skippedReason: string; nextAction: string } } }
    expect(dlLow.data.autoPushResult.status).toBe('skipped')
    expect(dlLow.data.autoPushResult.skippedReason).toBe('UNRATED_INBOUND_NEEDS_AI_SCREEN')
    expect(dlLow.data.autoPushResult.nextAction).toContain('recruit_calibration_get')
    expect(mockZhiyu.uploads).toHaveLength(0)

    // Download 2nd cold high-match attachment
    currentDownloadUid = 'cand-cold-high'
    const dlHigh = (await host.toolRegistry.invokeTool('recruit_channel_download', {
      platform: 'boss',
      uid: 'cand-cold-high',
      name: '冷投高分',
      jobTitle: '光学工程师',
      execute: true
    })) as { data: { autoPushResult: { skippedReason: string } } }
    expect(dlHigh.data.autoPushResult.skippedReason).toBe('UNRATED_INBOUND_NEEDS_AI_SCREEN')

    // 2. Bot scores BOTH low (`reject`) and high (`recommend`) via recruit_round_save_review (DSH schema validated!)
    // Seed originalResume text so grounding matches sourceQuote cleanly
    await host.talentPoolStore.archiveOriginalResumeFromPayload(
      { resume: { geekBaseInfo: { userId: 'cand-cold-high', name: '冷投高分' }, selfDesc: '十年精密激光光学系统架构师' } },
      { platform: 'boss', uidHint: 'cand-cold-high', jobTitle: '光学工程师', sourcingChannel: 'im' }
    )
    await host.talentPoolStore.archiveOriginalResumeFromPayload(
      { resume: { geekBaseInfo: { userId: 'cand-cold-low', name: '冷投低分' }, selfDesc: '纯行政背景无光学研发经验' } },
      { platform: 'boss', uidHint: 'cand-cold-low', jobTitle: '光学工程师', sourcingChannel: 'im' }
    )

    class TestToolArgsError extends Error {
      constructor(issues: string[]) {
        super(issues.join('; '))
      }
    }
    const dshSpecs = buildRecruitingDshToolSpecs(host, TestToolArgsError)
    const saveReviewSpec = dshSpecs.find((s) => s.name === 'recruit_round_save_review')!
    const saveOut = (await saveReviewSpec.execute(
      {
        platform: 'boss',
        roundId: 'round-cold-im-1',
        jobContext: { key: 'job-opt', title: '光学工程师' },
        candidates: [
          {
            uid: 'cand-cold-low',
            name: '冷投低分',
            decision: 'reject',
            score: 32,
            summary: '纯行政背景与光学研发不匹配',
            evidence: [{ claim: '行政背景', sourceQuote: '纯行政背景无光学研发经验' }],
            gaps: ['无光学研发经验'],
            draftReason: '专业方向不符',
            sourcingChannel: 'im',
            attachment: {
              kind: 'none',
              verified: false,
              localPath: null,
              sha256: null,
              filename: null
            },
            pushState: {
              status: 'not_pushed',
              requestId: null,
              batchId: null
            }
          },
          {
            uid: 'cand-cold-high',
            name: '冷投高分',
            decision: 'recommend',
            score: 92,
            summary: '十年精密激光光学系统架构师，高度匹配',
            evidence: [{ claim: '精密激光光学架构', sourceQuote: '十年精密激光光学系统架构师' }],
            gaps: [],
            draftReason: '核心激光光学架构高度匹配',
            sourcingChannel: 'im',
            attachment: {
              kind: 'none',
              verified: false,
              localPath: null,
              sha256: null,
              filename: null
            },
            pushState: {
              status: 'not_pushed',
              requestId: null,
              batchId: null
            }
          }
        ]
      },
      { callId: 'c-save', signal: new AbortController().signal }
    )) as { ok: boolean; autoPushResults?: Array<Record<string, unknown>> }

    assertStrictSchema(saveOut, SAVE_REVIEW_OUTPUT_SCHEMA)
    // ONLY cand-cold-high was auto-pushed!
    expect(mockZhiyu.uploads).toHaveLength(1)
    expect(mockZhiyu.uploads[0]!.candidateUids).toEqual(['cand-cold-high'])
    expect(saveOut.autoPushResults).toHaveLength(1)
    expect(saveOut.autoPushResults![0]).toMatchObject({
      uid: 'cand-cold-high',
      status: 'succeeded',
      doNotCallZhiyuPushAgain: true
    })

    // BOTH cand-cold-low (reject, 32分) AND cand-cold-high (auto-pushed) MUST remain 100% visible in foreground Calibration Workbench!
    const visibleUids = (await host.captureBatchStore.listCaptureBatches()).batches
      .flatMap((b) => b.candidates)
      .map((c) => c.uid)
    expect(visibleUids).toContain('cand-cold-low')
    expect(visibleUids).toContain('cand-cold-high')

    // 3. Trigger 3: candidate already has verified post-watermark attachment -> greeted via recruit_channel_greet -> auto-pushes!
    currentDownloadUid = 'cand-cold-greet'
    await host.toolRegistry.invokeTool('recruit_channel_download', {
      platform: 'boss',
      uid: 'cand-cold-greet',
      name: '冷投打招呼',
      jobTitle: '光学工程师',
      execute: true
    })
    await host.talentPoolStore.archiveOriginalResumeFromPayload(
      { resume: { geekBaseInfo: { userId: 'cand-cold-greet', name: '冷投打招呼' }, selfDesc: '光学干涉仪专家' } },
      { platform: 'boss', uidHint: 'cand-cold-greet', jobTitle: '光学工程师', sourcingChannel: 'im' }
    )
    const greetRes = (await host.toolRegistry.invokeTool('recruit_channel_greet', {
      platform: 'boss',
      input: {
        uid: 'cand-cold-greet',
        candidateRef: 'cand-cold-greet',
        jobTitle: '光学工程师'
      },
      execute: true
    })) as { ok: boolean; data: { autoPushResult?: Record<string, unknown> } }
    expect(greetRes.ok).toBe(true)
    expect(greetRes.data.autoPushResult).toMatchObject({
      uid: 'cand-cold-greet',
      status: 'succeeded',
      doNotCallZhiyuPushAgain: true
    })
    expect(mockZhiyu.uploads).toHaveLength(2)

    host.dispose()
  })

  it('UT-06: historical backlog watermark blocks pre-enablement attachments even on duplicate SHA-256 re-download, while brand-new SHA-256 PDF auto-pushes', async () => {
    const dir = await createTempDir('dsh-230-ut06-')
    const oldPdf = await createSamplePdf(dir, 'hist-v1.pdf', '历史旧版简历内容')
    const newPdf = await createSamplePdf(dir, 'hist-v2.pdf', '全新更新版简历内容-2026-12')
    const mockZhiyu = createMockZhiyuFetch()

    let activePdfPath = oldPdf.filePath
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      zhiyuOrigin: 'https://zhiyu.example.com',
      fetchImpl: mockZhiyu.fetchImpl,
      cliExecutor: createFakeDownloadCliExecutor(() => ({
        localPath: activePdfPath,
        uid: 'cand-hist',
        name: '历史老客',
        jobTitle: '光学工程师'
      }))
    })
    await seedZhiyuAuth(host.secretStore)
    await host.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)

    // 1. Archive old PDF BEFORE auto-push is enabled
    await host.talentPoolStore.recordCandidateGreeted({
      platform: 'boss',
      uidHints: ['cand-hist'],
      greetedAt: new Date().toISOString(),
      jobTitle: '光学工程师',
      name: '历史老客'
    })
    const firstArchive = await host.talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'boss',
      uid: 'cand-hist',
      localPath: oldPdf.filePath,
      name: '历史老客',
      jobTitle: '光学工程师',
      filename: 'hist-v1.pdf'
    })
    expect(firstArchive.isNewAttachment).toBe(true)
    const originalArchivedAt = firstArchive.attachment.archivedAt!

    // Ensure clock ticks past originalArchivedAt before enabling auto-push
    await new Promise((r) => setTimeout(r, 20))

    // 2. Enable auto-push -> MUST NOT sweep historical attachments
    await host.jobPromptStore.upsert({
      platform: 'all',
      jobTitle: '光学工程师',
      prompt: '光学研发。',
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        reviewerIds: ['rev-1'],
        reviewerProfiles: [{ userId: 'rev-1', name: '王磊', department: '光学部', title: '总监', employeeNo: 'CQ001' }]
      }
    })
    expect(mockZhiyu.uploads).toHaveLength(0)

    // 3. Re-download the EXACT same SHA-256 old PDF -> archivedAt MUST stay originalArchivedAt -> blocked by watermark!
    activePdfPath = oldPdf.filePath
    const dupDl = (await host.toolRegistry.invokeTool('recruit_channel_download', {
      platform: 'boss',
      uid: 'cand-hist',
      name: '历史老客',
      jobTitle: '光学工程师',
      execute: true
    })) as { data: { autoPushResult: { status: string; skippedReason: string } } }
    expect(dupDl.data.autoPushResult.status).toBe('skipped')
    expect(dupDl.data.autoPushResult.skippedReason).toBe('HISTORICAL_ATTACHMENT_BEFORE_WATERMARK')
    const afterDupDetail = await host.talentPoolStore.getTalentPoolCandidate('cand-hist', 'boss')
    expect(afterDupDetail?.profile.attachment.archivedAt).toBe(originalArchivedAt)
    expect(mockZhiyu.uploads).toHaveLength(0)

    // 4. Candidate sends a brand-new PDF version (different SHA-256) -> archivedAt refreshed >= enabledAt -> auto-pushes!
    activePdfPath = newPdf.filePath
    const newDl = (await host.toolRegistry.invokeTool('recruit_channel_download', {
      platform: 'boss',
      uid: 'cand-hist',
      name: '历史老客',
      jobTitle: '光学工程师',
      execute: true
    })) as { data: { autoPushResult: { status: string; batchId: string } } }
    expect(newDl.data.autoPushResult.status).toBe('succeeded')
    expect(newDl.data.autoPushResult.batchId).toBe('zy-auto-batch-1')
    expect(mockZhiyu.uploads).toHaveLength(1)

    host.dispose()
  })

  it('UT-07: per-canonical-UID single-flight lock prevents duplicate uploads across concurrent auto-push and Bot/manual push', async () => {
    const dir = await createTempDir('dsh-230-ut07-')
    const pdf = await createSamplePdf(dir, 'race.pdf', '并发防重测试简历')
    const mockZhiyu = createMockZhiyuFetch({ delayMs: 40 })
    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      zhiyuOrigin: 'https://zhiyu.example.com',
      fetchImpl: mockZhiyu.fetchImpl,
      cliExecutor: createFakeDownloadCliExecutor(() => ({
        localPath: pdf.filePath,
        uid: 'cand-race',
        name: '并发候选人',
        jobTitle: '光学工程师'
      }))
    })
    await seedZhiyuAuth(host.secretStore)
    await host.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)

    await host.jobPromptStore.upsert({
      platform: 'all',
      jobTitle: '光学工程师',
      prompt: '光学研发。',
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        reviewerIds: ['rev-1'],
        reviewerProfiles: [{ userId: 'rev-1', name: '王磊', department: '光学部', title: '总监', employeeNo: 'CQ001' }]
      }
    })
    await host.talentPoolStore.recordCandidateGreeted({
      platform: 'boss',
      uidHints: ['cand-race'],
      greetedAt: new Date().toISOString(),
      jobTitle: '光学工程师',
      name: '并发候选人'
    })
    await host.talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'boss',
      uid: 'cand-race',
      localPath: pdf.filePath,
      name: '并发候选人',
      jobTitle: '光学工程师',
      filename: 'race.pdf'
    })

    // Fire two concurrent auto-pushes AND a concurrent Bot recruit_zhiyu_push for the same UID
    const [auto1, auto2, botPush] = await Promise.all([
      host.autoZhiyuPushService.maybeAutoPushCandidate({
        platform: 'boss',
        uid: 'cand-race',
        jobTitle: '光学工程师',
        trigger: 'attachment_archived'
      }),
      host.autoZhiyuPushService.maybeAutoPushCandidate({
        platform: 'boss',
        uid: 'cand-race',
        jobTitle: '光学工程师',
        trigger: 'attachment_archived'
      }),
      host.zhiyuPushService.previewOrExecuteBotPush({
        platform: 'boss',
        candidateUids: ['cand-race'],
        reviewerIds: ['rev-1'],
        jobTitle: '光学工程师',
        execute: true,
        confirmedByUser: true
      })
    ])

    // Strictly 1 network upload total!
    expect(mockZhiyu.uploads).toHaveLength(1)
    const succeededCount = [auto1.status === 'succeeded', auto2.status === 'succeeded', botPush.mode === 'pushed'].filter(Boolean).length
    expect(succeededCount).toBe(1)

    host.dispose()
  })

  it('UT-08 & UT-09: Plan A multi-account isolation, cross-job -xjob- provenance, Beijing same-day auto-append, and split on reviewer change', async () => {
    const dir = await createTempDir('dsh-230-ut08-09-')
    const pdfA = await createSamplePdf(dir, 'a.pdf', '候选人A简历')
    const pdfB = await createSamplePdf(dir, 'b.pdf', '候选人B简历')
    const pdfC = await createSamplePdf(dir, 'c.pdf', '候选人C简历')
    const pdfSlot2 = await createSamplePdf(dir, 'slot2.pdf', '副号候选人简历')
    const mockZhiyu = createMockZhiyuFetch()

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      zhiyuOrigin: 'https://zhiyu.example.com',
      fetchImpl: mockZhiyu.fetchImpl,
      cliExecutor: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { ok: true } }),
        stderr: ''
      })
    })
    await seedZhiyuAuth(host.secretStore)
    await host.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)

    // Account default enables cross-job auto-push to "精密机械工程师"; account slot-2 has same job title WITHOUT auto-push!
    const accDefaultPrompt = await host.jobPromptStore.upsert({
      platform: 'boss',
      accountId: 'default',
      accountLabel: '主号',
      jobTitle: '光学工程师',
      prompt: '主号光学研发画像。',
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        recommendedJobTitle: '精密机械工程师',
        reviewerIds: ['rev-1', 'rev-2'],
        reviewerProfiles: [
          { userId: 'rev-1', name: '王磊', department: '研发', title: '总监', employeeNo: 'CQ001' },
          { userId: 'rev-2', name: '李敏', department: '研发', title: '架构师', employeeNo: 'CQ002' }
        ]
      }
    })
    await host.jobPromptStore.upsert({
      platform: 'boss',
      accountId: 'slot-2',
      accountLabel: '副号',
      jobTitle: '光学工程师',
      prompt: '副号光学研发画像。',
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: false,
        reviewerIds: []
      }
    })

    // Seed slot-2 candidate -> MUST NOT read default account's auto-push config!
    await host.talentPoolStore.recordCandidateGreeted({
      platform: 'boss',
      uidHints: ['cand-slot2'],
      accountId: 'slot-2',
      accountLabel: '副号',
      greetedAt: new Date().toISOString(),
      jobTitle: '光学工程师',
      name: '副号人选'
    })
    await host.talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'boss',
      accountId: 'slot-2',
      accountLabel: '副号',
      uid: 'cand-slot2',
      localPath: pdfSlot2.filePath,
      name: '副号人选',
      jobTitle: '光学工程师'
    })
    const slot2Res = await host.autoZhiyuPushService.maybeAutoPushCandidate({
      platform: 'boss',
      uid: 'cand-slot2',
      accountId: 'slot-2',
      jobTitle: '光学工程师',
      trigger: 'attachment_archived'
    })
    expect(slot2Res.status).toBe('skipped')
    expect(slot2Res.skippedReason).toBe('AUTO_PUSH_DISABLED')
    expect(mockZhiyu.uploads).toHaveLength(0)

    // Candidate A on default account -> cross-job `-xjob-` batch 1
    for (const [uid, name, pdf] of [
      ['cand-a', '人选A', pdfA],
      ['cand-b', '人选B', pdfB],
      ['cand-c', '人选C', pdfC]
    ] as const) {
      await host.talentPoolStore.recordCandidateGreeted({
        platform: 'boss',
        uidHints: [uid],
        accountId: 'default',
        greetedAt: new Date().toISOString(),
        jobTitle: '光学工程师',
        name
      })
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'boss',
        accountId: 'default',
        uid,
        localPath: pdf.filePath,
        name,
        jobTitle: '光学工程师'
      })
    }

    const pushA = await host.autoZhiyuPushService.maybeAutoPushCandidate({
      platform: 'boss',
      uid: 'cand-a',
      accountId: 'default',
      jobTitle: '光学工程师',
      trigger: 'attachment_archived'
    })
    expect(pushA.status).toBe('succeeded')
    expect(mockZhiyu.uploads).toHaveLength(1)
    expect(mockZhiyu.uploads[0]!.appendTo).toBeNull()
    expect(mockZhiyu.uploads[0]!.sourceRunId).toContain('-xjob-')
    expect(mockZhiyu.uploads[0]!.contextTitle).toBe('精密机械工程师')
    expect(mockZhiyu.uploads[0]!.candidateReasons[0]).toContain('【跨岗来源：')

    // Candidate B same Beijing day + identical 6 keys -> smart auto-append into A's batch!
    const pushB = await host.autoZhiyuPushService.maybeAutoPushCandidate({
      platform: 'boss',
      uid: 'cand-b',
      accountId: 'default',
      jobTitle: '光学工程师',
      trigger: 'attachment_archived'
    })
    expect(pushB.status).toBe('succeeded')
    expect(mockZhiyu.uploads).toHaveLength(2)
    expect(mockZhiyu.uploads[1]!.appendTo).toBe(pushA.batchId)
    expect(mockZhiyu.uploads[1]!.sourceRunId).toBe(mockZhiyu.uploads[0]!.sourceRunId)

    // HR edits default reviewers -> Candidate C MUST split into a fresh batch (no appendTo)!
    await host.jobPromptStore.upsert({
      jobKey: accDefaultPrompt.jobKey,
      platform: 'boss',
      accountId: 'default',
      accountLabel: '主号',
      jobTitle: '光学工程师',
      prompt: accDefaultPrompt.prompt,
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        recommendedJobTitle: '精密机械工程师',
        reviewerIds: ['rev-3'],
        reviewerProfiles: [{ userId: 'rev-3', name: '赵总', department: '研发', title: 'VP', employeeNo: 'CQ003' }]
      }
    })
    const pushC = await host.autoZhiyuPushService.maybeAutoPushCandidate({
      platform: 'boss',
      uid: 'cand-c',
      accountId: 'default',
      jobTitle: '光学工程师',
      trigger: 'attachment_archived'
    })
    expect(pushC.status).toBe('succeeded')
    expect(mockZhiyu.uploads).toHaveLength(3)
    expect(mockZhiyu.uploads[2]!.appendTo).toBeNull()
    expect(mockZhiyu.uploads[2]!.reviewerIds).toEqual(['rev-3'])
    expect(pushC.batchId).not.toBe(pushA.batchId)

    host.dispose()
  })

  it('UT-10 & UT-11: zero-silence ZHIYU_AUTH_REQUIRED & exit-4 unknown failure alerts @zp + persists failed state + cooldown + recovery + @xs/HM isolation', async () => {
    const dir = await createTempDir('dsh-230-ut10-')
    const botsCacheDir = path.join(dir, 'bots-cache')
    await fs.mkdir(botsCacheDir, { recursive: true })
    await fs.writeFile(
      path.join(botsCacheDir, 'bots.json'),
      JSON.stringify({
        bots: [{ id: 'bot-zp', handle: 'zp', name: '招聘总控', role: 'primary', sessionId: 'sess-zp-active' }]
      })
    )

    const pdf1 = await createSamplePdf(dir, 'fail1.pdf', '未授权失败候选人1')
    const pdf2 = await createSamplePdf(dir, 'fail2.pdf', '未授权失败候选人2')
    const pdfUnk = await createSamplePdf(dir, 'unk.pdf', '退出码4未知态候选人')

    const deliveredMessages: Array<{ sessionId: string; text: string }> = []
    const sseEvents: BlockerSseEvent[] = []
    let returnMissingBatchId = false
    const mockZhiyu = createMockZhiyuFetch({
      onUploadBatch: () => undefined
    })
    const wrappedFetch: typeof globalThis.fetch = async (input, init) => {
      if (returnMissingBatchId) {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.endsWith('/api/skill/call')) {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as { tool?: string }
          if (parsed.tool === 'screening_upload_batch') {
            return jsonResponse({ structuredContent: {} })
          }
        }
      }
      return mockZhiyu.fetchImpl(input, init)
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      zhiyuOrigin: 'https://zhiyu.example.com',
      fetchImpl: wrappedFetch,
      cliExecutor: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, data: { ok: true } }),
        stderr: ''
      }),
      blockerWatcherOptions: {
        botsCacheDir,
        isDingTalkHmSession: (sid) => sid === 'sess-dingtalk-hm',
        deliverToDispatcher: async ({ sessionId, text }) => {
          deliveredMessages.push({ sessionId, text })
          return true
        }
      }
    })
    host.blockerWatcher.subscribe((ev) => sseEvents.push(ev))

    await host.jobPromptStore.upsert({
      platform: 'all',
      jobTitle: '光学工程师',
      prompt: '光学研发。',
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        reviewerIds: ['rev-1'],
        reviewerProfiles: [{ userId: 'rev-1', name: '王磊', department: '光学部', title: '总监', employeeNo: 'CQ001' }]
      }
    })

    for (const [uid, name, pdf] of [
      ['cand-auth-1', '授权失败甲', pdf1],
      ['cand-auth-2', '授权失败乙', pdf2],
      ['cand-unk', '未知态丙', pdfUnk]
    ] as const) {
      await host.talentPoolStore.recordCandidateGreeted({
        platform: 'boss',
        uidHints: [uid],
        greetedAt: new Date().toISOString(),
        jobTitle: '光学工程师',
        name
      })
      await host.talentPoolStore.archiveVerifiedOriginalAttachment({
        platform: 'boss',
        uid,
        localPath: pdf.filePath,
        name,
        jobTitle: '光学工程师'
      })
    }

    // UT-11: External DingTalk HM session MUST be strictly blocked (0 push, 0 alert)
    const hmBlocked = await host.autoZhiyuPushService.maybeAutoPushCandidate({
      platform: 'boss',
      uid: 'cand-auth-1',
      jobTitle: '光学工程师',
      trigger: 'attachment_archived',
      sessionId: 'sess-dingtalk-hm'
    })
    expect(hmBlocked.skippedReason).toBe('FORBIDDEN_SESSION_CONTEXT')
    expect(deliveredMessages).toHaveLength(0)

    // UT-10a: Without Zhiyu auth -> persists failed state & alerts @zp once (cooldown prevents 2nd spam!)
    const fail1 = await host.autoZhiyuPushService.maybeAutoPushCandidate({
      platform: 'boss',
      uid: 'cand-auth-1',
      jobTitle: '光学工程师',
      trigger: 'attachment_archived'
    })
    expect(fail1.status).toBe('failed')
    expect(fail1.errorCode).toBe('ZHIYU_AUTH_REQUIRED')
    expect(fail1.doNotCallZhiyuPushAgain).toBe(true)

    const batchesAfterFail = await host.captureBatchStore.listCaptureBatches()
    const failedCand = batchesAfterFail.batches
      .flatMap((b) => b.candidates)
      .find((c) => c.uid === 'cand-auth-1')
    expect(failedCand?.pushState).toMatchObject({
      status: 'failed',
      pushMode: 'auto',
      autoPushErrorCode: 'ZHIYU_AUTH_REQUIRED'
    })

    // 2nd auth failure within 5-min cooldown -> persists failed state on cand-auth-2, does NOT spam @zp!
    const fail2 = await host.autoZhiyuPushService.maybeAutoPushCandidate({
      platform: 'boss',
      uid: 'cand-auth-2',
      jobTitle: '光学工程师',
      trigger: 'attachment_archived'
    })
    expect(fail2.status).toBe('failed')
    expect(deliveredMessages).toHaveLength(1)
    expect(deliveredMessages[0]!.sessionId).toBe('sess-zp-active')
    expect(deliveredMessages[0]!.text).toContain('知遇 OneID 未授权')
    expect(sseEvents.some((e) => e.type === 'blocker_alert' && e.alert.source === 'auto_push_failed')).toBe(true)

    // Authorize Zhiyu & manual retry succeeds -> clears failed state & broadcasts blocker_resolved!
    await seedZhiyuAuth(host.secretStore)
    await host.coordinator.syncFromBrowserSnapshot('boss', VALID_BOSS_SNAPSHOT)
    const manualRetry = await host.zhiyuPushService.executePushForHttp({
      platform: 'boss',
      candidateUids: ['cand-auth-1'],
      reviewerIds: ['rev-1'],
      jobTitle: '光学工程师',
      confirmedByUser: true
    })
    expect(manualRetry.transaction.status).toBe('succeeded')
    expect(sseEvents.some((e) => e.type === 'blocker_resolved')).toBe(true)

    // UT-10b: Exit code 4 (ZHIYU_WRITE_UNKNOWN) locks candidate & alerts @zp
    returnMissingBatchId = true
    const unkRes = await host.autoZhiyuPushService.maybeAutoPushCandidate({
      platform: 'boss',
      uid: 'cand-unk',
      jobTitle: '光学工程师',
      trigger: 'attachment_archived'
    })
    expect(unkRes.status).toBe('unknown')
    expect(unkRes.doNotCallZhiyuPushAgain).toBe(true)
    const unkCand = (await host.captureBatchStore.listCaptureBatches()).batches
      .flatMap((b) => b.candidates)
      .find((c) => c.uid === 'cand-unk')
    expect(unkCand?.pushState.status).toBe('unknown')
    expect(deliveredMessages).toHaveLength(2)
    expect(deliveredMessages[1]!.text).toContain('退出码 4')

    host.dispose()
  })
})
