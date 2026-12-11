import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { NodeCliRunner } from '../src/host/services/node-cli-runner.js'

describe('4-platform strict CLI flag & contract alignment', () => {
  it('channelSearchSchema skips --workspace on ALL 4 platforms (including liepin)', async () => {
    const calls: string[][] = []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      executor: async ({ args }) => {
        calls.push(args)
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { schema: true } }), stderr: '' }
      }
    })

    for (const platform of ['liepin', 'boss', 'zhilian', '51job'] as const) {
      const res = await runner.channelSearch(platform, { schemaOnly: true })
      expect(res.ok).toBe(true)
    }

    expect(calls).toHaveLength(4)
    for (const args of calls) {
      expect(args.slice(1)).toEqual(['search', 'schema'])
      expect(args).not.toContain('--workspace')
    }
  })

  it('channelSearch(liepin) merges keyword + input filters and normalizes singular keyword/query', async () => {
    const capturedPayloads: Array<Record<string, unknown>> = []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      executor: async ({ args }) => {
        const idx = args.indexOf('--input')
        if (idx >= 0) {
          capturedPayloads.push(JSON.parse(await fs.readFile(args[idx + 1], 'utf8')))
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { items: [] } }), stderr: '' }
      }
    })

    await runner.channelSearch('liepin', {
      jobId: '86818743',
      keyword: '硬件工程师',
      input: { eduLevels: ['040', '030'], schoolKindList: ['1', '2'] }
    })
    await runner.channelSearch('liepin', {
      jobId: '86818743',
      input: { keyword: '光学算法' }
    })

    expect(capturedPayloads[0]).toEqual({
      keywords: '硬件工程师',
      curPage: 0,
      eduLevels: ['040', '030'],
      schoolKindList: ['1', '2']
    })
    expect(capturedPayloads[1]).toEqual({
      keywords: '光学算法',
      curPage: 0
    })
    expect(capturedPayloads[1]).not.toHaveProperty('keyword')
  })

  it('channelResume(zhilian) strictly whitelists resume params and strips stray uid/name keys', async () => {
    let sentPayload: Record<string, unknown> | null = null
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      executor: async ({ args }) => {
        const idx = args.indexOf('--input')
        sentPayload = JSON.parse(await fs.readFile(args[idx + 1], 'utf8'))
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    await runner.channelResume('zhilian', {
      jobId: 'CC123',
      candidateRef: 'RN456',
      input: {
        language: 1,
        context: 'im',
        uid: 'stray-uid',
        name: 'stray-name'
      }
    })

    expect(sentPayload).toEqual({
      jobNumber: 'CC123',
      resumeNumber: 'RN456',
      resumeLanguage: 1,
      context: 'im'
    })
  })

  it('channelAttachments(zhilian) persists --out evidence & channelDownload(zhilian) auto-resolves sourceEvidence without --execute', async () => {
    const calls: Array<{ args: string[]; payload: Record<string, unknown> | null }> = []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      executor: async ({ args }) => {
        const idx = args.indexOf('--input')
        const payload = idx >= 0 ? JSON.parse(await fs.readFile(args[idx + 1], 'utf8')) : null
        calls.push({ args, payload })
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { fileId: 'f1' } }), stderr: '' }
      }
    })

    const attRes = await runner.channelAttachments('zhilian', {
      jobId: 'CC123',
      candidateRef: 'RN456',
      input: { resumeLanguage: 1, attachmentId: 'att-777', strayField: 'drop-me' }
    })
    expect(attRes.ok).toBe(true)
    const evidencePath = String(attRes.data?.sourceEvidence || '')
    expect(evidencePath).toContain('_dsh-evidence')
    expect(calls[0].args).toContain('--out')
    expect(calls[0].payload).toEqual({
      jobNumber: 'CC123',
      resumeNumber: 'RN456',
      language: 1,
      attachmentId: 'att-777'
    })

    const dlRes = await runner.channelDownload('zhilian', {
      uid: 'u1',
      candidateRef: 'RN456',
      execute: true,
      input: { attachmentId: 'att-777' }
    })
    expect(dlRes.ok).toBe(true)
    expect(calls[1].args).toContain('--out')
    expect(calls[1].args).not.toContain('--execute')
    expect(calls[1].payload).toEqual({
      sourceEvidence: evidencePath,
      attachmentId: 'att-777'
    })
    expect(String(dlRes.data?.savedPath || '')).toContain('att-777')
  })

  it('channelDownload(boss) uses --uid + --download-out (never --input or --execute) and returns savedPath', async () => {
    let capturedArgs: string[] = []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      executor: async ({ args }) => {
        capturedArgs = args
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { downloaded: true } }), stderr: '' }
      }
    })

    const res = await runner.channelDownload('boss', {
      uid: '42',
      execute: true,
      input: { src: 0, attachmentIndex: 0 }
    })
    expect(res.ok).toBe(true)
    expect(capturedArgs).toContain('--uid')
    expect(capturedArgs).toContain('42')
    expect(capturedArgs).toContain('--download-out')
    expect(capturedArgs).toContain('--src')
    expect(capturedArgs).toContain('--attachment-index')
    expect(capturedArgs).not.toContain('--input')
    expect(capturedArgs).not.toContain('--execute')
    expect(String(res.data?.savedPath || '')).toContain('original__42__')
  })

  it('channelDownload(liepin) omits --out and auto-generates requestId when executing', async () => {
    let capturedArgs: string[] = []
    let capturedPayload: Record<string, unknown> | null = null
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      executor: async ({ args }) => {
        capturedArgs = args
        const idx = args.indexOf('--input')
        capturedPayload = idx >= 0 ? JSON.parse(await fs.readFile(args[idx + 1], 'utf8')) : null
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    await runner.channelDownload('liepin', {
      candidateRef: 'lp_9',
      out: '/tmp/should-not-be-passed.pdf',
      execute: true
    })
    expect(capturedArgs).not.toContain('--out')
    expect(capturedArgs).toContain('--execute')
    expect(capturedPayload?.candidateRef).toBe('lp_9')
    expect(String(capturedPayload?.requestId || '')).toMatch(/^req_/)
  })

  it('channelAttachments(liepin, mode:conversations) routes to conversations; inbox(liepin/51job) omits --job-id', async () => {
    const calls: string[][] = []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      executor: async ({ args }) => {
        calls.push(args)
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    await runner.channelAttachments('liepin', { mode: 'conversations', jobId: '86818743' })
    expect(calls[0][1]).toBe('conversations')
    expect(calls[0]).toContain('--job-id')

    await runner.channelInbox('liepin', { jobId: '86818743' })
    expect(calls[1][1]).toBe('inbox')
    expect(calls[1]).not.toContain('--job-id')

    await runner.channelInbox('51job', { jobId: '101' })
    expect(calls[2][1]).toBe('inbox')
    expect(calls[2]).not.toContain('--job-id')
  })

  it('zhilian controlled writes map mark-read -> communication mark-read, omit --request-id in preview, and run 2-step --plan on execute', async () => {
    const calls: string[][] = []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      executor: async ({ args }) => {
        calls.push(args)
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { planned: true } }), stderr: '' }
      }
    })

    // Preview must NOT pass --request-id
    await runner.channelMarkRead('zhilian', {
      execute: false,
      requestId: 'req_preview_should_not_pass',
      input: { uid: 'u1' }
    })
    expect(calls[0].slice(1, 3)).toEqual(['communication', 'mark-read'])
    expect(calls[0]).not.toContain('--request-id')
    expect(calls[0]).not.toContain('--execute')

    // Execute without pre-existing plan must run Step 1 (--input --out PLAN) then Step 2 (--plan PLAN --execute --request-id)
    await runner.channelGreet('zhilian', {
      execute: true,
      requestId: 'req_zl_exec_1',
      input: { uid: 'u2', jobNumber: 'CC1' }
    })
    expect(calls[1][1]).toBe('greet')
    expect(calls[1]).toContain('--input')
    expect(calls[1]).toContain('--out')
    expect(calls[1]).not.toContain('--execute')

    expect(calls[2][1]).toBe('greet')
    expect(calls[2]).toContain('--plan')
    expect(calls[2]).toContain('--execute')
    expect(calls[2]).toContain('--request-id')
    expect(calls[2]).toContain('req_zl_exec_1')
    expect(calls[2]).not.toContain('--input')
  })

  it('non-zhilian unsupported conversations actions and 51job mark-read return clean CAPABILITY_UNAVAILABLE', async () => {
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      executor: async () => {
        throw new Error('Should not spawn CLI for unsupported capability')
      }
    })

    const r1 = await runner.channelConversations('boss', { action: 'filters' })
    expect(r1.ok).toBe(false)
    expect(r1.errorCode).toBe('CAPABILITY_UNAVAILABLE')

    const r2 = await runner.channelMarkRead('51job', { execute: false })
    expect(r2.ok).toBe(false)
    expect(r2.errorCode).toBe('CAPABILITY_UNAVAILABLE')
  })

  it('does not inject nonexistent default BOSS_SESSION_CACHE when workspace configures its own sessionCache', async () => {
    const origEnv = process.env.BOSS_SESSION_CACHE
    delete process.env.BOSS_SESSION_CACHE
    let capturedEnv: NodeJS.ProcessEnv | null = null
    const tempHrWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-boss-env-'))
    try {
      const runner = new NodeCliRunner({
        recruitingSkillsPath: '/tmp/mock-skills',
        hrWorkspace: tempHrWorkspace,
        executor: async ({ env }) => {
          capturedEnv = env
          return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
        }
      })
      await runner.channelWhoami('boss')
      // Only injected if defaultPlatformSessionPath('boss') (~/.local/state/boss-operations/session.json) exists on disk
      const defaultPath = path.join(os.homedir(), '.local', 'state', 'boss-operations', 'session.json')
      let defaultExists = false
      try {
        await fs.access(defaultPath)
        defaultExists = true
      } catch {
        defaultExists = false
      }
      if (defaultExists) {
        expect(capturedEnv?.BOSS_SESSION_CACHE).toBe(defaultPath)
      } else {
        expect(capturedEnv?.BOSS_SESSION_CACHE).toBeUndefined()
      }
    } finally {
      await fs.rm(tempHrWorkspace, { recursive: true, force: true }).catch(() => undefined)
      if (origEnv !== undefined) process.env.BOSS_SESSION_CACHE = origEnv
    }
  })

  it('zhilian attachments & download prioritize 64-bit exact attachmentIdText over precision-lost numeric attachmentId', async () => {
    const payloads: Array<Record<string, unknown>> = []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      executor: async ({ args }) => {
        const idx = args.indexOf('--input')
        if (idx >= 0) payloads.push(JSON.parse(await fs.readFile(args[idx + 1], 'utf8')))
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    await runner.channelAttachments('zhilian', {
      jobId: 'CC1',
      candidateRef: 'RN1',
      input: { language: 1, attachmentId: 1796636627555210500, attachmentIdText: '1796636627555210608' }
    })
    await runner.channelDownload('zhilian', {
      input: { attachmentId: 1796636627555210500, attachmentIdText: '1796636627555210608' }
    })

    expect(payloads[0].attachmentId).toBe('1796636627555210608')
    expect(payloads[1].attachmentId).toBe('1796636627555210608')
    expect(String(payloads[1].sourceEvidence || '')).toContain('_dsh-evidence')
  })

  it('channelReconcile passes exact --request-id and optional --message-id / --job-number per platform', async () => {
    const calls: string[][] = []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      executor: async ({ args }) => {
        calls.push(args)
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: { status: 'confirmed' } }), stderr: '' }
      }
    })

    await runner.channelReconcile('liepin', { requestId: 'req_1', messageId: 'm_9' })
    await runner.channelReconcile('zhilian', { requestId: 'req_2', jobNumber: 'CC99' })

    expect(calls[0].slice(1, 6)).toEqual(['reconcile', '--request-id', 'req_1', '--message-id', 'm_9'])
    expect(calls[1].slice(1, 6)).toEqual(['reconcile', '--request-id', 'req_2', '--job-number', 'CC99'])
  })

  it('boss greet & request-attachment auto-hydrate candidate/template and populate numeric uid from geekId', async () => {
    const payloads: Array<Record<string, unknown>> = []
    const runner = new NodeCliRunner({
      recruitingSkillsPath: '/tmp/mock-skills',
      hrWorkspace: '/tmp/mock-ws',
      executor: async ({ args }) => {
        const sub = args[1]
        const idx = args.indexOf('--input')
        if (idx >= 0) payloads.push(JSON.parse(await fs.readFile(args[idx + 1], 'utf8')))
        if (sub === 'recommend') {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              ok: true,
              data: {
                cards: [
                  {
                    geekId: '528055611',
                    securityId: 'sec_boss_1',
                    encryptJobId: 'job_enc_1',
                    expectId: 'exp_1',
                    geekSource: 0,
                    name: '候选人A'
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
      }
    })

    await runner.channelRecommend('boss', { jobId: 'job_enc_1', limit: 1 })
    await runner.channelGreet('boss', {
      execute: false,
      input: { securityId: 'sec_boss_1', jobName: '装配工程师', message: '您好，欢迎沟通' }
    })
    await runner.channelRequestAttachment('boss', {
      execute: false,
      input: { uid: '528055611' }
    })

    const greetPayload = payloads[0]
    expect(greetPayload.source).toBe('recommend')
    expect(greetPayload.template).toBe('您好，欢迎沟通')
    expect(greetPayload.message).toBeUndefined()
    expect((greetPayload.candidate as Record<string, unknown>)?.securityId).toBe('sec_boss_1')

    const reqAttPayload = payloads[1]
    const reqCand = reqAttPayload.candidate as Record<string, unknown>
    expect(reqCand.securityId).toBe('sec_boss_1')
    expect(reqCand.uid).toBe('528055611')
  })
})
