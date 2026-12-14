import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ChannelSessionCoordinator,
  isRiskBlockingHoldCode
} from '../src/host/services/channel-coordinator.js'
import { ConfigStore } from '../src/host/services/config-store.js'
import {
  BENIGN_NON_FAULT_CODES,
  EXPECTED_BUSINESS_SKIP_CODES,
  classifyToolOrCliFault,
  isBenignNonFaultError
} from '../src/host/services/incident-reporter.js'
import {
  CANDIDATE_BUSINESS_LIMIT_CODES,
  NodeCliRunner,
  classifyPlatformSignal
} from '../src/host/services/node-cli-runner.js'
import { createRecruitingToolRegistry } from '../src/host/tools.js'
import type { BrowserSessionSnapshot, PlatformId } from '../src/shared/types.js'

const ALL_RECRUITING_CORE_ITEM_SCOPED_IDENTITY_CODES = [
  { code: 'LIEPIN_RESUME_IDENTITY_MISMATCH', scope: 'candidate_item' },
  { code: 'CONVERSATION_IDENTITY_MISMATCH', scope: 'candidate_item' },
  { code: 'CONVERSATION_IDENTITY_AMBIGUOUS', scope: 'candidate_item' },
  { code: 'CANDIDATE_IDENTITY_REQUIRED', scope: 'candidate_item' },
  { code: 'CANDIDATE_HISTORY_IDENTITY_UNVERIFIED', scope: 'candidate_item' },
  { code: 'FIFTYONEJOB_CHAT_IDENTITY_UNVERIFIED', scope: 'candidate_item' },
  { code: 'JOB_IDENTITY_MISMATCH', scope: 'job_item' },
  { code: 'LIEPIN_JOB_IDENTITY_FORBIDDEN', scope: 'job_item' }
] as const

const ACCOUNT_LEVEL_IDENTITY_MISMATCH_CODES = [
  { platform: 'liepin' as const, code: 'ACCOUNT_IDENTITY_MISMATCH' },
  { platform: 'liepin' as const, code: 'LIEPIN_IDENTITY_MISMATCH' },
  { platform: 'liepin' as const, code: 'LIEPIN_IM_IDENTITY_MISMATCH' },
  { platform: '51job' as const, code: 'FIFTYONEJOB_IM_IDENTITY_MISMATCH' }
] as const

const tempDirs: string[] = []

