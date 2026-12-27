import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  NodeCliRunner,
  type CliCommandExecution,
  type CliCommandRequest
} from '../src/host/services/node-cli-runner.js'
import { RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE } from '../src/host/services/cold-start-turn-guard.js'
import {
  claimOutboundIntent,
  classifyOutboundIntentObservation
} from '../src/host/services/outbound-intent.js'
import type { PlatformId } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'item640-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
}

async function readOutboundIntentRows(
  workspaceDir: string
): Promise<Array<{ file: string; status: string; requestId: string }>> {
  const root = path.join(workspaceDir, '.workbench', 'outbound-intents')
  const rows: Array<{ file: string; status: string; requestId: string }> = []
  let subdirs: string[] = []
  try {
    subdirs = await fs.readdir(root)
  } catch {
    return []
  }
  for (const sub of subdirs) {
    const subPath = path.join(root, sub)
    let files: string[] = []
    try {
      files = await fs.readdir(subPath)
    } catch {
      continue
    }
    for (const name of files) {
      if (!name.endsWith('.json')) continue
      const full = path.join(subPath, name)
      const parsed = JSON.parse(await fs.readFile(full, 'utf8')) as {
        status: string
        requestId: string
      }
      rows.push({ file: full, status: parsed.status, requestId: parsed.requestId })
    }
  }
  return rows
}

async function listAllOutboundIntentEntries(workspaceDir: string): Promise<string[]> {
  const root = path.join(workspaceDir, '.workbench', 'outbound-intents')
  const out: string[] = []
  let subdirs: string[] = []
  try {
    subdirs = await fs.readdir(root)
  } catch {
    return []
  }
  for (const sub of subdirs) {
    const subPath = path.join(root, sub)
    let files: string[] = []
    try {
      files = await fs.readdir(subPath)
    } catch {
      continue
    }
    for (const name of files) {
      out.push(path.join(sub, name))
    }
  }
  return out
}

function readFlag(args: readonly string[], flag: string): string | null {
  const idx = args.indexOf(flag)
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

describe('Item #640 Defect A: outbound-intents pre-send zero-write release & confirmed status transition', () => {
  it('releases outbound-intents on Zhilian blocked-before-send saved receipt (HISTORY_BOUNDARIES_UNVERIFIED) so retry succeeds, then locks confirmed tombstone', async () => {
    const dir = await makeTempDir('item640-zl-reqatt-')
    const planPath = path.join(dir, 'reqatt.plan.json')
    await writeJson(planPath, { action: 'request-attachment', uid: '88001' })

    const reqId = 'req_de5c6654-864f-4adc-a116-70975fa0ad79'
    const cliActionsDir = path.join(dir, '招聘档案', 'zhilian', 'runs', 'cli-actions')
    let attempt = 0
    const executedOutPaths: Array<string | null> = []

    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'mock-skills'),
      hrWorkspace: dir,
      autoMarkRead: false,
      executor: async ({ args }): Promise<CliCommandExecution> => {
        attempt += 1
        const explicitOut = readFlag(args, '--out')
        const outFile = explicitOut ?? path.join(cliActionsDir, `request-attachment-${reqId}.json`)
        executedOutPaths.push(explicitOut)
        // Simulate Zhilian assertNewOutFile (`OUTPUT_EXISTS` if file already exists)
        try {
          await fs.lstat(outFile)
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              ok: false,
              status: 'failed',
              platform: 'zhilian',
              command: 'request-attachment',
              data: null,
              error: { code: 'OUTPUT_EXISTS', message: `输出文件已存在，禁止覆盖：${outFile}` },
              retryPolicy: 'fix-input'
            }),
            stderr: ''
          }
        } catch {
          // Does not exist yet
        }

        if (attempt === 1) {
          await writeJson(outFile, {
            action: 'request-attachment',
            requestId: reqId,
            uid: '88001',
            effectConfirmed: false,
            cashPurchaseExecuted: false,
            checkoutFallbackExecuted: false,
            steps: [],
            outcome: 'blocked-before-send',
            error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED' }
          })
          return {
            exitCode: 3,
            stdout: JSON.stringify({
              ok: false,
              status: 'blocked',
              platform: 'zhilian',
              command: 'request-attachment',
              data: { saved: outFile, requestId: reqId, uid: '88001' },
              error: {
                code: 'HISTORY_BOUNDARIES_UNVERIFIED',
                message: '会话历史边界未核实',
                requestId: reqId
              },
              retryPolicy: 'after-user-action'
            }),
            stderr: ''
          }
        }

        await writeJson(outFile, {
          action: 'request-attachment',
          requestId: reqId,
          uid: '88001',
          effectConfirmed: true,
          platformAccepted: true,
          outcome: 'request-accepted-awaiting-candidate',
          steps: []
        })
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            platform: 'zhilian',
            command: 'request-attachment',
            data: {
              saved: outFile,
              requestId: reqId,
              ok: true,
              uid: '88001',
              outcome: 'request-accepted-awaiting-candidate'
            },
            error: null
          }),
          stderr: ''
        }
      }
    })

    // 1. First attempt fails before send (0 writes) -> claim MUST be released cleanly
    const first = await runner.channelRequestAttachment('zhilian', {
      execute: true,
      requestId: reqId,
      input: { uid: '88001', plan: planPath }
    })
    expect(first.ok).toBe(false)
    expect(first.errorCode).toBe('HISTORY_BOUNDARIES_UNVERIFIED')
    expect(await listAllOutboundIntentEntries(dir)).toEqual([])

    // 2. Legitimate retry with SAME requestId -> succeeds (neither RETRY_DUPLICATE_OUTBOUND_BLOCKED nor OUTPUT_EXISTS!)
    const second = await runner.channelRequestAttachment('zhilian', {
      execute: true,
      requestId: reqId,
      input: { uid: '88001', plan: planPath }
    })
    expect(second.ok).toBe(true)
    expect(attempt).toBe(2)
    expect(executedOutPaths[0]).toBeNull()
    expect(executedOutPaths[1]).toContain(`request-attachment-${reqId}-retry-`)

    // Tombstone MUST transition to `confirmed` (NOT `dispatched_unverified`)
    const rows = await readOutboundIntentRows(dir)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe('confirmed')
    expect(rows[0]?.requestId).toBe(reqId)

    // 3. Subsequent duplicate retry (same OR new requestId) MUST fail closed with RETRY_DUPLICATE_OUTBOUND_BLOCKED
    const dupSameId = await runner.channelRequestAttachment('zhilian', {
      execute: true,
      requestId: reqId,
      input: { uid: '88001', plan: planPath }
    })
    expect(dupSameId.ok).toBe(false)
    expect(dupSameId.errorCode).toBe(RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE)

    const dupNewId = await runner.channelRequestAttachment('zhilian', {
      execute: true,
      requestId: 'req_new_after_confirm_1234',
      input: { uid: '88001', plan: planPath }
    })
    expect(dupNewId.ok).toBe(false)
    expect(dupNewId.errorCode).toBe(RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE)
    expect(attempt).toBe(2)
  })

  it('releases outbound-intents on failed-no-effect (0 writes) and allows retry with either same or new requestId', async () => {
    const dir = await makeTempDir('item640-zl-failed-no-effect-')
    const planPath = path.join(dir, 'send.plan.json')
    await writeJson(planPath, { action: 'send-message', uid: '88002' })
    let calls = 0

    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'mock-skills'),
      hrWorkspace: dir,
      autoMarkRead: false,
      executor: async ({ args }): Promise<CliCommandExecution> => {
        calls += 1
        const rid = readFlag(args, '--request-id')!
        if (calls === 1) {
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              ok: false,
              status: 'failed',
              platform: 'zhilian',
              command: 'send',
              data: {
                requestId: rid,
                outcome: 'failed-no-effect',
                notSent: true,
                effectConfirmed: false,
                steps: []
              },
              error: { code: 'OPERATION_ABORTED', message: '发送前取消', requestId: rid },
              retryPolicy: 'retry-safe'
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            platform: 'zhilian',
            command: 'send',
            data: { requestId: rid, outcome: 'confirmed', effectConfirmed: true }
          }),
          stderr: ''
        }
      }
    })

    const first = await runner.channelSend('zhilian', {
      execute: true,
      requestId: 'req_abort_before_send_1',
      input: { uid: '88002', message: '您好，方便发份简历吗？', plan: planPath }
    })
    expect(first.ok).toBe(false)
    expect(await listAllOutboundIntentEntries(dir)).toEqual([])

    const retry = await runner.channelSend('zhilian', {
      execute: true,
      requestId: 'req_abort_before_send_2',
      input: { uid: '88002', message: '您好，方便发份简历吗？', plan: planPath }
    })
    expect(retry.ok).toBe(true)
    expect(calls).toBe(2)
    const rows = await readOutboundIntentRows(dir)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe('confirmed')
  })

  it('STRICTLY FAILS CLOSED on unknown, submitted_or_unknown, partial, platform-rejected, non-empty steps, symlinked/tampered saved receipt, timeout, and crash', async () => {
    const cases: Array<{
      name: string
      run: (dir: string, reqId: string) => (req: CliCommandRequest) => Promise<CliCommandExecution>
    }> = [
      {
        name: 'exitCode 4 unknown outcome',
        run: (_dir, reqId) => async () => ({
          exitCode: 4,
          stdout: JSON.stringify({
            ok: false,
            status: 'unknown',
            data: { requestId: reqId, outcome: 'unknown', effectConfirmed: false, steps: [] },
            error: { code: 'WRITE_OUTCOME_UNKNOWN', message: '结果未知', requestId: reqId },
            retryPolicy: 'reconcile-only'
          }),
          stderr: ''
        })
      },
      {
        name: 'submitted_or_unknown status',
        run: (_dir, reqId) => async () => ({
          exitCode: 1,
          stdout: JSON.stringify({
            ok: false,
            status: 'failed',
            data: { requestId: reqId, status: 'submitted_or_unknown', effectConfirmed: false, steps: [] },
            error: { code: 'CONTACT_FAILED', message: '状态不明', requestId: reqId }
          }),
          stderr: ''
        })
      },
      {
        name: 'partial exitCode 2 (write confirmed, local ledger pending)',
        run: (_dir, reqId) => async () => ({
          exitCode: 2,
          stdout: JSON.stringify({
            ok: false,
            status: 'partial',
            data: { requestId: reqId, outcome: 'confirmed', effectConfirmed: true },
            error: { code: 'LEDGER_COMMITTED_EXPORT_PENDING', message: '部分完成', requestId: reqId }
          }),
          stderr: ''
        })
      },
      {
        name: 'platform-rejected (network write WAS dispatched)',
        run: (_dir, reqId) => async () => ({
          exitCode: 3,
          stdout: JSON.stringify({
            ok: false,
            status: 'blocked',
            data: { requestId: reqId, outcome: 'platform-rejected', effectConfirmed: false, steps: [] },
            error: { code: 'PLATFORM_REJECTED', message: '平台拒绝', requestId: reqId },
            retryPolicy: 'never'
          }),
          stderr: ''
        })
      },
      {
        name: 'blocked-before-send with non-empty steps (checkout/side-effect started)',
        run: (_dir, reqId) => async () => ({
          exitCode: 3,
          stdout: JSON.stringify({
            ok: false,
            status: 'blocked',
            data: {
              requestId: reqId,
              outcome: 'blocked-before-send',
              effectConfirmed: false,
              steps: [{ stage: 'order', evidence: 'x.json' }]
            },
            error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', message: '步骤非空', requestId: reqId }
          }),
          stderr: ''
        })
      },
      {
        name: 'blocked-before-send with writeResponse present',
        run: (_dir, reqId) => async () => ({
          exitCode: 3,
          stdout: JSON.stringify({
            ok: false,
            status: 'blocked',
            data: {
              requestId: reqId,
              outcome: 'blocked-before-send',
              effectConfirmed: false,
              steps: [],
              writeResponse: { code: 200 }
            },
            error: { code: 'CONTACT_FAILED', message: '已有写回执', requestId: reqId }
          }),
          stderr: ''
        })
      },
      {
        name: 'symlinked data.saved receipt outside workspace',
        run: (dir, reqId) => async () => {
          const outside = await makeTempDir('item640-outside-')
          const outsideFile = path.join(outside, 'fake.json')
          await writeJson(outsideFile, {
            requestId: reqId,
            outcome: 'blocked-before-send',
            effectConfirmed: false,
            steps: []
          })
          const linkPath = path.join(dir, 'symlink-receipt.json')
          await fs.symlink(outsideFile, linkPath)
          return {
            exitCode: 3,
            stdout: JSON.stringify({
              ok: false,
              status: 'blocked',
              data: { saved: linkPath, requestId: reqId },
              error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', message: '符号链接', requestId: reqId }
            }),
            stderr: ''
          }
        }
      },
      {
        name: 'saved receipt with mismatched requestId',
        run: (dir, reqId) => async () => {
          const wrongReceipt = path.join(dir, 'wrong-id-receipt.json')
          await writeJson(wrongReceipt, {
            requestId: 'req_some_other_id_999',
            outcome: 'blocked-before-send',
            effectConfirmed: false,
            steps: []
          })
          return {
            exitCode: 3,
            stdout: JSON.stringify({
              ok: false,
              status: 'blocked',
              data: { saved: wrongReceipt, requestId: reqId },
              error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', message: '请求号不匹配', requestId: reqId }
            }),
            stderr: ''
          }
        }
      },
      {
        name: 'CLI_TIMEOUT thrown after dispatch',
        run: () => async () => {
          throw Object.assign(new Error('CLI timed out'), { code: 'CLI_TIMEOUT' })
        }
      },
      {
        name: 'subprocess crash with non-JSON stdout',
        run: () => async () => ({
          exitCode: 139,
          stdout: 'Segmentation fault',
          stderr: ''
        })
      }
    ]

    for (const tc of cases) {
      const dir = await makeTempDir('item640-failclosed-')
      const planPath = path.join(dir, 'plan.json')
      await writeJson(planPath, { action: 'send-message', uid: '99001' })
      const reqId = 'req_failclosed_12345678'
      let execCalls = 0
      const handler = tc.run(dir, reqId)

      const runner = new NodeCliRunner({
        recruitingSkillsPath: path.join(dir, 'mock-skills'),
        hrWorkspace: dir,
        autoMarkRead: false,
        tier1AutoReconcileEnabled: false,
        executor: async (req) => {
          execCalls += 1
          return handler(req)
        }
      })

      const first = await runner.channelSend('zhilian', {
        execute: true,
        requestId: reqId,
        input: { uid: '99001', message: '您好，欢迎了解岗位', plan: planPath }
      })
      expect(first.ok, `${tc.name}: first must fail`).toBe(false)
      expect(execCalls, `${tc.name}: first called executor`).toBe(1)

      const rows = await readOutboundIntentRows(dir)
      expect(rows, `${tc.name}: tombstone must remain on disk`).toHaveLength(1)
      expect(rows[0]?.status, `${tc.name}: tombstone stays dispatched_unverified`).toBe(
        'dispatched_unverified'
      )

      const retry = await runner.channelSend('zhilian', {
        execute: true,
        requestId: reqId,
        input: { uid: '99001', message: '您好，欢迎了解岗位', plan: planPath }
      })
      expect(retry.ok, `${tc.name}: retry must be blocked`).toBe(false)
      expect(retry.errorCode, `${tc.name}: retry must return RETRY_DUPLICATE_OUTBOUND_BLOCKED`).toBe(
        RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE
      )
      expect(execCalls, `${tc.name}: retry must NOT invoke executor`).toBe(1)
    }
  })
})

