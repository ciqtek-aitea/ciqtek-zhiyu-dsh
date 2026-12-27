import { spawnSync } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { JobRotationStore } from '../src/host/services/job-rotation-store.js'
import { NodeCliRunner, type CommandExecutor } from '../src/host/services/node-cli-runner.js'
import { RoundProgressTracker } from '../src/host/services/round-progress-tracker.js'
import type { PlatformId } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'item771-'): Promise<string> {
  const raw = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  const real = await fs.realpath(raw)
  tempDirs.push(real)
  return real
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function resolveRealRecruitingSkillsDir(): string | null {
  const hostHome = process.env.DSH_VITEST_ORIGINAL_HOME || os.homedir()
  const candidates = [
    path.resolve(import.meta.dirname, '..', 'vendor', 'recruiting-skills'),
    process.env.RECRUITING_SKILLS_DIR,
    process.env.RECRUITING_SKILLS_PATH,
    path.join(hostHome, 'Documents', 'ChatGPT', 'recruiting-skills'),
    path.join(hostHome, 'orca', 'workspaces', 'recruiting-skills', 'main')
  ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)

  for (const cand of candidates) {
    if (
      fsSync.existsSync(path.join(cand, 'packages', 'zhilian', 'scripts', 'round-budget.mjs')) &&
      fsSync.existsSync(
        path.join(cand, 'packages', 'zhilian', 'scripts', 'source-channel-budget.mjs')
      ) &&
      fsSync.existsSync(path.join(cand, 'packages', 'zhilian', 'scripts', 'channel-quota.mjs'))
    ) {
      return cand
    }
  }
  return null
}

const REAL_SKILLS_DIR = resolveRealRecruitingSkillsDir()

async function syncPlatformCookies(
  host: ReturnType<typeof createRecruitingHostPlugin>,
  platform: PlatformId,
  accountId = 'default'
) {
  const cookies =
    platform === 'zhilian'
      ? [
          { name: 'at', value: `at-${accountId}`, domain: '.zhaopin.com', path: '/' },
          { name: 'rt', value: `rt-${accountId}`, domain: '.zhaopin.com', path: '/' },
          { name: 'x-zp-device-id', value: 'dev-771', domain: '.zhaopin.com', path: '/' },
          { name: 'x-zp-device-sn', value: 'sn-771', domain: '.zhaopin.com', path: '/' }
        ]
      : [{ name: 'wt2', value: `wt2-${accountId}`, domain: '.zhipin.com', path: '/' }]
  await host.coordinator.syncFromBrowserSnapshot(
    platform,
    {
      url:
        platform === 'zhilian'
          ? 'https://rd6.zhaopin.com/app/index'
          : 'https://www.zhipin.com/web/chat/index',
      userAgent: 'Mozilla/5.0 Chrome/134',
      cookies
    },
    accountId
  )
}

async function seedZhilianWorkspaceConfig(ws: string, accountId: string) {
  const cfgDir = path.join(ws, '招聘配置', 'zhilian')
  await fs.mkdir(cfgDir, { recursive: true })
  await fs.writeFile(
    path.join(cfgDir, '当前配置.json'),
    JSON.stringify({
      platform: 'zhilian',
      account: { expectedUserId: accountId },
      paths: {
        dataRoot: '招聘档案/zhilian',
        artifacts: '招聘档案/zhilian/runs',
        contactLedger: '招聘档案/zhilian/contact-ledger.json'
      }
    }),
    'utf8'
  )
}

interface StubCallRecord {
  subcommand: string
  args: string[]
  inputPayload?: Record<string, unknown>
  planPayload?: Record<string, unknown>
  requestId?: string
  outPath?: string
}

async function createZhilianBudgetStubCli(
  baseDir: string,
  scenes: Array<{ scene: string; total: number; used: number; unused: number }>,
  accountId: string,
  fetchedAt: string
) {
  const skillsPath = path.join(baseDir, 'stub-skills')
  const binDir = path.join(skillsPath, 'packages', 'zhilian', 'bin')
  await fs.mkdir(binDir, { recursive: true })
  const callsFile = path.join(baseDir, 'stub-calls.jsonl')
  const quotaFile = path.join(baseDir, 'stub-quota-scenes.json')
  await fs.writeFile(callsFile, '', 'utf8')
  await fs.writeFile(quotaFile, JSON.stringify(scenes), 'utf8')

  const script = `#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const sub = args[0] || ''
const getFlag = (name) => {
  const idx = args.indexOf(name)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined
}
const inputPath = getFlag('--input')
const planPath = getFlag('--plan')
const outPath = getFlag('--out')
const requestId = getFlag('--request-id')
const inputPayload = inputPath && fs.existsSync(inputPath) ? JSON.parse(fs.readFileSync(inputPath, 'utf8')) : undefined
const planPayload = planPath && fs.existsSync(planPath) ? JSON.parse(fs.readFileSync(planPath, 'utf8')) : undefined

fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ subcommand: sub, args, inputPayload, planPayload, requestId, outPath }) + '\\n')

if (sub === 'whoami') {
  console.log(JSON.stringify({ ok: true, status: 'succeeded', data: { identity: { userId: ${JSON.stringify(accountId)} }, accountId: ${JSON.stringify(accountId)} } }))
  process.exit(0)
}
if (sub === 'quota') {
  const liveScenes = JSON.parse(fs.readFileSync(${JSON.stringify(quotaFile)}, 'utf8'))
  console.log(JSON.stringify({ ok: true, status: 'succeeded', data: { fetchedAt: ${JSON.stringify(fetchedAt)}, scenes: liveScenes } }))
  process.exit(0)
}
if (sub === 'recommend') {
  const payload = {
    api: 'recommend',
    identity: { userId: ${JSON.stringify(accountId)} },
    response: {
      code: 200,
      data: {
        list: [
          {
            userId: '712903828',
            resumeNumber: 'ZL_RES_712903828',
            jobNumber: 'CC771001',
            userName: '张工'
          },
          {
            userId: '712903829',
            resumeNumber: 'ZL_RES_712903829',
            jobNumber: 'CC771001',
            userName: '陈工'
          }
        ]
      }
    }
  }
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8')
  }
  console.log(JSON.stringify({ ok: true, status: 'succeeded', data: { saved: outPath, count: 1, items: payload.response.data.list } }))
  process.exit(0)
}
if (sub === 'greet') {
  if (args.includes('--execute')) {
    console.log(JSON.stringify({ ok: true, status: 'succeeded', data: { outcome: 'confirmed', uid: planPayload?.uid || '712903828', requestId } }))
    process.exit(0)
  }
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, JSON.stringify({ ...(inputPayload || {}), source: 'recommend' }, null, 2), 'utf8')
  }
  console.log(JSON.stringify({ ok: true, status: 'succeeded', data: { mode: 'offline-plan', out: outPath } }))
  process.exit(0)
}
console.log(JSON.stringify({ ok: true, status: 'succeeded', data: {} }))
`
  await fs.writeFile(path.join(binDir, 'recruit-zhilian.mjs'), script, { mode: 0o755 })
  return {
    skillsPath,
    quotaFile,
    readCalls: async (): Promise<StubCallRecord[]> => {
      const text = await fs.readFile(callsFile, 'utf8')
      return text
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as StubCallRecord)
    }
  }
}

