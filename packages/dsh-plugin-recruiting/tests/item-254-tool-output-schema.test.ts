import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALL_RECRUITING_TOOL_NAMES,
  ZHIYU_PUSH_OUTPUT_SCHEMA,
  assertExplicitAdditionalProperties,
  buildRecruitingDshToolSpecs,
  createFallbackDshToolsModule,
  createRecruitingDshTools,
  createRecruitingHostPlugin,
  type BotPushBatchResult,
  type CommandExecutor,
  type DshToolDefinition,
  type DshToolRunContext
} from '../src/host/index.js'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeExecCtx(sessionId = 'sess-item-254'): DshToolRunContext {
  return {
    signal: new AbortController().signal,
    sessionId
  }
}

function jsonResp(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}

/**
 * Strict JSON Schema validator matching DSH runtime tool output validation semantics
 * (`additionalProperties: false`, `required`, `type`, `integer`, `enum`, `const`, `oneOf`, `items`).
 */
function validateCompiledJsonSchema(
  value: unknown,
  schema: Record<string, unknown>,
  pointer = 'value'
): void {
  if (value === undefined) {
    throw new Error(`"${pointer}" must be valid JSON (got undefined)`)
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error(`"${pointer}" must be a finite number (got ${String(value)})`)
  }

  // Empty schema `{}` (compiled from `{ type: 'json' }`) accepts any valid JSON value.
  const schemaKeys = Object.keys(schema).filter((k) => k !== 'description')
  if (schemaKeys.length === 0) {
    return
  }

  if (Array.isArray(schema.oneOf)) {
    const branches = schema.oneOf as Array<Record<string, unknown>>
    const errors: string[] = []
    let matchedCount = 0
    for (const branch of branches) {
      try {
        validateCompiledJsonSchema(value, branch, pointer)
        matchedCount += 1
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err))
      }
    }
    if (matchedCount !== 1) {
      throw new Error(
        `"${pointer}" expected exactly 1 oneOf branch match (matched ${matchedCount}): ${errors.join(' | ')}`
      )
    }
    return
  }

  if ('const' in schema && value !== schema.const) {
    throw new Error(`"${pointer}" expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`)
  }

  const expectedType = schema.type
  if (expectedType === 'null') {
    if (value !== null) {
      throw new Error(`"${pointer}" expected null, got ${typeof value}`)
    }
    return
  }
  if (expectedType === 'boolean') {
    if (typeof value !== 'boolean') {
      throw new Error(`"${pointer}" expected boolean, got ${typeof value}`)
    }
    return
  }
  if (expectedType === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new Error(`"${pointer}" expected number, got ${typeof value}`)
    }
  } else if (expectedType === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      throw new Error(`"${pointer}" expected integer, got ${JSON.stringify(value)}`)
    }
  } else if (expectedType === 'string') {
    if (typeof value !== 'string') {
      throw new Error(`"${pointer}" expected string, got ${typeof value}`)
    }
  } else if (expectedType === 'array') {
    if (!Array.isArray(value)) {
      throw new Error(`"${pointer}" expected array, got ${typeof value}`)
    }
    const itemSchema = schema.items as Record<string, unknown> | undefined
    if (itemSchema) {
      value.forEach((entry, idx) =>
        validateCompiledJsonSchema(entry, itemSchema, `${pointer}[${idx}]`)
      )
    }
    return
  } else if (expectedType === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`"${pointer}" expected object, got ${value === null ? 'null' : typeof value}`)
    }
    const obj = value as Record<string, unknown>
    const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : []

    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          throw new Error(
            `"${pointer}.${key}" is not a declared property (additionalProperties: false)`
          )
        }
      }
    }
    for (const reqKey of required) {
      if (!Object.prototype.hasOwnProperty.call(obj, reqKey) || obj[reqKey] === undefined) {
        throw new Error(`"${pointer}.${reqKey}" is required but missing`)
      }
    }
    for (const [key, propSchema] of Object.entries(properties)) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        validateCompiledJsonSchema(obj[key], propSchema, `${pointer}.${key}`)
      }
    }
    return
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    throw new Error(
      `"${pointer}" value ${JSON.stringify(value)} is not in enum ${JSON.stringify(schema.enum)}`
    )
  }
}

function assertEveryObjectDeclaresAdditionalPropertiesFalse(
  schema: Record<string, unknown>,
  pointer = 'schema'
): void {
  if (Array.isArray(schema.oneOf)) {
    ;(schema.oneOf as Array<Record<string, unknown>>).forEach((branch, idx) =>
      assertEveryObjectDeclaresAdditionalPropertiesFalse(branch, `${pointer}.oneOf[${idx}]`)
    )
    return
  }
  if (schema.type === 'array' && schema.items && typeof schema.items === 'object') {
    assertEveryObjectDeclaresAdditionalPropertiesFalse(
      schema.items as Record<string, unknown>,
      `${pointer}.items`
    )
    return
  }
  if (schema.type === 'object') {
    expect(schema.additionalProperties, `${pointer}.additionalProperties`).toBe(false)
    const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
    for (const [k, propSchema] of Object.entries(props)) {
      assertEveryObjectDeclaresAdditionalPropertiesFalse(propSchema, `${pointer}.properties.${k}`)
    }
  }
}

