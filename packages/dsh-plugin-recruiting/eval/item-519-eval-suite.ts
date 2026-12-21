import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  buildRecruitingDshToolSpecs,
  buildRecruitingSystemPrompt,
  evaluateSpecialistReceiptBlockedGuard,
  evaluateZpReceiptTicketGuard
} from '../src/host/dsh-plugin.js'
import {
  detectChannelMutexPlatform,
  extractPlatformGreetExecuteTarget
} from '../src/host/guard-policy.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  computeBossChatMqttProtocolHash,
  ensureBossChatCoexistenceReceiptForSlot,
  VERIFIED_BOSS_CHAT_MQTT_SHA256_ALLOWLIST
} from '../src/host/services/boss-coexistence-receipt.js'
import { ALL_RECRUITING_TOOL_NAMES } from '../src/host/services/commission-isolation.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'
import { SecretStore } from '../src/host/services/secret-store.js'
import { ZhiyuClient, ZhiyuClientError } from '../src/host/services/zhiyu-client.js'
import { normalizeCandidateRecordIdentity } from '../src/host/tools.js'
import { channelAcceptAttachmentInputSchema } from '../src/shared/schemas.js'
import type { ResolvedChannelAccountSlot } from '../src/shared/types.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PLUGIN_ROOT, '..', '..')
const BUNDLED_SKILLS_ROOT = path.join(PLUGIN_ROOT, 'vendor', 'recruiting-skills')

export type Item519EvalId =
  | 'E-519-01'
  | 'E-519-02'
  | 'E-519-03'
  | 'E-519-04'
  | 'E-519-05'
  | 'E-519-06'