function runRealZhilianBudgetProbe(params: {
  skillsDir: string
  workspaceDir: string
  budgetPath: string
  scenesBefore: Array<{ scene: string; total: number; used: number; unused: number }>
  scenesAfterRecommend?: Array<{ scene: string; total: number; used: number; unused: number }>
  accountId: string
  requestId: string
  planContactLedgerFile: string
}): {
  recommendPreOk: boolean
  recommendPreError?: string
  recommendPostOk: boolean
  recommendPostStop?: string
  recommendConsumptionVerified: boolean
  searchPreOk: boolean
  searchPreError?: string
  bindingOk: boolean
  legacyV2RecommendError?: string
} {
  const roundBudgetUrl = pathToFileURL(
    path.join(params.skillsDir, 'packages', 'zhilian', 'scripts', 'round-budget.mjs')
  ).href
  const channelQuotaUrl = pathToFileURL(
    path.join(params.skillsDir, 'packages', 'zhilian', 'scripts', 'channel-quota.mjs')
  ).href
  const contactUrl = pathToFileURL(
    path.join(params.skillsDir, 'packages', 'zhilian', 'scripts', 'contact.mjs')
  ).href
  const artifactPathsUrl = pathToFileURL(
    path.join(params.skillsDir, 'packages', 'zhilian', 'scripts', 'artifact-paths.mjs')
  ).href

  const probeCode = `
import fs from 'node:fs';
import path from 'node:path';
import { checkRoundBudget, communicationReserve } from ${JSON.stringify(roundBudgetUrl)};
import { verifyCommunicationConsumption } from ${JSON.stringify(channelQuotaUrl)};
import { verifyPostContactBudget } from ${JSON.stringify(contactUrl)};
import { resolveArtifactPath } from ${JSON.stringify(artifactPathsUrl)};

const cfg = JSON.parse(process.env.ITEM771_BUDGET_PROBE);
const budget = JSON.parse(fs.readFileSync(cfg.budgetPath, 'utf8'));
const assets = { response: { data: { list: [{ list: [{ assetName: '智联币', balance: 0 }] }] } } };
const nowMs = Date.parse(budget.baselineAt || new Date().toISOString()) + 5000;

let bindingOk = true;
if (budget.accountingMode === 'source-channel-v3') {
  bindingOk =
    Boolean(budget.contactLedgerFile) &&
    path.resolve(resolveArtifactPath(budget.contactLedgerFile)) === path.resolve(resolveArtifactPath(cfg.planContactLedgerFile)) &&
    budget.accountId === cfg.accountId &&
    cfg.requestId.startsWith(budget.runId + '-');
}

let recommendPreOk = false;
let recommendPreError;
try {
  const reserve = communicationReserve(cfg.scenesBefore, 'recommend', { paymentMode: 'quick', budget });
  checkRoundBudget(cfg.scenesBefore, budget, { accountId: cfg.accountId, reserve, nowMs });
  recommendPreOk = true;
} catch (err) {
  recommendPreError = err?.code || err?.message || String(err);
}

let searchPreOk = false;
let searchPreError;
try {
  const reserve = communicationReserve(cfg.scenesBefore, 'search', { paymentMode: 'quick', budget });
  checkRoundBudget(cfg.scenesBefore, budget, { accountId: cfg.accountId, reserve, nowMs });
  searchPreOk = true;
} catch (err) {
  searchPreError = err?.code || err?.message || String(err);
}

let recommendConsumptionVerified = false;
let recommendPostOk = false;
let recommendPostStop;
if (cfg.scenesAfterRecommend) {
  const receipt = {
    action: 'greet',
    source: 'recommend',
    requestId: cfg.requestId,
    uid: '712903828',
    effectConfirmed: true,
    cashPurchaseExecuted: false,
    checkoutFallbackExecuted: false,
    quotaBefore: cfg.scenesBefore,
    quotaAfter: cfg.scenesAfterRecommend,
    assetsBefore: assets,
    assetsAfter: assets,
    writeResponse: { response: { code: 200, data: { ok: true } } },
    afterHistory: { identity: { userId: cfg.accountId } }
  };
  recommendConsumptionVerified = verifyCommunicationConsumption(receipt);
  verifyPostContactBudget(receipt, budget, cfg.accountId);
  recommendPostStop = receipt.budgetStop;
  recommendPostOk = !receipt.budgetStop && Boolean(receipt.roundBudgetAfter);
}

// Regression control: prove old page-channel-v2 falsely killed source="recommend" under search=0, talent=183
let legacyV2RecommendError;
try {
  const legacyV2 = {
    platform: 'zhilian',
    accountId: cfg.accountId,
    runId: 'legacy-v2',
    baselineAt: budget.baselineAt,
    fraction: budget.fraction,
    baseline: cfg.scenesBefore,
    accountingMode: 'page-channel-v2',
    channels: budget.channels,
    channelCaps: { recommend: Math.min(60, budget.channelCaps?.recommend ?? 54), search: Math.min(60, budget.channelCaps?.search ?? 0) },
    communicationUnitCap: Math.min(60, Math.floor((budget.channels?.union?.total ?? 183) * budget.fraction)),
    sceneCaps: {},
    reportToWorkbench: true
  };
  const reserve = communicationReserve(cfg.scenesBefore, 'recommend', { paymentMode: 'quick', budget: legacyV2 });
  checkRoundBudget(cfg.scenesBefore, legacyV2, { accountId: cfg.accountId, reserve, nowMs });
} catch (err) {
  legacyV2RecommendError = err?.code || err?.message || String(err);
}

console.log(JSON.stringify({
  recommendPreOk,
  recommendPreError,
  recommendPostOk,
  recommendPostStop,
  recommendConsumptionVerified,
  searchPreOk,
  searchPreError,
  bindingOk,
  legacyV2RecommendError
}));
`
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', probeCode], {
    cwd: params.workspaceDir,
    encoding: 'utf8',
    env: {
      ...process.env,
      ITEM771_BUDGET_PROBE: JSON.stringify({
        budgetPath: params.budgetPath,
        scenesBefore: params.scenesBefore,
        scenesAfterRecommend: params.scenesAfterRecommend,
        accountId: params.accountId,
        requestId: params.requestId,
        planContactLedgerFile: params.planContactLedgerFile
      })
    }
  })
  if (out.status !== 0) {
    throw new Error(`Real Zhilian budget probe failed (exit=${out.status}): ${out.stderr || out.stdout}`)
  }
  return JSON.parse(out.stdout.trim())
}