async function seedZhiyuAuth(
  host: ReturnType<typeof createRecruitingHostPlugin>,
  token = 'sk_test_item254_token'
): Promise<void> {
  await host.secretStore.setZhiyuCredential({
    origin: 'https://zhiyu.example.com',
    token,
    userId: 'u-hr-test-254',
    userName: 'TestHR',
    agentId: 'agent-test-254',
    role: 'member',
    expiresAt: new Date(Date.now() + 86_400_000).toISOString()
  })
}

async function createSamplePdf(dir: string, filename: string, tag: string): Promise<{
  filePath: string
  sha256: string
  sizeBytes: number
}> {
  const buf = Buffer.from(`%PDF-1.7\n% Synthetic Resume Fixture ${tag}\n%%EOF\n`, 'utf8')
  const filePath = path.join(dir, filename)
  await fs.writeFile(filePath, buf)
  return {
    filePath,
    sha256: createHash('sha256').update(buf).digest('hex'),
    sizeBytes: buf.byteLength
  }
}

async function seedPoolCandidate(
  host: ReturnType<typeof createRecruitingHostPlugin>,
  params: {
    platform: 'liepin' | 'boss' | 'zhilian' | '51job'
    uid: string
    name: string
    jobTitle: string
    fullText: string
    phone?: string
    email?: string
  }
): Promise<void> {
  const payload: Record<string, unknown> =
    params.platform === 'liepin'
      ? {
          data: {
            candidateRef: params.uid,
            detail: {
              resumeDetailVo: {
                encodeUsercId: params.uid.replace(/^user:/, ''),
                baseInfo: { name: params.name, dqName: 'Hefei' }
              }
            },
            completeness: {
              hasFullResume: true,
              text: params.fullText
            }
          }
        }
      : {
          platform: params.platform,
          uid: params.uid,
          name: params.name,
          jobTitle: params.jobTitle,
          fullText: params.fullText,
          completeness: {
            hasFullResume: true,
            text: params.fullText
          },
          ...(params.phone || params.email
            ? {
                contact: {
                  ...(params.phone ? { phone: params.phone } : {}),
                  ...(params.email ? { email: params.email } : {})
                }
              }
            : {})
        }
  const res = await host.talentPoolStore.archiveOriginalResumeFromPayload(payload, {
    platform: params.platform,
    uid: params.uid,
    jobTitle: params.jobTitle
  })
  expect(res).not.toBeNull()
}

async function executeAndAssertOutputSchema<T = unknown>(
  toolMap: Map<string, DshToolDefinition>,
  toolName: string,
  args: Record<string, unknown>,
  exec = makeExecCtx()
): Promise<T> {
  const tool = toolMap.get(toolName)
  if (!tool) {
    throw new Error(`Registered DSH tool not found: ${toolName}`)
  }
  const output = await tool.execute(args, exec)
  validateCompiledJsonSchema(output, tool.output.schema, `${toolName}.value`)
  return output as T
}

