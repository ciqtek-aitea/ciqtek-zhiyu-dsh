import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CANDIDATE_BUSINESS_LIMIT_CODES,
  ConfigStore,
  JobPromptStore,
  NodeCliRunner,
  classifyPlatformSignal,
  createRecruitingHostPlugin,
  extractLivePlatformJobs,
  projectRecruitingJobsOutput,
  type ChannelReconcileStaleLockResult
} from '../src/host/index.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-item284-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

interface StubZhilianCall {
  subcommand: string
  args: string[]
  inputPayload: Record<string, unknown> | null
  reviewPayload: Record<string, unknown> | null
}

async function createZhilianHydrationStubCli(rootDir: string): Promise<{
  skillsPath: string
  readCalls: () => Promise<StubZhilianCall[]>
}> {
  const skillsPath = path.join(rootDir, 'mock-skills')
  const cliPath = path.join(skillsPath, 'packages', 'zhilian', 'bin', 'recruit-zhilian.mjs')
  const logPath = path.join(rootDir, 'zhilian-calls.ndjson')
  await fs.mkdir(path.dirname(cliPath), { recursive: true })

  const stubCode = `#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const sub = args[0] || ''
const logPath = ${JSON.stringify(logPath)}

function readFlag(flag) {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null
}

const wsDir = readFlag('--workspace') || process.cwd()
const inputPath = readFlag('--input')
const outPath = readFlag('--out')
let inputPayload = null
let reviewPayload = null
if (inputPath && fs.existsSync(inputPath)) {
  try {
    inputPayload = JSON.parse(fs.readFileSync(inputPath, 'utf8'))
    if (inputPayload && typeof inputPayload.reviewFile === 'string') {
      const revAbs = path.isAbsolute(inputPayload.reviewFile)
        ? inputPayload.reviewFile
        : path.resolve(wsDir, inputPayload.reviewFile)
      if (fs.existsSync(revAbs)) {
        reviewPayload = JSON.parse(fs.readFileSync(revAbs, 'utf8'))
      }
    }
  } catch {
    inputPayload = null
  }
}

fs.appendFileSync(
  logPath,
  JSON.stringify({ subcommand: sub, args, inputPayload, reviewPayload }) + '\\n',
  'utf8'
)

if (sub === 'whoami') {
  console.log(JSON.stringify({
    ok: true,
    data: {
      identity: { userId: 'zl_acc_dynamic_01', userName: '动态招聘专员' },
      accountId: 'zl_acc_dynamic_01'
    }
  }))
  process.exit(0)
}

if (sub === 'quota') {
  console.log(JSON.stringify({
    ok: true,
    data: {
      scenes: [
        { scene: 'talent', total: 100, used: 10, unused: 90 },
        { scene: 'searchChat', total: 80, used: 5, unused: 75 },
        { scene: 'chat', total: 50, used: 0, unused: 50 },
        { scene: 'registrationShareReward', total: 0, used: 0, unused: 0 },
        { scene: 'freeTalentWhite', total: 0, used: 0, unused: 0 },
        { scene: 'freelyChat', total: 0, used: 0, unused: 0 },
        { scene: 'aiProxyChat', total: 0, used: 0, unused: 0 }
      ]
    }
  }))
  process.exit(0)
}

if (sub === 'recommend') {
  const jobNumber =
    (inputPayload && inputPayload.scope && inputPayload.scope.jobNumber) ||
    (inputPayload && inputPayload.jobNumber) ||
    'CC_NEW_CAMPUS_999'
  const out = {
    ok: true,
    data: {
      jobNumber,
      list: [
        {
          userMasterId: 'u_campus_2026_1',
          resumeNumber: 'res_campus_2026_1',
          userName: '张校招',
          jobNumber
        }
      ]
    }
  }
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, JSON.stringify(out, null, 2), 'utf8')
  }
  console.log(JSON.stringify(out))
  process.exit(0)
}

if (sub === 'greet') {
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, JSON.stringify({ plan: true, inputPayload }, null, 2), 'utf8')
  }
  console.log(JSON.stringify({ ok: true, data: { greeted: true, roleKey: inputPayload?.roleKey ?? null } }))
  process.exit(0)
}

console.log(JSON.stringify({ ok: true, data: {} }))
process.exit(0)
`
  await fs.writeFile(cliPath, stubCode, { encoding: 'utf8', mode: 0o755 })

  return {
    skillsPath,
    readCalls: async () => {
      try {
        const raw = await fs.readFile(logPath, 'utf8')
        return raw
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as StubZhilianCall)
      } catch {
        return []
      }
    }
  }
}

