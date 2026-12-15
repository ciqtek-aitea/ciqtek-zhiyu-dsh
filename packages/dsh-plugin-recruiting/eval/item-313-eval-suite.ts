import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createRecruitingHostPlugin } from '../src/host/index.js'
import {
  inspectLocalCandidateLedger,
  projectCompactSourcingOutput
} from '../src/host/services/compact-card-projector.js'
import { NodeCliRunner, type CommandExecutor } from '../src/host/services/node-cli-runner.js'

export interface Item313EvalCaseResult {
  id: string
  name: string
  passed: boolean
  skipped?: boolean
  durationMs: number
  detail: string
  error?: string
}

export interface Item313EvalReport {
  suite: string
  timestamp: string
  total: number
  passed: number
  failed: number
  totalDurationMs: number
  cases: Item313EvalCaseResult[]
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function runCase(
  id: string,
  name: string,
  fn: () => Promise<string>
): Promise<Item313EvalCaseResult> {
  const startedAt = Date.now()
  try {
    const detail = await fn()
    return { id, name, passed: true, durationMs: Date.now() - startedAt, detail }
  } catch (err) {
    return {
      id,
      name,
      passed: false,
      durationMs: Date.now() - startedAt,
      detail: '',
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-eval-313-'))
  try {
    return await fn(dir)
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function runItem313GoldenEvalSuite(): Promise<Item313EvalReport> {
  const cases: Item313EvalCaseResult[] = []

  // E-313-01: Zhilian compact cards retain resumeK/resumeT/context + stay <= 8 KB for 20 fresh cards
  cases.push(
    await runCase(
      'E-313-01',
      '智联 CompactCardProjector 保留 resumeK/resumeT/resumeLanguage/context 且 20 条卡片 <= 8 KB',
      async () =>
        withTempDir(async (dir) => {
          const ledger = await inspectLocalCandidateLedger('zhilian', dir)
          const rawCards = Array.from({ length: 20 }, (_, i) => ({
            userMasterId: `7000${i}`,
            resumeNumber: `RN_EVAL313_${i}`,
            resumeLanguage: 1,
            resumeK: `A0B1C2D3E4F5061728394A5B6C7D8E${String(i).padStart(2, '0')}`,
            resumeT: String(1797307337000 + i),
            jobNumber: 'CC_EVAL_JOB_313',
            name: `Eval Cand ${i}`,
            education: '硕士',
            workYears: '5年',
            raw: { huge: 'X'.repeat(3500) }
          }))

          const projected = await projectCompactSourcingOutput({
            platform: 'zhilian',
            mode: 'search',
            rawData: {
              response: { data: { list: rawCards, total: 20 } },
              request: { scope: { jobNumber: 'CC_EVAL_JOB_313' } },
              pageNo: 1,
              hasMore: false
            },
            workspaceDir: dir,
            ledgerIndex: ledger
          })

          const bytes = Buffer.byteLength(JSON.stringify(projected), 'utf8')
          assert(bytes <= 8_192, `projected bytes ${bytes} exceeded 8 KB`)
          assert(projected.freshCards.length > 0, 'expected inline freshCards')
          const first = projected.freshCards[0]!
          assert(first.resumeK === rawCards[0]!.resumeK, 'resumeK stripped from compact card')
          assert(first.resumeT === rawCards[0]!.resumeT, 'resumeT stripped from compact card')
          assert(first.resumeLanguage === '1', 'resumeLanguage missing')
          assert(first.context === 'search', 'context missing')
          assert(first.jobNumber === 'CC_EVAL_JOB_313', 'jobNumber missing')
          return `20 条智联膨胀卡片压缩至 ${bytes}B，100% 保留 resumeK/resumeT/resumeLanguage/jobNumber/context`
        })
    )
  )

  // E-313-02: Zhilian & BOSS channelResume Layer-2 defense-in-depth auto-hydration (memory + post-restart disk)
  cases.push(
    await runCase(
      'E-313-02',
      '智联与 BOSS channelResume 双层自动水合（内存缓存 + 重启后磁盘 _dsh-artifacts 兜底恢复）',
      async () =>
        withTempDir(async (dir) => {
          const artifactDir = path.join(dir, '招聘档案', 'zhilian', 'runs', '_dsh-artifacts')
          await fs.mkdir(artifactDir, { recursive: true })
          await fs.writeFile(
            path.join(artifactDir, 'search-eval313.json'),
            JSON.stringify({
              api: 'search',
              request: { scope: { jobNumber: 'CC_EVAL_DISK' } },
              response: {
                code: 200,
                data: {
                  list: [
                    {
                      userMasterId: '99112233',
                      resumeNumber: 'RN_EVAL_DISK_01',
                      resumeLanguage: 1,
                      resumeK: 'FEEDFACE0123456789ABCDEF01234567',
                      resumeT: '1797307337655'
                    }
                  ]
                }
              }
            }),
            'utf8'
          )

          let zhilianPayload: Record<string, unknown> | null = null
          let bossCandidate: Record<string, unknown> | null = null
          const mockExec: CommandExecutor = async ({ args }) => {
            const bin = args[0] ?? ''
            const sub = args[1] ?? ''
            const inputIdx = args.indexOf('--input')
            const inputJson =
              inputIdx >= 0 && args[inputIdx + 1]
                ? (JSON.parse(await fs.readFile(args[inputIdx + 1]!, 'utf8')) as Record<
                    string,
                    unknown
                  >)
                : {}
            if (bin.includes('boss') && sub === 'search') {
              return {
                exitCode: 0,
                stdout: JSON.stringify({
                  ok: true,
                  status: 'succeeded',
                  data: {
                    cards: [
                      {
                        geekId: '66778899',
                        securityId: 'sec_eval313',
                        encryptGeekId: 'eg_eval313',
                        encryptJobId: 'ej_eval313',
                        lid: 'lid_eval313',
                        suid: 'suid_eval313',
                        expectId: 'exp_eval313',
                        geekSource: 0
                      }
                    ]
                  }
                }),
                stderr: ''
              }
            }
            if (bin.includes('boss') && sub === 'resume') {
              bossCandidate = (inputJson.candidate as Record<string, unknown>) ?? null
            }
            if (bin.includes('zhilian') && sub === 'resume') {
              zhilianPayload = inputJson
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({ ok: true, status: 'succeeded', data: {} }),
              stderr: ''
            }
          }

          const runner = new NodeCliRunner({
            recruitingSkillsPath: dir,
            hrWorkspace: dir,
            executor: mockExec
          })
          await runner.channelResume('zhilian', { candidateRef: 'RN_EVAL_DISK_01' })
          assert(
            zhilianPayload?.resumeK === 'FEEDFACE0123456789ABCDEF01234567' &&
              zhilianPayload?.resumeT === '1797307337655' &&
              zhilianPayload?.context === 'search',
            'Zhilian disk auto-hydration failed'
          )

          await runner.channelSearch('boss', { jobId: 'ej_eval313', keyword: '光学' })
          await runner.channelResume('boss', { candidateRef: 'sec_eval313' })
          assert(
            bossCandidate?.lid === 'lid_eval313' &&
              bossCandidate?.suid === 'suid_eval313' &&
              bossCandidate?.encryptGeekId === 'eg_eval313',
            'BOSS expanded-resume auto-hydration failed'
          )
          return '智联无 resumeK/T 调用自动从磁盘产物水合成功，BOSS 仅传 securityId 自动水合 lid/suid/encryptGeekId'
        })
    )
  )

  // E-313-03: Dead-PID BOSS account.lock in boss-operations/<hex64>/account.lock surfaces reconcile warning
  cases.push(
    await runCase(
      'E-313-03',
      'BOSS 死进程 account.lock 零网络刷新自动透出核对清理按钮（不依赖手动同步）',
      async () =>
        withTempDir(async (dir) => {
          const stateRoot = path.join(dir, 'state')
          const hexDir = path.join(
            stateRoot,
            'boss-operations',
            'a1b2c3d4e5f60000000000000000000000000000000000000000000000000009'
          )
          await fs.mkdir(hexDir, { recursive: true })
          await fs.writeFile(
            path.join(hexDir, 'account.lock'),
            JSON.stringify({ pid: 99123, operation: 'greet', requestId: 'req-eval-313' }),
            'utf8'
          )
          const host = createRecruitingHostPlugin({
            hrWorkspace: dir,
            platformStateRoot: stateRoot,
            secretStoreOptions: { mode: 'memory' },
            isPidAlive: () => false
          })
          try {
            await host.coordinator.refreshResidualLockWarnings({ platforms: ['boss'], force: true })
            const st = host.coordinator.getStatus('boss')
            assert(st.workspaceWarning?.code === 'WRITE_LOCK_PRESENT', 'expected WRITE_LOCK_PRESENT')
            assert(st.workspaceWarning?.canReconcileStaleLock === true, 'expected canReconcileStaleLock=true')
            return '死进程 BOSS account.lock 零网络即时透出 WRITE_LOCK_PRESENT 与核对清理入口'
          } finally {
            host.dispose()
          }
        })
    )
  )

  const passed = cases.filter((c) => c.passed).length
  const failed = cases.length - passed
  return {
    suite: 'Item #313 P0 Hotfix Golden Eval (E-313-01~03)',
    timestamp: new Date().toISOString(),
    total: cases.length,
    passed,
    failed,
    totalDurationMs: cases.reduce((sum, c) => sum + c.durationMs, 0),
    cases
  }
}
