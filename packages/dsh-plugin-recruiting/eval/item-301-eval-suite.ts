import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolvePlatformDotTone } from '../src/client/lib/bots-panel-bridge.js'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import { inspectSlotLocksAndIntents } from '../src/host/services/lock-inspector.js'
import type { ChannelReconcileStaleLockResult } from '../src/shared/types.js'

export type Item301EvalId = 'E-301-01' | 'E-301-02'

export interface Item301EvalCaseResult {
  id: Item301EvalId
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item301GoldenEvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item301EvalCaseResult[]
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message)
}

async function runCase(
  id: Item301EvalId,
  name: string,
  fn: () => Promise<string>
): Promise<Item301EvalCaseResult> {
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-301-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function writeJson(filePath: string, payload: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

async function createFakeSkillsDir(rootDir: string): Promise<string> {
  const skillsDir = path.join(rootDir, 'skills')
  for (const platform of ['boss', 'zhilian', 'liepin', '51job'] as const) {
    const cliPath = path.join(skillsDir, 'packages', platform, 'bin', `recruit-${platform}.mjs`)
    await fs.mkdir(path.dirname(cliPath), { recursive: true })
    await fs.writeFile(cliPath, '#!/usr/bin/env node\nconsole.log("{}")\n', {
      encoding: 'utf8',
      mode: 0o755
    })
  }
  return skillsDir
}

export async function runItem301GoldenEvalSuite(): Promise<Item301GoldenEvalReport> {
  const cases: Item301EvalCaseResult[] = []

  // E-301-01: BOSS terminal accepted-unverified/confirmed receipts emit 0 warnings/amber dots while keeping send-message & checkpoint-failed guarded
  cases.push(
    await runCase(
      'E-301-01',
      'BOSS accepted-unverified 终态回执零误报，且 send-message/checkpoint-failed 严格保留未决',
      async () => {
        return withTempDir(async (dir) => {
          const stateRoot = path.join(dir, 'state')
          const skillsDir = await createFakeSkillsDir(dir)
          const bossHex = path.join(stateRoot, 'boss-operations', 'e'.repeat(64))

          // 30 terminal accepted-unverified greet/request-attachment receipts
          for (let i = 1; i <= 30; i += 1) {
            const id = `eval-term-${String(i).padStart(2, '0')}`
            await writeJson(path.join(bossHex, `${id}.intent.json`), {
              requestId: id,
              operation: i % 2 === 0 ? 'request-attachment' : 'greet',
              startedAt: '2026-12-12T08:00:00.000Z'
            })
            await writeJson(path.join(bossHex, `${id}.receipt.json`), {
              requestId: id,
              ok: false,
              outcome: 'unknown',
              effectConfirmed: false,
              businessOk: true,
              platformAccepted: true,
              finishedAt: '2026-12-12T08:00:05.000Z'
            })
          }

          const cleanPlugin = createRecruitingHostPlugin({
            hrWorkspace: path.join(dir, 'ws'),
            recruitingSkillsPath: skillsDir,
            platformStateRoot: stateRoot,
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async () => ({
              exitCode: 0,
              stdout: JSON.stringify({
                ok: true,
                status: 'succeeded',
                data: { accountId: 'eval-301-a', accountName: 'Eval 301 A' }
              }),
              stderr: ''
            })
          })
          const status = await cleanPlugin.coordinator.syncFromBrowserSnapshot('boss', {
            platform: 'boss',
            capturedAt: '2026-12-15T02:00:00.000Z',
            url: 'https://www.zhipin.com/web/boss/index',
            cookies: [{ name: 'wt2', value: 'eval-cookie', domain: '.zhipin.com', path: '/' }]
          })
          assert(status.workspaceWarning === null, 'terminal accepted-unverified receipts must emit 0 warnings')
          assert(resolvePlatformDotTone(status) === 'online', 'sidebar dot must stay green online')
          cleanPlugin.dispose()

          // Add 2 guarded receipts: send-message unknown + submission-checkpoint-failed
          await writeJson(path.join(bossHex, 'eval-send-msg.intent.json'), {
            requestId: 'eval-send-msg',
            operation: 'send-message',
            startedAt: '2026-12-12T09:00:00.000Z'
          })
          await writeJson(path.join(bossHex, 'eval-send-msg.receipt.json'), {
            requestId: 'eval-send-msg',
            ok: false,
            outcome: 'unknown',
            effectConfirmed: false,
            businessOk: true,
            platformAccepted: true
          })
          await writeJson(path.join(bossHex, 'eval-ckpt.intent.json'), {
            requestId: 'eval-ckpt',
            operation: 'greet',
            startedAt: '2026-12-12T09:05:00.000Z'
          })
          await writeJson(path.join(bossHex, 'eval-ckpt.receipt.json'), {
            requestId: 'eval-ckpt',
            ok: false,
            outcome: 'unknown',
            effectConfirmed: false,
            businessOk: true,
            platformAccepted: true,
            effectEvidence: { kind: 'submission-checkpoint-failed' }
          })

          const inspected = await inspectSlotLocksAndIntents(path.join(stateRoot, 'boss-operations'), {
            platform: 'boss',
            isPidAlive: () => false
          })
          assert(inspected.unresolvedIntents.length === 2, `expected 2 guarded unresolved, got ${inspected.unresolvedIntents.length}`)
          return '30 条 accepted-unverified 零告警零黄点；send-message 与 submission-checkpoint-failed 严格拦截保留'
        })
      }
    )
  )

  // E-301-02: Mixed directory (367 terminal + 9 genuine unresolved) surfaces and settles ONLY the 9 genuine unresolved
  cases.push(
    await runCase(
      'E-301-02',
      '混合目录（367 终态 + 9 真未决）精准仅透出并结案 9 条，零误伤终态回执',
      async () => {
        return withTempDir(async (dir) => {
          const stateRoot = path.join(dir, 'state')
          const skillsDir = await createFakeSkillsDir(dir)
          const bossHex = path.join(stateRoot, 'boss-operations', 'f'.repeat(64))
          await fs.mkdir(bossHex, { recursive: true })

          await Promise.all(
            Array.from({ length: 367 }, async (_, idx) => {
              const id = `eval-t-${String(idx + 1).padStart(3, '0')}`
              await Promise.all([
                fs.writeFile(
                  path.join(bossHex, `${id}.intent.json`),
                  JSON.stringify({ requestId: id, operation: 'greet', startedAt: '2026-12-12T08:00:00.000Z' })
                ),
                fs.writeFile(
                  path.join(bossHex, `${id}.receipt.json`),
                  JSON.stringify({
                    requestId: id,
                    ok: false,
                    outcome: 'unknown',
                    effectConfirmed: false,
                    businessOk: true,
                    platformAccepted: true
                  })
                )
              ])
            })
          )

          const genuineIds = Array.from({ length: 9 }, (_, i) => `eval-u-${String(i + 1).padStart(2, '0')}`)
          for (const id of genuineIds) {
            await writeJson(path.join(bossHex, `${id}.intent.json`), {
              requestId: id,
              operation: 'greet',
              startedAt: '2026-12-07T08:00:00.000Z'
            })
            await writeJson(path.join(bossHex, `${id}.receipt.json`), {
              requestId: id,
              ok: false,
              outcome: 'unknown',
              effectConfirmed: false,
              businessOk: false,
              platformAccepted: false
            })
          }

          const settled: string[] = []
          const plugin = createRecruitingHostPlugin({
            hrWorkspace: path.join(dir, 'ws'),
            recruitingSkillsPath: skillsDir,
            platformStateRoot: stateRoot,
            secretStoreOptions: { mode: 'memory' },
            cliExecutor: async ({ args }) => {
              const subArgs = args.slice(1)
              if (subArgs.includes('whoami')) {
                return {
                  exitCode: 0,
                  stdout: JSON.stringify({
                    ok: true,
                    status: 'succeeded',
                    data: { accountId: 'eval-301-b', accountName: 'Eval 301 B' }
                  }),
                  stderr: ''
                }
              }
              const reqId = subArgs[subArgs.indexOf('--request-id') + 1]
              if (subArgs.includes('--settle') && subArgs.includes('--execute') && reqId) {
                settled.push(reqId)
                await writeJson(path.join(bossHex, `${reqId}.receipt.json`), {
                  ok: false,
                  outcome: 'failure',
                  requestId: reqId,
                  platformAccepted: false,
                  definitiveNoEffect: true,
                  reconciled: true
                })
              }
              return {
                exitCode: 0,
                stdout: JSON.stringify({ ok: true, status: 'succeeded', data: { settled: true } }),
                stderr: ''
              }
            }
          })
          Object.defineProperty(plugin.coordinator, 'now', {
            value: () => Date.parse('2026-12-15T02:00:00.000Z')
          })
          Object.defineProperty(plugin.coordinator, 'isPidAlive', { value: () => false })

          const synced = await plugin.coordinator.syncFromBrowserSnapshot('boss', {
            platform: 'boss',
            capturedAt: '2026-12-15T02:00:00.000Z',
            url: 'https://www.zhipin.com/web/boss/index',
            cookies: [{ name: 'wt2', value: 'eval-cookie', domain: '.zhipin.com', path: '/' }]
          })
          assert(synced.workspaceWarning?.unresolvedCount === 9, `expected 9 unresolved, got ${synced.workspaceWarning?.unresolvedCount}`)
          assert(resolvePlatformDotTone(synced) === 'paused_risk', 'sidebar dot must be amber before settle')

          const res = await plugin.httpRouter.handleRequest({
            method: 'POST',
            path: '/api/recruiting/channels/boss/reconcile-stale-lock',
            body: {
              confirmDisposition: 'abandoned_no_retry',
              settleAllHistorical: true,
              reason: 'Eval 301 settle 9 genuine legacy receipts'
            }
          })
          assert(res.status === 200, `expected 200, got ${res.status}`)
          const data = (res.body as { data: ChannelReconcileStaleLockResult }).data
          assert(data.cleared === true && data.remainingUnresolvedCount === 0, 'must clear all 9 genuine unresolved')
          assert(settled.length === 9, `expected 9 settled, got ${settled.length}`)
          assert(data.status.workspaceWarning === null, 'workspaceWarning must clear')
          assert(resolvePlatformDotTone(data.status) === 'online', 'sidebar dot must return to online')
          plugin.dispose()
          return '367 终态 + 9 真未决目录精准仅上报 9 条，批量结案 9/9 后自动恢复绿点'
        })
      }
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  const totalDurationMs = cases.reduce((acc, c) => acc + c.durationMs, 0)
  return {
    suite: 'Item #301 BOSS Terminal Receipt Alignment Golden Eval (E-301-01~02)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs,
    cases
  }
}