describe('Item #771: Final 3 live E2E bugs (Zhilian source-channel-v3 budget, Zhilian paginated reconcile, BOSS anonymous job slot merge)', () => {
  // =========================================================================
  // Bug 1 [P0]: Zhilian search=0 / talent=183 greet in recommend pool
  // =========================================================================
  it.skipIf(!REAL_SKILLS_DIR)(
    'Bug 1a [P0]: NodeCliRunner emits source-channel-v3 budget bound to requestId + contactLedgerFile; real upstream round-budget.mjs allows source="recommend" (search=0, talent=183) and strictly blocks source="search" with ROUND_BUDGET_LIMIT',
    async () => {
      const dir = await makeTempDir('item771-bug1-v3-')
      const ws = path.join(dir, 'workspace')
      const accountId = '1259392746'
      const fetchedAt = new Date().toISOString()
      await seedZhilianWorkspaceConfig(ws, accountId)

      // Exact Cai Mengqing zhilian:slot-2 quota snapshot: searchChat=0, freelyChat=0, talent=183
      const caiScenes = [
        { scene: 'talent', total: 183, used: 0, unused: 183 },
        { scene: 'searchChat', total: 0, used: 0, unused: 0 },
        { scene: 'freelyChat', total: 0, used: 0, unused: 0 },
        { scene: 'chat', total: 0, used: 0, unused: 0 },
        { scene: 'registrationShareReward', total: 0, used: 0, unused: 0 },
        { scene: 'freeTalentWhite', total: 0, used: 0, unused: 0 },
        { scene: 'aiProxyChat', total: 0, used: 0, unused: 0 },
        { scene: 'resumeDownload', total: 20, used: 0, unused: 20 }
      ]
      const { skillsPath, quotaFile, readCalls } = await createZhilianBudgetStubCli(
        dir,
        caiScenes,
        accountId,
        fetchedAt
      )

      const runner = new NodeCliRunner({
        nodeBinaryPath: process.execPath,
        recruitingSkillsPath: skillsPath,
        hrWorkspace: ws
      })

      const recRes = await runner.channelRecommend('zhilian', { jobId: 'CC771001', limit: 20 })
      expect(recRes.ok).toBe(true)

      // Real Bot invocation (no explicit requestId): NodeCliRunner mints `dsh-YYYYMMDD-<run>-<seq>`
      const greetRes = await runner.channelGreet('zhilian', {
        execute: true,
        input: {
          source: 'recommend',
          uid: '712903828',
          candidateRef: 'ZL_RES_712903828',
          jobId: 'CC771001',
          greetingText: '您好，看到您在传感硬件方向的经历非常匹配我们在招岗位，方便聊聊吗？'
        }
      })
      expect(greetRes.ok).toBe(true)

      const calls = await readCalls()
      const planCall = calls.find((c) => c.subcommand === 'greet' && c.outPath)
      const execCall = calls.find((c) => c.subcommand === 'greet' && c.args.includes('--execute'))
      expect(planCall).toBeTruthy()
      expect(execCall?.requestId).toBeTruthy()

      const roundBudgetRel = String(planCall!.inputPayload?.roundBudgetFile ?? '')
      const contactLedgerRel = String(planCall!.inputPayload?.contactLedgerFile ?? '')
      const budgetAbs = path.join(ws, roundBudgetRel)
      const budgetJson = JSON.parse(await fs.readFile(budgetAbs, 'utf8')) as {
        accountingMode?: string
        runId?: string
        contactLedgerFile?: string
        channelCaps?: { recommend: number; search: number }
      }
      expect(budgetJson.accountingMode).toBe('source-channel-v3')
      expect(budgetJson.contactLedgerFile).toBe(contactLedgerRel)
      expect(budgetJson.channelCaps).toEqual({ recommend: 54, search: 0 })
      expect(execCall!.requestId!.startsWith(`${budgetJson.runId}-`)).toBe(true)

      // Exercise REAL upstream vendor/recruiting-skills@6fbd23e round-budget.mjs + contact.mjs + channel-quota.mjs!
      const scenesAfter5 = caiScenes.map((s) =>
        s.scene === 'talent' ? { ...s, used: 5, unused: 178 } : s
      )
      const probe = runRealZhilianBudgetProbe({
        skillsDir: REAL_SKILLS_DIR!,
        workspaceDir: ws,
        budgetPath: budgetAbs,
        scenesBefore: caiScenes,
        scenesAfterRecommend: scenesAfter5,
        accountId,
        requestId: execCall!.requestId!,
        planContactLedgerFile: contactLedgerRel
      })
      expect(probe.bindingOk).toBe(true)
      // Old page-channel-v2 falsely killed source="recommend" with ROUND_BUDGET_LIMIT!
      expect(probe.legacyV2RecommendError).toBe('ROUND_BUDGET_LIMIT')
      // New source-channel-v3 allows source="recommend" pre-write + post-write reconciliation...
      expect(probe.recommendPreOk).toBe(true)
      expect(probe.recommendConsumptionVerified).toBe(true)
      expect(probe.recommendPostOk).toBe(true)
      expect(probe.recommendPostStop).toBeUndefined()
      // ...while STILL strictly blocking source="search" with ROUND_BUDGET_LIMIT!
      expect(probe.searchPreOk).toBe(false)
      expect(probe.searchPreError).toBe('ROUND_BUDGET_LIMIT')

      // Sequential 2nd greet after prior confirmed ledger record + external manual +5 talent spend:
      // MUST mint a distinct runId so real checkSourceChannels does NOT throw UNATTRIBUTED_COMMUNICATION_CONSUMPTION!
      const ledgerAbs = path.join(ws, contactLedgerRel)
      await fs.writeFile(
        ledgerAbs,
        JSON.stringify({
          platform: 'zhilian',
          records: [
            {
              accountId,
              uid: '712903828',
              action: 'greet',
              source: 'recommend',
              status: 'confirmed',
              requestId: execCall!.requestId!,
              result: path.join(ws, 'fake-prev-receipt.json'),
              resultSha256: 'deadbeef'
            }
          ]
        }),
        'utf8'
      )
      const scenesSecondGreet = caiScenes.map((s) =>
        s.scene === 'talent' ? { ...s, used: 10, unused: 173 } : s
      )
      await fs.writeFile(quotaFile, JSON.stringify(scenesSecondGreet), 'utf8')

      const greet2 = await runner.channelGreet('zhilian', {
        execute: true,
        input: {
          source: 'recommend',
          uid: '712903829',
          candidateRef: 'ZL_RES_712903829',
          jobId: 'CC771001',
          greetingText: '您好，看到您在传感硬件方向的经历非常匹配我们在招岗位，方便聊聊吗？'
        }
      })
      expect(greet2.ok).toBe(true)
      const callsAfter2 = await readCalls()
      const plan2 = callsAfter2.filter((c) => c.subcommand === 'greet' && c.outPath)[1]!
      const exec2 = callsAfter2.filter((c) => c.subcommand === 'greet' && c.args.includes('--execute'))[1]!
      const budget2Abs = path.join(ws, String(plan2.inputPayload?.roundBudgetFile))
      const budget2 = JSON.parse(await fs.readFile(budget2Abs, 'utf8')) as {
        accountingMode?: string
        runId?: string
      }
      expect(budget2.accountingMode).toBe('source-channel-v3')
      expect(budget2.runId).not.toBe(budgetJson.runId)
      const probe2 = runRealZhilianBudgetProbe({
        skillsDir: REAL_SKILLS_DIR!,
        workspaceDir: ws,
        budgetPath: budget2Abs,
        scenesBefore: scenesSecondGreet,
        scenesAfterRecommend: scenesSecondGreet.map((s) =>
          s.scene === 'talent' ? { ...s, used: 15, unused: 168 } : s
        ),
        accountId,
        requestId: exec2.requestId!,
        planContactLedgerFile: contactLedgerRel
      })
      expect(probe2.bindingOk).toBe(true)
      expect(probe2.recommendPreOk).toBe(true)
      expect(probe2.recommendPostOk).toBe(true)
      expect(probe2.searchPreOk).toBe(false)
      expect(probe2.searchPreError).toBe('ROUND_BUDGET_LIMIT')
    }
  )

  it.skipIf(!REAL_SKILLS_DIR)(
    'Bug 1b [P0]: explicit hyphen-less requestId on search=0/talent=183 safely falls back to per-scene mode (never page-channel-v2) and passes real upstream recommend budget check',
    async () => {
      const dir = await makeTempDir('item771-bug1-nodash-')
      const ws = path.join(dir, 'workspace')
      const accountId = '1259392746'
      const fetchedAt = new Date().toISOString()
      await seedZhilianWorkspaceConfig(ws, accountId)

      const caiScenes = [
        { scene: 'talent', total: 183, used: 0, unused: 183 },
        { scene: 'searchChat', total: 0, used: 0, unused: 0 },
        { scene: 'freelyChat', total: 0, used: 0, unused: 0 },
        { scene: 'chat', total: 0, used: 0, unused: 0 },
        { scene: 'registrationShareReward', total: 0, used: 0, unused: 0 },
        { scene: 'freeTalentWhite', total: 0, used: 0, unused: 0 },
        { scene: 'aiProxyChat', total: 0, used: 0, unused: 0 }
      ]
      const { skillsPath, readCalls } = await createZhilianBudgetStubCli(
        dir,
        caiScenes,
        accountId,
        fetchedAt
      )
      const runner = new NodeCliRunner({
        nodeBinaryPath: process.execPath,
        recruitingSkillsPath: skillsPath,
        hrWorkspace: ws
      })
      await runner.channelRecommend('zhilian', { jobId: 'CC771001', limit: 20 })
      const greetRes = await runner.channelGreet('zhilian', {
        execute: true,
        requestId: 'req_explicit_no_hyphen_771',
        input: {
          source: 'recommend',
          uid: '712903828',
          candidateRef: 'ZL_RES_712903828',
          jobId: 'CC771001',
          greetingText: '您好，看到您的硬件测试经历很契合，方便聊聊吗？'
        }
      })
      expect(greetRes.ok).toBe(true)
      const planCall = (await readCalls()).find((c) => c.subcommand === 'greet' && c.outPath)!
      const budgetAbs = path.join(ws, String(planCall.inputPayload?.roundBudgetFile))
      const budgetJson = JSON.parse(await fs.readFile(budgetAbs, 'utf8')) as {
        accountingMode?: string
      }
      expect(budgetJson.accountingMode).toBeUndefined()

      const probe = runRealZhilianBudgetProbe({
        skillsDir: REAL_SKILLS_DIR!,
        workspaceDir: ws,
        budgetPath: budgetAbs,
        scenesBefore: caiScenes,
        accountId,
        requestId: 'req_explicit_no_hyphen_771',
        planContactLedgerFile: String(planCall.inputPayload?.contactLedgerFile)
      })
      expect(probe.recommendPreOk).toBe(true)
    }
  )

  // =========================================================================
  // Bug 2 [P1]: Zhilian paginated reconcile & INBOX_INCOMPLETE sets inboxReconciledAtMs
  //             while genuine 401 / network / 0-session interrupt / unverified stay blocked
  // =========================================================================
  it('Bug 2 [P1]: sets inboxReconciledAtMs for Zhilian real conversations complete:false AND dispatch.mjs INBOX_INCOMPLETE pagination (even without hasMore/PARTIAL_OK), while blocking 401/network/0-session interrupt/unverified/review errors', async () => {
    const dir = await makeTempDir('item771-bug2-inbox-')
    const clock = Date.parse('2026-12-27T06:00:00Z')
    let scenario:
      | 'real_conversations_api'
      | 'inbox_incomplete_paginated_with_items'
      | 'inbox_incomplete_paginated_zero_unread'
      | 'inbox_incomplete_zero_session_abort'
      | 'conversations_bad_http_code'
      | 'auth_401'
      | 'network_read_incomplete'
      | 'unverified_fallback'
      | 'review_required' = 'real_conversations_api'

    const savedPaginatedWithItems = path.join(dir, 'zl-inbox-paginated-items.json')
    await fs.writeFile(
      savedPaginatedWithItems,
      JSON.stringify({
        platform: 'zhilian',
        accountId: 'ZL_771',
        complete: false,
        unknownUnreadSessions: 0,
        pagesFetched: 2,
        nextPageByOrigin: { recruiterInitiated: 3 },
        items: [
          {
            sessionId: 's_771_1',
            uid: '7710001',
            origin: 'recruiterInitiated',
            unreadCount: 1,
            lastSenderType: 'CANDIDATE',
            lastMessage: '您好，请问薪资范围是多少？',
            lastSendTime: clock - 60_000
          }
        ]
      }),
      'utf8'
    )

    const savedPaginatedZeroUnread = path.join(dir, 'zl-inbox-paginated-zero-unread.json')
    await fs.writeFile(
      savedPaginatedZeroUnread,
      JSON.stringify({
        platform: 'zhilian',
        accountId: 'ZL_771',
        complete: false,
        unknownUnreadSessions: 0,
        pagesFetched: 2,
        stoppedAtWatermark: true,
        nextPageByOrigin: { recruiterInitiated: 3 },
        items: []
      }),
      'utf8'
    )

    const savedZeroAbort = path.join(dir, 'zl-inbox-zero-abort.json')
    await fs.writeFile(
      savedZeroAbort,
      JSON.stringify({
        platform: 'zhilian',
        accountId: 'ZL_771',
        complete: false,
        partial: true,
        pagesFetched: 0,
        items: []
      }),
      'utf8'
    )

    const mockExec: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: { accountId: 'ZL_771', accountName: '智联大号测试' }
          }),
          stderr: ''
        }
      }
      if (args.includes('conversations')) {
        const isUnread = args.includes('--unread')
        if (scenario === 'real_conversations_api') {
          // Exact upstream `packages/zhilian/scripts/api.mjs:127` payload:
          // `exitCode: 0, ok: true, complete: false`, NO `hasMore`, NO `paginatedTruncation`, NO `PARTIAL_OK`!
          const rows = isUnread
            ? []
            : Array.from({ length: 30 }, (_, i) => ({
                userId: String(600000 + i),
                sessionId: `p2p-${600000 + i}`,
                unreadCount: 0,
                lastSenderType: 'STAFF',
                lastMsgTime: new Date(clock - i * 60_000).toISOString()
              }))
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: {
                api: 'conversations',
                identity: { userId: 'ZL_771' },
                count: rows.length,
                complete: false,
                scopeMatched: null,
                unreadConversationCount: 0,
                conversationSummaries: rows,
                response: { code: 200, data: rows }
              }
            }),
            stderr: ''
          }
        }
        if (scenario === 'conversations_bad_http_code') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: {
                api: 'conversations',
                count: 0,
                complete: false,
                conversationSummaries: [],
                response: { code: 500, data: [] }
              }
            }),
            stderr: ''
          }
        }
        if (scenario === 'auth_401') {
          return {
            exitCode: 2,
            stdout: JSON.stringify({
              ok: false,
              error: { code: 'AUTH_REQUIRED', message: 'HTTP 401 未登录', details: { authFailure: true } }
            }),
            stderr: ''
          }
        }
        if (scenario === 'network_read_incomplete') {
          return {
            exitCode: 2,
            stdout: JSON.stringify({
              ok: false,
              status: 'partial',
              data: { ok: false, nonAuthFailure: true, items: [] },
              error: {
                code: 'READ_INCOMPLETE',
                message: '网络超时中断',
                details: { category: 'partial_read_incomplete', nonAuthFailure: true }
              }
            }),
            stderr: ''
          }
        }
        if (scenario === 'unverified_fallback') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                api: 'conversations',
                complete: false,
                unknownUnreadSessions: 7,
                unreadState: 'unverified_fallback',
                nativeUnreadFallbackReason: 'UNREAD_COUNT_NULL',
                items: [{ uid: '771999', sessionId: 's_null', unreadCount: null }]
              }
            }),
            stderr: ''
          }
        }
        if (scenario === 'review_required') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                complete: false,
                partial: true,
                code: 'COMMUNICATION_REVIEW_REQUIRED',
                pendingEvidence: [{ reason: 'network_retry' }],
                items: []
              }
            }),
            stderr: ''
          }
        }
      }
      if (args.includes('inbox')) {
        if (scenario === 'inbox_incomplete_paginated_with_items') {
          // Exact upstream `dispatch.mjs:1424-1447` without `hasMore` or `paginatedTruncation` or `category`
          return {
            exitCode: 2,
            stdout: JSON.stringify({
              ok: false,
              status: 'partial',
              data: {
                saved: savedPaginatedWithItems,
                complete: false,
                unknownUnreadSessions: 0,
                pagesFetched: 2,
                nextPageByOrigin: { recruiterInitiated: 3 }
              },
              error: {
                code: 'INBOX_INCOMPLETE',
                message: '未读会话分页未完整读取，已保存当前部分快照'
              }
            }),
            stderr: ''
          }
        }
        if (scenario === 'inbox_incomplete_paginated_zero_unread') {
          return {
            exitCode: 2,
            stdout: JSON.stringify({
              ok: false,
              status: 'partial',
              data: {
                saved: savedPaginatedZeroUnread,
                complete: false,
                unknownUnreadSessions: 0,
                pagesFetched: 2,
                stoppedAtWatermark: true,
                nextPageByOrigin: { recruiterInitiated: 3 }
              },
              error: {
                code: 'INBOX_INCOMPLETE',
                message: '未读会话分页未完整读取，已保存当前部分快照'
              }
            }),
            stderr: ''
          }
        }
        if (scenario === 'inbox_incomplete_zero_session_abort') {
          return {
            exitCode: 2,
            stdout: JSON.stringify({
              ok: false,
              status: 'partial',
              data: {
                saved: savedZeroAbort,
                complete: false,
                partial: true,
                pagesFetched: 0
              },
              error: {
                code: 'INBOX_INCOMPLETE',
                message: '异常中断未读取任何页'
              }
            }),
            stderr: ''
          }
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      roundProgressOptions: { now: () => clock },
      now: () => clock,
      cliExecutor: mockExec
    })

    try {
      await syncPlatformCookies(host, 'zhilian')

      // Positive 1: Real `recruit-zhilian conversations` (`api.mjs:127` complete:false, NO hasMore/PARTIAL_OK)
      scenario = 'real_conversations_api'
      const convOk = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', mode: 'reconcile' },
        { sessionId: 'sess-771-conv', isAutomatedTurn: true, deliveryId: 'del-conv', deliveryStartedAtMs: clock }
      )) as {
        ok: boolean
        data: {
          unreadState?: string
          progressBanner?: string
          roundProgress?: { inboxReconciledAtMs: number | null }
        }
      }
      expect(convOk.ok).toBe(true)
      expect(convOk.data.unreadState).toBe('verified')
      expect(convOk.data.roundProgress?.inboxReconciledAtMs).not.toBeNull()
      expect(convOk.data.progressBanner).toContain('收件已清')
      expect(convOk.data.progressBanner).not.toContain('收件未清')
      expect(host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'default', 'sess-771-conv')).toBe(true)

      // Positive 2: Real `dispatch.mjs:1424-1447` INBOX_INCOMPLETE with items (NO hasMore/paginatedTruncation in raw CLI output)
      scenario = 'inbox_incomplete_paginated_with_items'
      const incItems = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', mode: 'incremental' },
        { sessionId: 'sess-771-inc1', isAutomatedTurn: true, deliveryId: 'del-inc1', deliveryStartedAtMs: clock }
      )) as {
        ok: boolean
        data: {
          unreadState?: string
          paginatedTruncation?: boolean
          progressBanner?: string
          roundProgress?: { inboxReconciledAtMs: number | null }
        }
      }
      expect(incItems.ok).toBe(true)
      expect(incItems.data.unreadState).toBe('verified')
      expect(incItems.data.paginatedTruncation).toBe(true)
      expect(incItems.data.roundProgress?.inboxReconciledAtMs).not.toBeNull()
      expect(incItems.data.progressBanner).toContain('收件已清')
      expect(incItems.data.progressBanner).not.toContain('收件未清')
      expect(host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'default', 'sess-771-inc1')).toBe(true)

      // Positive 3: Real `dispatch.mjs:1424-1447` INBOX_INCOMPLETE with 0 unread items (all 2 fetched pages were read)
      scenario = 'inbox_incomplete_paginated_zero_unread'
      const incZeroUnread = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', mode: 'incremental' },
        { sessionId: 'sess-771-inc0', isAutomatedTurn: true, deliveryId: 'del-inc0', deliveryStartedAtMs: clock }
      )) as {
        ok: boolean
        data: {
          unreadState?: string
          paginatedTruncation?: boolean
          progressBanner?: string
          roundProgress?: { inboxReconciledAtMs: number | null }
        }
      }
      expect(incZeroUnread.ok).toBe(true)
      expect(incZeroUnread.data.unreadState).toBe('verified')
      expect(incZeroUnread.data.paginatedTruncation).toBe(true)
      expect(incZeroUnread.data.roundProgress?.inboxReconciledAtMs).not.toBeNull()
      expect(incZeroUnread.data.progressBanner).toContain('收件已清')

      // Negative 1: 0-session abnormal INBOX_INCOMPLETE abort (`pagesFetched: 0, items: []`, no nextPageByOrigin/hasMore) -> MUST stay 未清!
      scenario = 'inbox_incomplete_zero_session_abort'
      const abortRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', mode: 'incremental' },
        { sessionId: 'sess-771-abort', isAutomatedTurn: true, deliveryId: 'del-abort', deliveryStartedAtMs: clock }
      )) as {
        ok: boolean
        data: {
          progressBanner?: string
          roundProgress?: { inboxReconciledAtMs: number | null }
        }
      }
      expect(abortRes.ok).toBe(true)
      expect(abortRes.data.roundProgress?.inboxReconciledAtMs).toBeNull()
      expect(abortRes.data.progressBanner).toContain('收件未清')
      expect(host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'default', 'sess-771-abort')).toBe(false)

      // Negative 2: conversations returning non-200 business code -> MUST stay 未清!
      scenario = 'conversations_bad_http_code'
      const badCodeRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', mode: 'reconcile' },
        { sessionId: 'sess-771-500', isAutomatedTurn: true, deliveryId: 'del-500', deliveryStartedAtMs: clock }
      )) as {
        ok: boolean
        data: { progressBanner?: string; roundProgress?: { inboxReconciledAtMs: number | null } }
      }
      expect(badCodeRes.data.roundProgress?.inboxReconciledAtMs).toBeNull()
      expect(badCodeRes.data.progressBanner).toContain('收件未清')
      expect(host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'default', 'sess-771-500')).toBe(false)

      // Negative 3: 401 AUTH_REQUIRED -> fails & never sets fresh
      scenario = 'auth_401'
      const authRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', mode: 'reconcile' },
        { sessionId: 'sess-771-401', isAutomatedTurn: true, deliveryId: 'del-401', deliveryStartedAtMs: clock }
      )) as { ok: boolean }
      expect(authRes.ok).toBe(false)
      expect(host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'default', 'sess-771-401')).toBe(false)

      // Negative 4: Network timeout / READ_INCOMPLETE -> fails & never sets fresh
      scenario = 'network_read_incomplete'
      const netRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', mode: 'reconcile' },
        { sessionId: 'sess-771-net', isAutomatedTurn: true, deliveryId: 'del-net', deliveryStartedAtMs: clock }
      )) as { ok: boolean }
      expect(netRes.ok).toBe(false)
      expect(host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'default', 'sess-771-net')).toBe(false)

      // Negative 5: unverified_fallback / null unreadCount -> MUST stay 未清!
      scenario = 'unverified_fallback'
      const unvRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', mode: 'reconcile' },
        { sessionId: 'sess-771-unv', isAutomatedTurn: true, deliveryId: 'del-unv', deliveryStartedAtMs: clock }
      )) as {
        ok: boolean
        data: { unreadState?: string; progressBanner?: string; roundProgress?: { inboxReconciledAtMs: number | null } }
      }
      expect(unvRes.data.unreadState).toBe('unverified_fallback')
      expect(unvRes.data.roundProgress?.inboxReconciledAtMs).toBeNull()
      expect(unvRes.data.progressBanner).toContain('收件未清')
      expect(host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'default', 'sess-771-unv')).toBe(false)

      // Negative 6: COMMUNICATION_REVIEW_REQUIRED -> MUST stay 未清!
      scenario = 'review_required'
      const revRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_inbox',
        { platform: 'zhilian', mode: 'reconcile' },
        { sessionId: 'sess-771-rev', isAutomatedTurn: true, deliveryId: 'del-rev', deliveryStartedAtMs: clock }
      )) as {
        ok: boolean
        data: { progressBanner?: string; roundProgress?: { inboxReconciledAtMs: number | null } }
      }
      expect(revRes.data.roundProgress?.inboxReconciledAtMs).toBeNull()
      expect(revRes.data.progressBanner).toContain('收件未清')
      expect(host.roundProgressTracker.isInboxReconcileFresh('zhilian', 'default', 'sess-771-rev')).toBe(false)
    } finally {
      host.dispose()
    }
  })

  // =========================================================================
  // Bug 3 [P2]: BOSS missing jobTitle on first recommend -> backfill & atomic merge
  // =========================================================================
  it('Bug 3a [P2]: backfills BOSS jobTitle from persisted JobRotationStore / jobs catalog even across process restarts BEFORE creating a tracker slot (zero anonymous slot)', async () => {
    const dir = await makeTempDir('item771-bug3-persist-')
    const mockExec: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountId: 'BOSS_CJ', accountName: '陈锦' } }),
          stderr: ''
        }
      }
      if (args.includes('jobs')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [
                {
                  jobId: '597487999',
                  encryptJobId: '66fe89fa42a781aa0n1_39S4FVJY',
                  jobTitle: '高级系统工程师',
                  status: 'online'
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args.includes('recommend')) {
        // Real BOSS recommend payload omitting top-level jobTitle completely!
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [
                {
                  uid: '771001',
                  securityId: 'sec_771_boss_001',
                  name: '李工'
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    // Boot 1: Only `recruit_channel_jobs` runs (persists alias + title into JobRotationStore)
    const host1 = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      enforceInboxFirstOnScheduledTurns: false,
      cliExecutor: mockExec
    })
    try {
      await syncPlatformCookies(host1, 'boss')
      const jobsRes = (await host1.toolRegistry.invokeTool(
        'recruit_channel_jobs',
        { platform: 'boss' },
        { sessionId: 'sess-boot1' }
      )) as { ok: boolean }
      expect(jobsRes.ok).toBe(true)
    } finally {
      host1.dispose()
    }

    // Boot 2: Fresh process restart (cold RoundProgressTracker + cold CaptureBatchStore),
    // immediately invokes `recommend(jobId="66fe89fa42a781aa0n1_39S4FVJY")` WITHOUT jobTitle!
    const host2 = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      enforceInboxFirstOnScheduledTurns: false,
      cliExecutor: mockExec
    })
    try {
      await syncPlatformCookies(host2, 'boss')
      const recRes = (await host2.toolRegistry.invokeTool(
        'recruit_channel_recommend',
        { platform: 'boss', jobId: '66fe89fa42a781aa0n1_39S4FVJY' },
        { sessionId: 'sess-boot2' }
      )) as {
        ok: boolean
        data: {
          progressBanner?: string
          roundProgress?: {
            jobProgress: Array<{ jobId: string; jobTitle?: string; greetsSucceeded: number; targetGreets: number }>
          }
        }
      }
      expect(recRes.ok).toBe(true)
      expect(recRes.data.roundProgress?.jobProgress).toHaveLength(1)
      expect(recRes.data.roundProgress?.jobProgress[0]?.jobTitle).toBe('高级系统工程师')
      expect(recRes.data.progressBanner).toContain('高级系统工程师 0/10')
      expect(recRes.data.progressBanner).not.toContain('66fe89fa42a781')
      expect(recRes.data.progressBanner).not.toContain('/20')
    } finally {
      host2.dispose()
    }
  })

  it('Bug 3b [P2]: cold start without prior jobs call — first recommend(encryptJobId, no jobTitle) followed by resume & greet(numeric jobId, jobTitle) atomically backfills and merges into 1 slot (zero 0/10 | 0/10 split)', async () => {
    const dir = await makeTempDir('item771-bug3-cold-')
    const mockExec: CommandExecutor = async ({ args }) => {
      if (args.includes('whoami')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accountId: 'BOSS_CJ', accountName: '陈锦' } }),
          stderr: ''
        }
      }
      if (args.includes('recommend')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              items: [
                {
                  uid: '771002',
                  securityId: 'sec_771_boss_002',
                  name: '王工'
                }
              ]
            }
          }),
          stderr: ''
        }
      }
      if (args.includes('resume')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              uid: '771002',
              securityId: 'sec_771_boss_002',
              jobId: '597487999',
              jobTitle: '高级系统工程师',
              resumeText:
                '姓名：王工\n学历：硕士 · 自动化\n工作经历：2018-至今 某高端科学仪器公司 高级系统工程师，负责嵌入式测控系统架构、FPGA/DSP 控制与低温信号链路集成。'
            }
          }),
          stderr: ''
        }
      }
      if (args.includes('greet')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { greeted: true, jobId: '597487999' } }),
          stderr: ''
        }
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    const host = createRecruitingHostPlugin({
      hrWorkspace: dir,
      platformStateRoot: path.join(dir, 'state'),
      secretStoreOptions: { mode: 'memory' },
      enforceInboxFirstOnScheduledTurns: false,
      cliExecutor: mockExec
    })

    try {
      await syncPlatformCookies(host, 'boss')

      // Step 1: Cold recommend with encryptJobId and NO jobTitle
      const recRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_recommend',
        { platform: 'boss', jobId: '66fe89fa42a781aa0n1_39S4FVJY' },
        { sessionId: 'sess-cj-cold' }
      )) as {
        ok: boolean
        data: { roundProgress?: { jobProgress: Array<{ jobId: string; jobTitle?: string }> } }
      }
      expect(recRes.ok).toBe(true)
      expect(recRes.data.roundProgress?.jobProgress).toHaveLength(1)

      // Step 2: Resume read with numeric jobId + real jobTitle (exact moment Chen Jin's slot previously split into `66fe89fa42a781 0/10 | 高级系统工程师 0/10`!)
      const resumeRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_resume',
        {
          platform: 'boss',
          candidateRef: 'sec_771_boss_002',
          jobId: '597487999',
          input: { uid: '771002', securityId: 'sec_771_boss_002', jobId: '597487999', jobTitle: '高级系统工程师' }
        },
        { sessionId: 'sess-cj-cold' }
      )) as {
        ok: boolean
        data: {
          progressBanner?: string
          roundProgress?: {
            jobProgress: Array<{
              jobId: string
              jobTitle?: string
              pagesScanned: number
              resumesRead: number
              greetsSucceeded: number
              targetGreets: number
            }>
          }
        }
      }
      expect(resumeRes.ok).toBe(true)
      expect(resumeRes.data.roundProgress?.jobProgress).toHaveLength(1)
      expect(resumeRes.data.roundProgress?.jobProgress[0]).toMatchObject({
        jobTitle: '高级系统工程师',
        pagesScanned: 1,
        resumesRead: 1,
        greetsSucceeded: 0,
        targetGreets: 10
      })
      expect(resumeRes.data.progressBanner).toContain('高级系统工程师 0/10')
      expect(resumeRes.data.progressBanner).not.toContain('66fe89fa42a781')
      expect(resumeRes.data.progressBanner).not.toContain('/20')

      // Step 3: Greet with numeric jobId + jobTitle stays cleanly in the SAME single slot (1/10, not /20)
      const greetRes = (await host.toolRegistry.invokeTool(
        'recruit_channel_greet',
        {
          platform: 'boss',
          execute: true,
          candidateRef: 'sec_771_boss_002',
          greetingText: '您好，看到您的科学仪器系统架构经验非常匹配，方便进一步沟通吗？',
          input: {
            jobId: '597487999',
            jobTitle: '高级系统工程师',
            candidate: { uid: '771002', securityId: 'sec_771_boss_002', jobId: '597487999' }
          }
        },
        { sessionId: 'sess-cj-cold' }
      )) as {
        ok: boolean
        data: {
          progressBanner?: string
          roundProgress?: {
            jobProgress: Array<{ jobTitle?: string; greetsSucceeded: number; targetGreets: number }>
          }
        }
      }
      expect(greetRes.ok).toBe(true)
      expect(greetRes.data.roundProgress?.jobProgress).toHaveLength(1)
      expect(greetRes.data.roundProgress?.jobProgress[0]).toMatchObject({
        jobTitle: '高级系统工程师',
        greetsSucceeded: 1,
        targetGreets: 10
      })
      expect(greetRes.data.progressBanner).toContain('高级系统工程师 1/10')
      expect(greetRes.data.progressBanner).not.toContain('66fe89fa42a781')
      expect(greetRes.data.progressBanner).not.toContain('/20')
    } finally {
      host.dispose()
    }
  })

  it('Bug 3c [P2]: RoundProgressTracker + JobRotationStore preserve titles across pre-round alias registration and coalesce late-titled anonymous slots while keeping distinct jobs separate', async () => {
    const dir = await makeTempDir('item771-bug3-unit-')
    const tracker = new RoundProgressTracker({
      workbenchDir: dir,
      targetGreetsByPlatform: { boss: 10 }
    })

    // Case 1: Alias registered BEFORE round starts -> title is retained and backfilled automatically
    tracker.registerJobAliases('boss', 'slot-pre', [
      { jobId: '597487999', encryptJobId: '66fe89fa42a781aa0n1_39S4FVJY', jobTitle: '高级系统工程师' }
    ])
    const preSnap = tracker.recordEvent('boss', 'slot-pre', 'sess-pre', {
      kind: 'sourcing_page',
      jobId: '66fe89fa42a781aa0n1_39S4FVJY',
      freshCards: 10
    })
    expect(preSnap.jobProgress).toHaveLength(1)
    expect(preSnap.jobProgress[0]?.jobTitle).toBe('高级系统工程师')
    expect(preSnap.progressBanner).toContain('高级系统工程师 0/10')

    // Case 2: Anonymous encrypted slot + titled numeric slot arrive separately, then encrypted slot gets real title -> atomic merge!
    tracker.recordEvent('boss', 'slot-late', 'sess-late', {
      kind: 'sourcing_page',
      jobId: '66fe89fa42a781aa0n1_39S4FVJY',
      freshCards: 12
    })
    tracker.recordEvent('boss', 'slot-late', 'sess-late', {
      kind: 'greet_succeeded',
      jobId: '597487999',
      jobTitle: '高级系统工程师'
    })
    // Now encrypted slot learns its title -> atomically backfills AND coalesces with numeric 597487999
    const mergedSnap = tracker.recordEvent('boss', 'slot-late', 'sess-late', {
      kind: 'resume_read',
      jobId: '66fe89fa42a781aa0n1_39S4FVJY',
      jobTitle: '高级系统工程师'
    })
    expect(mergedSnap.jobProgress).toHaveLength(1)
    expect(mergedSnap.jobProgress[0]).toMatchObject({
      jobTitle: '高级系统工程师',
      pagesScanned: 1,
      resumesRead: 1,
      greetsSucceeded: 1,
      targetGreets: 10
    })

    // Negative control: distinct job stays separate (no false merge across different jobs!)
    const twoJobsSnap = tracker.recordEvent('boss', 'slot-late', 'sess-late', {
      kind: 'sourcing_page',
      jobId: '597488000',
      jobTitle: '嵌入式软件工程师',
      freshCards: 8
    })
    expect(twoJobsSnap.jobProgress).toHaveLength(2)
    expect(twoJobsSnap.progressBanner).toContain('高级系统工程师 1/10')
    expect(twoJobsSnap.progressBanner).toContain('嵌入式软件工程师 0/10')
    expect(twoJobsSnap.progressBanner).toContain('/20')

    // JobRotationStore persists titles even for never-run jobs across reloads
    const rot1 = new JobRotationStore({ workbenchDir: dir })
    await rot1.registerJobAliases('boss', 'slot-pre', [
      { jobId: '597487999', encryptJobId: '66fe89fa42a781aa0n1_39S4FVJY', jobTitle: '高级系统工程师' }
    ])
    const rot2 = new JobRotationStore({ workbenchDir: dir })
    const lookedUp = rot2.lookupKnownJobMetaSync('boss', 'slot-pre', '66fe89fa42a781aa0n1_39S4FVJY')
    expect(lookedUp?.jobTitle).toBe('高级系统工程师')
    expect(lookedUp?.aliasJobIds).toContain('597487999')
    expect(lookedUp?.aliasJobIds).toContain('66fe89fa42a781aa0n1_39S4FVJY')
  })
})