describe('Item #284 Phase 2B: Dynamic 4-Platform Job Metadata, Zero-Static-Config Zhilian Hydration & Tier C Dead-PID Two-Step Settle', () => {
  describe('1. Dynamic zero-static-config Zhilian hydration & legacy requirementsFile compatibility', () => {
    it('hydrates newly-published unlisted Zhilian job with roleKey=dsh-direct and explicit recruitmentType with ZERO static 岗位登记.json / 当前配置.json files', async () => {
      const root = await makeTempDir('dsh-zl-dynamic-')
      const ws = path.join(root, 'ws')
      await fs.mkdir(ws, { recursive: true })
      const stub = await createZhilianHydrationStubCli(root)
      const runner = new NodeCliRunner({
        recruitingSkillsPath: stub.skillsPath,
        hrWorkspace: ws,
        nodeBinaryPath: process.execPath
      })

      // Seed sourcing context via recommend (NO 当前配置.json, NO 岗位登记.json!)
      const recRes = await runner.channelRecommend('zhilian', {
        jobId: 'CC_DYNAMIC_CAMPUS_2026',
        workspaceDir: ws
      })
      expect(recRes.ok).toBe(true)

      const greetRes = await runner.channelGreet('zhilian', {
        input: {
          uid: 'u_campus_2026_1',
          jobNumber: 'CC_DYNAMIC_CAMPUS_2026',
          recruitmentType: 'campus',
          message: '您好，看到您的校园研究经历非常契合我们2026届量子仪器研发岗，欢迎沟通！'
        },
        execute: false,
        workspaceDir: ws
      })
      expect(greetRes.ok).toBe(true)

      const calls = await stub.readCalls()
      const greetCall = calls.find((c) => c.subcommand === 'greet')
      expect(greetCall).toBeDefined()
      expect(greetCall!.inputPayload?.roleKey).toBe('dsh-direct')
      expect(greetCall!.inputPayload?.recruitmentType).toBe('campus')
      expect(greetCall!.inputPayload?.accountId).toBe('zl_acc_dynamic_01')
      expect(greetCall!.reviewPayload?.roleKey).toBe('dsh-direct')
      expect(greetCall!.reviewPayload?.recruitmentType).toBe('campus')
      expect(greetCall!.reviewPayload?.requirementsFile).toBeUndefined()
    }, 15_000)

    it('hydrates legacy custom roleKey requirementsFile SHA-256 + experienceEvidenceVerified=true (both explicit roleKey and optional rolesFile lookup), eliminating ROLE_POLICY_EVIDENCE_MISMATCH', async () => {
      const root = await makeTempDir('dsh-zl-legacy-')
      const ws = path.join(root, 'ws')
      const reqRel = path.join('招聘配置', 'zhilian', 'roles', 'quantum-sales.md')
      const reqContent = '# 量子仪器销售经理要求\n- 统招本科及以上\n- 2年以上科学仪器销售经验\n'
      const expectedSha = createHash('sha256').update(reqContent, 'utf8').digest('hex')

      await fs.mkdir(path.dirname(path.join(ws, reqRel)), { recursive: true })
      await fs.writeFile(path.join(ws, reqRel), reqContent, 'utf8')
      await writeJson(path.join(ws, '招聘配置', 'zhilian', '岗位登记.json'), {
        roles: [
          { jobNumber: 'CC_LEGACY_BOUND_01', roleKey: 'quantum-sales' }
        ]
      })
      await writeJson(path.join(ws, '招聘配置', 'zhilian', '当前配置.json'), {
        accountId: 'zl_acc_legacy_01',
        rolesFile: '招聘配置/zhilian/岗位登记.json',
        paths: {
          contactLedger: '招聘档案/zhilian/沟通台账.json'
        },
        roleInputs: {
          'quantum-sales': {
            requirementsFile: reqRel
          }
        }
      })

      const stub = await createZhilianHydrationStubCli(root)
      const runner = new NodeCliRunner({
        recruitingSkillsPath: stub.skillsPath,
        hrWorkspace: ws,
        nodeBinaryPath: process.execPath
      })

      // Case A: Explicit roleKey matching cfg.roleInputs -> hydrates requirementsFile, SHA-256, experienceEvidenceVerified=true
      await runner.channelRecommend('zhilian', { jobId: 'CC_LEGACY_BOUND_01', workspaceDir: ws })
      const explicitRes = await runner.channelGreet('zhilian', {
        input: {
          uid: 'u_campus_2026_1',
          jobNumber: 'CC_LEGACY_BOUND_01',
          roleKey: 'quantum-sales',
          message: '您好，看到您的科学仪器销售履历与我们岗位高度匹配，期待进一步沟通！'
        },
        execute: false,
        workspaceDir: ws
      })
      expect(explicitRes.ok).toBe(true)

      // Case B: Omitted roleKey on jobNumber listed in rolesFile -> cleanly auto-hydrates custom binding too
      const autoMappedRes = await runner.channelGreet('zhilian', {
        input: {
          uid: 'u_campus_2026_1',
          jobNumber: 'CC_LEGACY_BOUND_01',
          message: '您好，看到您的背景与我们量子仪器销售岗位非常契合，请问近期方便沟通吗？'
        },
        execute: false,
        workspaceDir: ws
      })
      expect(autoMappedRes.ok).toBe(true)

      // Case C: Newly published jobNumber NOT in rolesFile -> falls back seamlessly to dsh-direct without error
      await runner.channelRecommend('zhilian', { jobId: 'CC_BRAND_NEW_UNLISTED', workspaceDir: ws })
      const unlistedRes = await runner.channelGreet('zhilian', {
        input: {
          uid: 'u_campus_2026_1',
          jobNumber: 'CC_BRAND_NEW_UNLISTED',
          message: '您好，看到您的履历与我们新发布岗位非常匹配，期待与您进一步交流！'
        },
        execute: false,
        workspaceDir: ws
      })
      expect(unlistedRes.ok).toBe(true)

      const calls = (await stub.readCalls()).filter((c) => c.subcommand === 'greet')
      expect(calls).toHaveLength(3)

      // Verify Case A
      expect(calls[0]!.inputPayload?.roleKey).toBe('quantum-sales')
      expect(calls[0]!.reviewPayload?.requirementsFile).toBe(reqRel)
      expect(calls[0]!.reviewPayload?.requirementsSha256).toBe(expectedSha)
      expect(calls[0]!.reviewPayload?.experienceEvidenceVerified).toBe(true)

      // Verify Case B
      expect(calls[1]!.inputPayload?.roleKey).toBe('quantum-sales')
      expect(calls[1]!.reviewPayload?.requirementsFile).toBe(reqRel)
      expect(calls[1]!.reviewPayload?.requirementsSha256).toBe(expectedSha)
      expect(calls[1]!.reviewPayload?.experienceEvidenceVerified).toBe(true)

      // Verify Case C
      expect(calls[2]!.inputPayload?.roleKey).toBe('dsh-direct')
      expect(calls[2]!.reviewPayload?.roleKey).toBe('dsh-direct')
      expect(calls[2]!.reviewPayload?.requirementsFile).toBeUndefined()
    }, 15_000)
  })

  describe('2. CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE classification', () => {
    it('classifies CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE as business_error (isRiskBlocked=false, isAuthLost=false), never workspace_or_config', () => {
      expect(CANDIDATE_BUSINESS_LIMIT_CODES.has('CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE')).toBe(true)

      for (const exitCode of [3, 1] as const) {
        const payload = {
          ok: false,
          status: 'blocked',
          error: {
            code: 'CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE',
            message: '候选人为应届/校园求职状态，不接受社招岗位沟通'
          }
        }
        const sig = classifyPlatformSignal('zhilian', JSON.stringify(payload), exitCode, payload)
        expect(sig.category).toBe('business_error')
        expect(sig.kind).toBe('business_error')
        expect(sig.isRiskBlocked).toBe(false)
        expect(sig.isAuthLost).toBe(false)
        expect(sig.code).toBe('CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE')
      }

      // Also verify fallback text detection when payload lacks top-level error.code
      const reasonPayload = {
        ok: false,
        status: 'blocked',
        reasons: [{ code: 'CANDIDATE_NOT_OPEN_FOR_SOCIAL_ROLE', message: 'campus-only candidate' }]
      }
      const sigFallback = classifyPlatformSignal(
        'zhilian',
        JSON.stringify(reasonPayload),
        3,
        reasonPayload
      )
      expect(sigFallback.category).toBe('business_error')
      expect(sigFallback.isRiskBlocked).toBe(false)
      expect(sigFallback.isAuthLost).toBe(false)

      // OPERATION_ABORTED (pre-HTTP notSent abort from BOSS/Zhilian) must also classify cleanly as business_error
      for (const platform of ['boss', 'zhilian'] as const) {
        const abortPayload = {
          ok: false,
          status: 'failed',
          error: {
            code: 'OPERATION_ABORTED',
            message: '操作在发出外部请求前已收到中断信号并安全取消（账号锁已释放）'
          }
        }
        const abortSig = classifyPlatformSignal(platform, JSON.stringify(abortPayload), 1, abortPayload)
        expect(abortSig.category).toBe('business_error')
        expect(abortSig.isRiskBlocked).toBe(false)
        expect(abortSig.isAuthLost).toBe(false)
        expect(abortSig.code).toBe('OPERATION_ABORTED')
      }
    })
  })

  describe('3. Dynamic 4-platform live job metadata extraction & JobPromptStore disambiguation', () => {
    it('extracts recruitmentType and jobTypeCode dynamically across Zhilian / Liepin / BOSS / 51job without static files', () => {
      const zhilianJobs = extractLivePlatformJobs('zhilian', {
        jobs: [
          { jobNumber: 'ZL_C1', jobTitle: '2026届光学研发工程师', jobNature: '全职' },
          { jobNumber: 'ZL_I1', jobTitle: '算法实习生', jobNature: '实习' },
          { jobNumber: 'ZL_S1', jobTitle: '高级嵌入式工程师', jobNature: '全职' }
        ]
      })
      expect(zhilianJobs.map((j) => [j.jobId, j.recruitmentType, j.jobTypeCode])).toEqual([
        ['ZL_C1', 'campus', '全职'],
        ['ZL_I1', 'internship', '实习'],
        ['ZL_S1', 'social', '全职']
      ])

      const liepinJobs = extractLivePlatformJobs('liepin', {
        items: [
          { ejobId: 'LP_C1', jobTitle: '研发工程师', ejobType: 'campus', jobTypeCode: 'CAMPUS' },
          { ejobId: 'LP_S1', jobTitle: '研发工程师', ejobType: 'social', jobTypeCode: 'SOCIAL' }
        ]
      })
      expect(liepinJobs.map((j) => [j.jobId, j.recruitmentType, j.jobTypeCode])).toEqual([
        ['LP_C1', 'campus', 'CAMPUS'],
        ['LP_S1', 'social', 'SOCIAL']
      ])

      const bossJobs = extractLivePlatformJobs('boss', {
        jobs: [
          { encryptJobId: 'BS_I1', jobName: 'FPGA开发', jobTypeId: 4 },
          { encryptJobId: 'BS_C1', jobName: '硬件工程师', jobTypeId: 5 },
          { encryptJobId: 'BS_S1', jobName: '硬件工程师', jobTypeId: 0 }
        ]
      })
      expect(bossJobs.map((j) => [j.jobId, j.recruitmentType, j.jobTypeCode])).toEqual([
        ['BS_I1', 'internship', '4'],
        ['BS_C1', 'campus', '5'],
        ['BS_S1', 'social', '0']
      ])

      const job51Jobs = extractLivePlatformJobs('51job', {
        list: [
          { jobId: 'J51_C1', jobName: '精密机械工程师', recruitmentType: 'campus', jobTypeCode: '02' },
          { jobId: 'J51_S1', jobName: '精密机械工程师', recruitmentType: 'social', jobTypeCode: '01' }
        ]
      })
      expect(job51Jobs.map((j) => [j.jobId, j.recruitmentType, j.jobTypeCode])).toEqual([
        ['J51_C1', 'campus', '02'],
        ['J51_S1', 'social', '01']
      ])

      // projectRecruitingJobsOutput preserves recruitmentType / jobTypeCode / roleKey and never cross-matches ID-bound prompts across same-title jobs
      const projected = projectRecruitingJobsOutput(
        {
          ok: true,
          exitCode: 0,
          category: 'success',
          data: {
            platform: 'zhilian',
            configuredJobPrompts: [
              {
                jobKey: 'zhilian:ZL_SOCIAL_1',
                platform: 'zhilian',
                jobId: 'ZL_SOCIAL_1',
                jobTitle: '光学研发工程师',
                prompt: '社招专属提示词：要求3年以上工程量产经验'
              }
            ],
            jobs: [
              {
                jobNumber: 'ZL_SOCIAL_1',
                title: '光学研发工程师',
                jobNature: '全职',
                roleKey: 'optics-social'
              },
              {
                jobNumber: 'ZL_CAMPUS_2',
                title: '光学研发工程师',
                recruitmentType: 'campus',
                jobTypeCode: 'CAMPUS'
              }
            ]
          },
          errorCode: null,
          errorMessage: null,
          signal: { exitCode: 0, category: 'success', kind: 'none', isRiskBlocked: false, isAuthLost: false },
          durationMs: 40
        },
        { platform: 'zhilian' }
      ) as {
        data: {
          jobs: Array<{
            jobNumber: string
            recruitmentType: string
            jobTypeCode: string | null
            roleKey: string | null
            promptConfigured: boolean
            jobPrompt?: string
          }>
        }
      }

      expect(projected.data.jobs).toHaveLength(2)
      expect(projected.data.jobs[0]).toMatchObject({
        jobNumber: 'ZL_SOCIAL_1',
        recruitmentType: 'social',
        jobTypeCode: '全职',
        roleKey: 'optics-social',
        promptConfigured: true
      })
      expect(projected.data.jobs[1]).toMatchObject({
        jobNumber: 'ZL_CAMPUS_2',
        recruitmentType: 'campus',
        jobTypeCode: 'CAMPUS',
        roleKey: null,
        promptConfigured: false
      })
      expect(projected.data.jobs[1]!.jobPrompt).toBeUndefined()
    })

    it('disambiguates same-title social vs campus jobs by jobId in JobPromptStore while preserving legacy title-only prompt compatibility', async () => {
      const ws = await makeTempDir('dsh-jps-disambig-')
      const configStore = new ConfigStore({ hrWorkspace: ws })
      const store = new JobPromptStore({ configStore })

      // Save a social prompt bound to jobId=ZL_SOCIAL_100
      await store.upsert({
        platform: 'zhilian',
        jobId: 'ZL_SOCIAL_100',
        jobTitle: '硬件工程师',
        prompt: '社招硬件工程师提示词'
      })

      // Reconcile TWO live jobs with the EXACT SAME title ("硬件工程师") — one social, one campus
      await store.reconcileLiveJobs('zhilian', [
        {
          platform: 'zhilian',
          jobId: 'ZL_SOCIAL_100',
          jobTitle: '硬件工程师',
          recruitmentType: 'social',
          jobTypeCode: '全职'
        },
        {
          platform: 'zhilian',
          jobId: 'ZL_CAMPUS_200',
          jobTitle: '硬件工程师',
          recruitmentType: 'campus',
          jobTypeCode: '校招'
        }
      ])

      // listAvailableJobs MUST keep BOTH distinct jobs (never collapsing campus into social!)
      const available = await store.listAvailableJobs({ platform: 'zhilian' })
      expect(available.filter((j) => j.jobTitle === '硬件工程师')).toHaveLength(2)
      const campusEntry = available.find((j) => j.jobId === 'ZL_CAMPUS_200')
      expect(campusEntry).toBeDefined()
      expect(campusEntry!.recruitmentType).toBe('campus')
      expect(campusEntry!.hasPrompt).toBe(false)

      // resolveForJob for campus jobId MUST NOT inherit social jobId's prompt
      const resolvedCampus = await store.resolveForJob({
        platform: 'zhilian',
        jobId: 'ZL_CAMPUS_200',
        jobTitle: '硬件工程师'
      })
      expect(resolvedCampus.hasPrompt).toBe(false)

      // Backward compatibility: legacy title-only saved prompt (jobId: null) still resolves for a new jobId
      await store.upsert({
        platform: 'zhilian',
        jobId: null,
        jobTitle: '测试工程师',
        prompt: '历史标题级通用提示词'
      })
      const resolvedLegacy = await store.resolveForJob({
        platform: 'zhilian',
        jobId: 'ZL_NEW_300',
        jobTitle: '测试工程师'
      })
      expect(resolvedLegacy.hasPrompt).toBe(true)
      expect(resolvedLegacy.matched?.prompt).toBe('历史标题级通用提示词')
    })
  })

  describe('4. Tier C dead-PID two-step confirm-settle redlines & audited execution', () => {
    it('enforces all 4 redlines and executes audited BOSS --settle confirmed-not-sent --evidence ... --execute on verified dead lock', async () => {
      const root = await makeTempDir('dsh-tierc-settle-')
      const ws = path.join(root, 'ws')
      const stateRoot = path.join(root, 'state')
      const skillsDir = path.join(root, 'skills')
      const liepinCli = path.join(skillsDir, 'packages', 'liepin', 'bin', 'recruit-liepin.mjs')
      await fs.mkdir(path.dirname(liepinCli), { recursive: true })
      await fs.writeFile(liepinCli, '// mock\n', 'utf8')

      const cliCalls: Array<{ platform: string; args: string[] }> = []
      const livePids = new Set<number>([666666])
      let mockReadOnlyConfirmed: boolean = false
      let mockHistoryCount: number = 0

      let capturedEvidenceJson: Record<string, unknown> | null = null

      const plugin = createRecruitingHostPlugin({
        hrWorkspace: ws,
        recruitingSkillsPath: skillsDir,
        platformStateRoot: stateRoot,
        liepinSessionPath: path.join(stateRoot, 'liepin-operations', 'session.json'),
        secretStoreOptions: { mode: 'memory' },
        cliExecutor: async ({ args }) => {
          const entry = args[0] ?? ''
          const plat = /recruit-(liepin|boss|zhilian|51job)\.mjs/.exec(entry)?.[1] ?? 'unknown'
          const subArgs = args.slice(1)
          cliCalls.push({ platform: plat, args: subArgs })
          const isSettle = subArgs.includes('--settle')
          const evIdx = subArgs.indexOf('--evidence')
          if (evIdx >= 0 && subArgs[evIdx + 1]) {
            const rawEv = await fs.readFile(subArgs[evIdx + 1]!, 'utf8')
            capturedEvidenceJson = JSON.parse(rawEv) as Record<string, unknown>
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: isSettle
                ? {
                    settled: true,
                    disposition: subArgs[subArgs.indexOf('--settle') + 1] ?? null,
                    resolvedArchive: 'resolved/settled.json'
                  }
                : {
                    reconciled: true,
                    confirmed: mockReadOnlyConfirmed,
                    historyCount: mockHistoryCount,
                    status: mockReadOnlyConfirmed ? 'confirmed-sent' : 'confirmed-not-sent'
                  }
            }),
            stderr: ''
          }
        }
      })

      Object.defineProperty(plugin.coordinator, 'isPidAlive', {
        value: (pid: number) => livePids.has(pid)
      })

      const bossHexDir = path.join(stateRoot, 'boss-operations', 'a'.repeat(64))
      const lockPath = path.join(bossHexDir, 'account.lock')

      // --- Case 1 (Redline 1): Blind call without confirmDisposition refuses auto-clear & returns structured canConfirmSettle evidence ---
      await writeJson(lockPath, {
        requestId: 'req_tierc_greet_1',
        pid: 999111,
        startedAt: '2026-12-14T08:00:00.000Z'
      })
      await writeJson(path.join(bossHexDir, 'req_tierc_greet_1.intent.json'), {
        requestId: 'req_tierc_greet_1',
        operation: 'greet'
      })
      await writeJson(path.join(bossHexDir, 'req_tierc_greet_1.receipt.json'), {
        ok: false,
        outcome: 'unknown'
      })

      const blindRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: {}
      })
      expect(blindRes.status).toBe(200)
      const blindData = (blindRes.body as { data: ChannelReconcileStaleLockResult }).data
      expect(blindData.action).toBe('read_only_reconcile_only')
      expect(blindData.cleared).toBe(false)
      expect(blindData.refusedAutoClear).toBe(true)
      expect(blindData.needsConfirmation).toBe(true)
      expect(blindData.reasonCode).toBe('POST_DISPATCH_UNKNOWN_AUTO_CLEAR_REFUSED')
      expect(blindData.confirmed).toBe(false)
      expect(blindData.historyCount).toBe(0)
      expect(blindData.canConfirmSettle).toBe(true)
      expect(blindData.recommendedDisposition).toBe('confirmed-not-sent')
      expect(blindData.evidence).toEqual({
        requestId: 'req_tierc_greet_1',
        operation: 'greet',
        pidAlive: false,
        hasSubmission: false,
        confirmed: false,
        historyCount: 0,
        canConfirmSettle: true,
        recommendedDisposition: 'confirmed-not-sent'
      })
      expect(cliCalls).toHaveLength(1)
      expect(cliCalls[0]!.args).not.toContain('--settle')
      await expect(fs.access(lockPath)).resolves.toBeUndefined()

      // --- Case 2 (Redline 2): confirmDisposition='confirmed-not-sent' with pidAlive=true -> HTTP 409 ---
      cliCalls.length = 0
      await writeJson(lockPath, {
        requestId: 'req_tierc_live_1',
        pid: 666666,
        startedAt: '2026-12-14T08:01:00.000Z'
      })
      await writeJson(path.join(bossHexDir, 'req_tierc_live_1.intent.json'), {
        requestId: 'req_tierc_live_1',
        operation: 'greet'
      })
      const liveConfirmRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: { confirmDisposition: 'confirmed-not-sent', reason: 'try settle live pid' }
      })
      expect(liveConfirmRes.status).toBe(409)
      expect((liveConfirmRes.body as { error: { code: string } }).error.code).toBe(
        'ACCOUNT_LOCK_ACTIVE_PID'
      )
      expect(cliCalls).toHaveLength(0)

      // --- Case 3 (Redline 3): confirmDisposition='confirmed-not-sent' with hasSubmission=true -> HTTP 409 ---
      cliCalls.length = 0
      await writeJson(lockPath, {
        requestId: 'req_tierc_sub_1',
        pid: 999112,
        startedAt: '2026-12-14T08:02:00.000Z'
      })
      await writeJson(path.join(bossHexDir, 'req_tierc_sub_1.intent.json'), {
        requestId: 'req_tierc_sub_1',
        operation: 'send-message'
      })
      await writeJson(path.join(bossHexDir, 'req_tierc_sub_1.submission.json'), {
        requestId: 'req_tierc_sub_1',
        submittedAt: '2026-12-14T08:02:01.000Z'
      })
      const subConfirmRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: { confirmDisposition: 'confirmed-not-sent', reason: 'try settle submitted' }
      })
      expect(subConfirmRes.status).toBe(409)
      expect((subConfirmRes.body as { error: { code: string } }).error.code).toBe(
        'STALE_LOCK_HAS_SUBMISSION'
      )
      expect(cliCalls).toHaveLength(0)
      await expect(fs.access(lockPath)).resolves.toBeUndefined()

      // --- Case 4 (Redline 4): confirmDisposition='confirmed-not-sent' when read-only reconcile proves confirmed=true -> HTTP 409 ---
      cliCalls.length = 0
      await fs.rm(path.join(bossHexDir, 'req_tierc_sub_1.submission.json'), { force: true })
      await writeJson(lockPath, {
        requestId: 'req_tierc_sent_1',
        pid: 999113,
        startedAt: '2026-12-14T08:03:00.000Z'
      })
      await writeJson(path.join(bossHexDir, 'req_tierc_sent_1.intent.json'), {
        requestId: 'req_tierc_sent_1',
        operation: 'greet'
      })
      await writeJson(path.join(bossHexDir, 'req_tierc_sent_1.receipt.json'), {
        ok: false,
        outcome: 'unknown'
      })
      mockReadOnlyConfirmed = true
      mockHistoryCount = 1

      const conflictRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: { confirmDisposition: 'confirmed-not-sent', reason: 'mistakenly thought not sent' }
      })
      expect(conflictRes.status).toBe(409)
      expect((conflictRes.body as { error: { code: string } }).error.code).toBe(
        'STALE_LOCK_RECONCILE_CONFLICT'
      )
      // Only read-only reconcile ran; NEVER invoked --settle!
      expect(cliCalls).toHaveLength(1)
      expect(cliCalls[0]!.args).not.toContain('--settle')
      await expect(fs.access(lockPath)).resolves.toBeUndefined()

      // --- Case 5 (Audited Execution): pidAlive=false, hasSubmission=false, confirmed=false -> runs read-only reconcile + audited --settle confirmed-not-sent --evidence ... --execute ---
      cliCalls.length = 0
      mockReadOnlyConfirmed = false
      mockHistoryCount = 0

      const settleRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/boss/reconcile-stale-lock',
        body: {
          confirmDisposition: 'confirmed-not-sent',
          reason: 'HR verified 0 messages sent in BOSS chat'
        }
      })
      expect(settleRes.status).toBe(200)
      const settleData = (settleRes.body as { data: ChannelReconcileStaleLockResult }).data
      expect(settleData.action).toBe('settled_confirmed')
      expect(settleData.cleared).toBe(true)
      expect(settleData.refusedAutoClear).toBe(false)
      expect(settleData.reasonCode).toBe('CONFIRMED_SETTLED')
      expect(settleData.confirmDisposition).toBe('confirmed-not-sent')
      // First call = live read-only reconcile agreement check; second call = audited --settle --evidence --execute
      expect(cliCalls).toHaveLength(2)
      expect(cliCalls[0]!.args).not.toContain('--settle')
      expect(cliCalls[1]!.args).toEqual(
        expect.arrayContaining([
          'reconcile',
          '--request-id',
          'req_tierc_sent_1',
          '--settle',
          'confirmed-not-sent',
          '--reason',
          'HR verified 0 messages sent in BOSS chat',
          '--evidence',
          '--execute'
        ])
      )
      // Cross-repo contract (boss/cli/platform.mjs:525): --evidence MUST be a readable JSON object file
      expect(capturedEvidenceJson).toMatchObject({
        source: 'dsh-reconcile-stale-lock',
        requestId: 'req_tierc_sent_1',
        operation: 'greet',
        pidAlive: false,
        hasSubmission: false,
        confirmed: false,
        historyCount: 0
      })
      await expect(fs.access(lockPath)).rejects.toThrow()
      expect(settleData.archivedPath).toContain(`${path.sep}resolved${path.sep}`)
      await expect(fs.access(settleData.archivedPath!)).resolves.toBeUndefined()

      // --- Case 6: Non-BOSS platform (Liepin) without CLI --settle support ---
      cliCalls.length = 0
      const liepinStateDir = path.join(stateRoot, 'liepin-operations', 'account-sessions')
      const liepinStatePath = path.join(liepinStateDir, `${'b'.repeat(64)}.state.json`)
      await writeJson(liepinStatePath, {
        intents: {
          req_lp_unknown_1: {
            kind: 'greet',
            status: 'unknown',
            requestId: 'req_lp_unknown_1'
          }
        }
      })
      // 6a: confirmed-not-sent on submitted/unknown Liepin intent is hard-refused with 409 STALE_LOCK_HAS_SUBMISSION
      const liepinSubRefuseRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/liepin/reconcile-stale-lock',
        body: { confirmDisposition: 'confirmed-not-sent', reason: 'test submission guard on liepin' }
      })
      expect(liepinSubRefuseRes.status).toBe(409)
      expect((liepinSubRefuseRes.body as { error: { code: string } }).error.code).toBe(
        'STALE_LOCK_HAS_SUBMISSION'
      )
      // 6b: abandoned-no-retry on non-BOSS platform returns structured settle_unsupported without raw file deletion
      const unsupportedRes = await plugin.httpRouter.handleRequest({
        method: 'POST',
        path: '/api/recruiting/channels/liepin/reconcile-stale-lock',
        body: { confirmDisposition: 'abandoned-no-retry', reason: 'test unsupported platform' }
      })
      expect(unsupportedRes.status).toBe(200)
      const unsupportedData = (unsupportedRes.body as { data: ChannelReconcileStaleLockResult })
        .data
      expect(unsupportedData.action).toBe('settle_unsupported')
      expect(unsupportedData.cleared).toBe(false)
      expect(unsupportedData.reasonCode).toBe('SETTLE_UNSUPPORTED_FOR_PLATFORM')
      await expect(fs.access(liepinStatePath)).resolves.toBeUndefined()

      plugin.dispose()
    })
  })
})