describe('Item #254: Plugin Tool outputSchema Horizontal Contract Verification', () => {
  it('1. All 47 registered DSH tools declare strict output.schema with explicit additionalProperties: false', async () => {
    const tmpDir = await makeTempDir('item-254-static-')
    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      platformStateRoot: path.join(tmpDir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: async () => ({ stdout: '{}', stderr: '', exitCode: 0, signal: null, durationMs: 5 })
    })
    try {
      const fallbackTools = createFallbackDshToolsModule()
      const specs = buildRecruitingDshToolSpecs(host, fallbackTools.ToolArgsError)
      const compiled = createRecruitingDshTools(host, fallbackTools)

      expect(specs).toHaveLength(ALL_RECRUITING_TOOL_NAMES.length)
      expect(compiled).toHaveLength(ALL_RECRUITING_TOOL_NAMES.length)
      expect(compiled.map((t) => t.name).sort()).toEqual([...ALL_RECRUITING_TOOL_NAMES].sort())

      for (const spec of specs) {
        expect(() =>
          assertExplicitAdditionalProperties(spec.output.schema, `${spec.name}.output.schema`)
        ).not.toThrow()
      }
      for (const tool of compiled) {
        expect(tool.output.schema.type).toBe('object')
        assertEveryObjectDeclaresAdditionalPropertiesFalse(
          tool.output.schema,
          `${tool.name}.output.schema`
        )
      }

      // Verify ZHIYU_PUSH_OUTPUT_SCHEMA explicitly declares readyCandidates[].fileSourceKind
      const readyItems =
        ZHIYU_PUSH_OUTPUT_SCHEMA.type === 'object'
          ? ZHIYU_PUSH_OUTPUT_SCHEMA.properties?.readyCandidates
          : undefined
      expect(readyItems?.type).toBe('array')
      const itemProps =
        readyItems?.type === 'array' && readyItems.items?.type === 'object'
          ? readyItems.items.properties
          : undefined
      expect(itemProps?.fileSourceKind).toEqual({
        type: 'string',
        enum: ['original_attachment', 'platform_online_export'],
        required: true
      })

      // Sanity proof: validator strictly rejects any undeclared property on readyCandidates[0]
      const pushTool = compiled.find((t) => t.name === 'recruit_zhiyu_push')!
      expect(() =>
        validateCompiledJsonSchema(
          {
            ok: true,
            mode: 'preview',
            code: null,
            message: 'ok',
            exitCode: null,
            idempotent: false,
            platform: 'zhilian',
            roundId: 'r-1',
            jobTitle: 'Engineer',
            title: 'T-1',
            account: 'acc-1',
            requestId: 'req-1',
            reviewerIds: ['rev-1'],
            zhiyuAuthenticated: true,
            canExecute: true,
            batchId: null,
            batchUrl: null,
            readyCandidates: [
              {
                uid: 'u-1',
                requestedUid: 'u-1',
                name: 'CandidateA',
                filename: 'a.pdf',
                sha256: 'a'.repeat(64),
                sizeBytes: 128,
                pushStatus: 'not_pushed',
                fileSourceKind: 'original_attachment',
                undeclaredRogueProp: true
              }
            ],
            missingOriginalCandidates: [],
            lockedUnknownCandidates: [],
            inProgressCandidates: [],
            alreadyPushedCandidates: [],
            nextStep: 'next'
          },
          pushTool.output.schema
        )
      ).toThrow(/undeclaredRogueProp.*additionalProperties: false/)
    } finally {
      host.dispose()
    }
  })

  it('2. recruit_zhiyu_push runtime outputs pass strict outputSchema across original attachment, Zhilian official PDF, cross-platform duplicates/name-only, blocked, unknown, and replay branches', async () => {
    const tmpDir = await makeTempDir('item-254-push-')
    let pushCounter = 0
    let simulateUnknownWrite = false

    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      platformStateRoot: path.join(tmpDir, 'state'),
      zhiyuOrigin: 'https://zhiyu.example.com',
      secretStoreOptions: { mode: 'memory' },
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        if (url.endsWith('/api/skill/call') && body.tool === 'screening_upload_material') {
          return jsonResp({ structuredContent: { materialId: `mat_${++pushCounter}` } })
        }
        if (url.endsWith('/api/skill/call') && body.tool === 'screening_upload_batch') {
          if (simulateUnknownWrite) {
            return new Response('Upstream Gateway Timeout', { status: 504 })
          }
          const batchId = `batch_item254_${++pushCounter}`
          return jsonResp({
            structuredContent: {
              batchId,
              batchUrl: `https://zhiyu.example.com/batches/${batchId}`,
              status: 'created'
            }
          })
        }
        return jsonResp({ ok: true })
      },
      cliExecutor: async () => ({ stdout: '{}', stderr: '', exitCode: 0, signal: null, durationMs: 5 })
    })

    const toolMap = new Map(
      createRecruitingDshTools(host, createFallbackDshToolsModule()).map((t) => [t.name, t])
    )

    const attDir = path.join(tmpDir, 'fixtures')
    await fs.mkdir(attDir, { recursive: true })
    const pdfOriginal = await createSamplePdf(attDir, 'cand-orig.pdf', 'orig-1')
    const pdfOfficial = await createSamplePdf(attDir, 'cand-official.pdf', 'zl-official-1')
    const pdfCrossPeer = await createSamplePdf(attDir, 'cand-peer.pdf', 'boss-peer-1')
    const pdfCrossTarget = await createSamplePdf(attDir, 'cand-dup.pdf', 'zl-dup-1')
    const pdfNameOnly = await createSamplePdf(attDir, 'cand-nameonly.pdf', 'zl-nameonly-1')
    const pdfUnknown = await createSamplePdf(attDir, 'cand-unknown.pdf', 'zl-unknown-1')

    // Candidate 1: Zhilian candidate with original attachment
    await seedPoolCandidate(host, {
      platform: 'zhilian',
      uid: 'zl-orig-001',
      name: 'CandOrigOne',
      jobTitle: 'Quantum Hardware Engineer',
      fullText: 'Synthetic resume text for CandOrigOne with cryogenic hardware experience.'
    })
    await host.talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      uid: 'zl-orig-001',
      name: 'CandOrigOne',
      jobTitle: 'Quantum Hardware Engineer',
      localPath: pdfOriginal.filePath,
      filename: 'cand-orig.pdf'
    })

    // Candidate 2: Zhilian candidate with Zhilian official PDF export ONLY (exact live #254 case)
    await seedPoolCandidate(host, {
      platform: 'zhilian',
      uid: 'zl-official-002',
      name: 'CandOfficialTwo',
      jobTitle: 'Quantum Hardware Engineer',
      fullText: 'Synthetic resume text for CandOfficialTwo exported via Zhilian official PDF.'
    })
    await host.talentPoolStore.archiveOnlineResumeExport({
      platform: 'zhilian',
      uid: 'zl-official-002',
      localPath: pdfOfficial.filePath,
      filename: 'cand-official.pdf',
      format: 'pdf',
      source: 'zhilian_official_save_local',
      containsContactInfo: false
    })

    // Candidate 3: Missing attachment (online resume only)
    await seedPoolCandidate(host, {
      platform: 'zhilian',
      uid: 'zl-missing-003',
      name: 'CandMissingThree',
      jobTitle: 'Quantum Hardware Engineer',
      fullText: 'Synthetic online-only resume with no PDF attachment.'
    })

    // Candidate 4 (BOSS already pushed) + Candidate 5 (Zhilian duplicate by same phone)
    await seedPoolCandidate(host, {
      platform: 'boss',
      uid: 'boss-peer-004',
      name: 'CandCrossDup',
      jobTitle: 'Quantum Hardware Engineer',
      fullText: 'Synthetic BOSS peer resume.',
      phone: '13900001234'
    })
    await host.talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'boss',
      uid: 'boss-peer-004',
      name: 'CandCrossDup',
      jobTitle: 'Quantum Hardware Engineer',
      localPath: pdfCrossPeer.filePath,
      filename: 'cand-peer.pdf'
    })
    await host.talentPoolStore.recordCandidatePushState({
      platform: 'boss',
      uid: 'boss-peer-004',
      pushState: {
        status: 'succeeded',
        requestId: 'req-boss-peer-004',
        batchId: 'batch-boss-peer-004',
        fileSourceKind: 'original_attachment'
      }
    })

    await seedPoolCandidate(host, {
      platform: 'zhilian',
      uid: 'zl-dup-005',
      name: 'CandCrossDup',
      jobTitle: 'Quantum Hardware Engineer',
      fullText: 'Synthetic Zhilian cross-platform duplicate candidate.',
      phone: '13900001234'
    })
    await host.talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      uid: 'zl-dup-005',
      name: 'CandCrossDup',
      jobTitle: 'Quantum Hardware Engineer',
      localPath: pdfCrossTarget.filePath,
      filename: 'cand-dup.pdf'
    })

    // Candidate 6: Cross-platform name-only peer (same name, different contact, pushed on Liepin)
    await seedPoolCandidate(host, {
      platform: 'liepin',
      uid: 'user:lp-nameonly-006',
      name: 'CandSameName',
      jobTitle: 'Quantum Hardware Engineer',
      fullText: 'Synthetic Liepin peer with same name only.'
    })
    await host.talentPoolStore.recordCandidatePushState({
      platform: 'liepin',
      uid: 'user:lp-nameonly-006',
      pushState: {
        status: 'succeeded',
        requestId: 'req-lp-nameonly-006',
        batchId: 'batch-lp-nameonly-006',
        fileSourceKind: 'original_attachment'
      }
    })
    await seedPoolCandidate(host, {
      platform: 'zhilian',
      uid: 'zl-nameonly-007',
      name: 'CandSameName',
      jobTitle: 'Quantum Hardware Engineer',
      fullText: 'Synthetic Zhilian candidate with name-only overlap.'
    })
    await host.talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      uid: 'zl-nameonly-007',
      name: 'CandSameName',
      jobTitle: 'Quantum Hardware Engineer',
      localPath: pdfNameOnly.filePath,
      filename: 'cand-nameonly.pdf'
    })

    // Candidate 7: Candidate for exit-code-4 unknown branch
    await seedPoolCandidate(host, {
      platform: 'zhilian',
      uid: 'zl-unknown-008',
      name: 'CandUnknownEight',
      jobTitle: 'Quantum Hardware Engineer',
      fullText: 'Synthetic Zhilian candidate for exit-code-4 unknown test.'
    })
    await host.talentPoolStore.archiveVerifiedOriginalAttachment({
      platform: 'zhilian',
      uid: 'zl-unknown-008',
      name: 'CandUnknownEight',
      jobTitle: 'Quantum Hardware Engineer',
      localPath: pdfUnknown.filePath,
      filename: 'cand-unknown.pdf'
    })

    // (a) Unauthenticated preview + execute blocked
    const unauthPreview = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-orig-001'],
        reviewerIds: ['rev-001'],
        execute: false
      }
    )
    expect(unauthPreview.mode).toBe('preview')
    expect(unauthPreview.zhiyuAuthenticated).toBe(false)
    expect(unauthPreview.readyCandidates[0]?.fileSourceKind).toBe('original_attachment')

    const unauthExec = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-orig-001'],
        reviewerIds: ['rev-001'],
        execute: true,
        confirmedByUser: true
      }
    )
    expect(unauthExec.mode).toBe('blocked')
    expect(unauthExec.code).toBe('ZHIYU_AUTH_REQUIRED')

    // Seed auth for remaining push scenarios
    await seedZhiyuAuth(host)

    // (b) Missing confirmedByUser gate
    const unconfirmed = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-orig-001'],
        reviewerIds: ['rev-001'],
        execute: true,
        confirmedByUser: false
      }
    )
    expect(unconfirmed.code).toBe('USER_CONFIRMATION_REQUIRED')

    // (c) Original attachment: preview -> execute -> idempotent_replay -> already_pushed
    const origPreview = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-orig-001'],
        reviewerIds: ['rev-001'],
        jobTitle: 'Quantum Hardware Engineer',
        execute: false
      }
    )
    expect(origPreview.mode).toBe('preview')
    expect(origPreview.canExecute).toBe(true)
    expect(origPreview.readyCandidates[0]?.fileSourceKind).toBe('original_attachment')

    const origPush = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-orig-001'],
        reviewerIds: ['rev-001'],
        jobTitle: 'Quantum Hardware Engineer',
        requestId: origPreview.requestId,
        execute: true,
        confirmedByUser: true
      }
    )
    expect(origPush.ok).toBe(true)
    expect(origPush.mode).toBe('pushed')
    expect(origPush.readyCandidates[0]?.fileSourceKind).toBe('original_attachment')

    const origReplay = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-orig-001'],
        reviewerIds: ['rev-001'],
        jobTitle: 'Quantum Hardware Engineer',
        requestId: origPreview.requestId,
        execute: true,
        confirmedByUser: true
      }
    )
    expect(origReplay.mode).toBe('idempotent_replay')
    expect(origReplay.alreadyPushedCandidates).toHaveLength(1)

    const origAlready = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-orig-001'],
        reviewerIds: ['rev-001'],
        jobTitle: 'Quantum Hardware Engineer',
        requestId: 'req-different-key-orig-001',
        execute: true,
        confirmedByUser: true
      }
    )
    expect(origAlready.mode).toBe('blocked')
    expect(origAlready.code).toBe('CANDIDATE_ALREADY_PUSHED')
    expect(origAlready.alreadyPushedCandidates).toHaveLength(1)

    // (d) Zhilian official PDF export: preview + execute (exact live Item #254 defect path)
    const officialPreview = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-official-002'],
        reviewerIds: ['rev-001'],
        jobTitle: 'Quantum Hardware Engineer',
        execute: false
      }
    )
    expect(officialPreview.mode).toBe('preview')
    expect(officialPreview.canExecute).toBe(true)
    expect(officialPreview.readyCandidates[0]?.fileSourceKind).toBe('platform_online_export')

    const officialPush = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-official-002'],
        reviewerIds: ['rev-001'],
        jobTitle: 'Quantum Hardware Engineer',
        execute: true,
        confirmedByUser: true
      }
    )
    expect(officialPush.ok).toBe(true)
    expect(officialPush.mode).toBe('pushed')
    expect(officialPush.readyCandidates[0]?.fileSourceKind).toBe('platform_online_export')

    // (e) Missing attachment preview + execute blocked
    const missingPreview = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-missing-003'],
        reviewerIds: ['rev-001'],
        execute: false
      }
    )
    expect(missingPreview.canExecute).toBe(false)
    expect(missingPreview.missingOriginalCandidates).toHaveLength(1)

    const missingBlocked = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-missing-003'],
        reviewerIds: ['rev-001'],
        execute: true,
        confirmedByUser: true
      }
    )
    expect(missingBlocked.mode).toBe('blocked')
    expect(missingBlocked.code).toBe('ORIGINAL_ATTACHMENT_REQUIRED')

    // (f) Cross-platform already-pushed: preview + blocked + explicit override push
    const dupPreview = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-dup-005'],
        reviewerIds: ['rev-001'],
        execute: false
      }
    )
    expect(dupPreview.canExecute).toBe(false)
    expect(dupPreview.crossPlatformDuplicateWarnings?.alreadyPushedOnPlatforms).toHaveLength(1)

    const dupBlocked = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-dup-005'],
        reviewerIds: ['rev-001'],
        execute: true,
        confirmedByUser: true
      }
    )
    expect(dupBlocked.mode).toBe('blocked')
    expect(dupBlocked.code).toBe('CROSS_PLATFORM_ALREADY_PUSHED')

    const dupOverride = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-dup-005'],
        reviewerIds: ['rev-001'],
        execute: true,
        confirmedByUser: true,
        allowCrossPlatformDuplicatePush: true
      }
    )
    expect(dupOverride.ok).toBe(true)
    expect(dupOverride.mode).toBe('pushed')

    // (g) Cross-platform name-only warning: preview (non-blocking) + execute
    const nameOnlyPreview = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-nameonly-007'],
        reviewerIds: ['rev-001'],
        execute: false
      }
    )
    expect(nameOnlyPreview.canExecute).toBe(true)
    expect(nameOnlyPreview.crossPlatformDuplicateWarnings?.nameOnlyWarnings).toHaveLength(1)

    const nameOnlyPush = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-nameonly-007'],
        reviewerIds: ['rev-001'],
        execute: true,
        confirmedByUser: true
      }
    )
    expect(nameOnlyPush.ok).toBe(true)
    expect(nameOnlyPush.mode).toBe('pushed')

    // (h) Cross-platform in-batch duplicate summary also conforms to ZHIYU_PUSH_OUTPUT_SCHEMA
    const inBatchInspect = await host.zhiyuPushService.inspectCrossPlatformPushDuplicates([
      {
        platform: 'boss',
        uid: 'boss-peer-004',
        name: 'CandCrossDup',
        phoneHash: createHash('sha256').update('13900001234').digest('hex'),
        fileSourceKind: 'original_attachment',
        capturedAtMs: 1_700_000_000_000
      },
      {
        platform: 'zhilian',
        uid: 'zl-dup-005',
        name: 'CandCrossDup',
        phoneHash: createHash('sha256').update('13900001234').digest('hex'),
        fileSourceKind: 'platform_online_export',
        capturedAtMs: 1_700_000_000_100
      }
    ])
    expect(inBatchInspect.summary.inBatchDuplicates).toHaveLength(1)
    const pushTool = toolMap.get('recruit_zhiyu_push')!
    expect(() =>
      validateCompiledJsonSchema(
        {
          ...nameOnlyPreview,
          crossPlatformDuplicateWarnings: JSON.parse(JSON.stringify(inBatchInspect.summary))
        },
        pushTool.output.schema
      )
    ).not.toThrow()

    // (i) Exit-code-4 unknown write -> locked unknown on retry
    simulateUnknownWrite = true
    const unknownRes = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-unknown-008'],
        reviewerIds: ['rev-001'],
        execute: true,
        confirmedByUser: true
      }
    )
    expect(unknownRes.mode).toBe('unknown')
    expect(unknownRes.exitCode).toBe(4)

    simulateUnknownWrite = false
    const lockedRes = await executeAndAssertOutputSchema<BotPushBatchResult>(
      toolMap,
      'recruit_zhiyu_push',
      {
        platform: 'zhilian',
        candidateUids: ['zl-unknown-008'],
        reviewerIds: ['rev-001'],
        execute: true,
        confirmedByUser: true
      }
    )
    expect(lockedRes.mode).toBe('blocked')
    expect(lockedRes.code).toBe('PUSH_LOCKED_UNKNOWN')
    expect(lockedRes.lockedUnknownCandidates).toHaveLength(1)
    host.dispose()
  })

  it('3. Horizontal runtime outputSchema contract passes for ALL non-CLI and CLI tools across platforms and branches', async () => {
    const tmpDir = await makeTempDir('item-254-horizontal-')
    const fakeCliExecutor: CommandExecutor = async (req) => {
      const cliArgs = Array.isArray(req.args) ? req.args : []
      const subcmd = cliArgs.find((a) => !a.startsWith('-') && !a.endsWith('.mjs')) ?? 'whoami'
      if (subcmd === 'quota') {
        return {
          stdout: JSON.stringify({
            ok: false,
            error: { code: 'SYNTHETIC_QUOTA_ERR', message: 'synthetic quota failure' }
          }),
          stderr: '',
          exitCode: 2,
          signal: null,
          durationMs: 12
        }
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          accountName: 'SyntheticHR',
          companyName: 'SyntheticCorp',
          jobs: [{ jobId: 'job-254', title: 'Quantum Hardware Engineer', status: 'online' }],
          cursors: []
        }),
        stderr: '',
        exitCode: 0,
        signal: null,
        durationMs: 18
      }
    }

    const stateRoot = path.join(tmpDir, 'state')
    const sessionPaths = {
      liepin: path.join(stateRoot, 'liepin-operations', 'session.json'),
      boss: path.join(stateRoot, 'boss-operations', 'session.json'),
      zhilian: path.join(stateRoot, 'zhilian-operations', 'session.json'),
      '51job': path.join(stateRoot, '51job-operations', 'session.json')
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: tmpDir,
      platformStateRoot: stateRoot,
      liepinSessionPath: sessionPaths.liepin,
      platformSessionPaths: sessionPaths,
      skip51jobTokenExchange: true,
      zhiyuOrigin: 'https://zhiyu.example.com',
      secretStoreOptions: { mode: 'memory' },
      cliExecutor: fakeCliExecutor,
      fetchImpl: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        if (url.endsWith('/api/skill/call') && body.tool === 'screening_search_reviewers') {
          const q = String(body.arguments?.q ?? '')
          if (q === 'UniqueRev') {
            return jsonResp({
              structuredContent: {
                reviewers: [
                  {
                    userId: 'rev-u1',
                    name: 'UniqueRev',
                    department: 'R&D',
                    title: 'Principal',
                    employeeNo: 'E001'
                  }
                ]
              }
            })
          }
          return jsonResp({
            structuredContent: {
              reviewers: [
                { userId: 'rev-a1', name: 'AmbigRev', department: 'DeptA', title: 'Lead', employeeNo: 'E002' },
                { userId: 'rev-a2', name: 'AmbigRev', department: 'DeptB', title: 'Lead', employeeNo: 'E003' }
              ]
            }
          })
        }
        return jsonResp({ ok: true })
      }
    })

    const toolMap = new Map(
      createRecruitingDshTools(host, createFallbackDshToolsModule()).map((t) => [t.name, t])
    )
    const ua = 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36'
    await host.coordinator.syncFromBrowserSnapshot('liepin', {
      url: 'https://lpt.liepin.com/recommend',
      userAgent: ua,
      cookies: [
        { name: 'UniqueKey', value: 'uk-test-254', domain: '.liepin.com', httpOnly: true, secure: true },
        { name: 'XSRF-TOKEN', value: 'xsrf-test-254', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
      ]
    })
    await host.coordinator.syncFromBrowserSnapshot('boss', {
      url: 'https://www.zhipin.com/web/boss/recommend',
      userAgent: ua,
      cookies: [
        { name: 'wt2', value: 'wt2-test-254', domain: '.zhipin.com', httpOnly: true, secure: true },
        { name: 'bst', value: 'bst-test-254', domain: '.zhipin.com', httpOnly: true, secure: true },
        { name: '__zp_stoken__', value: 'stoken-test-254', domain: '.zhipin.com', httpOnly: false, secure: true }
      ]
    })
    await host.coordinator.syncFromBrowserSnapshot('zhilian', {
      url: 'https://rd6.zhaopin.com/app/index',
      userAgent: ua,
      cookies: [
        { name: 'at', value: 'at-test-254', domain: '.zhaopin.com', httpOnly: true, secure: true },
        { name: 'rt', value: 'rt-test-254', domain: '.zhaopin.com', httpOnly: true, secure: true },
        { name: 'x-zp-device-id', value: 'dev-254', domain: '.zhaopin.com', httpOnly: false, secure: true },
        { name: 'x-zp-device-sn', value: 'sn-254', domain: '.zhaopin.com', httpOnly: false, secure: true }
      ]
    })
    await host.coordinator.syncFromBrowserSnapshot('51job', {
      url: 'https://ehire.51job.com/MainLogin.aspx',
      userAgent: ua,
      cookies: [
        { name: 'FormalT', value: 'formalt-test-254', domain: '.51job.com', httpOnly: true, secure: true },
        { name: 'kagi', value: 'kagi-test-254', domain: '.51job.com', httpOnly: true, secure: true }
      ]
    })

    // 1. recruit_channel_accounts
    await executeAndAssertOutputSchema(toolMap, 'recruit_channel_accounts', {})
    await executeAndAssertOutputSchema(toolMap, 'recruit_channel_accounts', { platform: 'zhilian' })

    // 2. recruit_job_prompt_save + recruit_job_prompt_get (including autoPushSummary)
    const savedPrompt = await executeAndAssertOutputSchema<{ jobKey: string }>(
      toolMap,
      'recruit_job_prompt_save',
      {
        jobTitle: 'Quantum Hardware Engineer',
        prompt: 'Require cryogenic measurement and FPGA hardware experience.',
        calibrationStatus: 'calibrated',
        platformKeywords: { zhilian: ['cryogenic'], boss: ['FPGA'] }
      }
    )
    await host.jobPromptStore.upsert({
      jobKey: savedPrompt.jobKey,
      platform: 'all',
      jobTitle: 'Quantum Hardware Engineer',
      prompt: 'Require cryogenic measurement and FPGA hardware experience.',
      calibrationStatus: 'calibrated',
      autoPushConfig: {
        enabled: true,
        reviewerIds: ['rev-u1'],
        reviewerProfiles: [
          { userId: 'rev-u1', name: 'UniqueRev', department: 'R&D', title: 'Principal', employeeNo: 'E001' }
        ],
        recommendedJobTitle: 'Quantum Hardware Engineer'
      }
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_job_prompt_get', {})
    await executeAndAssertOutputSchema(toolMap, 'recruit_job_prompt_get', {
      jobTitle: 'Quantum Hardware Engineer'
    })

    // 3. recruit_workbench_import_resumes (real file in tmpDir)
    const importFile = path.join(tmpDir, 'import-cand-1.json')
    await fs.writeFile(
      importFile,
      JSON.stringify({
        platform: 'zhilian',
        uid: 'zl-imp-101',
        name: 'CandImportOne',
        jobTitle: 'Quantum Hardware Engineer',
        fullText: 'Synthetic resume full text mentioning FPGA hardware design and low-noise circuits.'
      }),
      'utf8'
    )
    await executeAndAssertOutputSchema(toolMap, 'recruit_workbench_import_resumes', {
      platform: 'zhilian',
      paths: [importFile],
      jobTitle: 'Quantum Hardware Engineer'
    })

    // Seed second candidate with unlockedContact & onlineResumeExport for calibration tools
    const pdfFixture = await createSamplePdf(tmpDir, 'cal-export.pdf', 'cal-export-1')
    await seedPoolCandidate(host, {
      platform: 'zhilian',
      uid: 'zl-imp-102',
      name: 'CandImportTwo',
      jobTitle: 'Quantum Hardware Engineer',
      fullText: 'Synthetic second candidate resume mentioning FPGA hardware design.',
      phone: '13800009876',
      email: 'cand.two@example.test'
    })
    await host.talentPoolStore.archiveOnlineResumeExport({
      platform: 'zhilian',
      uid: 'zl-imp-102',
      localPath: pdfFixture.filePath,
      filename: 'cal-export.pdf',
      format: 'pdf',
      source: 'zhilian_official_save_local',
      containsContactInfo: true
    })

    // 4. recruit_round_save_review (merge + replace)
    await executeAndAssertOutputSchema(toolMap, 'recruit_round_save_review', {
      roundId: 'round-item-254',
      platform: 'zhilian',
      jobContext: { key: 'job-254', title: 'Quantum Hardware Engineer' },
      candidates: [
        {
          uid: 'zl-imp-101',
          name: 'CandImportOne',
          decision: 'recommend',
          score: 88.6,
          summary: 'Strong FPGA hardware design background.',
          evidence: [{ claim: 'FPGA', sourceQuote: 'FPGA hardware design' }],
          gaps: []
        }
      ],
      mergeMode: 'merge'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_round_save_review', {
      roundId: 'round-item-254',
      platform: 'zhilian',
      jobContext: { key: 'job-254', title: 'Quantum Hardware Engineer' },
      candidates: [
        {
          uid: 'zl-imp-102',
          name: 'CandImportTwo',
          decision: 'review',
          score: 76,
          summary: 'Partial match on FPGA.',
          evidence: [{ claim: 'FPGA', sourceQuote: 'FPGA hardware design' }],
          gaps: ['Missing cryogenic detail']
        }
      ],
      mergeMode: 'merge'
    })

    // 5. recruit_calibration_list + recruit_calibration_get (single, multi, not-found)
    await executeAndAssertOutputSchema(toolMap, 'recruit_calibration_list', {
      platform: 'zhilian'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_calibration_get', {
      uid: 'zl-imp-102',
      platform: 'zhilian'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_calibration_get', {
      uids: ['zl-imp-101', 'zl-imp-102'],
      platform: 'zhilian'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_calibration_get', {
      uid: 'nonexistent-uid-254',
      platform: 'zhilian'
    })

    // 6. recruit_zhiyu_reviewers (unauth, unique, ambiguous)
    await executeAndAssertOutputSchema(toolMap, 'recruit_zhiyu_reviewers', { query: 'UniqueRev' })
    await seedZhiyuAuth(host)
    await executeAndAssertOutputSchema(toolMap, 'recruit_zhiyu_reviewers', { query: 'UniqueRev' })
    await executeAndAssertOutputSchema(toolMap, 'recruit_zhiyu_reviewers', { query: 'AmbigRev' })

    // 7. recruit_cli_update (check mode)
    await executeAndAssertOutputSchema(toolMap, 'recruit_cli_update', { execute: false })

    // 8. Beisen tools (list_actions, describe, call hard-blocked Offer write, web_status, search_screener, screen_candidate history, interview_summary watch lifecycle)
    await executeAndAssertOutputSchema(toolMap, 'recruit_beisen_list_actions', {
      workflow: 'interview'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_beisen_describe', {
      action: 'ArrangeSingleInterview'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_beisen_call', {
      action: 'CreateOfferInfo',
      params: {},
      executeWrite: true,
      confirmedByUser: true,
      purpose: 'contract check'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_beisen_web_status', {
      verifyLive: false
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_beisen_web_search_screener', {
      keyword: 'TestScreener'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_beisen_web_screen_candidate', {
      mode: 'history',
      applyId: '00000000-0000-0000-0000-000000000254'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_beisen_interview_summary', {
      action: 'list_watches'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_beisen_interview_summary', {
      action: 'schedule_watch',
      applyId: '00000000-0000-0000-0000-000000000254',
      interviewEndTime: '2026-12-20T15:00:00',
      candidateName: 'CandWatch',
      jobTitle: 'Quantum Hardware Engineer'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_beisen_interview_summary', {
      action: 'cancel_watch',
      applyId: '00000000-0000-0000-0000-000000000254'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_beisen_offer_meta', {
      action: 'page_info'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_beisen_offer_list', {
      action: 'list_by_apply',
      applyId: '00000000-0000-0000-0000-000000000254',
      applicantId: '00000000-0000-0000-0000-000000000255'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_beisen_offer_draft', {
      action: 'create',
      offerType: 'intern',
      applyId: '00000000-0000-0000-0000-000000000254',
      applicantId: '00000000-0000-0000-0000-000000000255',
      execute: false
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_beisen_offer_preview', {
      action: 'letter_vars',
      offerId: '00000000-0000-0000-0000-000000000256'
    })
    await executeAndAssertOutputSchema(toolMap, 'recruit_beisen_offer_action', {
      action: 'send_offer',
      offerId: '00000000-0000-0000-0000-000000000256',
      applyId: '00000000-0000-0000-0000-000000000254',
      execute: false
    })

    // 9. recruit_dingtalk_ask_hm (preview mode, 0 network)
    await executeAndAssertOutputSchema(toolMap, 'recruit_dingtalk_ask_hm', {
      targetType: 'dm',
      staffIds: ['staff-test-254'],
      jobTitle: 'Quantum Hardware Engineer',
      questions: ['Confirm mandatory FPGA requirement?'],
      execute: false
    })

    // 10. Representative CLI tools across all 4 platforms (success + failure branches)
    await executeAndAssertOutputSchema(toolMap, 'recruit_liepin_whoami', {})
    await executeAndAssertOutputSchema(toolMap, 'recruit_liepin_cursors', {})
    await executeAndAssertOutputSchema(toolMap, 'recruit_channel_whoami', { platform: 'boss' })
    await executeAndAssertOutputSchema(toolMap, 'recruit_channel_jobs', { platform: 'zhilian' })
    await executeAndAssertOutputSchema(toolMap, 'recruit_channel_quota', { platform: '51job' })
    await executeAndAssertOutputSchema(toolMap, 'recruit_channel_cursors', { platform: 'zhilian' })
    await executeAndAssertOutputSchema(toolMap, 'recruit_channel_greet', {
      platform: 'boss',
      uid: '999001',
      execute: false
    })
    host.dispose()
  })
})