describe('Item #640 Defect B: _dsh-plans and cli-actions OUTPUT_EXISTS retry wedge fix', () => {
  it('reproduces chuangan tieq0zevr scenario: stale _dsh-plans and blocked-before-send cli-actions never wedge retry with OUTPUT_EXISTS, and cleans up _dsh-plans cleanly', async () => {
    const dir = await makeTempDir('item640-dsh-plans-')
    const reqId = 'req_384bf991-2097-4cdd-8477-70b8fb72bf4a'
    const planDir = path.join(dir, '招聘档案', 'zhilian', 'runs', '_dsh-plans')
    const cliActionsDir = path.join(dir, '招聘档案', 'zhilian', 'runs', 'cli-actions')

    // Seed pre-existing legacy stale `_dsh-plans/send-<reqId>.plan.json` (from before fix)
    const legacyPlanFile = path.join(planDir, `send-${reqId}.plan.json`)
    await writeJson(legacyPlanFile, { action: 'send-message', uid: '77001', legacy: true })

    // Seed minimal Zhilian hydration inputs so `hydrateZhilianContactInput` succeeds without existing plan
    const convFile = path.join(dir, '招聘档案', 'zhilian', 'runs', '_dsh-artifacts', 'conversations-1.json')
    await writeJson(convFile, {
      sessions: [{ userId: '77001', sessionId: 'sess_77001', jobNumber: 'CC77001' }]
    })
    const reviewFile = path.join(dir, '招聘档案', 'zhilian', 'reviews', '77001.json')
    await writeJson(reviewFile, { reviewedCandidateReplyFingerprints: [] })
    await writeJson(path.join(dir, '招聘配置', 'zhilian', '当前配置.json'), {
      account: { expectedUserId: 'acc_77001' },
      paths: {
        artifacts: '招聘档案/zhilian/runs',
        contactLedger: '招聘档案/zhilian/contact-ledger.json'
      }
    })
    await writeJson(path.join(dir, '招聘档案', 'zhilian', 'contact-ledger.json'), { records: [] })

    let executeAttempt = 0
    const seenPlanFiles: string[] = []

    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'mock-skills'),
      hrWorkspace: dir,
      autoMarkRead: false,
      executor: async ({ args }): Promise<CliCommandExecution> => {
        const isExecute = args.includes('--execute')
        const outFlag = readFlag(args, '--out')
        const planFlag = readFlag(args, '--plan')

        if (!isExecute) {
          // Step 1: offline preview `--out <planFile>`, enforcing real `assertNewOutFile`
          expect(outFlag).toBeTruthy()
          try {
            await fs.lstat(outFlag!)
            return {
              exitCode: 1,
              stdout: JSON.stringify({
                ok: false,
                status: 'failed',
                platform: 'zhilian',
                command: 'send',
                data: null,
                error: { code: 'OUTPUT_EXISTS', message: `输出文件已存在，禁止覆盖：${outFlag}` }
              }),
              stderr: ''
            }
          } catch {
            // New path -> write plan file
          }
          await writeJson(outFlag!, { action: 'send-message', uid: '77001', sessionId: 'sess_77001' })
          seenPlanFiles.push(outFlag!)
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              status: 'succeeded',
              data: { saved: outFlag, mode: 'offline-preview', action: 'send-message', uid: '77001' }
            }),
            stderr: ''
          }
        }

        // Step 2: `--plan <planFile> --execute --request-id <reqId> [--out <retryOut>]`
        executeAttempt += 1
        expect(planFlag).toBeTruthy()
        const outFile = outFlag ?? path.join(cliActionsDir, `send-${reqId}.json`)
        try {
          await fs.lstat(outFile)
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              ok: false,
              status: 'failed',
              platform: 'zhilian',
              command: 'send',
              data: null,
              error: { code: 'OUTPUT_EXISTS', message: `输出文件已存在，禁止覆盖：${outFile}` }
            }),
            stderr: ''
          }
        } catch {
          // Free to write
        }

        if (executeAttempt === 1) {
          await writeJson(outFile, {
            action: 'send-message',
            requestId: reqId,
            uid: '77001',
            effectConfirmed: false,
            steps: [],
            outcome: 'blocked-before-send',
            error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED' }
          })
          return {
            exitCode: 3,
            stdout: JSON.stringify({
              ok: false,
              status: 'blocked',
              platform: 'zhilian',
              command: 'send',
              data: { saved: outFile, requestId: reqId, uid: '77001' },
              error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', message: '历史边界未核实', requestId: reqId }
            }),
            stderr: ''
          }
        }

        await writeJson(outFile, {
          action: 'send-message',
          requestId: reqId,
          uid: '77001',
          effectConfirmed: true,
          outcome: 'confirmed',
          steps: []
        })
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            platform: 'zhilian',
            command: 'send',
            data: { saved: outFile, requestId: reqId, ok: true, uid: '77001', outcome: 'confirmed' }
          }),
          stderr: ''
        }
      }
    })

    const sendInput = {
      uid: '77001',
      jobNumber: 'CC77001',
      sessionId: 'sess_77001',
      sourceFile: convFile,
      reviewFile,
      message: '您好，方便发一份附件简历吗？'
    }

    // Attempt 1: ignores pre-existing legacy plan file, generates unique plan, fails blocked-before-send, cleans up its plan
    const r1 = await runner.channelSend('zhilian', { execute: true, requestId: reqId, input: sendInput })
    expect(r1.ok).toBe(false)
    expect(r1.errorCode).toBe('HISTORY_BOUNDARIES_UNVERIFIED')
    expect(seenPlanFiles).toHaveLength(1)
    expect(seenPlanFiles[0]).not.toBe(legacyPlanFile)
    await expect(fs.access(seenPlanFiles[0]!)).rejects.toThrow()
    // Original Attempt 1 cli-actions receipt preserved as audit trail
    await expect(fs.access(path.join(cliActionsDir, `send-${reqId}.json`))).resolves.toBeUndefined()

    // Attempt 2: legitimate retry with SAME requestId succeeds with ZERO OUTPUT_EXISTS!
    const r2 = await runner.channelSend('zhilian', { execute: true, requestId: reqId, input: sendInput })
    expect(r2.ok).toBe(true)
    expect(executeAttempt).toBe(2)
    expect(seenPlanFiles).toHaveLength(2)
    // Confirmed attempt's generated plan file is also cleaned up
    await expect(fs.access(seenPlanFiles[1]!)).rejects.toThrow()

    // Attempt 3: duplicate retry after confirmation MUST be blocked and clean up its fresh Step 1 plan
    const r3 = await runner.channelSend('zhilian', { execute: true, requestId: reqId, input: sendInput })
    expect(r3.ok).toBe(false)
    expect(r3.errorCode).toBe(RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE)
    expect(executeAttempt).toBe(2)
    if (seenPlanFiles[2]) {
      await expect(fs.access(seenPlanFiles[2])).rejects.toThrow()
    }
  })

  it('PRESERVES generated _dsh-plans file when Step 2 ends in unknown/timeout (needed by reconcile) and refuses retry allocation when cli-actions receipt is unknown', async () => {
    const dir = await makeTempDir('item640-dsh-plans-unknown-')
    const reqId = 'req_unknown_plan_preserve_1'
    const convFile = path.join(dir, '招聘档案', 'zhilian', 'runs', '_dsh-artifacts', 'conversations-1.json')
    const reviewFile = path.join(dir, '招聘档案', 'zhilian', 'reviews', '77002.json')
    await writeJson(convFile, {
      sessions: [{ userId: '77002', sessionId: 'sess_77002', jobNumber: 'CC77002' }]
    })
    await writeJson(reviewFile, { reviewedCandidateReplyFingerprints: [] })
    await writeJson(path.join(dir, '招聘配置', 'zhilian', '当前配置.json'), {
      account: { expectedUserId: 'acc_77002' },
      paths: {
        artifacts: '招聘档案/zhilian/runs',
        contactLedger: '招聘档案/zhilian/contact-ledger.json'
      }
    })
    await writeJson(path.join(dir, '招聘档案', 'zhilian', 'contact-ledger.json'), { records: [] })

    const createdPlans: string[] = []
    let executeCount = 0

    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'mock-skills'),
      hrWorkspace: dir,
      autoMarkRead: false,
      tier1AutoReconcileEnabled: false,
      executor: async ({ args }): Promise<CliCommandExecution> => {
        if (!args.includes('--execute')) {
          const outFlag = readFlag(args, '--out')!
          await writeJson(outFlag, { action: 'send-message', uid: '77002' })
          createdPlans.push(outFlag)
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { saved: outFlag } }), stderr: '' }
        }
        executeCount += 1
        return {
          exitCode: 4,
          stdout: JSON.stringify({
            ok: false,
            status: 'unknown',
            data: { requestId: reqId, outcome: 'unknown', uid: '77002' },
            error: { code: 'WRITE_OUTCOME_UNKNOWN', message: '写入结果不明', requestId: reqId },
            retryPolicy: 'reconcile-only'
          }),
          stderr: ''
        }
      }
    })

    const sendInput = {
      uid: '77002',
      jobNumber: 'CC77002',
      sessionId: 'sess_77002',
      sourceFile: convFile,
      reviewFile,
      message: '您好，欢迎聊聊这个岗位'
    }

    const r1 = await runner.channelSend('zhilian', { execute: true, requestId: reqId, input: sendInput })
    expect(r1.ok).toBe(false)
    expect(r1.exitCode).toBe(4)
    expect(executeCount).toBe(1)
    expect(createdPlans).toHaveLength(1)
    // CRITICAL: Attempt 1's plan file MUST remain on disk so `recruit-zhilian reconcile` can read `intent.planFile`!
    await expect(fs.access(createdPlans[0]!)).resolves.toBeUndefined()

    // Retry MUST be blocked with RETRY_DUPLICATE_OUTBOUND_BLOCKED, cleaning up retry's own fresh plan while keeping Attempt 1's plan!
    const r2 = await runner.channelSend('zhilian', { execute: true, requestId: reqId, input: sendInput })
    expect(r2.ok).toBe(false)
    expect(r2.errorCode).toBe(RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE)
    expect(executeCount).toBe(1)
    await expect(fs.access(createdPlans[0]!)).resolves.toBeUndefined()
    if (createdPlans[1]) {
      await expect(fs.access(createdPlans[1])).rejects.toThrow()
    }
  })

  it('refuses to allocate a retry --out when pre-existing cli-actions receipt is unknown/confirmed/corrupt (fail closed)', async () => {
    const dir = await makeTempDir('item640-cli-actions-failclosed-')
    const planPath = path.join(dir, 'existing.plan.json')
    await writeJson(planPath, { action: 'send-message', uid: '77003' })
    const reqId = 'req_unsafe_cli_action_1'
    const defaultOut = path.join(
      dir,
      '招聘档案',
      'zhilian',
      'runs',
      'cli-actions',
      `send-${reqId}.json`
    )
    await writeJson(defaultOut, {
      action: 'send-message',
      requestId: reqId,
      uid: '77003',
      effectConfirmed: false,
      outcome: 'unknown',
      steps: []
    })

    let observedOutFlag: string | null = 'UNSET'
    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'mock-skills'),
      hrWorkspace: dir,
      autoMarkRead: false,
      executor: async ({ args }) => {
        observedOutFlag = readFlag(args, '--out')
        return {
          exitCode: 1,
          stdout: JSON.stringify({
            ok: false,
            status: 'failed',
            data: null,
            error: { code: 'OUTPUT_EXISTS', message: `输出文件已存在：${defaultOut}` }
          }),
          stderr: ''
        }
      }
    })

    const res = await runner.channelSend('zhilian', {
      execute: true,
      requestId: reqId,
      input: { uid: '77003', message: '您好', plan: planPath }
    })
    expect(res.ok).toBe(false)
    expect(res.errorCode).toBe('OUTPUT_EXISTS')
    expect(observedOutFlag).toBeNull()
  })
})