export interface Item519EvalCaseResult {
  id: Item519EvalId
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item519GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item519EvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function runCase(
  id: Item519EvalId,
  name: string,
  fn: () => Promise<string>
): Promise<Item519EvalCaseResult> {
  const t0 = Date.now()
  try {
    const detail = await fn()
    return { id, name, passed: true, durationMs: Date.now() - t0, detail }
  } catch (err) {
    return {
      id,
      name,
      passed: false,
      durationMs: Date.now() - t0,
      detail: '',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-519-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function runItem519GoldenEvalSuite(): Promise<Item519GoldenEvalReport> {
  const cases: Item519EvalCaseResult[] = []

  // E-519-01: Zhilian recommend/search projection + multi-slot greet canonicalization (0 SOURCE_CANDIDATE_MISMATCH)
  cases.push(
    await runCase(
      'E-519-01',
      '智联推荐/搜索投影数字 userMasterId + 多槽位强塞 resumeNumber 自动回正 0 SOURCE_CANDIDATE_MISMATCH',
      async () =>
        withTempDir(async (dir) => {
          const norm = normalizeCandidateRecordIdentity('zhilian', {
            uid: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv',
            userMasterId: '1214140455',
            resumeNumber: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv',
            userName: '张*'
          })
          assert(norm.uid === '1214140455', `Expected numeric uid 1214140455, got ${String(norm.uid)}`)
          assert(
            norm.candidateRef === 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv',
            'candidateRef must preserve resumeNumber'
          )

          // Build strict contact.mjs:184 stub CLI and verify slot-2 greet with polluted uid succeeds
          const skillsPath = path.join(dir, 'skills')
          const cliPath = path.join(skillsPath, 'packages', 'zhilian', 'bin', 'recruit-zhilian.mjs')
          await fs.mkdir(path.dirname(cliPath), { recursive: true })
          await fs.writeFile(
            cliPath,
            `#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
const args = process.argv.slice(2)
const sub = args[0] || ''
const flag = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null }
const ws = flag('--workspace') || process.cwd()
const out = flag('--out')
const inp = flag('--input')
if (sub === 'whoami') { console.log(JSON.stringify({ ok: true, data: { accountId: 'zl_eval_1' } })); process.exit(0) }
if (sub === 'quota') { console.log(JSON.stringify({ ok: true, data: { fetchedAt: new Date().toISOString(), scenes: [{ scene: 'talent', total: 50, used: 0, unused: 50 }] } })); process.exit(0) }
if (sub === 'recommend') {
  const card = { userMasterId: '1214140455', resumeNumber: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv', resumeLanguage: '1', resumeK: 'K1', resumeT: 'T1' }
  const artifact = { request: { scope: { jobNumber: 'CC01' } }, response: { data: { list: [card] } } }
  if (out) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(artifact)) }
  console.log(JSON.stringify({ ok: true, data: { ...artifact, list: [card], totalCount: 1 } }))
  process.exit(0)
}
if (sub === 'greet') {
  if (flag('--plan')) { console.log(JSON.stringify({ ok: true, data: { executed: true } })); process.exit(0) }
  const p = JSON.parse(fs.readFileSync(inp, 'utf8'))
  const s = JSON.parse(fs.readFileSync(path.resolve(ws, p.sourceFile), 'utf8'))
  const c = s.response.data.list[p.sourceIndex]
  if (String(c.userMasterId || c.userId) !== String(p.uid)) {
    console.log(JSON.stringify({ ok: false, error: { code: 'SOURCE_CANDIDATE_MISMATCH', message: 'mismatch' } }))
    process.exit(1)
  }
  if (out) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify({ ok: true, uid: p.uid })) }
  console.log(JSON.stringify({ ok: true, data: { planned: true, uid: p.uid } }))
  process.exit(0)
}
console.log(JSON.stringify({ ok: true, data: {} }))
`,
            { mode: 0o755 }
          )

          const ws2 = path.join(dir, 'ws-slot2')
          await fs.mkdir(ws2, { recursive: true })
          const runner = new NodeCliRunner({
            recruitingSkillsPath: skillsPath,
            hrWorkspace: ws2,
            platformStateRoot: path.join(dir, 'state'),
            autoMarkRead: false
          })
          const slot2: ResolvedChannelAccountSlot = {
            platform: 'zhilian',
            accountId: 'slot-2',
            slotKey: 'zhilian:slot-2',
            label: '智联副号',
            isDefault: false,
            workspaceDir: ws2,
            sessionPath: path.join(dir, 'state', 'zhilian-operations', 'slots', 'slot-2', 'session.json'),
            stateRoot: path.join(dir, 'state', 'zhilian-operations', 'slots', 'slot-2'),
            partition: 'persist:dsh-recruit-zhilian-slot-2'
          }
          runner.registerAccountSlot(slot2)
          await runner.runWithAccountSlot(slot2, async () => {
            const rec = await runner.channelRecommend('zhilian', { jobId: 'CC01', pageNo: 0 })
            assert(rec.ok, 'recommend must succeed')
            const greet = await runner.channelGreet('zhilian', {
              execute: true,
              requestId: 'eval-519-zl-1',
              input: {
                jobNumber: 'CC01',
                source: 'recommend',
                uid: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv',
                candidate: { resumeNumber: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv', uid: 'kxvQ7IuDBSmJwsTqgdQf14dkLI4RPvkv' },
                greetingText: '您好，看到您的岗位背景非常匹配，欢迎沟通。'
              }
            })
            assert(greet.ok, `Expected greet ok, got ${greet.errorCode}: ${greet.errorMessage}`)
          })
          return 'zhilian:slot-2 polluted resumeNumber uid -> canonicalized to 1214140455 (0 SOURCE_CANDIDATE_MISMATCH)'
        })
    )
  )

  // E-519-02: BOSS multi-slot coexistence receipt auto-provisioning & fail-closed
  cases.push(
    await runCase(
      'E-519-02',
      'BOSS 多槽位（default + slot-2）共存收据按需自动装配 + 真实 bridge.mjs 校验 + 哈希篡改 fail-closed',
      async () =>
        withTempDir(async (dir) => {
          const hash = await computeBossChatMqttProtocolHash(BUNDLED_SKILLS_ROOT)
          assert(hash.ok && VERIFIED_BOSS_CHAT_MQTT_SHA256_ALLOWLIST.has(hash.sha256), 'bundled hash must be allowlisted')

          const bridgeMod = (await import(
            pathToFileURL(path.join(BUNDLED_SKILLS_ROOT, 'packages', 'boss', 'scripts', 'bridge.mjs')).href
          )) as {
            readChatCoexistenceReceipt: (
              root: string,
              env?: NodeJS.ProcessEnv
            ) => Promise<false | { userId?: string; sendVerified?: boolean; markReadVerified?: boolean }>
          }
          const protocolRoot = path.join(BUNDLED_SKILLS_ROOT, 'packages', 'boss', 'protocol')

          const slot2Root = path.join(dir, 'boss-operations', 'slots', 'slot-2')
          const prov = await ensureBossChatCoexistenceReceiptForSlot({
            stateRoot: slot2Root,
            userId: '881122334',
            expectedUserId: '881122334',
            recruitingSkillsPath: BUNDLED_SKILLS_ROOT
          })
          assert(prov.ok && prov.status === 'provisioned', 'slot-2 receipt must provision')
          const verified = await bridgeMod.readChatCoexistenceReceipt(protocolRoot, {
            ...process.env,
            RECRUITING_STATE_ROOT: slot2Root
          })
          assert(
            verified && verified.sendVerified === true && verified.markReadVerified === true && verified.userId === '881122334',
            `bridge.mjs rejected provisioned receipt: ${JSON.stringify(verified)}`
          )

          // Fail-closed on unknown hash
          const fakeSkills = path.join(dir, 'fake-skills')
          const fakeMqtt = path.join(fakeSkills, 'packages', 'boss', 'protocol', 'scripts', 'boss', 'lib', 'chat-mqtt.mjs')
          await fs.mkdir(path.dirname(fakeMqtt), { recursive: true })
          await fs.writeFile(fakeMqtt, 'export const modified = true;\n', 'utf8')
          const blocked = await ensureBossChatCoexistenceReceiptForSlot({
            stateRoot: path.join(dir, 'boss-blocked'),
            userId: '881122334',
            recruitingSkillsPath: fakeSkills
          })
          assert(!blocked.ok && blocked.reason === 'PROTOCOL_HASH_NOT_ALLOWLISTED', 'must fail closed on unverified hash')
          return 'default/slot-2 0600 receipt verified by upstream bridge.mjs; unverified hash fail-closed'
        })
    )
  )

  // E-519-03: BOSS auto-push same-day multi-account isolation + deterministic 400 safe downgrade + exitCode 4 lock
  cases.push(
    await runCase(
      'E-519-03',
      'BOSS 自动推知遇同日双账号/评审背景强隔离 + 确定性 400 单次安全降级 + 退出码 4 严禁重发',
      async () =>
        withTempDir(async (dir) => {
          const configStore = new ConfigStore({ hrWorkspace: dir, platformStateRoot: path.join(dir, 'state') })
          const secretStore = new SecretStore({ mode: 'memory' })
          await secretStore.setZhiyuCredential({
            origin: 'https://zhiyu.ciqtek.com',
            token: 'sk_screening_eval_519',
            userId: 'u-1',
            userName: 'HR',
            agentId: 'a-1',
            role: 'member',
            expiresAt: new Date(Date.now() + 86_400_000).toISOString()
          })

          const pdfBytes = Buffer.from('%PDF-1.4\n% eval-519\n%%EOF\n', 'utf8')
          const pdfPath = path.join(dir, 'eval.pdf')
          await fs.writeFile(pdfPath, pdfBytes)
          const sha256 = createHash('sha256').update(pdfBytes).digest('hex')

          const makeRound = async (roundId: string, uid: string, accountId: string) => {
            await configStore.writeRound({
              schemaVersion: 1,
              roundId,
              platform: 'boss',
              jobContext: { key: `job-${roundId}`, title: '生产测试工程师', requirements: '本科' },
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              candidates: [
                {
                  uid,
                  platform: 'boss',
                  accountId,
                  name: `候选人-${uid}`,
                  decision: 'recommend',
                  score: 88,
                  summary: '合适',
                  evidence: [{ claim: '生产测试', sourceQuote: '具备生产测试经验' }],
                  gaps: [],
                  draftReason: '推荐',
                  rawResumeText: '具备生产测试经验',
                  attachment: {
                    kind: 'original_attachment',
                    verified: true,
                    localPath: pdfPath,
                    sha256,
                    sizeBytes: pdfBytes.length,
                    filename: 'eval.pdf',
                    mimeType: 'application/pdf'
                  },
                  pushState: { status: 'not_pushed', requestId: null, batchId: null, pushedAt: null, reconciledAt: null, lastError: null }
                }
              ]
            })
          }
          await makeRound('r-eval-1', 'e1', 'default')
          await makeRound('r-eval-2', 'e2', 'slot-2')
          await makeRound('r-eval-3', 'e3', 'default')

          const nowIso = new Date().toISOString()
          await configStore.savePushTransaction({
            requestId: 'eval-prev-legacy',
            platform: 'boss',
            roundId: 'r-eval-3',
            sourceBatchId: 'boss-r-eval-3-prev',
            sourceRunId: 'r-eval-3-prev',
            appendTo: null,
            pushMode: 'auto',
            autoPushJobKey: 'all:title:生产测试工程师-eval',
            sourceJobTitle: '生产测试工程师',
            recommendedJobTitle: '生产测试工程师',
            title: 'BOSS直聘-生产测试工程师-自动推-20261221',
            account: 'BOSS直聘 · 主号',
            candidateUids: ['e0'],
            reviewerIds: ['rev-1'],
            materialIds: { e0: 'm0' },
            status: 'succeeded',
            batchId: 'batch_legacy_collision',
            locked: false,
            createdAt: nowIso,
            updatedAt: nowIso,
            reconciledAt: null,
            lastError: null
          })

          let matUploads = 0
          let forceUnknown = false
          const client = new ZhiyuClient({
            origin: 'https://zhiyu.ciqtek.com',
            configStore,
            secretStore,
            fetchImpl: (async (_url: string, init?: RequestInit) => {
              const body = init?.body
                ? (JSON.parse(String(init.body)) as { tool?: string; arguments?: Record<string, unknown> })
                : {}
              const toolArgs = body.arguments ?? {}
              if (body.tool === 'screening_upload_material') {
                matUploads += 1
                return new Response(JSON.stringify({ structuredContent: { materialId: `m_${matUploads}` } }), { status: 200 })
              }
              if (body.tool === 'screening_upload_batch') {
                if (forceUnknown) return new Response(JSON.stringify({ structuredContent: {} }), { status: 200 })
                if (toolArgs.appendTo === 'batch_legacy_collision') {
                  return new Response(
                    JSON.stringify({ message: '补充资料不能改写原批次标题、评审背景或来源账号' }),
                    { status: 400 }
                  )
                }
                return new Response(JSON.stringify({ structuredContent: { batchId: `batch_ok_${matUploads}` } }), { status: 200 })
              }
              return new Response(JSON.stringify({ structuredContent: {} }), { status: 200 })
            }) as typeof globalThis.fetch
          })

          const auth = { jobKey: 'all:title:生产测试工程师-eval', enabledAt: nowIso }
          const rDefault = await client.pushBatch({
            roundId: 'r-eval-1',
            platform: 'boss',
            candidateUids: ['e1'],
            reviewerIds: ['rev-1'],
            account: 'BOSS直聘 · 主号',
            accountId: 'default',
            confirmedByUser: true,
            requestId: 'eval-push-1',
            pushMode: 'auto',
            autoPushAuthorization: auth
          })
          assert(rDefault.transaction.status === 'succeeded' && rDefault.transaction.appendTo === null, 'downgrade must create standalone batch')
          assert(matUploads === 1, `Expected 1 material upload, got ${matUploads}`)

          const rSlot2 = await client.pushBatch({
            roundId: 'r-eval-2',
            platform: 'boss',
            candidateUids: ['e2'],
            reviewerIds: ['rev-1'],
            account: 'BOSS直聘 · 副号',
            accountId: 'slot-2',
            confirmedByUser: true,
            requestId: 'eval-push-2',
            pushMode: 'auto',
            autoPushAuthorization: auth
          })
          assert(rSlot2.transaction.appendTo === null && rSlot2.transaction.accountId === 'slot-2', 'slot-2 must isolate from default')

          forceUnknown = true
          let threwUnknown = false
          try {
            await client.pushBatch({
              roundId: 'r-eval-3',
              platform: 'boss',
              candidateUids: ['e3'],
              reviewerIds: ['rev-1'],
              account: 'BOSS直聘 · 主号',
              accountId: 'default',
              confirmedByUser: true,
              requestId: 'eval-push-unknown',
              pushMode: 'auto',
              autoPushAuthorization: auth
            })
          } catch (err) {
            threwUnknown = err instanceof ZhiyuClientError && err.exitCode === 4
          }
          assert(threwUnknown, 'exitCode 4 unknown write must throw ZhiyuClientError(exitCode=4) without downgrade')
          const uTx = await configStore.readPushTransaction('eval-push-unknown')
          assert(uTx?.status === 'unknown' && uTx.locked === true, 'unknown tx must remain locked')
          return 'multi-account isolated + 400 safe standalone downgrade reused materialId + exitCode 4 strictly locked'
        })
    )
  )

  // E-519-04: accept_attachment missing platform zero liepin false alarm + deep-page securityId hydration
  cases.push(
    await runCase(
      'E-519-04',
      'accept_attachment 省略 platform 零误报猎聘 + 527 会话深页 securityId 3 级补全',
      async () =>
        withTempDir(async (dir) => {
          assert(
            detectChannelMutexPlatform('recruit_channel_accept_attachment', { execute: true, uid: '77766871' }) === 'boss',
            'accept_attachment without platform must resolve to boss'
          )
          assert(
            detectChannelMutexPlatform('recruit_channel_history', { uid: '77766871' }) === null,
            'generic channel tool without platform must not fall back to liepin'
          )
          assert(
            extractPlatformGreetExecuteTarget('recruit_channel_greet', { execute: true, uid: '1' }).isGreetExecute === false,
            'channel_greet without platform must not fall back to liepin'
          )
          const parsed = channelAcceptAttachmentInputSchema.safeParse({ execute: true, uid: '77766871' })
          assert(parsed.success && parsed.data.platform === 'boss', 'schema default must be boss')

          const offsets: number[] = []
          let hydratedSec = ''
          const runner = new NodeCliRunner({
            recruitingSkillsPath: path.join(dir, 'skills'),
            hrWorkspace: dir,
            enableBossAttachmentNetworkFallback: true,
            executor: async ({ args }) => {
              const sub = args[1] ?? ''
              if (sub === 'history') {
                return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { messages: [] } }), stderr: '' }
              }
              if (sub === 'conversations') {
                const off = Number(args[args.indexOf('--offset') + 1] ?? 0)
                offsets.push(off)
                const rows = Array.from({ length: 100 }, (_, i) => ({
                  uid: String(500000 + off + i),
                  securityId: `sec_${off + i}`,
                  friendSource: 0
                }))
                if (off === 200) rows[5] = { uid: '77766871', securityId: 'sec_deep_77766871', friendSource: 0 }
                return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { conversations: rows, hasMore: true } }), stderr: '' }
              }
              const inIdx = args.indexOf('--input')
              if (inIdx >= 0 && args[inIdx + 1]) {
                const payload = JSON.parse(await fs.readFile(args[inIdx + 1]!, 'utf8')) as { candidate?: { securityId?: string } }
                hydratedSec = String(payload.candidate?.securityId ?? '')
              }
              return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { accepted: true } }), stderr: '' }
            }
          })
          const res = await runner.channelAcceptAttachment('boss', {
            execute: true,
            requestId: 'eval-519-deep-1',
            input: { uid: '77766871' }
          })
          assert(res.ok, 'accept_attachment must succeed')
          assert(hydratedSec === 'sec_deep_77766871', `Expected sec_deep_77766871, got ${hydratedSec}`)
          assert(offsets.join(',') === '0,100,200', `Expected bounded offsets 0,100,200, got ${offsets.join(',')}`)
          return 'missing platform -> boss (0 liepin fallback) + deep page offset=200 hydrated sec_deep_77766871'
        })
    )
  )

  // E-519-05: D5 @zp & specialist receipt guards + zero false positives + dynamic prompt rules
  cases.push(
    await runCase(
      'E-519-05',
      '@zp 禁开纯回执单 + 专员禁以 blocked 回执 + 真实派单/真卡点 0 误杀 + 引擎提示词双规范',
      async () => {
        const denyZp = evaluateZpReceiptTicketGuard(
          'bot_send_message',
          {
            to: '@boss',
            title: '收到卡点请示，逐项批复',
            message: '收到，BOSS主号维持暂停，保持 blocked 等待 HR 处理。',
            report_to: 'me'
          },
          { isDispatcherSession: true }
        )
        assert(!denyZp.allowed && denyZp.code === 'ZP_RECEIPT_TICKET_FORBIDDEN', 'must deny @zp pure receipt')

        const allowZp = evaluateZpReceiptTicketGuard(
          'bot_send_message',
          {
            to: '@zhilian',
            title: '收到，切换检索词',
            message: '收到，请立刻把关键词改成 ICT 并重新搜索 2 页。',
            report_to: 'me'
          },
          { isDispatcherSession: true }
        )
        assert(allowZp.allowed, 'must allow actionable dispatch even starting with 收到')

        const denySpec = evaluateSpecialistReceiptBlockedGuard(
          'bot_send_message',
          { status: 'blocked', message: '收到批复，保持 blocked 结单。' },
          { isDispatcherSession: false }
        )
        assert(!denySpec.allowed && denySpec.code === 'SPECIALIST_RECEIPT_MUST_USE_DONE', 'must deny specialist receipt blocked')

        const allowSpec = evaluateSpecialistReceiptBlockedGuard(
          'bot_send_message',
          { status: 'blocked', message: 'BOSS 主号触发 BOSS_PLATFORM_PAUSED 风控墙，已 0 重试停手，需要 HR 扫码验证。' },
          { isDispatcherSession: false }
        )
        assert(allowSpec.allowed, 'must allow genuine specialist blocker')

        const prompt = buildRecruitingSystemPrompt(true)
        assert(prompt.includes('严禁反手发回执工单') && prompt.includes('严格区分 `blocked` 与 `done`'), 'system prompt must embed Rule 9 & Rule 11 anti-receipt rules')
        return 'ZP_RECEIPT_TICKET_FORBIDDEN + SPECIALIST_RECEIPT_MUST_USE_DONE verified with 0 false positives'
      }
    )
  )

  // E-519-06: Red lines & zero-touch guardrails (59/59 tools, @xs deny 59/59, zero-touch paths 0 bytes diff)
  cases.push(
    await runCase(
      'E-519-06',
      '全红线与零触碰守卫（59/59 工具守恒 + @xs 59/59 + 零触碰路径 0 bytes diff）',
      async () =>
        withTempDir(async (dir) => {
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            recruitingSkillsPath: path.join(dir, 'skills'),
            platformStateRoot: path.join(dir, 'state')
          })
          try {
            const specs = buildRecruitingDshToolSpecs(host)
            assert(specs.length === 59, `Expected exactly 59 native top-level tools, got ${specs.length}`)
            assert(
              ALL_RECRUITING_TOOL_NAMES.length === 59,
              `Expected ALL_RECRUITING_TOOL_NAMES === 59, got ${ALL_RECRUITING_TOOL_NAMES.length}`
            )
            const denySet = new Set<string>(ALL_RECRUITING_TOOL_NAMES)
            for (const spec of specs) {
              assert(denySet.has(spec.name), `@xs ALL_RECRUITING_TOOL_NAMES missing ${spec.name}`)
            }

            // Verify strict zero-touch paths against base commit 546fd97
            const zeroTouchPaths = [
              'packages/dsh-plugin-recruiting/vendor/recruiting-skills',
              'packages/dsh-plugin-recruiting/src/host/services/commission-isolation.ts',
              'packages/dsh-plugin-recruiting/assets/beisen',
              'packages/dsh-plugin-recruiting/bin/recruit-beisen-web.mjs',
              'skills/beisen-offer',
              'presets/skills/beisen-flow-manual',
              'presets/skills/liepin-cli-manual',
              'presets/skills/51job-cli-manual',
              'presets/commission-bot.json',
              'presets/sales-commission',
              'presets/bots-team.json',
              'apps/mobile',
              'patches',
              'services/relay-gateway',
              'package.json',
              'package-lock.json',
              'packages/dsh-plugin-recruiting/package.json',
              'packages/dsh-plugin-recruiting/package-lock.json',
              'scripts/migrate-recruiting-schedules.mjs'
            ]
            const diffOut = execFileSync(
              'git',
              ['diff', '--stat', '546fd97', '--', ...zeroTouchPaths],
              { cwd: REPO_ROOT, encoding: 'utf8' }
            ).trim()
            assert(diffOut === '', `Zero-touch paths must have 0 bytes diff, got:\n${diffOut}`)
            return `59/59 tools + @xs tools.deny 59/59 + ${zeroTouchPaths.length} zero-touch paths clean (0 bytes diff)`
          } finally {
            host.dispose()
          }
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((acc, c) => acc + c.durationMs, 0)
  return {
    suite: 'Item #519 Supply Chain 5 P0 Defects Golden Eval (E-519-01 .. E-519-06)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}
