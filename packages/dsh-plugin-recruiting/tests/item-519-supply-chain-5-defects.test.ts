import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildRecruitingSystemPrompt,
  evaluateSpecialistReceiptBlockedGuard,
  evaluateZpReceiptTicketGuard
} from '../src/host/dsh-plugin.js'
import {
  detectChannelMutexPlatform,
  extractPlatformGreetExecuteTarget
} from '../src/host/guard-policy.js'
import {
  computeBossChatMqttProtocolHash,
  ensureBossChatCoexistenceReceiptForSlot,
  VERIFIED_BOSS_CHAT_MQTT_SHA256_ALLOWLIST
} from '../src/host/services/boss-coexistence-receipt.js'
import { CaptureBatchStore } from '../src/host/services/capture-batch-store.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  extractBossSecurityIdFromMessages,
  NodeCliRunner
} from '../src/host/services/node-cli-runner.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { SpecialistBlockerWatcher } from '../src/host/services/specialist-blocker-watcher.js'
import { TalentPoolStore } from '../src/host/services/talent-pool-store.js'
import {
  isImmutableBatchAppendMismatchError,
  ZhiyuClient,
  ZhiyuClientError
} from '../src/host/services/zhiyu-client.js'
import {
  buildDirectPushRoundId,
  ZhiyuPushService
} from '../src/host/services/zhiyu-push-service.js'
import {
  createRecruitingToolRegistry,
  normalizeCandidateRecordIdentity,
  saveReviewInputSchema
} from '../src/host/tools.js'
import {
  channelAcceptAttachmentInputSchema,
  pushTransactionSchema
} from '../src/shared/schemas.js'
import type { ResolvedChannelAccountSlot, ReviewRoundFile } from '../src/shared/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const BUNDLED_SKILLS_ROOT = path.join(PLUGIN_ROOT, 'vendor', 'recruiting-skills')

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-item519-'): Promise<string> {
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

async function createZhilianStrictContactStub(rootDir: string): Promise<{
  skillsPath: string
  callsLogPath: string
  readCalls: () => Promise<
    Array<{
      subcommand: string
      args: string[]
      inputPayload: Record<string, unknown> | null
      reviewPayload: Record<string, unknown> | null
    }>
  >
}> {
  const skillsPath = path.join(rootDir, 'mock-zhilian-skills')
  const cliPath = path.join(skillsPath, 'packages', 'zhilian', 'bin', 'recruit-zhilian.mjs')
  const callsLogPath = path.join(rootDir, 'zhilian-calls.ndjson')
  await fs.mkdir(path.dirname(cliPath), { recursive: true })

  const stubCode = `#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const sub = args[0] || ''
const logPath = ${JSON.stringify(callsLogPath)}

function readFlag(flag) {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null
}

const ws = readFlag('--workspace') || process.cwd()
const inputPath = readFlag('--input')
const outPath = readFlag('--out')
const planPath = readFlag('--plan')
let inputPayload = null
let reviewPayload = null
if (inputPath && fs.existsSync(inputPath)) {
  inputPayload = JSON.parse(fs.readFileSync(inputPath, 'utf8'))
  if (inputPayload?.reviewFile) {
    const revAbs = path.isAbsolute(inputPayload.reviewFile)
      ? inputPayload.reviewFile
      : path.resolve(ws, inputPayload.reviewFile)
    if (fs.existsSync(revAbs)) {
      reviewPayload = JSON.parse(fs.readFileSync(revAbs, 'utf8'))
    }
  }
}

fs.appendFileSync(
  logPath,
  JSON.stringify({ subcommand: sub, args, inputPayload, reviewPayload }) + '\\n',
  'utf8'
)

if (sub === 'whoami') {
  console.log(JSON.stringify({ ok: true, data: { identity: { userId: 'zl_acc_9001' }, accountId: 'zl_acc_9001' } }))
  process.exit(0)
}

if (sub === 'quota') {
  console.log(JSON.stringify({
    ok: true,
    data: {
      fetchedAt: new Date().toISOString(),
      scenes: [
        { scene: 'talent', total: 50, used: 1, unused: 49 },
        { scene: 'searchChat', total: 50, used: 1, unused: 49 }
      ]
    }
  }))
  process.exit(0)
}

if (sub === 'recommend' || sub === 'search') {
  const isSearch = sub === 'search'
  const card = isSearch
    ? {
        userMasterId: '1255667788',
        userId: '1255667788',
        resumeNumber: 's9vQ7IuDBSmJwsTqgdQf14dkLI4RPv99',
        resumeLanguage: '1',
        resumeK: 'SEARCHK999',
        resumeT: 'SEARCHT999',
        resumeVersion: '1',
        userName: '张*'
      }
    : {
        userMasterId: '1214140455',
        userId: '1214140455',
        resumeNumber: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv',
        resumeLanguage: '1',
        resumeK: '64CD5B25RECK',
        resumeT: '64CD5B25RECT',
        resumeVersion: '1',
        userName: '李*'
      }
  const artifact = {
    request: { scope: { jobNumber: 'CC8899001122' } },
    response: { data: { list: [card] } }
  }
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, JSON.stringify(artifact, null, 2), 'utf8')
  }
  console.log(JSON.stringify({ ok: true, data: { ...artifact, list: [card], totalCount: 1, hasMore: false } }))
  process.exit(0)
}

if (sub === 'greet') {
  if (planPath) {
    console.log(JSON.stringify({ ok: true, data: { executed: true, planPath } }))
    process.exit(0)
  }
  // Exact mirror of upstream recruiting-skills/packages/zhilian/scripts/contact.mjs:184
  const srcAbs = path.isAbsolute(inputPayload.sourceFile)
    ? inputPayload.sourceFile
    : path.resolve(ws, inputPayload.sourceFile)
  const srcJson = JSON.parse(fs.readFileSync(srcAbs, 'utf8'))
  const list = srcJson?.response?.data?.list ?? []
  const candidate = list[inputPayload.sourceIndex]
  const canonicalUid = String(candidate?.userMasterId || candidate?.userId || '')
  if (!candidate || canonicalUid !== String(inputPayload.uid || '')) {
    console.log(JSON.stringify({
      ok: false,
      error: {
        code: 'SOURCE_CANDIDATE_MISMATCH',
        message: 'source candidate uid mismatch: expected ' + canonicalUid + ', got ' + String(inputPayload.uid || '')
      }
    }))
    process.exit(1)
  }
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, JSON.stringify({ ok: true, uid: inputPayload.uid }, null, 2), 'utf8')
  }
  console.log(JSON.stringify({ ok: true, data: { planned: true, uid: inputPayload.uid } }))
  process.exit(0)
}

console.log(JSON.stringify({ ok: true, data: {} }))
`
  await fs.writeFile(cliPath, stubCode, { encoding: 'utf8', mode: 0o755 })

  return {
    skillsPath,
    callsLogPath,
    readCalls: async () => {
      try {
        const raw = await fs.readFile(callsLogPath, 'utf8')
        return raw
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => JSON.parse(l) as {
            subcommand: string
            args: string[]
            inputPayload: Record<string, unknown> | null
            reviewPayload: Record<string, unknown> | null
          })
      } catch {
        return []
      }
    }
  }
}