describe('Item #640 Horizontal 4-platform consistency (boss, zhilian, liepin, 51job)', () => {
  const platforms: Array<{
    platform: PlatformId
    input: (dir: string) => Promise<Record<string, unknown>>
    preSendZeroWrite: (reqId: string) => CliCommandExecution
    confirmedSuccess: (reqId: string) => CliCommandExecution
    unknownFailure: (reqId: string) => CliCommandExecution
  }> = [
    {
      platform: 'boss',
      input: async () => ({ uid: '633694041', message: '您好，请问方便发份简历吗？' }),
      preSendZeroWrite: (reqId) => ({
        exitCode: 3,
        stdout: JSON.stringify({
          ok: false,
          status: 'blocked',
          platform: 'boss',
          command: 'send',
          data: {
            ok: false,
            mode: 'execute',
            outcome: 'blocked',
            requestId: reqId,
            preflight: { ok: false, reason: '发送前会话历史读取不完整' },
            reason: '发送前会话历史读取不完整'
          },
          error: { code: 'PREFLIGHT_BLOCKED', message: '发送前会话历史读取不完整', requestId: reqId }
        }),
        stderr: ''
      }),
      confirmedSuccess: (reqId) => ({
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          status: 'succeeded',
          platform: 'boss',
          command: 'send',
          data: {
            ok: true,
            mode: 'execute',
            outcome: 'success',
            requestId: reqId,
            effectConfirmed: true,
            platformAccepted: true
          },
          error: null
        }),
        stderr: ''
      }),
      unknownFailure: (reqId) => ({
        exitCode: 4,
        stdout: JSON.stringify({
          ok: false,
          status: 'unknown',
          platform: 'boss',
          command: 'send',
          data: { ok: false, mode: 'execute', outcome: 'unknown', requestId: reqId },
          error: { code: 'EXTERNAL_ACTION_UNKNOWN', message: '结果不明', requestId: reqId },
          retryPolicy: 'reconcile-only'
        }),
        stderr: ''
      })
    },
    {
      platform: 'zhilian',
      input: async (dir) => {
        const plan = path.join(dir, 'zl.plan.json')
        await writeJson(plan, { action: 'send-message', uid: '55001' })
        return { uid: '55001', message: '您好，请问方便发份简历吗？', plan }
      },
      preSendZeroWrite: (reqId) => ({
        exitCode: 3,
        stdout: JSON.stringify({
          ok: false,
          status: 'blocked',
          platform: 'zhilian',
          command: 'send',
          data: {
            requestId: reqId,
            outcome: 'blocked-before-send',
            effectConfirmed: false,
            steps: []
          },
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', message: '历史边界未核实', requestId: reqId }
        }),
        stderr: ''
      }),
      confirmedSuccess: (reqId) => ({
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          status: 'succeeded',
          platform: 'zhilian',
          command: 'send',
          data: { requestId: reqId, ok: true, outcome: 'confirmed', effectConfirmed: true },
          error: null
        }),
        stderr: ''
      }),
      unknownFailure: (reqId) => ({
        exitCode: 4,
        stdout: JSON.stringify({
          ok: false,
          status: 'unknown',
          platform: 'zhilian',
          command: 'send',
          data: { requestId: reqId, outcome: 'unknown' },
          error: { code: 'WRITE_OUTCOME_UNKNOWN', message: '结果不明', requestId: reqId },
          retryPolicy: 'reconcile-only'
        }),
        stderr: ''
      })
    },
    {
      platform: 'liepin',
      input: async () => ({ candidateRef: 'lp_640_1', jobId: 'job_1', message: '您好，请问方便聊聊吗？' }),
      preSendZeroWrite: (reqId) => ({
        exitCode: 3,
        stdout: JSON.stringify({
          ok: false,
          status: 'blocked',
          platform: 'liepin',
          command: 'send',
          data: {
            requestId: reqId,
            status: 'blocked',
            result: { status: 'blocked', notSent: true, code: 'EXISTING_CONVERSATION_REQUIRED' }
          },
          error: { code: 'EXISTING_CONVERSATION_REQUIRED', message: '需先开聊', requestId: reqId }
        }),
        stderr: ''
      }),
      confirmedSuccess: (reqId) => ({
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          status: 'succeeded',
          platform: 'liepin',
          command: 'send',
          data: { requestId: reqId, status: 'confirmed', result: { confirmed: true } },
          error: null
        }),
        stderr: ''
      }),
      unknownFailure: (reqId) => ({
        exitCode: 4,
        stdout: JSON.stringify({
          ok: false,
          status: 'unknown',
          platform: 'liepin',
          command: 'send',
          data: { requestId: reqId, status: 'unknown' },
          error: { code: 'LIEPIN_WRITE_UNKNOWN', message: '结果不明', requestId: reqId },
          retryPolicy: 'reconcile-only'
        }),
        stderr: ''
      })
    },
    {
      platform: '51job',
      input: async () => ({ candidateRef: 'j51_640_1', jobId: 'job_51', message: '您好，请问方便聊聊吗？' }),
      preSendZeroWrite: (reqId) => ({
        exitCode: 1,
        stdout: JSON.stringify({
          ok: false,
          status: 'failed',
          platform: '51job',
          command: 'send',
          data: { requestId: reqId, status: 'failed', notSent: true, messageSent: false },
          error: { code: 'OPERATION_ABORTED', message: '发送前取消', requestId: reqId },
          meta: { network: false }
        }),
        stderr: ''
      }),
      confirmedSuccess: (reqId) => ({
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          status: 'succeeded',
          platform: '51job',
          command: 'send',
          data: { requestId: reqId, status: 'confirmed', confirmed: true },
          error: null
        }),
        stderr: ''
      }),
      unknownFailure: (reqId) => ({
        exitCode: 4,
        stdout: JSON.stringify({
          ok: false,
          status: 'unknown',
          platform: '51job',
          command: 'send',
          data: { requestId: reqId, status: 'unknown' },
          error: { code: 'WRITE_OUTCOME_UNKNOWN', message: '结果不明', requestId: reqId },
          retryPolicy: 'reconcile-only'
        }),
        stderr: ''
      })
    }
  ]

  for (const spec of platforms) {
    it(`${spec.platform}: releases proven zero-write pre-send, transitions confirmed to status="confirmed", and blocks duplicates after confirmed or unknown`, async () => {
      const dir = await makeTempDir(`item640-${spec.platform}-`)
      const baseInput = await spec.input(dir)
      const reqId = `req_${spec.platform}_640_1`
      let mode: 'zero' | 'confirm' | 'unknown' = 'zero'
      let calls = 0

      const runner = new NodeCliRunner({
        recruitingSkillsPath: path.join(dir, 'mock-skills'),
        hrWorkspace: dir,
        autoMarkRead: false,
        autoReconcileEnabled: false,
        tier1AutoReconcileEnabled: false,
        executor: async ({ args }) => {
          calls += 1
          const rid = readFlag(args, '--request-id') ?? reqId
          if (mode === 'zero') return spec.preSendZeroWrite(rid)
          if (mode === 'confirm') return spec.confirmedSuccess(rid)
          return spec.unknownFailure(rid)
        }
      })

      // 1. Pre-send zero-write -> releases claim cleanly
      const rZero = await runner.channelSend(spec.platform, {
        execute: true,
        requestId: reqId,
        input: baseInput
      })
      expect(rZero.ok).toBe(false)
      expect(await listAllOutboundIntentEntries(dir)).toEqual([])

      // 2. Retry succeeds -> tombstone transitions to `confirmed` (NOT `dispatched_unverified`)
      mode = 'confirm'
      const rOk = await runner.channelSend(spec.platform, {
        execute: true,
        requestId: reqId,
        input: baseInput
      })
      expect(rOk.ok).toBe(true)
      expect(calls).toBe(2)
      const rows = await readOutboundIntentRows(dir)
      expect(rows).toHaveLength(1)
      expect(rows[0]?.status).toBe('confirmed')

      // 3. Duplicate retry after confirmed -> blocked
      const rDup = await runner.channelSend(spec.platform, {
        execute: true,
        requestId: reqId,
        input: baseInput
      })
      expect(rDup.ok).toBe(false)
      expect(rDup.errorCode).toBe(RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE)
      expect(calls).toBe(2)

      // 4. Separate unknown write -> stays `dispatched_unverified` and blocks duplicate retry
      const dirUnk = await makeTempDir(`item640-${spec.platform}-unk-`)
      const unkInput = await spec.input(dirUnk)
      const unkReqId = `req_${spec.platform}_640_unk`
      let unkCalls = 0
      const runnerUnk = new NodeCliRunner({
        recruitingSkillsPath: path.join(dirUnk, 'mock-skills'),
        hrWorkspace: dirUnk,
        autoMarkRead: false,
        autoReconcileEnabled: false,
        tier1AutoReconcileEnabled: false,
        executor: async ({ args }) => {
          unkCalls += 1
          return spec.unknownFailure(readFlag(args, '--request-id') ?? unkReqId)
        }
      })
      const rUnk = await runnerUnk.channelSend(spec.platform, {
        execute: true,
        requestId: unkReqId,
        input: unkInput
      })
      expect(rUnk.ok).toBe(false)
      expect(unkCalls).toBe(1)
      const unkRows = await readOutboundIntentRows(dirUnk)
      expect(unkRows).toHaveLength(1)
      expect(unkRows[0]?.status).toBe('dispatched_unverified')

      const rUnkRetry = await runnerUnk.channelSend(spec.platform, {
        execute: true,
        requestId: unkReqId,
        input: unkInput
      })
      expect(rUnkRetry.ok).toBe(false)
      expect(rUnkRetry.errorCode).toBe(RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE)
      expect(unkCalls).toBe(1)
    })
  }

  it('boss definitiveNoEffect pre-send failure releases claim, while accept-attachment/request-attachment success transitions to confirmed', async () => {
    const dir = await makeTempDir('item640-boss-definitive-')
    let calls = 0
    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'mock-skills'),
      hrWorkspace: dir,
      autoMarkRead: false,
      executor: async ({ args }) => {
        calls += 1
        const rid = readFlag(args, '--request-id')!
        const sub = args[1]
        if (sub === 'accept-attachment' && calls === 1) {
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              ok: false,
              status: 'failed',
              platform: 'boss',
              command: 'accept-attachment',
              data: {
                ok: false,
                mode: 'execute',
                outcome: 'failure',
                definitiveNoEffect: true,
                platformAccepted: false,
                notSent: true,
                reconciledOutcome: 'confirmed_not_sent',
                requestId: rid
              },
              error: { code: 'PREFLIGHT_FAILED_NOT_SENT', message: '预检异常未发送', requestId: rid }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            platform: 'boss',
            command: sub,
            data: {
              ok: true,
              mode: 'execute',
              outcome: sub === 'request-attachment' ? 'accepted' : 'success',
              platformAccepted: true,
              businessOk: true,
              requestId: rid
            }
          }),
          stderr: ''
        }
      }
    })

    const accFail = await runner.channelAcceptAttachment('boss', {
      execute: true,
      requestId: 'boss-accept-633694041-20261223',
      input: { uid: '633694041' }
    })
    expect(accFail.ok).toBe(false)
    expect(await listAllOutboundIntentEntries(dir)).toEqual([])

    const accOk = await runner.channelAcceptAttachment('boss', {
      execute: true,
      requestId: 'boss-accept-633694041-20261223',
      input: { uid: '633694041' }
    })
    expect(accOk.ok).toBe(true)

    const reqAttOk = await runner.channelRequestAttachment('boss', {
      execute: true,
      requestId: 'boss-reqatt-633694041-20261223',
      input: { uid: '633694041' }
    })
    expect(reqAttOk.ok).toBe(true)

    const rows = await readOutboundIntentRows(dir)
    expect(rows).toHaveLength(2)
    expect(rows.every((r) => r.status === 'confirmed')).toBe(true)
  })

  it('51job replayed unknown with network:false STILL fails closed (never released by meta.network===false)', async () => {
    const dir = await makeTempDir('item640-51job-replayed-')
    let calls = 0
    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'mock-skills'),
      hrWorkspace: dir,
      autoMarkRead: false,
      autoReconcileEnabled: false,
      executor: async ({ args }) => {
        calls += 1
        const rid = readFlag(args, '--request-id')!
        return {
          exitCode: 3,
          stdout: JSON.stringify({
            ok: false,
            status: 'blocked',
            platform: '51job',
            command: 'send',
            data: { requestId: rid, status: 'blocked', replayed: true, network: false },
            error: { code: 'ACCOUNT_ON_HOLD', message: '账号暂停', requestId: rid },
            meta: { network: false }
          }),
          stderr: ''
        }
      }
    })

    const r1 = await runner.channelSend('51job', {
      execute: true,
      requestId: 'req_51_replayed_1',
      input: { candidateRef: 'j51_rep', jobId: 'j1', message: '您好' }
    })
    expect(r1.ok).toBe(false)
    expect(calls).toBe(1)

    const r2 = await runner.channelSend('51job', {
      execute: true,
      requestId: 'req_51_replayed_1',
      input: { candidateRef: 'j51_rep', jobId: 'j1', message: '您好' }
    })
    expect(r2.ok).toBe(false)
    expect(r2.errorCode).toBe(RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE)
    expect(calls).toBe(1)
  })
})