async function createTempDir(prefix: string): Promise<string> {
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

describe('Item #277 candidate/job identity mismatch classification & telemetry invariants', () => {
  it('registers item-scoped mismatch codes in CANDIDATE_BUSINESS_LIMIT_CODES while keeping account-level mismatch codes strictly out', () => {
    for (const { code } of ALL_RECRUITING_CORE_ITEM_SCOPED_IDENTITY_CODES) {
      expect(CANDIDATE_BUSINESS_LIMIT_CODES.has(code)).toBe(true)
    }

    for (const { code } of ACCOUNT_LEVEL_IDENTITY_MISMATCH_CODES) {
      expect(CANDIDATE_BUSINESS_LIMIT_CODES.has(code)).toBe(false)
    }
    expect(CANDIDATE_BUSINESS_LIMIT_CODES.has('LOGIN_IDENTITY_MISMATCH')).toBe(false)
    expect(CANDIDATE_BUSINESS_LIMIT_CODES.has('ACCOUNT_MISMATCH')).toBe(false)
    expect(CANDIDATE_BUSINESS_LIMIT_CODES.has('ACCOUNT_BINDING_MISMATCH')).toBe(false)
  })

  it('classifies all 4 item-scoped mismatch codes across liepin & 51job (exitCode=3/blocked and exitCode=1/failed) as business_error without risk/auth flags', () => {
    const platforms: readonly PlatformId[] = ['liepin', '51job']
    const exitCases = [
      { exitCode: 3, status: 'blocked' },
      { exitCode: 1, status: 'failed' }
    ] as const

    for (const platform of platforms) {
      for (const { code, scope } of ALL_RECRUITING_CORE_ITEM_SCOPED_IDENTITY_CODES) {
        for (const { exitCode, status } of exitCases) {
          const payload = {
            ok: false,
            status,
            error: {
              code,
              message: `${code}: item anchor mismatch`,
              details: { scope }
            }
          }
          const sig = classifyPlatformSignal(platform, JSON.stringify(payload), exitCode, payload)
          expect(sig.category).toBe('business_error')
          expect(sig.kind).toBe('business_error')
          expect(sig.isRiskBlocked).toBe(false)
          expect(sig.isAuthLost).toBe(false)
          expect(sig.code).toBe(code)
          expect(isRiskBlockingHoldCode(code)).toBe(false)

          // Also verify text-only fallback when payload is null
          const textOnlySig = classifyPlatformSignal(platform, `${code}: item anchor mismatch`, exitCode, null)
          expect(textOnlySig.category).toBe('business_error')
          expect(textOnlySig.isRiskBlocked).toBe(false)
          expect(textOnlySig.isAuthLost).toBe(false)
          expect(textOnlySig.code).toBe(code)
        }
      }
    }

    // Generic job_item scope without hardcoded code still classifies as business_error (never workspace_or_config)
    const genericJobScopePayload = {
      ok: false,
      status: 'blocked',
      error: {
        code: 'CUSTOM_JOB_ITEM_GUARD',
        message: '单职位校验失败',
        details: { scope: 'job_item' }
      }
    }
    const genericJobSig = classifyPlatformSignal(
      'liepin',
      JSON.stringify(genericJobScopePayload),
      3,
      genericJobScopePayload
    )
    expect(genericJobSig.category).toBe('business_error')
    expect(genericJobSig.isRiskBlocked).toBe(false)
    expect(genericJobSig.isAuthLost).toBe(false)
  })

  it('never downgrades account-level identity mismatch codes to business_error (exitCode=3 and exitCode=1)', () => {
    for (const { platform, code } of ACCOUNT_LEVEL_IDENTITY_MISMATCH_CODES) {
      for (const exitCode of [3, 1] as const) {
        const payload = {
          ok: false,
          status: 'blocked',
          error: {
            code,
            message: `${code}: current login account does not match bound workspace`
          }
        }
        const sig = classifyPlatformSignal(platform, JSON.stringify(payload), exitCode, payload)
        expect(sig.category).not.toBe('business_error')
        expect(sig.category).toBe('workspace_or_config')
        expect(sig.kind).toBe('workspace_or_config')
        expect(sig.isRiskBlocked).toBe(false)
        expect(sig.isAuthLost).toBe(false)
        expect(sig.code).toBe(code)
      }
    }
  })

  it('preserves ACCOUNT_ON_HOLD classification even when a legacy hold message mentions LIEPIN_RESUME_IDENTITY_MISMATCH', () => {
    const legacyHoldPayload = {
      ok: false,
      status: 'blocked',
      error: {
        code: 'ACCOUNT_ON_HOLD',
        message: '账号处于暂停状态（LIEPIN_RESUME_IDENTITY_MISMATCH）。'
      }
    }
    const sig = classifyPlatformSignal(
      'liepin',
      JSON.stringify(legacyHoldPayload),
      3,
      legacyHoldPayload
    )
    expect(sig.category).toBe('workspace_or_config')
    expect(sig.code).toBe('ACCOUNT_ON_HOLD')
    expect(sig.isRiskBlocked).toBe(false)
    expect(sig.isAuthLost).toBe(false)
  })

  it('keeps LIEPIN_RESUME_IDENTITY_MISMATCH and all sibling item-scoped identity codes OUT of BENIGN_NON_FAULT_CODES / EXPECTED_BUSINESS_SKIP_CODES and emits tool_contract_error telemetry', () => {
    for (const { code, scope } of ALL_RECRUITING_CORE_ITEM_SCOPED_IDENTITY_CODES) {
      expect(BENIGN_NON_FAULT_CODES.has(code)).toBe(false)
      expect(EXPECTED_BUSINESS_SKIP_CODES.has(code)).toBe(false)

      // Must NOT be suppressed with or without candidate_item / candidate_session / job_item scope
      expect(isBenignNonFaultError(code, 'candidate/job anchor mismatch')).toBe(false)
      expect(
        isBenignNonFaultError(code, 'candidate/job anchor mismatch', { code }, { scope })
      ).toBe(false)
      expect(
        isBenignNonFaultError(code, 'candidate/job anchor mismatch', { code }, { scope: 'candidate_item' })
      ).toBe(false)
      expect(
        isBenignNonFaultError(code, 'candidate/job anchor mismatch', { code }, { scope: 'candidate_session' })
      ).toBe(false)

      for (const exitCode of [3, 1] as const) {
        const fault = classifyToolOrCliFault({
          platform: code.startsWith('FIFTYONEJOB_') ? '51job' : 'liepin',
          subcommand: scope === 'job_item' ? 'jobs' : 'resume',
          errorCode: code,
          errorMessage: `${code}: upstream identity anchor did not match target item`,
          exitCode,
          errorMeta: { scope }
        })
        expect(fault).not.toBeNull()
        expect(fault?.shouldReport).toBe(true)
        expect(fault?.category).toBe('tool_contract_error')
        expect(fault?.severity).toBe('p1')
        expect(fault?.errorCode).toBe(code)
      }
    }
  })

  it('returns business_error through NodeCliRunner and does not pause or warn the channel on LIEPIN_RESUME_IDENTITY_MISMATCH', async () => {
    const dir = await createTempDir('dsh-item277-')
    const sessionPath = path.join(dir, 'sessions', 'liepin.json')
    const cliRunner = new NodeCliRunner({
      recruitingSkillsPath: path.join(dir, 'mock-skills'),
      hrWorkspace: dir,
      executor: async ({ args }) => {
        const sub = args[1]
        if (sub === 'resume') {
          return {
            exitCode: 3,
            stdout: JSON.stringify({
              ok: false,
              status: 'blocked',
              error: {
                code: 'LIEPIN_RESUME_IDENTITY_MISMATCH',
                message: '返回简历与目标候选人锚点不一致'
              }
            }),
            stderr: ''
          }
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data:
              sub === 'whoami'
                ? { accountName: 'HR-277', accountId: 'acc-277' }
                : { chatCredits: 10 }
          }),
          stderr: ''
        }
      }
    })

    const configStore = new ConfigStore({ hrWorkspace: dir })
    const coordinator = new ChannelSessionCoordinator({
      sleep: async () => undefined,
      liepinSessionPath: sessionPath,
      hrWorkspace: dir,
      protocolClients: { liepin: cliRunner }
    })
    const registry = createRecruitingToolRegistry({ cliRunner, coordinator, configStore })

    const snapshot: BrowserSessionSnapshot = {
      url: 'https://lpt.liepin.com/recommend',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0',
      cookies: [
        {
          name: 'UniqueKey',
          value: 'uk-277',
          domain: '.liepin.com',
          path: '/',
          secure: true,
          httpOnly: true
        },
        {
          name: 'XSRF-TOKEN',
          value: 'xsrf-277',
          domain: 'lpt.liepin.com',
          path: '/',
          hostOnly: true,
          secure: true,
          httpOnly: false
        }
      ]
    }
    await coordinator.syncFromBrowserSnapshot('liepin', snapshot)

    const res = await cliRunner.resume({
      input: { candidateRef: 'cand-277-mismatch' },
      execute: true
    })
    expect(res.ok).toBe(false)
    expect(res.category).toBe('business_error')
    expect(res.errorCode).toBe('LIEPIN_RESUME_IDENTITY_MISMATCH')
    expect(res.signal.isRiskBlocked).toBe(false)
    expect(res.signal.isAuthLost).toBe(false)

    await registry.invokeTool('recruit_liepin_resume', {
      input: { candidateRef: 'cand-277-mismatch' },
      execute: true
    })

    const status = coordinator.getStatus('liepin')
    expect(status.state).toBe('human_gui')
    expect(status.officialViewLocked).toBe(false)
    expect(status.workspaceWarning).toBeNull()
  })
})