async function createSamplePdf(dir: string, filename: string, content: string): Promise<{
  localPath: string
  sha256: string
  sizeBytes: number
}> {
  const pdfBytes = Buffer.from(`%PDF-1.4\n% ${content}\n%%EOF\n`, 'utf8')
  const localPath = path.join(dir, filename)
  await fs.writeFile(localPath, pdfBytes)
  return {
    localPath,
    sha256: createHash('sha256').update(pdfBytes).digest('hex'),
    sizeBytes: pdfBytes.length
  }
}

describe('Item #519: Supply Chain 5 P0 Defects Regression Suite (T-519-01 .. T-519-08)', () => {
  it('T-519-01: Zhilian identity normalization & compact projection always expose numeric userMasterId as uid and resumeNumber as candidateRef', async () => {
    const rawCard: Record<string, unknown> = {
      userMasterId: 1214140455,
      userId: '1214140455',
      resumeNumber: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv',
      resumeLanguage: '1',
      resumeK: '64CD5B25',
      userName: '张*',
      education: '本科',
      workYears: 5
    }
    const normalized = normalizeCandidateRecordIdentity('zhilian', rawCard)
    expect(normalized.uid).toBe('1214140455')
    expect(normalized.candidateRef).toBe('kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv')
    expect(normalized.uid).not.toBe(normalized.candidateRef)

    // Also test when upstream card already has polluted uid=resumeNumber alongside numeric userMasterId
    const pollutedCard: Record<string, unknown> = {
      uid: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv',
      userMasterId: '1214140455',
      resumeNumber: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv',
      userName: '张*'
    }
    const normalizedPolluted = normalizeCandidateRecordIdentity('zhilian', pollutedCard)
    expect(normalizedPolluted.uid).toBe('1214140455')
    expect(normalizedPolluted.candidateRef).toBe('kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv')

    // Verify end-to-end tool projection (`recruit_channel_recommend` & `recruit_channel_search`)
    const dir = await makeTempDir('dsh-519-t1-')
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const talentPoolStore = new TalentPoolStore({ configStore })
    const captureBatchStore = new CaptureBatchStore({ configStore, talentPoolStore })
    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'skills'),
      hrWorkspace: dir,
      executor: async ({ args }) => {
        const sub = args[1]
        if (sub === 'recommend' || sub === 'search') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                list: [
                  {
                    userMasterId: '1214140455',
                    resumeNumber: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv',
                    resumeLanguage: '1',
                    userName: '张*',
                    education: '本科'
                  }
                ],
                totalCount: 1,
                hasMore: false
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: '{"ok":true,"data":{}}', stderr: '' }
      }
    })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'liepin.json'),
      zhilianSessionPath: path.join(dir, 'zhilian.json')
    })
    await coordinator.syncFromBrowserSnapshot('zhilian', {
      cookies: [
        { name: 'at', value: 'tok-synthetic-zl', domain: '.zhaopin.com', path: '/' },
        { name: 'rt', value: 'rt-synthetic-zl', domain: '.zhaopin.com', path: '/' }
      ],
      userAgent: 'Mozilla/5.0 Synthetic',
      url: 'https://rd6.zhaopin.com/app/index'
    })
    const registry = createRecruitingToolRegistry({
      cliRunner,
      coordinator,
      configStore,
      talentPoolStore,
      captureBatchStore
    })

    const recOut = (await registry.invokeTool('recruit_channel_recommend', {
      platform: 'zhilian',
      jobId: 'CC8899001122',
      pageNo: 0,
      limit: 10
    })) as {
      freshCards?: Array<{ uid?: string; candidateRef?: string }>
      data?: { freshCards?: Array<{ uid?: string; candidateRef?: string }> }
    }
    const recCards = recOut.freshCards ?? recOut.data?.freshCards
    expect(recCards?.[0]?.uid).toBe('1214140455')
    expect(recCards?.[0]?.candidateRef).toBe('kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv')

    const searchOut = (await registry.invokeTool('recruit_channel_search', {
      platform: 'zhilian',
      jobId: 'CC8899001122',
      keyword: '测试',
      pageNo: 1,
      limit: 10
    })) as {
      freshCards?: Array<{ uid?: string; candidateRef?: string }>
      data?: { freshCards?: Array<{ uid?: string; candidateRef?: string }> }
    }
    const searchCards = searchOut.freshCards ?? searchOut.data?.freshCards
    expect(searchCards?.[0]?.uid).toBe('1214140455')
    expect(searchCards?.[0]?.candidateRef).toBe('kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv')
  })

  it('T-519-02: Zhilian hydrateZhilianContactInput canonicalizes 32-char resumeNumber uid to numeric userMasterId across default & slot-2 (recommend + search) and rejects cross-candidate mismatch', async () => {
    const dir = await makeTempDir('dsh-519-t2-')
    const wsDefault = path.join(dir, 'ws-default')
    const wsSlot2 = path.join(dir, 'ws-slot2')
    await fs.mkdir(wsDefault, { recursive: true })
    await fs.mkdir(wsSlot2, { recursive: true })

    const stub = await createZhilianStrictContactStub(dir)
    const runner = new NodeCliRunner({
      recruitingSkillsPath: stub.skillsPath,
      hrWorkspace: wsDefault,
      platformStateRoot: path.join(dir, 'state'),
      autoMarkRead: false
    })

    const slotDefault: ResolvedChannelAccountSlot = {
      platform: 'zhilian',
      accountId: 'default',
      slotKey: 'zhilian:default',
      label: '智联主号',
      isDefault: true,
      workspaceDir: wsDefault,
      sessionPath: path.join(dir, 'state', 'zhilian-operations', 'session.json'),
      stateRoot: path.join(dir, 'state', 'zhilian-operations'),
      partition: 'persist:dsh-recruit-zhilian'
    }
    const slot2: ResolvedChannelAccountSlot = {
      platform: 'zhilian',
      accountId: 'slot-2',
      slotKey: 'zhilian:slot-2',
      label: '智联副号',
      isDefault: false,
      workspaceDir: wsSlot2,
      sessionPath: path.join(dir, 'state', 'zhilian-operations', 'slots', 'slot-2', 'session.json'),
      stateRoot: path.join(dir, 'state', 'zhilian-operations', 'slots', 'slot-2'),
      partition: 'persist:dsh-recruit-zhilian-slot-2'
    }
    runner.registerAccountSlot(slotDefault)
    runner.registerAccountSlot(slot2)

    // 1. Default slot recommend -> pass 32-char resumeNumber in BOTH uid and candidate.userId!
    await runner.runWithAccountSlot(slotDefault, async () => {
      const rec = await runner.channelRecommend('zhilian', { jobId: 'CC8899001122', pageNo: 0 })
      expect(rec.ok).toBe(true)

      const greet = await runner.channelGreet('zhilian', {
        execute: true,
        requestId: 'zl-default-rec-1',
        input: {
          jobNumber: 'CC8899001122',
          source: 'recommend',
          uid: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv',
          candidate: {
            uid: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv',
            userId: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv',
            resumeNumber: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv',
            resumeLanguage: '1'
          },
          greetingText: '您好，看到您的测试经验很契合，欢迎进一步了解。'
        }
      })
      expect(greet.ok).toBe(true)
    })

    // 2. Slot-2 search -> pass 32-char resumeNumber in uid/userId!
    await runner.runWithAccountSlot(slot2, async () => {
      const srch = await runner.channelSearch('zhilian', {
        jobId: 'CC8899001122',
        keyword: '测试',
        pageNo: 1
      })
      expect(srch.ok).toBe(true)

      const greet = await runner.channelGreet('zhilian', {
        execute: true,
        requestId: 'zl-slot2-srch-1',
        input: {
          jobNumber: 'CC8899001122',
          source: 'search',
          uid: 's9vQ7IuDBSmJwsTqgdQf14dkLI4RPv99',
          candidate: {
            resumeNumber: 's9vQ7IuDBSmJwsTqgdQf14dkLI4RPv99',
            uid: 's9vQ7IuDBSmJwsTqgdQf14dkLI4RPv99'
          },
          greetingText: '您好，看到您的研发经历非常契合，方便沟通下吗？'
        }
      })
      expect(greet.ok).toBe(true)

      // 3. Explicit cross-candidate numeric uid mismatch MUST be blocked (never greet wrong person)
      const mismatchRes = await runner.channelGreet('zhilian', {
        execute: true,
        requestId: 'zl-slot2-mismatch-1',
        input: {
          jobNumber: 'CC8899001122',
          source: 'search',
          uid: '9999999999',
          candidate: {
            uid: '9999999999',
            resumeNumber: 's9vQ7IuDBSmJwsTqgdQf14dkLI4RPv99'
          },
          greetingText: '测试错人拦截。'
        }
      })
      expect(mismatchRes.ok).toBe(false)
      expect(mismatchRes.errorCode).toBe('ZHILIAN_GREET_CONTEXT_MISSING')
    })

    const calls = await stub.readCalls()
    const planCalls = calls.filter((c) => c.subcommand === 'greet' && c.inputPayload)
    expect(planCalls).toHaveLength(2)
    expect(planCalls[0]!.inputPayload?.uid).toBe('1214140455')
    expect(planCalls[0]!.reviewPayload?.uid).toBe('1214140455')
    expect(planCalls[1]!.inputPayload?.uid).toBe('1255667788')
    expect(planCalls[1]!.reviewPayload?.uid).toBe('1255667788')

    // 4. Guard C collectCandidateAliases includes userMasterId
    const greetTarget = extractPlatformGreetExecuteTarget('recruit_channel_greet', {
      platform: 'zhilian',
      execute: true,
      candidate: {
        userMasterId: '1214140455',
        resumeNumber: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv'
      }
    })
    expect(greetTarget.isGreetExecute).toBe(true)
    if (greetTarget.isGreetExecute) {
      expect(greetTarget.candidateRefs).toContain('1214140455')
      expect(greetTarget.candidateRefs).toContain('kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv')
    }
  })

  it('T-519-03: BOSS chat-coexistence-verification.json auto-provisions per slot with real bridge.mjs verification and strict fail-closed guards', async () => {
    const dir = await makeTempDir('dsh-519-t3-')
    const hashRes = await computeBossChatMqttProtocolHash(BUNDLED_SKILLS_ROOT)
    expect(hashRes.ok).toBe(true)
    if (!hashRes.ok) return
    expect(VERIFIED_BOSS_CHAT_MQTT_SHA256_ALLOWLIST.has(hashRes.sha256)).toBe(true)

    // Load real upstream bridge.mjs readChatCoexistenceReceipt parser
    const bridgeMod = (await import(
      pathToFileURL(path.join(BUNDLED_SKILLS_ROOT, 'packages', 'boss', 'scripts', 'bridge.mjs')).href
    )) as {
      readChatCoexistenceReceipt: (
        root: string,
        env?: NodeJS.ProcessEnv
      ) => Promise<
        | false
        | { userId?: string; sendVerified?: boolean; markReadVerified?: boolean }
      >
    }
    const protocolRoot = path.join(BUNDLED_SKILLS_ROOT, 'packages', 'boss', 'protocol')

    // 1. Provision default & slot-2 independently and validate with real upstream bridge.mjs
    const defaultRoot = path.join(dir, 'boss-operations')
    const slot2Root = path.join(dir, 'boss-operations', 'slots', 'slot-2')

    const resDefault = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: defaultRoot,
      userId: '768215852',
      expectedUserId: '768215852',
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      slotKey: 'boss:default'
    })
    expect(resDefault.ok).toBe(true)
    if (resDefault.ok) {
      expect(resDefault.status).toBe('provisioned')
      const st = await fs.stat(resDefault.filePath)
      if (process.platform !== 'win32') {
        expect(st.mode & 0o077).toBe(0)
      }
    }

    const parsedDefault = await bridgeMod.readChatCoexistenceReceipt(protocolRoot, {
      ...process.env,
      RECRUITING_STATE_ROOT: defaultRoot
    })
    expect(parsedDefault).toMatchObject({
      userId: '768215852',
      sendVerified: true,
      markReadVerified: true,
      verificationKind: 'dsh_protocol_baseline_allowlist',
      liveSlotSelfTested: false
    })

    // 2. Idempotent protection: existing valid receipt is NEVER overwritten
    const receiptPath = path.join(defaultRoot, 'chat-coexistence-verification.json')
    const beforeContent = await fs.readFile(receiptPath, 'utf8')
    const resIdem = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: defaultRoot,
      userId: '768215852',
      expectedUserId: '768215852',
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT
    })
    expect(resIdem.ok).toBe(true)
    if (resIdem.ok) expect(resIdem.status).toBe('already_valid')
    expect(await fs.readFile(receiptPath, 'utf8')).toBe(beforeContent)

    // 3. On-demand self-healing via NodeCliRunner.channelSend('boss') for slot-2
    const wsSlot2 = path.join(dir, 'ws-slot2')
    await fs.mkdir(path.join(wsSlot2, '招聘配置', 'boss'), { recursive: true })
    await fs.writeFile(
      path.join(wsSlot2, '招聘配置', 'boss', '当前配置.json'),
      JSON.stringify({ account: { expectedUserId: '918273645' } }),
      'utf8'
    )
    const runner = new NodeCliRunner({
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
      hrWorkspace: wsSlot2,
      executor: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, data: { sent: true } }), stderr: '' })
    })
    const bossSlot2: ResolvedChannelAccountSlot = {
      platform: 'boss',
      accountId: 'slot-2',
      slotKey: 'boss:slot-2',
      label: 'BOSS副号',
      isDefault: false,
      workspaceDir: wsSlot2,
      sessionPath: path.join(slot2Root, 'session.json'),
      stateRoot: slot2Root,
      partition: 'persist:dsh-recruit-boss-slot-2'
    }
    runner.registerAccountSlot(bossSlot2)
    await runner.runWithAccountSlot(bossSlot2, async () => {
      const sendRes = await runner.channelSend('boss', {
        execute: true,
        requestId: 'boss-send-slot2-1',
        input: { conversation: { uid: '77766871', friendSource: 0 }, message: '您好，请问方便发份附件简历吗？' }
      })
      expect(sendRes.ok).toBe(true)
    })
    const parsedSlot2 = await bridgeMod.readChatCoexistenceReceipt(protocolRoot, {
      ...process.env,
      RECRUITING_STATE_ROOT: slot2Root
    })
    expect(parsedSlot2).toMatchObject({
      userId: '918273645',
      sendVerified: true,
      markReadVerified: true,
      verificationKind: 'dsh_protocol_baseline_allowlist',
      liveSlotSelfTested: false
    })

    // 4. Fail-closed when chat-mqtt.mjs hash is modified (not in allowlist)
    const tamperedSkills = path.join(dir, 'tampered-skills')
    const tamperedMqtt = path.join(
      tamperedSkills,
      'packages',
      'boss',
      'protocol',
      'scripts',
      'boss',
      'lib',
      'chat-mqtt.mjs'
    )
    await fs.mkdir(path.dirname(tamperedMqtt), { recursive: true })
    await fs.writeFile(tamperedMqtt, '// tampered protocol source\n', 'utf8')
    const tamperedRoot = path.join(dir, 'boss-tampered')
    const tamperedRes = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: tamperedRoot,
      userId: '768215852',
      recruitingSkillsPath: tamperedSkills
    })
    expect(tamperedRes.ok).toBe(false)
    if (!tamperedRes.ok) expect(tamperedRes.reason).toBe('PROTOCOL_HASH_NOT_ALLOWLISTED')

    // 5. Fail-closed when platform-stop.json or account.lock or symlink exists
    const stopRoot = path.join(dir, 'boss-stop')
    await fs.mkdir(stopRoot, { recursive: true })
    await fs.writeFile(path.join(stopRoot, 'platform-stop.json'), '{"stopped":true}', 'utf8')
    const stopRes = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: stopRoot,
      userId: '768215852',
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT
    })
    expect(stopRes.ok).toBe(false)
    if (!stopRes.ok) expect(stopRes.reason).toBe('PLATFORM_STOP_PRESENT')

    const lockRoot = path.join(dir, 'boss-lock')
    await fs.mkdir(lockRoot, { recursive: true })
    await fs.writeFile(path.join(lockRoot, 'account.lock'), '{}', 'utf8')
    const lockRes = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: lockRoot,
      userId: '768215852',
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT
    })
    expect(lockRes.ok).toBe(false)
    if (!lockRes.ok) expect(lockRes.reason).toBe('ACCOUNT_LOCK_PRESENT')

    const symRoot = path.join(dir, 'boss-symlink')
    await fs.mkdir(symRoot, { recursive: true })
    await fs.symlink(path.join(dir, 'nowhere.json'), path.join(symRoot, 'chat-coexistence-verification.json'))
    const symRes = await ensureBossChatCoexistenceReceiptForSlot({
      stateRoot: symRoot,
      userId: '768215852',
      recruitingSkillsPath: BUNDLED_SKILLS_ROOT
    })
    expect(symRes.ok).toBe(false)
    if (!symRes.ok) expect(symRes.reason).toBe('RECEIPT_SYMLINK_FORBIDDEN')
  })

  it('T-519-04: Zhiyu auto-push isolates same-day multi-account slots & batchContextSnapshot and preserves legacy tx compatibility', async () => {
    const dir = await makeTempDir('dsh-519-t4-')
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const secretStore = new SecretStore({ mode: 'memory' })
    await secretStore.setZhiyuCredential({
      origin: 'https://zhiyu.ciqtek.com',
      token: 'sk_screening_test_519_t4',
      userId: 'u-1',
      userName: 'HR',
      agentId: 'a-1',
      role: 'member',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString()
    })

    const pdfA = await createSamplePdf(dir, 'cand-a.pdf', 'candidate-a')
    const pdfB = await createSamplePdf(dir, 'cand-b.pdf', 'candidate-b')
    const pdfC = await createSamplePdf(dir, 'cand-c.pdf', 'candidate-c')

    const makeRound = (
      roundId: string,
      uid: string,
      accountId: string,
      pdf: { localPath: string; sha256: string; sizeBytes: number },
      recruitmentType?: 'social' | 'campus'
    ): ReviewRoundFile => ({
      schemaVersion: 1,
      roundId,
      platform: 'boss',
      jobContext: {
        key: `boss-job-${roundId}`,
        title: '生产测试工程师',
        requirements: '本科以上，熟悉电子测试',
        ...(recruitmentType ? { recruitmentType } : {})
      },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      candidates: [
        {
          uid,
          platform: 'boss',
          accountId,
          name: `测试人选-${uid}`,
          decision: 'recommend',
          score: 85,
          summary: '符合生产测试岗位要求',
          evidence: [{ claim: '电子测试', sourceQuote: '熟悉生产测试流程' }],
          gaps: [],
          draftReason: '推荐面试',
          rawResumeText: '熟悉生产测试流程，有自动化测试经验。',
          attachment: {
            kind: 'original_attachment',
            verified: true,
            localPath: pdf.localPath,
            sha256: pdf.sha256,
            sizeBytes: pdf.sizeBytes,
            filename: path.basename(pdf.localPath),
            mimeType: 'application/pdf'
          },
          pushState: {
            status: 'not_pushed',
            requestId: null,
            batchId: null,
            pushedAt: null,
            reconciledAt: null,
            lastError: null
          }
        }
      ]
    })

    await configStore.writeRound(makeRound('r-slot-default-social', 'u1', 'default', pdfA, 'social'))
    await configStore.writeRound(makeRound('r-slot-2-social', 'u2', 'slot-2', pdfB, 'social'))
    await configStore.writeRound(makeRound('r-slot-default-norectype', 'u3', 'default', pdfC))

    const uploadCalls: Array<Record<string, unknown>> = []
    let batchSeq = 0
    const zhiyuClient = new ZhiyuClient({
      origin: 'https://zhiyu.ciqtek.com',
      configStore,
      secretStore,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as { tool?: string; arguments?: Record<string, unknown> }) : {}
        if (body.tool === 'screening_upload_material') {
          return new Response(
            JSON.stringify({ structuredContent: { materialId: `mat_${uploadCalls.length + 1}` } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        if (body.tool === 'screening_upload_batch') {
          uploadCalls.push(body.arguments ?? {})
          batchSeq += 1
          return new Response(
            JSON.stringify({ structuredContent: { batchId: `batch_${batchSeq}` } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        return new Response(JSON.stringify({ structuredContent: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }) as typeof globalThis.fetch
    })

    const auth = { jobKey: 'all:title:生产测试工程师-e642978b', enabledAt: new Date().toISOString() }
    const p1 = await zhiyuClient.pushBatch({
      roundId: 'r-slot-default-social',
      platform: 'boss',
      candidateUids: ['u1'],
      reviewerIds: ['rev-1'],
      account: 'BOSS直聘 · 账号A',
      accountId: 'default',
      confirmedByUser: true,
      requestId: 'dsh-auto-push-boss-t4-1',
      pushMode: 'auto',
      autoPushAuthorization: auth
    })
    const p2 = await zhiyuClient.pushBatch({
      roundId: 'r-slot-2-social',
      platform: 'boss',
      candidateUids: ['u2'],
      reviewerIds: ['rev-1'],
      account: 'BOSS直聘 · 账号B',
      accountId: 'slot-2',
      confirmedByUser: true,
      requestId: 'dsh-auto-push-boss-t4-2',
      pushMode: 'auto',
      autoPushAuthorization: auth
    })
    const p3 = await zhiyuClient.pushBatch({
      roundId: 'r-slot-default-norectype',
      platform: 'boss',
      candidateUids: ['u3'],
      reviewerIds: ['rev-1'],
      account: 'BOSS直聘 · 账号A',
      accountId: 'default',
      confirmedByUser: true,
      requestId: 'dsh-auto-push-boss-t4-3',
      pushMode: 'auto',
      autoPushAuthorization: auth
    })

    expect(p1.transaction.appendTo).toBeNull()
    expect(p2.transaction.appendTo).toBeNull()
    expect(p3.transaction.appendTo).toBeNull()
    expect(p1.transaction.batchId).toBe('batch_1')
    expect(p2.transaction.batchId).toBe('batch_2')
    expect(p3.transaction.batchId).toBe('batch_3')
    expect(p1.transaction.accountId).toBe('default')
    expect(p2.transaction.accountId).toBe('slot-2')
    expect(p1.transaction.batchContextSnapshot?.recruitmentType).toBe('social')
    expect(p3.transaction.batchContextSnapshot?.recruitmentType).toBeNull()

    // Direct push roundId isolation across slots
    expect(buildDirectPushRoundId('boss', '生产测试工程师', 'slot-2')).not.toBe(
      buildDirectPushRoundId('boss', '生产测试工程师', 'default')
    )

    // Backward-compatible parsing of legacy PushTransaction without accountId / batchContextSnapshot
    const legacyParsed = pushTransactionSchema.safeParse({
      requestId: 'legacy-req-1',
      platform: 'boss',
      roundId: 'r-legacy',
      sourceBatchId: 'boss-r-legacy',
      sourceRunId: 'r-legacy',
      title: 'legacy title',
      account: 'BOSS直聘 · 旧号',
      candidateUids: ['u1'],
      reviewerIds: ['rev-1'],
      materialIds: { u1: 'm1' },
      status: 'succeeded',
      batchId: 'batch_legacy',
      locked: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      reconciledAt: null,
      lastError: null
    })
    expect(legacyParsed.success).toBe(true)
  })

  it('T-519-05: Deterministic 400 immutable-batch mismatch downgrades once to standalone batch reusing materialIds, while exitCode 4 unknown stays strictly locked', async () => {
    const dir = await makeTempDir('dsh-519-t5-')
    const configStore = new ConfigStore({ hrWorkspace: dir })
    const secretStore = new SecretStore({ mode: 'memory' })
    await secretStore.setZhiyuCredential({
      origin: 'https://zhiyu.ciqtek.com',
      token: 'sk_screening_test_519_t5',
      userId: 'u-1',
      userName: 'HR',
      agentId: 'a-1',
      role: 'member',
      expiresAt: new Date(Date.now() + 86_400_000).toISOString()
    })

    const pdf1 = await createSamplePdf(dir, 'cand-downgrade.pdf', 'downgrade')
    const pdf2 = await createSamplePdf(dir, 'cand-poisoned.pdf', 'poisoned')
    const pdf3 = await createSamplePdf(dir, 'cand-unknown.pdf', 'unknown')

    const saveSingleCandRound = async (
      roundId: string,
      uid: string,
      pdf: { localPath: string; sha256: string; sizeBytes: number }
    ) => {
      await configStore.writeRound({
        schemaVersion: 1,
        roundId,
        platform: 'boss',
        jobContext: { key: 'direct-boss-prodtest', title: '生产测试工程师', requirements: '本科' },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        candidates: [
          {
            uid,
            platform: 'boss',
            accountId: 'default',
            name: `候选人-${uid}`,
            decision: 'recommend',
            score: 86,
            summary: '匹配',
            evidence: [{ claim: '测试', sourceQuote: '生产测试经验' }],
            gaps: [],
            draftReason: '推荐',
            rawResumeText: '生产测试经验丰富',
            attachment: {
              kind: 'original_attachment',
              verified: true,
              localPath: pdf.localPath,
              sha256: pdf.sha256,
              sizeBytes: pdf.sizeBytes,
              filename: path.basename(pdf.localPath),
              mimeType: 'application/pdf'
            },
            pushState: {
              status: 'not_pushed',
              requestId: null,
              batchId: null,
              pushedAt: null,
              reconciledAt: null,
              lastError: null
            }
          }
        ]
      })
    }

    await saveSingleCandRound('r-t5-1', 'u101', pdf1)
    await saveSingleCandRound('r-t5-2', 'u102', pdf2)
    await saveSingleCandRound('r-t5-3', 'u103', pdf3)

    // Pre-seed a same-day succeeded legacy transaction WITHOUT batchContextSnapshot so auto-append triggers first
    const nowIso = new Date().toISOString()
    await configStore.savePushTransaction({
      requestId: 'dsh-auto-push-boss-prev',
      platform: 'boss',
      roundId: 'r-t5-prev',
      sourceBatchId: 'boss-r-t5-prev',
      sourceRunId: 'r-t5-prev',
      appendTo: null,
      pushMode: 'auto',
      autoPushJobKey: 'all:title:生产测试工程师-e642978b',
      sourceJobTitle: '生产测试工程师',
      recommendedJobTitle: '生产测试工程师',
      title: 'BOSS直聘-生产测试工程师-自动推-20261221',
      account: 'BOSS直聘 · 账号A',
      candidateUids: ['u000'],
      reviewerIds: ['rev-1'],
      materialIds: { u000: 'mat_prev' },
      status: 'succeeded',
      batchId: 'batch_legacy_parent',
      locked: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      reconciledAt: null,
      lastError: null
    })

    // Pre-seed a failed poisoned transaction (exact Supply Chain Neo symptom)
    await configStore.savePushTransaction({
      requestId: 'dsh-auto-push-boss-poisoned',
      platform: 'boss',
      roundId: 'r-t5-2',
      sourceBatchId: 'boss-r-t5-prev',
      sourceRunId: 'r-t5-prev',
      appendTo: 'batch_legacy_parent',
      pushMode: 'auto',
      autoPushJobKey: 'all:title:生产测试工程师-e642978b',
      sourceJobTitle: '生产测试工程师',
      recommendedJobTitle: '生产测试工程师',
      title: 'BOSS直聘-生产测试工程师-自动推-20261221',
      account: 'BOSS直聘 · 账号A',
      candidateUids: ['u102'],
      reviewerIds: ['rev-1'],
      materialIds: { u102: 'mat_preuploaded_u102' },
      status: 'failed',
      batchId: null,
      locked: false,
      createdAt: nowIso,
      updatedAt: nowIso,
      reconciledAt: null,
      lastError: '补充资料不能改写原批次标题、评审背景或来源账号'
    })

    let materialUploadCount = 0
    const batchAttempts: Array<{ appendTo?: unknown; requestId?: unknown }> = []
    let simulateExit4Unknown = false

    const zhiyuClient = new ZhiyuClient({
      origin: 'https://zhiyu.ciqtek.com',
      configStore,
      secretStore,
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as { tool?: string; arguments?: Record<string, unknown> })
          : {}
        const toolArgs = body.arguments ?? {}
        if (body.tool === 'screening_upload_material') {
          materialUploadCount += 1
          return new Response(
            JSON.stringify({ structuredContent: { materialId: `mat_up_${materialUploadCount}` } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        if (body.tool === 'screening_upload_batch') {
          batchAttempts.push({ appendTo: toolArgs.appendTo, requestId: toolArgs.requestId })
          if (simulateExit4Unknown) {
            // Simulate missing batchId / ambiguous write -> exitCode 4
            return new Response(JSON.stringify({ structuredContent: {} }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            })
          }
          if (toolArgs.appendTo === 'batch_legacy_parent') {
            return new Response(
              JSON.stringify({
                message: '补充资料不能改写原批次标题、评审背景或来源账号'
              }),
              { status: 400, headers: { 'content-type': 'application/json' } }
            )
          }
          return new Response(
            JSON.stringify({ structuredContent: { batchId: `batch_standalone_${batchAttempts.length}` } }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          )
        }
        return new Response(JSON.stringify({ structuredContent: {} }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }) as typeof globalThis.fetch
    })

    expect(isImmutableBatchAppendMismatchError('补充资料不能改写原批次标题、评审背景或来源账号')).toBe(true)

    const auth = { jobKey: 'all:title:生产测试工程师-e642978b', enabledAt: nowIso }

    // 1. Implicit auto-append hits deterministic 400 -> single safe downgrade to standalone reusing materialId!
    const res1 = await zhiyuClient.pushBatch({
      roundId: 'r-t5-1',
      platform: 'boss',
      candidateUids: ['u101'],
      reviewerIds: ['rev-1'],
      account: 'BOSS直聘 · 账号A',
      accountId: 'default',
      confirmedByUser: true,
      requestId: 'dsh-auto-push-boss-downgrade-1',
      pushMode: 'auto',
      autoPushAuthorization: auth
    })
    expect(res1.transaction.status).toBe('succeeded')
    expect(res1.transaction.appendTo).toBeNull()
    expect(materialUploadCount).toBe(1) // 0 duplicate material uploads!
    expect(batchAttempts).toHaveLength(2)
    expect(batchAttempts[0]!.appendTo).toBe('batch_legacy_parent')
    expect(batchAttempts[1]!.appendTo).toBeUndefined()

    // 2. Retrying poisoned failed transaction clears appendTo & reuses pre-uploaded materialId (0 new uploads!)
    const attemptsBeforePoison = batchAttempts.length
    const res2 = await zhiyuClient.pushBatch({
      roundId: 'r-t5-2',
      platform: 'boss',
      candidateUids: ['u102'],
      reviewerIds: ['rev-1'],
      account: 'BOSS直聘 · 账号A',
      accountId: 'default',
      confirmedByUser: true,
      requestId: 'dsh-auto-push-boss-poisoned',
      pushMode: 'auto',
      autoPushAuthorization: auth
    })
    expect(res2.transaction.status).toBe('succeeded')
    expect(res2.transaction.appendTo).toBeNull()
    expect(materialUploadCount).toBe(1) // Reused mat_preuploaded_u102!
    expect(batchAttempts.slice(attemptsBeforePoison)).toHaveLength(1)
    expect(batchAttempts.at(-1)!.appendTo).toBeUndefined()

    // 3. Exit code 4 (ZHIYU_WRITE_UNKNOWN) MUST NEVER downgrade/retry and MUST stay locked
    simulateExit4Unknown = true
    const attemptsBeforeUnknown = batchAttempts.length
    await expect(
      zhiyuClient.pushBatch({
        roundId: 'r-t5-3',
        platform: 'boss',
        candidateUids: ['u103'],
        reviewerIds: ['rev-1'],
        account: 'BOSS直聘 · 账号A',
        accountId: 'default',
        confirmedByUser: true,
        requestId: 'dsh-auto-push-boss-unknown-3',
        pushMode: 'auto',
        autoPushAuthorization: auth
      })
    ).rejects.toThrow(ZhiyuClientError)
    expect(batchAttempts.slice(attemptsBeforeUnknown)).toHaveLength(1)
    const unknownTx = await configStore.readPushTransaction('dsh-auto-push-boss-unknown-3')
    expect(unknownTx?.status).toBe('unknown')
    expect(unknownTx?.locked).toBe(true)
  })

  it('T-519-06: Platform resolution never falls back to liepin on missing platform; accept_attachment defaults to boss', async () => {
    // 1. detectChannelMutexPlatform
    expect(
      detectChannelMutexPlatform('recruit_channel_accept_attachment', {
        execute: true,
        friendSource: 0,
        uid: '742832724'
      })
    ).toBe('boss')
    expect(detectChannelMutexPlatform('recruit_channel_history', { uid: '742832724' })).toBeNull()
    expect(
      detectChannelMutexPlatform(
        'recruit_channel_history',
        { uid: '742832724' },
        { boundPlatform: 'zhilian' }
      )
    ).toBe('zhilian')

    // 2. extractPlatformGreetExecuteTarget
    expect(
      extractPlatformGreetExecuteTarget('recruit_channel_greet', {
        execute: true,
        uid: '123456'
      })
    ).toEqual({ isGreetExecute: false })
    expect(
      extractPlatformGreetExecuteTarget(
        'recruit_channel_greet',
        { execute: true, uid: '123456' },
        { boundPlatform: 'boss' }
      )
    ).toMatchObject({ isGreetExecute: true, platform: 'boss' })

    // 3. Schemas
    const parsedAccept = channelAcceptAttachmentInputSchema.safeParse({
      execute: true,
      uid: '742832724',
      friendSource: 0
    })
    expect(parsedAccept.success).toBe(true)
    if (parsedAccept.success) expect(parsedAccept.data.platform).toBe('boss')

    const parsedSaveMissingPlatform = saveReviewInputSchema.safeParse({
      roundId: 'round-no-platform',
      jobContext: { key: 'k1', title: '测试岗' },
      candidates: []
    })
    expect(parsedSaveMissingPlatform.success).toBe(false)

    // 4. End-to-end tool invocation with Liepin disabled & unlogged: accept_attachment without platform routes to boss!
    const dir = await makeTempDir('dsh-519-t6-')
    const configStore = new ConfigStore({ hrWorkspace: dir })
    await configStore.updateConfig({ disabledPlatforms: ['liepin', '51job'] })
    const spawned: string[][] = []
    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'skills'),
      hrWorkspace: dir,
      isPlatformDisabled: (p) => p === 'liepin' || p === '51job',
      executor: async ({ args }) => {
        spawned.push(args)
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, data: { accepted: true, command: 'accept-attachment' } }),
          stderr: ''
        }
      }
    })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: path.join(dir, 'liepin-missing.json'),
      bossSessionPath: path.join(dir, 'boss.json')
    })
    await coordinator.syncFromBrowserSnapshot('boss', {
      cookies: [{ name: 'wt2', value: 'tok-synthetic-boss', domain: '.zhipin.com', path: '/' }],
      userAgent: 'Mozilla/5.0 Synthetic',
      url: 'https://www.zhipin.com/web/chat/index'
    })
    const registry = createRecruitingToolRegistry({ cliRunner, coordinator, configStore })

    const okRes = (await registry.invokeTool('recruit_channel_accept_attachment', {
      execute: true,
      requestId: 'boss-accept-no-plat-1',
      uid: '742832724',
      securityId: 'sec_boss_742832724',
      friendSource: 0
    })) as { ok?: boolean; platform?: string }
    expect(okRes.ok).toBe(true)
    expect(spawned).toHaveLength(1)
    expect(spawned[0]![0]).toContain('recruit-boss')

    // Explicit non-boss platform still fails closed with BOSS_ONLY_OPERATION and 0 CLI spawns
    const beforeCount = spawned.length
    const zhilianRes = (await registry.invokeTool('recruit_channel_accept_attachment', {
      platform: 'zhilian',
      execute: true,
      uid: '1214140455'
    })) as { ok?: boolean; errorCode?: string }
    expect(zhilianRes.ok).toBe(false)
    expect(zhilianRes.errorCode).toBe('BOSS_ONLY_OPERATION')
    expect(spawned).toHaveLength(beforeCount)
  })

  it('T-519-07: BOSS securityId multi-tier hydration recovers invite securityId via history messages, boss-ledger.sqlite, and bounded conversations pagination', async () => {
    const dir = await makeTempDir('dsh-519-t7-')

    // 1. Direct message extractor prioritizes dialog type=2 / aid=41
    const extractedSec = extractBossSecurityIdFromMessages([
      { mid: 1, securityId: 'sec_older_generic' },
      {
        mid: 2,
        securityId: 'sec_invite_aid41',
        body: { dialog: { type: 2, url: '/wapi/zpchat/accept?aid=41' } }
      },
      { mid: 3, securityId: 'sec_plain_later' }
    ])
    expect(extractedSec).toBe('sec_invite_aid41')

    // 2. Tier 2: Read-only boss-ledger.sqlite fallback (0 network calls!)
    const wsLedger = path.join(dir, 'ws-ledger')
    await fs.mkdir(path.join(wsLedger, '招聘档案', 'boss'), { recursive: true })
    const db = new DatabaseSync(path.join(wsLedger, '招聘档案', 'boss', 'boss-ledger.sqlite'))
    db.exec(
      'CREATE TABLE contact_states(account_id TEXT NOT NULL, uid TEXT NOT NULL, payload_hash TEXT NOT NULL, payload_json TEXT NOT NULL, PRIMARY KEY(account_id, uid));'
    )
    db.prepare(
      'INSERT INTO contact_states(account_id, uid, payload_hash, payload_json) VALUES (?, ?, ?, ?)'
    ).run('768215852', '72281676', 'h1', JSON.stringify({ uid: '72281676', securityId: 'sec_from_sqlite_72281676' }))
    db.close()

    const ledgerCalls: Array<{ sub: string; payload: Record<string, unknown> | null }> = []
    const ledgerRunner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'skills'),
      hrWorkspace: wsLedger,
      executor: async ({ args }) => {
        const sub = args[1] ?? ''
        const inIdx = args.indexOf('--input')
        const payload =
          inIdx >= 0 && args[inIdx + 1]
            ? (JSON.parse(await fs.readFile(args[inIdx + 1]!, 'utf8')) as Record<string, unknown>)
            : null
        ledgerCalls.push({ sub, payload })
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accepted: true } }), stderr: '' }
      }
    })
    const ledgerAccept = await ledgerRunner.channelAcceptAttachment('boss', {
      execute: true,
      requestId: 'boss-accept-sqlite-1',
      input: { uid: '72281676', friendSource: 0 }
    })
    expect(ledgerAccept.ok).toBe(true)
    expect(ledgerCalls).toHaveLength(1)
    expect(ledgerCalls[0]!.sub).toBe('accept-attachment')
    expect((ledgerCalls[0]!.payload?.candidate as Record<string, unknown>)?.securityId).toBe(
      'sec_from_sqlite_72281676'
    )

    // 3. Tier 3 & Tier 4: 527-thread account where uid=77766871 sits on page 3 (offset=200) -> stops immediately on hit!
    const wsPaged = path.join(dir, 'ws-paged')
    await fs.mkdir(wsPaged, { recursive: true })
    const pagedCalls: Array<{ sub: string; args: string[]; payload: Record<string, unknown> | null }> = []
    const pagedRunner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'skills'),
      hrWorkspace: wsPaged,
      enableBossAttachmentNetworkFallback: true,
      executor: async ({ args }) => {
        const sub = args[1] ?? ''
        const inIdx = args.indexOf('--input')
        const payload =
          inIdx >= 0 && args[inIdx + 1]
            ? (JSON.parse(await fs.readFile(args[inIdx + 1]!, 'utf8')) as Record<string, unknown>)
            : null
        pagedCalls.push({ sub, args, payload })
        if (sub === 'history') {
          // Simulate history response lacking securityId so Tier 4 pagination runs
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { messages: [{ mid: 1, text: 'hi' }] } }), stderr: '' }
        }
        if (sub === 'conversations') {
          const offIdx = args.indexOf('--offset')
          const offset = offIdx >= 0 ? Number(args[offIdx + 1]) : 0
          const rows = Array.from({ length: 100 }, (_, i) => ({
            uid: String(100000 + offset + i),
            securityId: `sec_row_${offset + i}`,
            friendSource: 0
          }))
          if (offset === 200) {
            rows[17] = { uid: '77766871', securityId: 'sec_page3_77766871', friendSource: 1 }
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({ ok: true, data: { conversations: rows, hasMore: offset < 500 } }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accepted: true } }), stderr: '' }
      }
    })

    const pagedAccept = await pagedRunner.channelAcceptAttachment('boss', {
      execute: true,
      requestId: 'boss-accept-paged-1',
      input: { uid: '77766871' }
    })
    expect(pagedAccept.ok).toBe(true)
    const convOffsets = pagedCalls
      .filter((c) => c.sub === 'conversations')
      .map((c) => Number(c.args[c.args.indexOf('--offset') + 1]))
    expect(convOffsets).toEqual([0, 100, 200]) // Stopped immediately on page 3 hit!
    const acceptCall = pagedCalls.find((c) => c.sub === 'accept-attachment')
    expect(acceptCall?.payload).toEqual({
      candidate: expect.objectContaining({
        uid: '77766871',
        securityId: 'sec_page3_77766871',
        friendSource: 1
      })
    })
  })

  it('T-519-08: 3-layer D5 guards stop @zp/specialist receipt ticket red-alert storm with zero false positives and Watcher deduplicates same-slot receipt blocked echoes', async () => {
    const isSpec = (h: string) =>
      ['boss', 'zhilian', 'boss-mengqing', 'zhilian-mengqing'].includes(h)

    // 1. @zp pure receipt new tickets MUST be blocked
    const r1 = evaluateZpReceiptTicketGuard(
      'bot_send_message',
      {
        to: '@boss',
        title: '收到 BOSS 主号风控硬停上报',
        message: '收到 BOSS 主号风控上报，已知悉，你保持 blocked 结单等待 HR 扫码处理。',
        report_to: 'me'
      },
      { isDispatcherSession: true, isRecruitingSpecialistTarget: isSpec }
    )
    expect(r1.allowed).toBe(false)
    if (!r1.allowed) expect(r1.code).toBe('ZP_RECEIPT_TICKET_FORBIDDEN')

    const r2 = evaluateZpReceiptTicketGuard(
      'bot_send_message',
      {
        to: 'boss-mengqing',
        title: '收到 13:00 生产测试轮简报',
        message: '收到 13:00 生产测试轮简报，本轮进度已记录，辛苦了。',
        report_to: 'me'
      },
      { isDispatcherSession: true, isRecruitingSpecialistTarget: isSpec }
    )
    expect(r2.allowed).toBe(false)
    if (!r2.allowed) expect(r2.code).toBe('ZP_RECEIPT_TICKET_FORBIDDEN')

    // 2. Real actionable dispatches MUST pass (0 false positives!)
    const ok1 = evaluateZpReceiptTicketGuard(
      'bot_send_message',
      {
        to: 'boss-mengqing',
        title: '岗位调整',
        message: '仓管员停止，唯一目标生产测试工程师，请改用推荐池继续推进打招呼 15 人。',
        report_to: 'me'
      },
      { isDispatcherSession: true, isRecruitingSpecialistTarget: isSpec }
    )
    expect(ok1.allowed).toBe(true)

    const ok2 = evaluateZpReceiptTicketGuard(
      'bot_send_message',
      {
        to: 'zhilian-mengqing',
        title: '收到，调整搜索词',
        message: '收到，请立刻把关键词改成 ICT 并重新搜索 2 页，目标打招呼 10 人。',
        report_to: 'me'
      },
      { isDispatcherSession: true, isRecruitingSpecialistTarget: isSpec }
    )
    expect(ok2.allowed).toBe(true)

    // 3. Specialist receipt with status='blocked' MUST be rejected; genuine blockers MUST pass
    const sBlock = evaluateSpecialistReceiptBlockedGuard(
      'bot_send_message',
      { status: 'blocked', message: '收到批复，保持 blocked 结单，待 HR 处理后再通知。' },
      { isDispatcherSession: false }
    )
    expect(sBlock.allowed).toBe(false)
    if (!sBlock.allowed) expect(sBlock.code).toBe('SPECIALIST_RECEIPT_MUST_USE_DONE')

    const sDone = evaluateSpecialistReceiptBlockedGuard(
      'bot_send_message',
      { status: 'done', message: '收到批复，保持暂停等待通知。' },
      { isDispatcherSession: false }
    )
    expect(sDone.allowed).toBe(true)

    const sRealBlocker = evaluateSpecialistReceiptBlockedGuard(
      'bot_send_message',
      {
        status: 'blocked',
        message: 'BOSS 主号触发风控安全验证墙（BOSS_PLATFORM_PAUSED），已 0 重试停手，需要 HR 在左侧 BOSS 页过验证。'
      },
      { isDispatcherSession: false }
    )
    expect(sRealBlocker.allowed).toBe(true)

    // 4. Dynamic system prompt embeds both Rule 9 & Rule 11 anti-receipt-storm rules
    const prompt = buildRecruitingSystemPrompt(true)
    expect(prompt).toContain('严禁反手发回执工单')
    expect(prompt).toContain('严格区分 `blocked` 与 `done`')

    // 5. SpecialistBlockerWatcher suppresses receipt-titled blocked ticket echo when same slot already has an unresolved blocker alert
    const dir = await makeTempDir('dsh-519-t8-')
    const stateBase = path.join(dir, 'state')
    await fs.mkdir(path.join(stateBase, 'boss-operations'), { recursive: true })
    const botsCacheDir = path.join(dir, 'bots-cache')
    const ticketsJsonPath = path.join(botsCacheDir, 'tickets.json')
    await fs.mkdir(botsCacheDir, { recursive: true })
    await fs.writeFile(
      path.join(botsCacheDir, 'bots.json'),
      JSON.stringify({
        bots: [
          { id: 'bot-zp', handle: 'zp', role: 'primary', sessionId: 'sess-zp-main' },
          { id: 'bot-boss', handle: 'boss', role: 'specialist' }
        ]
      }),
      'utf8'
    )
    await fs.writeFile(ticketsJsonPath, JSON.stringify({ tickets: [] }), 'utf8')

    const injectedMessages: string[] = []
    const watcher = new SpecialistBlockerWatcher({
      configStore: new ConfigStore({ hrWorkspace: dir }),
      platformStateRoot: stateBase,
      botsCacheDir,
      deliverToDispatcher: async ({ text }) => {
        injectedMessages.push(text)
        return true
      }
    })

    // Baseline scan (clean)
    await watcher.scanOnce()

    // First genuine blocker ticket -> MUST raise 1 active ticket_blocked alert for boss:default and notify @zp
    const tsReal = Date.now() + 2_000
    const realTicket = {
      id: 'ticket-real-blocker',
      botId: 'bot-boss',
      title: 'BOSS 主号触发风控硬停',
      createdAt: tsReal,
      updatedAt: tsReal,
      reports: [
        {
          at: tsReal,
          status: 'blocked',
          text: '触发 BOSS_PLATFORM_PAUSED 安全验证墙，已 0 重试停手，请 HR 前往左侧 BOSS 页扫码验证。'
        }
      ]
    }
    await fs.writeFile(ticketsJsonPath, JSON.stringify({ tickets: [realTicket] }), 'utf8')
    await fs.utimes(ticketsJsonPath, new Date(tsReal), new Date(tsReal))
    await watcher.scanOnce()
    const alertsAfterReal = watcher.listActiveAlerts()
    expect(alertsAfterReal.some((a) => a.ticketId === 'ticket-real-blocker' && a.platform === 'boss')).toBe(true)
    const injectedAfterReal = injectedMessages.length
    expect(injectedAfterReal).toBeGreaterThanOrEqual(1)

    // Now plant a redundant receipt-like blocked ticket for boss:default -> MUST be suppressed (0 new alerts, 0 re-injection)!
    const tsEcho = Date.now() + 5_000
    const echoTicket = {
      id: 'ticket-receipt-echo',
      botId: 'bot-boss',
      title: '收到 BOSS 主号风控硬停上报，保持 blocked',
      createdAt: tsEcho,
      updatedAt: tsEcho,
      reports: [
        {
          at: tsEcho,
          status: 'blocked',
          text: '收到批复，保持 blocked 结单等待 HR 扫码'
        }
      ]
    }
    await fs.writeFile(ticketsJsonPath, JSON.stringify({ tickets: [realTicket, echoTicket] }), 'utf8')
    await fs.utimes(ticketsJsonPath, new Date(tsEcho), new Date(tsEcho))
    await watcher.scanOnce()
    expect(watcher.listActiveAlerts().some((a) => a.ticketId === 'ticket-receipt-echo')).toBe(false)
    expect(injectedMessages.length).toBe(injectedAfterReal)

    // Verify ZhiyuPushService constructor still works cleanly (sanity check on exported class)
    expect(typeof ZhiyuPushService).toBe('function')
  })
})