const BUNDLED_SKILLS_ROOT = path.resolve(import.meta.dirname, '..', 'vendor', 'recruiting-skills')
const HAS_BUNDLED_ZHILIAN_CLI = fsSync.existsSync(
  path.join(BUNDLED_SKILLS_ROOT, 'packages', 'zhilian', 'bin', 'recruit-zhilian.mjs')
)

describe.skipIf(!HAS_BUNDLED_ZHILIAN_CLI)(
  'Item #640 Real Bundled Vendor Integration (recruiting-skills@f52a1341e1c2 / 6fbd23e9460e, zero external network)',
  () => {
    it('verifies bundled manifest SHA, NIM p2p-<uid> history scope fix, and real recruit-zhilian offline CLI execution', async () => {
      const manifest = JSON.parse(
        await fs.readFile(path.join(BUNDLED_SKILLS_ROOT, 'cli-bundle-manifest.json'), 'utf8')
      ) as { commitSha?: string }
      expect(['f52a1341e1c2', '6fbd23e9460e']).toContain(manifest.commitSha)

      // Verify Worker 1 NIM history scope helpers are present and live inside bundled vendor/
      const imMessagesMod = (await import(
        pathToFileURL(
          path.join(
            BUNDLED_SKILLS_ROOT,
            'packages',
            'zhilian',
            'scripts',
            'protocol',
            'domain',
            'im-messages.mjs'
          )
        ).href
      )) as {
        messageSessionMatches: (
          msg: Record<string, unknown>,
          scope: { uid: string; sessionId: string; sessionType?: string }
        ) => boolean
      }
      const contactMod = (await import(
        pathToFileURL(
          path.join(BUNDLED_SKILLS_ROOT, 'packages', 'zhilian', 'scripts', 'contact.mjs')
        ).href
      )) as {
        historyResponseMatchesPeer: (
          data: Record<string, unknown>,
          uid: string,
          sessionId: string,
          opts?: { sessionType?: string }
        ) => boolean
      }

      const nimPayload = {
        targetId: '1009988',
        messages: [
          {
            sessionId: 'p2p-1009988',
            scene: 'p2p',
            target: '1009988',
            from: '1009988',
            text: '您好，已发附件简历'
          }
        ]
      }
      expect(
        imMessagesMod.messageSessionMatches(nimPayload.messages[0]!, {
          uid: '1009988',
          sessionId: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
          sessionType: 'USER'
        })
      ).toBe(true)
      expect(
        contactMod.historyResponseMatchesPeer(
          nimPayload,
          '1009988',
          'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
          { sessionType: 'USER' }
        )
      ).toBe(true)
      // Cross-peer message MUST still be rejected fail-closed!
      expect(
        contactMod.historyResponseMatchesPeer(
          {
            targetId: '1009988',
            messages: [
              {
                sessionId: 'p2p-9999999',
                scene: 'p2p',
                target: '9999999',
                from: '9999999',
                text: 'wrong peer'
              }
            ]
          },
          '1009988',
          'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
          { sessionType: 'USER' }
        )
      ).toBe(false)

      // Real bundled `recruit-zhilian capabilities` via NodeCliRunner (zero external network)
      const dir = await makeTempDir('item640-real-vendor-')
      const runner = new NodeCliRunner({
        recruitingSkillsPath: BUNDLED_SKILLS_ROOT,
        hrWorkspace: dir,
        nodeBinaryPath: process.execPath
      })
      const capRes = await runner.runChannelCommand<Record<string, unknown>>(
        'zhilian',
        ['capabilities'],
        { skipWorkspaceFlag: true }
      )
      expect(capRes.ok).toBe(true)
      expect(capRes.exitCode).toBe(0)
    })
  }
)

