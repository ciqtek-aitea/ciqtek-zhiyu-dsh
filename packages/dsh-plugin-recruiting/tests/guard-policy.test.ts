import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  evaluatePreExecuteGuard,
  extractLiepinGreetExecuteTarget,
  isLiepinChannelMutexInvocation,
  isShellLiepinCliInvocation
} from '../src/host/guard-policy.js'
import { ChannelSessionCoordinator } from '../src/host/services/channel-coordinator.js'
import {
  classifyLiepinSignal,
  type CliExecutionResult
} from '../src/host/services/node-cli-runner.js'
import type { BrowserSessionSnapshot } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-guard-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

const VALID_SNAPSHOT: BrowserSessionSnapshot = {
  url: 'https://lpt.liepin.com/recommend',
  userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/134.0.0.0 Safari/537.36',
  cookies: [
    { name: 'UniqueKey', value: 'uk-g1', domain: '.liepin.com', httpOnly: true, secure: true },
    { name: 'XSRF-TOKEN', value: 'xsrf-g1', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
  ]
}

function okResult<T>(data: T): CliExecutionResult<T> {
  return {
    ok: true,
    exitCode: 0,
    category: 'success',
    data,
    errorCode: null,
    errorMessage: null,
    rawStdout: JSON.stringify({ ok: true, data }),
    rawStderr: '',
    signal: classifyLiepinSignal('', 0, { ok: true }),
    durationMs: 5
  }
}

describe('evaluatePreExecuteGuard (Zhiyu/cookie redlines + Liepin read/write channel mutex)', () => {
  it('100% blocks Zhiyu silent writes & cookies.set while allowing Liepin CLI writes under channel mutex', async () => {
    const dir = await makeTempDir()
    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin.json'),
      sleep: async () => undefined,
      protocolClients: {
        liepin: {
          whoami: async () => okResult({ accountName: 'HR-守卫', accountId: 'acc-g1' }),
          quota: async () => okResult({ chatCredits: 10 }),
          abortActive: () => undefined
        }
      }
    })

    // 1. Preserved hard redlines: Direct Zhiyu write tools & cookies.set are 100% blocked
    for (const badTool of [
      'screening_upload_batch',
      'screening_upload_material',
      'cookies.set',
      'setCookies'
    ]) {
      const decision = await evaluatePreExecuteGuard(badTool, {}, coord)
      expect(decision.allowed).toBe(false)
      expect(decision.reason).toContain('安全护栏')
    }

    // 2. Preserved hard redlines via Shell/Bash: Zhiyu writes & reverse cookie writes are 100% blocked
    const forbiddenShellCommands = [
      'curl -X POST https://zhiyu.ciqtek.com/api/skill/call -d \'{"tool":"screening_upload_batch"}\'',
      'node -e "call(\'screening_upload_material\')"',
      'node -e "session.cookies.set({ url: \'https://lpt.liepin.com\' })"',
      'node -e "setCookies([])"'
    ]

    for (const cmd of forbiddenShellCommands) {
      const decision = await evaluatePreExecuteGuard('bash', { command: cmd }, coord)
      expect(decision.allowed).toBe(false)
      expect(decision.acquiredLock).toBe(false)
    }

    // 3. Offline CLI commands (--help / doctor / workspace status) do NOT require browser lock
    expect(
      isShellLiepinCliInvocation('bash', {
        command: 'node recruit-liepin.mjs doctor --workspace ~/.local/share/zhiyu-workbench'
      })
    ).toBe(false)
    expect(
      isShellLiepinCliInvocation('bash', {
        command: 'recruit-liepin workspace status --workspace ~/.local/share/zhiyu-workbench'
      })
    ).toBe(false)
    expect(
      isShellLiepinCliInvocation('bash', { command: 'recruit-liepin job end --help' })
    ).toBe(false)
    expect(
      isShellLiepinCliInvocation('bash', {
        command: 'recruit-liepin ledger cursors --workspace ~/.local/share/zhiyu-workbench'
      })
    ).toBe(false)
    expect(isLiepinChannelMutexInvocation('recruit_liepin_cursors', {})).toBe(false)
    const decCursorsLoggedOut = await evaluatePreExecuteGuard('recruit_liepin_cursors', {}, coord)
    expect(decCursorsLoggedOut.allowed).toBe(true)
    expect(decCursorsLoggedOut.code).toBe('ALLOWED_LOCAL_READONLY')
    expect(decCursorsLoggedOut.acquiredLock).toBe(false)

    // 4. Network/write Liepin CLI commands are blocked when logged_out (job write commands are unconditionally disabled by e1992)
    const liepinWriteShellCommands = [
      'node recruit-liepin.mjs greet --input greet.json --execute',
      'recruit-liepin send --input msg.json --execute',
      'recruit-liepin request-attachment --input req.json --execute'
    ]
    for (const cmd of liepinWriteShellCommands) {
      expect(isShellLiepinCliInvocation('bash', { command: cmd })).toBe(true)
      const blocked = await evaluatePreExecuteGuard('bash', { command: cmd }, coord)
      expect(blocked.allowed).toBe(false)
      expect(blocked.code).toBe('CHANNEL_NOT_LOGGED_IN')
    }
    for (const disabledJobCmd of [
      'recruit-liepin job end --job-id 87201815 --execute',
      'recruit-liepin job publish --input j.json --execute'
    ]) {
      const blockedJob = await evaluatePreExecuteGuard('bash', { command: disabledJobCmd }, coord)
      expect(blockedJob.allowed).toBe(false)
      expect(blockedJob.code).toBe('BOT_JOB_WRITE_DISABLED')
    }

    // 5. Once logged in (human_gui idle), Liepin write CLI commands are ALLOWED and auto-acquire `auto_turn` mutex lock!
    await coord.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    const allowedGreet = await evaluatePreExecuteGuard(
      'bash',
      { command: 'node recruit-liepin.mjs greet --input greet.json --execute' },
      coord
    )
    expect(allowedGreet.allowed).toBe(true)
    expect(allowedGreet.acquiredLock).toBe(true)
    expect(coord.getStatus('liepin').state).toBe('ai_running')
    expect(coord.getStatus('liepin').lockMode).toBe('auto_turn')
    expect(coord.getStatus('liepin').officialViewLocked).toBe(true)
    expect(coord.getStatus('liepin').activeActionLabel).toContain('打招呼')

    // Nested Shell send updates action label without dropping lock
    const allowedSend = await evaluatePreExecuteGuard(
      'bash',
      { command: 'recruit-liepin send --input msg.json --execute' },
      coord
    )
    expect(allowedSend.allowed).toBe(true)
    expect(coord.getStatus('liepin').activeActionLabel).toContain('沟通发消息')
    await allowedGreet.release?.()
    expect(coord.getStatus('liepin').state).toBe('human_gui')

    // 6. During manual_human_takeover, Shell Liepin CLI write commands are 100% blocked!
    await coord.takeOverToHuman('liepin')
    const blockedTakeover = await evaluatePreExecuteGuard(
      'bash',
      { command: 'recruit-liepin send --input msg.json --execute' },
      coord
    )
    expect(blockedTakeover.allowed).toBe(false)
    expect(blockedTakeover.code).toBe('CHANNEL_HUMAN_TAKEOVER_ACTIVE')

    // 7. Benign shell command stays allowed without touching channel mutex
    const benign = await evaluatePreExecuteGuard('bash', { command: 'ls -la' }, coord)
    expect(benign.allowed).toBe(true)
    expect(benign.acquiredLock).toBe(false)
  })

  it('blocks Liepin read tools when logged_out or intervention_required, and acquires/releases lock from human_gui', async () => {
    const dir = await makeTempDir()
    const coord = new ChannelSessionCoordinator({
      liepinSessionPath: path.join(dir, 'liepin.json'),
      sleep: async () => undefined,
      protocolClients: {
        liepin: {
          whoami: async () => okResult({ accountName: 'HR-守卫', accountId: 'acc-g1' }),
          quota: async () => okResult({ chatCredits: 10 }),
          abortActive: () => undefined
        }
      }
    })

    // 1. logged_out -> blocked with Chinese guidance
    const decLoggedOut = await evaluatePreExecuteGuard('recruit_liepin_jobs', {}, coord)
    expect(decLoggedOut.allowed).toBe(false)
    expect(decLoggedOut.code).toBe('CHANNEL_NOT_LOGGED_IN')
    expect(decLoggedOut.reason).toContain('猎聘尚未登录')

    // 2. Sync into human_gui -> guard acquires ai_running lock and provides release()
    await coord.syncFromBrowserSnapshot('liepin', VALID_SNAPSHOT)
    expect(coord.getStatus('liepin').state).toBe('human_gui')

    const decHuman = await evaluatePreExecuteGuard('recruit_liepin_jobs', {}, coord)
    expect(decHuman.allowed).toBe(true)
    expect(decHuman.acquiredLock).toBe(true)
    expect(coord.getStatus('liepin').state).toBe('ai_running')
    expect(coord.getStatus('liepin').officialViewLocked).toBe(true)

    // Nested call while already ai_running -> allowed with acquiredLock=false
    const decNested = await evaluatePreExecuteGuard('recruit_liepin_recommend', { jobId: 'j-1' }, coord)
    expect(decNested.allowed).toBe(true)
    expect(decNested.acquiredLock).toBe(false)

    // Release returns cleanly to human_gui
    await decHuman.release?.()
    expect(coord.getStatus('liepin').state).toBe('human_gui')
    expect(coord.getStatus('liepin').lockMode).toBe('idle')
    expect(coord.getStatus('liepin').officialViewLocked).toBe(false)

    // 2b. HR manual takeover -> strong mutex blocks AI read tools until released or handed to AI
    await coord.takeOverToHuman('liepin', { reason: 'HR 手动操作猎聘' })
    expect(coord.getStatus('liepin').state).toBe('human_gui')
    expect(coord.getStatus('liepin').lockMode).toBe('manual_human_takeover')

    const decTakeover = await evaluatePreExecuteGuard('recruit_liepin_quota', {}, coord)
    expect(decTakeover.allowed).toBe(false)
    expect(decTakeover.code).toBe('CHANNEL_HUMAN_TAKEOVER_ACTIVE')
    expect(decTakeover.reason).toContain('人工接管')

    // Local zero-network cursor tool remains allowed during manual_human_takeover without grabbing lock
    const decCursorsTakeover = await evaluatePreExecuteGuard('recruit_liepin_cursors', {}, coord)
    expect(decCursorsTakeover.allowed).toBe(true)
    expect(decCursorsTakeover.code).toBe('ALLOWED_LOCAL_READONLY')
    expect(decCursorsTakeover.acquiredLock).toBe(false)
    expect(coord.getStatus('liepin').lockMode).toBe('manual_human_takeover')

    // Releasing manual takeover restores idle mode so AI can acquire auto_turn lock again
    await coord.releaseHumanTakeover('liepin')
    expect(coord.getStatus('liepin').lockMode).toBe('idle')
    const decAfterRelease = await evaluatePreExecuteGuard('recruit_liepin_quota', {}, coord)
    expect(decAfterRelease.allowed).toBe(true)
    expect(coord.getStatus('liepin').lockMode).toBe('auto_turn')
    expect(coord.getStatus('liepin').activeActionLabel).toContain('额度')
    await decAfterRelease.release?.()

    // Manual AI custody stays locked across tool completion
    await coord.enterAiMode('liepin', { lockMode: 'manual_ai' })
    expect(coord.getStatus('liepin').lockMode).toBe('manual_ai')
    const decManualAi = await evaluatePreExecuteGuard('recruit_liepin_jobs', {}, coord)
    expect(decManualAi.allowed).toBe(true)
    expect(decManualAi.acquiredLock).toBe(false)
    expect(coord.getStatus('liepin').activeActionLabel).toContain('职位')
    await decManualAi.release?.()
    expect(coord.getStatus('liepin').state).toBe('ai_running')
    expect(coord.getStatus('liepin').lockMode).toBe('manual_ai')

    // 3. intervention_required -> blocked with Chinese guidance
    await coord.enterInterventionRequired('liepin', 'LIEPIN_RISK_BLOCKED', '触发猎聘安全验证')
    const decRisk = await evaluatePreExecuteGuard('recruit_liepin_whoami', {}, coord)
    expect(decRisk.allowed).toBe(false)
    expect(decRisk.code).toBe('CHANNEL_INTERVENTION_REQUIRED')
    expect(decRisk.reason).toContain('安全验证')
  })

  it('extracts candidateRef from greet --execute commands (flag, --input JSON, direct tool, preview bypass, and fail-closed)', async () => {
    const dir = await makeTempDir()
    const inputPath = path.join(dir, 'greet-payload.json')
    await fs.writeFile(
      inputPath,
      JSON.stringify({ candidateRef: 'lp_file_001', jobId: '87201815', greeting: '您好' }),
      'utf8'
    )

    // 1. Direct --candidate-ref flag
    expect(
      extractLiepinGreetExecuteTarget('bash', {
        command: 'node recruit-liepin.mjs greet --candidate-ref lp_direct_1 --execute'
      })
    ).toEqual({ isGreetExecute: true, candidateRef: 'lp_direct_1' })

    expect(
      extractLiepinGreetExecuteTarget('bash', {
        command: 'recruit-liepin greet --candidate-ref=lp_direct_2 --execute'
      })
    ).toEqual({ isGreetExecute: true, candidateRef: 'lp_direct_2' })

    // 2. --input JSON file (absolute and via `cd <dir> && ...`)
    expect(
      extractLiepinGreetExecuteTarget('bash', {
        command: `node recruit-liepin.mjs greet --input "${inputPath}" --execute`
      })
    ).toEqual({ isGreetExecute: true, candidateRef: 'lp_file_001' })

    expect(
      extractLiepinGreetExecuteTarget('bash', {
        command: `cd "${dir}" && recruit-liepin greet --input greet-payload.json --execute`
      })
    ).toEqual({ isGreetExecute: true, candidateRef: 'lp_file_001' })

    // 3. Direct tool `recruit_liepin_greet`
    expect(
      extractLiepinGreetExecuteTarget('recruit_liepin_greet', { candidateRef: 'lp_tool_9' })
    ).toEqual({ isGreetExecute: true, candidateRef: 'lp_tool_9' })
    expect(
      extractLiepinGreetExecuteTarget('recruit_liepin_greet', {
        candidateRef: 'lp_tool_9',
        execute: false
      })
    ).toEqual({ isGreetExecute: false })

    // 4. Offline preview (no --execute) or --dry-run / --help -> NOT gated
    expect(
      extractLiepinGreetExecuteTarget('bash', {
        command: 'node recruit-liepin.mjs greet --candidate-ref lp_preview_1'
      })
    ).toEqual({ isGreetExecute: false })
    expect(
      extractLiepinGreetExecuteTarget('bash', {
        command: 'node recruit-liepin.mjs greet --candidate-ref lp_preview_1 --dry-run'
      })
    ).toEqual({ isGreetExecute: false })

    // 5. Fail-closed on unresolvable dynamic shell var, missing --input file, or missing candidateRef
    const dynamicVar = extractLiepinGreetExecuteTarget('bash', {
      command: 'recruit-liepin greet --candidate-ref $CAND_REF --execute'
    })
    expect(dynamicVar.isGreetExecute).toBe(true)
    if (dynamicVar.isGreetExecute) {
      expect(dynamicVar.candidateRef).toBeNull()
    }

    const missingFile = extractLiepinGreetExecuteTarget('bash', {
      command: `recruit-liepin greet --input "${path.join(dir, 'nonexistent.json')}" --execute`
    })
    expect(missingFile.isGreetExecute).toBe(true)
    if (missingFile.isGreetExecute) {
      expect(missingFile.candidateRef).toBeNull()
    }

    const noTarget = extractLiepinGreetExecuteTarget('bash', {
      command: 'recruit-liepin greet --execute'
    })
    expect(noTarget.isGreetExecute).toBe(true)
    if (noTarget.isGreetExecute) {
      expect(noTarget.candidateRef).toBeNull()
    }
  })
})