describe('Item #640 Round 2 P1-C: strict fail-closed on all 8 safety-audit counterexamples', () => {
  it('reproduces all 8 counterexamples (unbound, malformedId, stepsWithOffline, partial, checkout, unknownEnvelope, savedUnavailable, innerSteps) and keeps EVERY ONE dispatched_unverified', async () => {
    const dir = await makeTempDir('item640-p1c-')
    const expectedId = 'req_audit_p1c_12345678'

    const validSaved = path.join(dir, 'valid-saved.json')
    await writeJson(validSaved, {
      requestId: expectedId,
      outcome: 'blocked-before-send',
      effectConfirmed: false,
      steps: []
    })

    const savedWithInnerSteps = path.join(dir, 'saved-inner-steps.json')
    await writeJson(savedWithInnerSteps, {
      requestId: expectedId,
      outcome: 'blocked-before-send',
      effectConfirmed: false,
      steps: [],
      result: { steps: [{ stage: 'dispatch' }] }
    })

    const savedWithCheckout = path.join(dir, 'saved-checkout.json')
    await writeJson(savedWithCheckout, {
      requestId: expectedId,
      outcome: 'blocked-before-send',
      effectConfirmed: false,
      cashPurchaseExecuted: true,
      steps: []
    })

    const corruptSaved = path.join(dir, 'corrupt-saved.json')
    await fs.writeFile(corruptSaved, '{not-valid-json', 'utf8')

    const outsideDir = await makeTempDir('item640-p1c-outside-')
    const outsideReceipt = path.join(outsideDir, 'outside.json')
    await writeJson(outsideReceipt, {
      requestId: expectedId,
      outcome: 'blocked-before-send',
      effectConfirmed: false,
      steps: []
    })
    const symlinkSaved = path.join(dir, 'symlink-saved.json')
    await fs.symlink(outsideReceipt, symlinkSaved)

    const counterexamples: Array<{
      label: string
      platform: PlatformId
      exitCode: number
      errorCode: string
      payload: Record<string, unknown>
      data: unknown
    }> = [
      // 1. unbound: missing requestId on receipt/data (even with valid saved or meta.network=false)
      {
        label: 'unbound-inline',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          meta: { network: false },
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED' }
        },
        data: { outcome: 'blocked-before-send', effectConfirmed: false, steps: [] }
      },
      {
        label: 'unbound-with-saved',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          meta: { network: false },
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED' }
        },
        data: { saved: validSaved }
      },
      // 2. malformedId: non-string, whitespace-padded, path traversal, or mismatched requestId
      {
        label: 'malformedId-padded',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          meta: { network: false },
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: ` ${expectedId} ` }
        },
        data: {
          requestId: ` ${expectedId} `,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      },
      {
        label: 'malformedId-numeric',
        platform: 'boss',
        exitCode: 1,
        errorCode: 'PREFLIGHT_FAILED_NOT_SENT',
        payload: {
          ok: false,
          status: 'failed',
          meta: { network: false },
          error: { code: 'PREFLIGHT_FAILED_NOT_SENT' }
        },
        data: {
          requestId: 12345,
          outcome: 'failure',
          definitiveNoEffect: true,
          notSent: true,
          platformAccepted: false
        }
      },
      {
        label: 'malformedId-error-mismatch',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: 'req_other_9999' }
        },
        data: {
          requestId: expectedId,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      },
      // 3. stepsWithOffline: non-empty steps even when meta.network === false
      {
        label: 'stepsWithOffline',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          meta: { network: false },
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: [{ stage: 'search-card-order' }]
        }
      },
      // 4. partial: partial status or partial flag on payload/meta/data
      {
        label: 'partial-payload-flag',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          partial: true,
          meta: { network: false },
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      },
      {
        label: 'partial-data-flag',
        platform: '51job',
        exitCode: 1,
        errorCode: 'OPERATION_ABORTED',
        payload: {
          ok: false,
          status: 'failed',
          meta: { network: false },
          error: { code: 'OPERATION_ABORTED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          status: 'failed',
          notSent: true,
          partial: true
        }
      },
      // 5. checkout: cashPurchaseExecuted / checkoutFallbackExecuted / existingSearchCardCheckoutExecuted
      {
        label: 'checkout-cashPurchaseExecuted',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'CONTACT_FAILED',
        payload: {
          ok: false,
          status: 'blocked',
          meta: { network: false },
          error: { code: 'CONTACT_FAILED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          cashPurchaseExecuted: true,
          steps: []
        }
      },
      {
        label: 'checkout-checkoutFallbackExecuted',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'CONTACT_FAILED',
        payload: {
          ok: false,
          status: 'blocked',
          error: { code: 'CONTACT_FAILED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          checkoutFallbackExecuted: true,
          steps: []
        }
      },
      {
        label: 'checkout-in-saved-receipt',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'CONTACT_FAILED',
        payload: {
          ok: false,
          status: 'blocked',
          error: { code: 'CONTACT_FAILED', requestId: expectedId }
        },
        data: { requestId: expectedId, saved: savedWithCheckout }
      },
      // 6. unknownEnvelope: status missing, unknown, unrecognized, or payload.ok !== false
      {
        label: 'unknownEnvelope-missing-status',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          meta: { network: false },
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      },
      {
        label: 'unknownEnvelope-status-unknown',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'unknown',
          meta: { network: false },
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      },
      {
        label: 'unknownEnvelope-ok-true-contradiction',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: true,
          status: 'blocked',
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      },
      // 7. savedUnavailable: data.saved missing, corrupt, symlink, or outside workspace (even with inline zero-write!)
      {
        label: 'savedUnavailable-missing-file',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          meta: { network: false },
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          saved: path.join(dir, 'does-not-exist.json'),
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      },
      {
        label: 'savedUnavailable-corrupt-json',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          meta: { network: false },
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          saved: corruptSaved,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      },
      {
        label: 'savedUnavailable-symlink',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          meta: { network: false },
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          saved: symlinkSaved,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      },
      // 8. innerSteps: nested non-empty steps inside data.result / data.details / savedReceipt.result
      {
        label: 'innerSteps-in-data-result',
        platform: 'liepin',
        exitCode: 3,
        errorCode: 'EXISTING_CONVERSATION_REQUIRED',
        payload: {
          ok: false,
          status: 'blocked',
          meta: { network: false },
          error: { code: 'EXISTING_CONVERSATION_REQUIRED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          status: 'blocked',
          notSent: true,
          result: { status: 'blocked', notSent: true, steps: [{ stage: 'wire-send' }] }
        }
      },
      {
        label: 'innerSteps-in-saved-receipt',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: { requestId: expectedId, saved: savedWithInnerSteps }
      },
      {
        label: 'steps-on-payload-envelope',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          steps: [{ stage: 'wire-send' }],
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      },
      {
        label: 'malformedId-payload-mismatch',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          requestId: 'req_mismatch_envelope',
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      },
      // Round 3 P1-C: contradictory outer envelope outcome/status (e.g. `{ ok: false, outcome: 'unknown', ... }`)
      {
        label: 'contradictory-outer-outcome-unknown-with-blocked-status',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          outcome: 'unknown',
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      },
      {
        label: 'contradictory-outer-outcome-unknown-without-status',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          outcome: 'unknown',
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      },
      {
        label: 'contradictory-outer-outcome-submitted-or-unknown',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          outcome: 'submitted_or_unknown',
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      },
      {
        label: 'contradictory-outer-outcome-sent',
        platform: 'boss',
        exitCode: 1,
        errorCode: 'PREFLIGHT_FAILED_NOT_SENT',
        payload: {
          ok: false,
          status: 'failed',
          outcome: 'sent',
          error: { code: 'PREFLIGHT_FAILED_NOT_SENT', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          outcome: 'failure',
          definitiveNoEffect: true,
          notSent: true,
          platformAccepted: false
        }
      },
      {
        label: 'contradictory-outer-outcome-unrecognized',
        platform: 'zhilian',
        exitCode: 3,
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          outcome: 'ambiguous_side_effect',
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: {
          requestId: expectedId,
          outcome: 'blocked-before-send',
          effectConfirmed: false,
          steps: []
        }
      }
    ]

    for (const tc of counterexamples) {
      const resolution = await classifyOutboundIntentObservation(
        {
          platform: tc.platform,
          ok: false,
          exitCode: tc.exitCode,
          signalCategory: 'business_error',
          errorCode: tc.errorCode,
          payload: tc.payload,
          data: tc.data,
          workspaceDir: dir
        },
        expectedId,
        [dir]
      )
      expect(resolution, `counterexample ${tc.label} MUST stay fail-closed`).toBe(
        'dispatched_unverified'
      )
    }

    // Positive sanity check: genuine Zhilian HISTORY_BOUNDARIES_UNVERIFIED `blocked-before-send`
    // carrying read-only `beforeHistory: { partial: true, historyComplete: false }` STILL releases cleanly.
    const savedWithBeforeHistory = path.join(dir, 'saved-before-history.json')
    await writeJson(savedWithBeforeHistory, {
      requestId: expectedId,
      outcome: 'blocked-before-send',
      effectConfirmed: false,
      cashPurchaseExecuted: false,
      checkoutFallbackExecuted: false,
      steps: [],
      beforeHistory: {
        partial: true,
        historyComplete: false,
        response: { data: { messages: [] } }
      }
    })
    const positiveResolution = await classifyOutboundIntentObservation(
      {
        platform: 'zhilian',
        ok: false,
        exitCode: 3,
        signalCategory: 'business_error',
        errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
        payload: {
          ok: false,
          status: 'blocked',
          error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
        },
        data: { requestId: expectedId, saved: savedWithBeforeHistory },
        workspaceDir: dir
      },
      expectedId,
      [dir]
    )
    expect(positiveResolution).toBe('released_zero_write')

    // End-to-end verification through NodeCliRunner: `stepsWithOffline` keeps tombstone and blocks retry!
    const e2eDir = await makeTempDir('item640-p1c-e2e-')
    const planPath = path.join(e2eDir, 'p1c.plan.json')
    await writeJson(planPath, { action: 'send-message', uid: '640100' })
    let calls = 0
    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(e2eDir, 'mock-skills'),
      hrWorkspace: e2eDir,
      autoMarkRead: false,
      executor: async () => {
        calls += 1
        return {
          exitCode: 3,
          stdout: JSON.stringify({
            ok: false,
            status: 'blocked',
            meta: { network: false },
            data: {
              requestId: expectedId,
              outcome: 'blocked-before-send',
              effectConfirmed: false,
              steps: [{ stage: 'order' }]
            },
            error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', message: 'steps non-empty', requestId: expectedId }
          }),
          stderr: ''
        }
      }
    })
    const r1 = await runner.channelSend('zhilian', {
      execute: true,
      requestId: expectedId,
      input: { uid: '640100', message: '您好', plan: planPath }
    })
    expect(r1.ok).toBe(false)
    const r2 = await runner.channelSend('zhilian', {
      execute: true,
      requestId: expectedId,
      input: { uid: '640100', message: '您好', plan: planPath }
    })
    expect(r2.ok).toBe(false)
    expect(r2.errorCode).toBe(RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE)
    expect(calls).toBe(1)

    // Round 3 P1-C claim.observe() direct preservation test for `{ ok: false, outcome: 'unknown', ... }`
    const claimDir = await makeTempDir('item640-r3-p1c-claim-')
    const claim = await claimOutboundIntent(claimDir, 'zhilian:default', {
      action: 'send',
      input: { uid: '640101', message: '您好' },
      requestId: expectedId,
      explicit: true
    })
    const obs = await claim.observe({
      platform: 'zhilian',
      ok: false,
      exitCode: 3,
      signalCategory: 'business_error',
      errorCode: 'HISTORY_BOUNDARIES_UNVERIFIED',
      payload: {
        ok: false,
        status: 'blocked',
        outcome: 'unknown',
        error: { code: 'HISTORY_BOUNDARIES_UNVERIFIED', requestId: expectedId }
      },
      data: {
        requestId: expectedId,
        outcome: 'blocked-before-send',
        effectConfirmed: false,
        steps: []
      },
      workspaceDir: claimDir
    })
    expect(obs).toBe('dispatched_unverified')
    const preservedRows = await readOutboundIntentRows(claimDir)
    expect(preservedRows).toHaveLength(1)
    expect(preservedRows[0]?.status).toBe('dispatched_unverified')
    expect(preservedRows[0]?.requestId).toBe(expectedId)
    await expect(
      claimOutboundIntent(claimDir, 'zhilian:default', {
        action: 'send',
        input: { uid: '640101', message: '您好' },
        requestId: expectedId,
        explicit: true
      })
    ).rejects.toMatchObject({ code: RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE })
  })
})

describe('Item #640 Round 2 P1-D: Zhilian requests/<requestId>.json failed_no_effect retry minting & fail-closed guards', () => {
  it('mints fresh retry requestId when zhilian-operations/requests/<reqId>.json is proven failed_no_effect so wx exclusive create succeeds without OUTPUT_EXISTS', async () => {
    const dir = await makeTempDir('item640-p1d-ok-')
    const stateRoot = path.join(dir, 'state')
    const zlStateDir = path.join(stateRoot, 'zhilian-operations')
    const requestsDir = path.join(zlStateDir, 'requests')
    const cliActionsDir = path.join(dir, '招聘档案', 'zhilian', 'runs', 'cli-actions')
    const planPath = path.join(dir, 'p1d.plan.json')
    await writeJson(planPath, { action: 'send-message', uid: '640200' })
    await fs.mkdir(requestsDir, { recursive: true, mode: 0o700 })

    const origReqId = 'req_p1d_failed_no_eff_1'
    const seenRequestIds: string[] = []

    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'mock-skills'),
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      autoMarkRead: false,
      executor: async ({ args }): Promise<CliCommandExecution> => {
        const rid = readFlag(args, '--request-id')!
        seenRequestIds.push(rid)
        const intentFile = path.join(requestsDir, `${rid}.json`)
        const outFile = readFlag(args, '--out') ?? path.join(cliActionsDir, `send-${rid}.json`)

        // Simulate real `zhilian.mjs:writePrivate(intent, { flag: 'wx' })` -> OUTPUT_EXISTS on collision!
        try {
          await fs.mkdir(path.dirname(intentFile), { recursive: true, mode: 0o700 })
          await fs.writeFile(
            intentFile,
            JSON.stringify({ status: 'submitted_or_unknown', requestId: rid }),
            { flag: 'wx', mode: 0o600 }
          )
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
            return {
              exitCode: 1,
              stdout: JSON.stringify({
                ok: false,
                status: 'failed',
                platform: 'zhilian',
                command: 'send',
                data: null,
                error: { code: 'OUTPUT_EXISTS', message: `目标文件或锁已存在，未覆盖：${intentFile}` },
                retryPolicy: 'fix-input'
              }),
              stderr: ''
            }
          }
          throw err
        }

        if (seenRequestIds.length === 1) {
          // Simulate `contact.mjs:538-545`: write failed-no-effect receipt AND overwrite requests/<rid>.json with failed_no_effect
          await writeJson(outFile, {
            action: 'send-message',
            requestId: rid,
            uid: '640200',
            effectConfirmed: false,
            notSent: true,
            cashPurchaseExecuted: false,
            checkoutFallbackExecuted: false,
            steps: [],
            outcome: 'failed-no-effect',
            error: { code: 'OPERATION_ABORTED' }
          })
          await fs.writeFile(
            intentFile,
            JSON.stringify({
              status: 'failed_no_effect',
              notSent: true,
              errorCode: 'OPERATION_ABORTED',
              accountId: 'acc_640200',
              uid: '640200',
              jobNumber: 'CC640200',
              requestId: rid,
              action: 'send-message',
              at: new Date().toISOString(),
              result: path.resolve(outFile)
            }),
            { mode: 0o600 }
          )
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              ok: false,
              status: 'failed',
              platform: 'zhilian',
              command: 'send',
              data: { saved: outFile, requestId: rid, uid: '640200' },
              error: { code: 'OPERATION_ABORTED', message: '发送前取消', requestId: rid },
              retryPolicy: 'retry-safe'
            }),
            stderr: ''
          }
        }

        // Retry with freshly minted requestId succeeds!
        await writeJson(outFile, {
          action: 'send-message',
          requestId: rid,
          uid: '640200',
          effectConfirmed: true,
          outcome: 'confirmed',
          steps: []
        })
        await fs.writeFile(
          intentFile,
          JSON.stringify({
            status: 'confirmed',
            requestId: rid,
            uid: '640200',
            action: 'send-message',
            result: path.resolve(outFile)
          }),
          { mode: 0o600 }
        )
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            status: 'succeeded',
            platform: 'zhilian',
            command: 'send',
            data: { saved: outFile, requestId: rid, ok: true, uid: '640200', outcome: 'confirmed' },
            error: null
          }),
          stderr: ''
        }
      }
    })

    // 1. Attempt 1 writes immutable `requests/<origReqId>.json` (`failed_no_effect`) and releases outbound-intents
    const r1 = await runner.channelSend('zhilian', {
      execute: true,
      requestId: origReqId,
      input: { uid: '640200', message: '您好，欢迎了解岗位', plan: planPath }
    })
    expect(r1.ok).toBe(false)
    expect(seenRequestIds).toEqual([origReqId])
    expect(await listAllOutboundIntentEntries(dir)).toEqual([])

    // 2. Attempt 2 retries with SAME origReqId -> mints fresh retry requestId, avoids wx OUTPUT_EXISTS, succeeds!
    const r2 = await runner.channelSend('zhilian', {
      execute: true,
      requestId: origReqId,
      input: { uid: '640200', message: '您好，欢迎了解岗位', plan: planPath }
    })
    expect(r2.ok).toBe(true)
    expect(seenRequestIds).toHaveLength(2)
    expect(seenRequestIds[1]).toMatch(new RegExp(`^${origReqId}-r-[0-9a-f]{8}$`))
    expect(r2.data?.retriedFromRequestId).toBe(origReqId)
    const rows = await readOutboundIntentRows(dir)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.status).toBe('confirmed')
    expect(rows[0]?.requestId).toBe(seenRequestIds[1])

    // 3. Attempt 3 retries AGAIN with original origReqId -> blocked with RETRY_DUPLICATE_OUTBOUND_BLOCKED
    const r3 = await runner.channelSend('zhilian', {
      execute: true,
      requestId: origReqId,
      input: { uid: '640200', message: '您好，欢迎了解岗位', plan: planPath }
    })
    expect(r3.ok).toBe(false)
    expect(r3.errorCode).toBe(RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE)
    expect(seenRequestIds).toHaveLength(2)
  })

  it('STRICTLY REFUSES to mint a fresh requestId when requests/<reqId>.json is submitted_or_unknown, confirmed, rejected, malformed, symlink, or lacks notSent:true', async () => {
    const unsafeCases: Array<{
      name: string
      seed: (requestsDir: string, reqId: string, dir: string) => Promise<void>
    }> = [
      {
        name: 'submitted_or_unknown',
        seed: async (requestsDir, reqId) => {
          await writeJson(path.join(requestsDir, `${reqId}.json`), {
            status: 'submitted_or_unknown',
            requestId: reqId,
            uid: '640300'
          })
        }
      },
      {
        name: 'confirmed',
        seed: async (requestsDir, reqId) => {
          await writeJson(path.join(requestsDir, `${reqId}.json`), {
            status: 'confirmed',
            requestId: reqId,
            uid: '640300'
          })
        }
      },
      {
        name: 'post-send platform rejected',
        seed: async (requestsDir, reqId) => {
          await writeJson(path.join(requestsDir, `${reqId}.json`), {
            status: 'rejected',
            requestId: reqId,
            uid: '640300'
          })
        }
      },
      {
        name: 'failed_no_effect missing notSent:true',
        seed: async (requestsDir, reqId) => {
          await writeJson(path.join(requestsDir, `${reqId}.json`), {
            status: 'failed_no_effect',
            requestId: reqId,
            uid: '640300'
          })
        }
      },
      {
        name: 'failed_no_effect with missing referenced result receipt',
        seed: async (requestsDir, reqId, dir) => {
          await writeJson(path.join(requestsDir, `${reqId}.json`), {
            status: 'failed_no_effect',
            notSent: true,
            requestId: reqId,
            result: path.join(dir, 'missing-receipt.json')
          })
        }
      },
      {
        name: 'malformed JSON',
        seed: async (requestsDir, reqId) => {
          await fs.mkdir(requestsDir, { recursive: true })
          await fs.writeFile(path.join(requestsDir, `${reqId}.json`), '{broken-json', 'utf8')
        }
      },
      {
        name: 'symlink request file',
        seed: async (requestsDir, reqId, dir) => {
          await fs.mkdir(requestsDir, { recursive: true })
          const target = path.join(dir, 'real-failed-no-effect.json')
          await writeJson(target, {
            status: 'failed_no_effect',
            notSent: true,
            requestId: reqId
          })
          await fs.symlink(target, path.join(requestsDir, `${reqId}.json`))
        }
      },
      {
        name: 'active account.lock matching requestId',
        seed: async (requestsDir, reqId) => {
          await writeJson(path.join(requestsDir, `${reqId}.json`), {
            status: 'failed_no_effect',
            notSent: true,
            requestId: reqId
          })
          await writeJson(path.join(path.dirname(requestsDir), 'account.lock'), {
            requestId: reqId,
            pid: process.pid
          })
        }
      },
      {
        name: 'search-card checkout stage file present',
        seed: async (requestsDir, reqId) => {
          await writeJson(path.join(requestsDir, `${reqId}.json`), {
            status: 'failed_no_effect',
            notSent: true,
            requestId: reqId
          })
          await writeJson(path.join(requestsDir, `${reqId}.search-card-order.json`), {
            stage: 'order'
          })
        }
      },
      // Round 3 P1-D: contradictory request file fields MUST strictly refuse minting
      {
        name: 'contradictory failed_no_effect with outcome: submitted_or_unknown',
        seed: async (requestsDir, reqId) => {
          await writeJson(path.join(requestsDir, `${reqId}.json`), {
            status: 'failed_no_effect',
            notSent: true,
            requestId: reqId,
            outcome: 'submitted_or_unknown'
          })
        }
      },
      {
        name: 'contradictory failed_no_effect with outcome: unknown',
        seed: async (requestsDir, reqId) => {
          await writeJson(path.join(requestsDir, `${reqId}.json`), {
            status: 'failed_no_effect',
            notSent: true,
            requestId: reqId,
            outcome: 'unknown'
          })
        }
      },
      {
        name: 'contradictory failed_no_effect with outcome: confirmed',
        seed: async (requestsDir, reqId) => {
          await writeJson(path.join(requestsDir, `${reqId}.json`), {
            status: 'failed_no_effect',
            notSent: true,
            requestId: reqId,
            outcome: 'confirmed'
          })
        }
      },
      {
        name: 'contradictory failed_no_effect with effectConfirmed: true',
        seed: async (requestsDir, reqId) => {
          await writeJson(path.join(requestsDir, `${reqId}.json`), {
            status: 'failed_no_effect',
            notSent: true,
            requestId: reqId,
            effectConfirmed: true
          })
        }
      },
      {
        name: 'contradictory failed_no_effect with non-empty steps',
        seed: async (requestsDir, reqId) => {
          await writeJson(path.join(requestsDir, `${reqId}.json`), {
            status: 'failed_no_effect',
            notSent: true,
            requestId: reqId,
            steps: [{ stage: 'dispatch' }]
          })
        }
      },
      {
        name: 'contradictory failed_no_effect with reconciledOutcome: confirmed_sent',
        seed: async (requestsDir, reqId) => {
          await writeJson(path.join(requestsDir, `${reqId}.json`), {
            status: 'failed_no_effect',
            notSent: true,
            requestId: reqId,
            reconciledOutcome: 'confirmed_sent'
          })
        }
      },
      {
        name: 'contradictory contact-ledger record with outcome: submitted_or_unknown',
        seed: async (requestsDir, reqId, dir) => {
          await writeJson(path.join(requestsDir, `${reqId}.json`), {
            status: 'failed_no_effect',
            notSent: true,
            requestId: reqId
          })
          await writeJson(path.join(dir, '招聘档案', 'zhilian', 'contact-ledger.json'), {
            platform: 'zhilian',
            records: [
              {
                requestId: reqId,
                status: 'failed_no_effect',
                outcome: 'submitted_or_unknown'
              }
            ]
          })
        }
      }
    ]

    for (const tc of unsafeCases) {
      const dir = await makeTempDir('item640-p1d-refuse-')
      const stateRoot = path.join(dir, 'state')
      const requestsDir = path.join(stateRoot, 'zhilian-operations', 'requests')
      const planPath = path.join(dir, 'p1d.plan.json')
      await writeJson(planPath, { action: 'send-message', uid: '640300' })
      const reqId = 'req_p1d_unsafe_123456'
      await tc.seed(requestsDir, reqId, dir)

      let observedReqId: string | null = null
      const runner = new NodeCliRunner({
        recruitingSkillsPath: path.join(dir, 'mock-skills'),
        hrWorkspace: dir,
        platformStateRoot: stateRoot,
        autoMarkRead: false,
        executor: async ({ args }) => {
          observedReqId = readFlag(args, '--request-id')
          return {
            exitCode: 1,
            stdout: JSON.stringify({
              ok: false,
              status: 'failed',
              data: null,
              error: { code: 'OUTPUT_EXISTS', message: '目标文件已存在，未覆盖' }
            }),
            stderr: ''
          }
        }
      })

      const res = await runner.channelSend('zhilian', {
        execute: true,
        requestId: reqId,
        input: { uid: '640300', message: '您好', plan: planPath }
      })
      expect(res.ok, `${tc.name}: must stay fail-closed`).toBe(false)
      expect(observedReqId, `${tc.name}: MUST NOT mint fresh requestId`).toBe(reqId)
    }
  })

  it('locks original requestId via aliasRequestIds when a minted retry ends unverified so subsequent retries even with modified text stay blocked', async () => {
    const dir = await makeTempDir('item640-p1d-alias-lock-')
    const stateRoot = path.join(dir, 'state')
    const requestsDir = path.join(stateRoot, 'zhilian-operations', 'requests')
    const origReqId = 'req_p1d_alias_lock_01'
    await writeJson(path.join(requestsDir, `${origReqId}.json`), {
      status: 'failed_no_effect',
      notSent: true,
      requestId: origReqId,
      uid: '640400',
      action: 'send-message'
    })
    const planPath1 = path.join(dir, 'p1d-alias-1.plan.json')
    const planPath2 = path.join(dir, 'p1d-alias-2.plan.json')
    await writeJson(planPath1, { action: 'send-message', uid: '640400' })
    await writeJson(planPath2, { action: 'send-message', uid: '640400' })

    const seenIds: string[] = []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'mock-skills'),
      hrWorkspace: dir,
      platformStateRoot: stateRoot,
      autoMarkRead: false,
      executor: async ({ args }) => {
        const rid = readFlag(args, '--request-id')!
        seenIds.push(rid)
        // Simulate crash/timeout BEFORE Zhilian even writes requests/<mintedId>.json!
        return {
          exitCode: 4,
          stdout: JSON.stringify({
            ok: false,
            status: 'unknown',
            data: { requestId: rid, outcome: 'unknown' },
            error: { code: 'WRITE_OUTCOME_UNKNOWN', message: '写入结果不明', requestId: rid }
          }),
          stderr: ''
        }
      }
    })

    // Retry #1 mints a fresh ID and crashes/returns unknown (leaves business key + minted ID + alias origReqId locked)
    const r1 = await runner.channelSend('zhilian', {
      execute: true,
      requestId: origReqId,
      input: { uid: '640400', message: '第一版文案', plan: planPath1 }
    })
    expect(r1.ok).toBe(false)
    expect(seenIds).toHaveLength(1)
    expect(seenIds[0]).toMatch(new RegExp(`^${origReqId}-r-[0-9a-f]{8}$`))

    // Retry #2 reuses origReqId EVEN with a DIFFERENT plan & DIFFERENT message -> MUST stay blocked!
    const r2 = await runner.channelSend('zhilian', {
      execute: true,
      requestId: origReqId,
      input: { uid: '640400', message: '第二版文案', plan: planPath2 }
    })
    expect(r2.ok).toBe(false)
    expect(r2.errorCode).toBe(RETRY_DUPLICATE_OUTBOUND_BLOCKED_CODE)
    expect(seenIds).toHaveLength(1)
  })
})
