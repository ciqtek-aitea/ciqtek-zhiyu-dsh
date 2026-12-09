import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  NodeCliRunner,
  normalize51jobChannelInput,
  normalizeBossChannelInput,
  normalizeZhilianChannelInput,
  type CommandExecutor
} from '../src/host/services/node-cli-runner.js'

describe('normalizeZhilianChannelInput (prevents UNKNOWN_INPUT_FIELD on zhilian CLI)', () => {
  it('hoists flat education & schoolTypes fields into nested filters for search', () => {
    const normalized = normalizeZhilianChannelInput(
      'search',
      {
        education: '本科及以上',
        schoolTypes: ['985', '211'],
        isUnified: true,
        expectedCityIds: [664]
      },
      { jobNumber: 'CC123', keyword: '硬件工程师', pageNo: 1, pageSize: 20 }
    )

    expect(Object.keys(normalized).sort()).toEqual([
      'filters',
      'jobNumber',
      'keyword',
      'pageNo',
      'pageSize'
    ])
    expect(normalized.filters).toEqual({
      education: '本科及以上',
      schoolTypes: ['985', '211'],
      isUnified: true,
      expectedCityIds: [664]
    })
  })

  it('normalizes schoolType, degree, Chinese aliases, and shorthand education labels for search', () => {
    const normalized = normalizeZhilianChannelInput(
      'search',
      {
        schoolType: [1, 2, '海外'],
        degree: '本科,硕士',
        schoolNatures: ['985', '双一流']
      },
      { jobNumber: 'CC123', keyword: '光学', pageNo: 1, pageSize: 20 }
    )

    expect(normalized.filters).toEqual({
      educations: ['4', '3'],
      schoolTypes: ['985', '211', '海外院校'],
      schoolNatures: ['SCHOOL985', 'DOUBLE_FIRST_CLASS']
    })
  })

  it('normalizes Chinese single-word education and university name vs tier tag cleanly', () => {
    const normalized = normalizeZhilianChannelInput(
      'search',
      {
        学历要求: '硕士以上',
        school: ['985', '清华大学']
      },
      { jobNumber: 'CC123', keyword: '电镜', pageNo: 2, pageSize: 15 }
    )

    expect(normalized).toEqual({
      jobNumber: 'CC123',
      keyword: '电镜',
      pageNo: 2,
      pageSize: 15,
      filters: {
        education: '硕士及以上',
        schoolTypes: ['985'],
        schoolKeywords: ['清华大学']
      }
    })
  })

  it('preserves existing nested filters and strips scope-override keys', () => {
    const normalized = normalizeZhilianChannelInput(
      'search',
      {
        filters: {
          education: '本科+',
          schoolTypes: ['双一流', '统招全日制'],
          jobNumber: 'BAD',
          keyword: '嵌入式'
        }
      },
      { jobNumber: 'CC999', pageNo: 1, pageSize: 20 }
    )

    expect(normalized.jobNumber).toBe('CC999')
    expect(normalized.keyword).toBe('嵌入式')
    expect(normalized.filters).toEqual({
      education: '本科及以上',
      schoolTypes: ['双一流', '统招']
    })
  })

  it('hoists flat filters and normalizes recommend education & numeric schoolType codes', () => {
    const normalized = normalizeZhilianChannelInput(
      'recommend',
      {
        education: '本科及以上',
        schoolType: ['985', '211']
      },
      { jobNumber: 'CC888', pageNo: 0, pageSize: 20 }
    )

    expect(Object.keys(normalized).sort()).toEqual(['filters', 'jobNumber', 'pageNo', 'pageSize'])
    expect(normalized.filters).toEqual({
      educations: ['4', '3', '10', '1'],
      schoolType: [1, 2]
    })
  })

  it('hoists flat filter keys into filters for boss & 51job and strips jobId overrides on boss', () => {
    expect(
      normalizeBossChannelInput({
        degree: '本科及以上',
        schoolLevel: '985',
        activeness: '近一个月活跃',
        filters: { jobId: 'FORBIDDEN', viewResume: true }
      })
    ).toEqual({
      filters: {
        degree: '本科及以上',
        schoolLevel: '985',
        activeness: '近一个月活跃',
        viewResume: true
      }
    })

    expect(
      normalize51jobChannelInput(
        'search',
        { is985: true, is211: true, isFullTime: true },
        { keyword: '硬件工程师', limit: 20 }
      )
    ).toEqual({
      keyword: '硬件工程师',
      limit: 20,
      filters: { is985: true, is211: true, isFullTime: true }
    })
  })

  it('routes platform-strict CLI flags for conversations, history, and inbox across all 4 platforms', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-cli-flags-'))
    const calls: Array<{ args: string[]; inputJson?: Record<string, unknown> }> = []
    const executor: CommandExecutor = async ({ args }) => {
      const idx = args.indexOf('--input')
      let inputJson: Record<string, unknown> | undefined
      if (idx >= 0 && args[idx + 1]) {
        inputJson = JSON.parse(await fs.readFile(args[idx + 1]!, 'utf8')) as Record<string, unknown>
      }
      calls.push({ args: [...args], inputJson })
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, data: {} }), stderr: '' }
    }

    try {
      const runner = new NodeCliRunner({
        recruitingSkillsPath: tmpDir,
        hrWorkspace: tmpDir,
        executor
      })

      // Liepin conversations: MUST NOT emit --page-size / --page / --tab / --resume
      await runner.channelConversations('liepin', {
        jobId: 'lp-1',
        page: 1,
        pageSize: 10,
        tab: '沟通中',
        resume: true
      })
      const lpConv = calls.at(-1)!.args
      expect(lpConv).toContain('conversations')
      expect(lpConv).toContain('--job-id')
      expect(lpConv).not.toContain('--page-size')
      expect(lpConv).not.toContain('--page')
      expect(lpConv).not.toContain('--tab')
      expect(lpConv).not.toContain('--resume')

      // BOSS conversations: maps pageSize -> --limit, MUST NOT emit --page-size / --input
      await runner.channelConversations('boss', { jobId: 'bs-1', page: 2, pageSize: 5 })
      const bsConv = calls.at(-1)!.args
      expect(bsConv).toContain('--limit')
      expect(bsConv).toContain('5')
      expect(bsConv).toContain('--offset')
      expect(bsConv).toContain('5')
      expect(bsConv).not.toContain('--page-size')
      expect(bsConv).not.toContain('--input')

      // BOSS history: uses --uid flag, NEVER --input
      await runner.channelHistory('boss', { uid: 'boss-u-1', input: { src: 0, maxPages: 2 } })
      const bsHist = calls.at(-1)!.args
      expect(bsHist).toContain('history')
      expect(bsHist).toContain('--uid')
      expect(bsHist).toContain('boss-u-1')
      expect(bsHist).toContain('--src')
      expect(bsHist).toContain('--max-pages')
      expect(bsHist).not.toContain('--input')

      // Zhilian history: passes ONLY userId (NEVER stray uid that causes UNKNOWN_INPUT_FIELD)
      await runner.channelHistory('zhilian', { uid: 'zl-u-1' })
      const zlHist = calls.at(-1)!
      expect(zlHist.inputJson).toEqual({ userId: 'zl-u-1' })
      expect(zlHist.inputJson).not.toHaveProperty('uid')

      // BOSS inbox: automatically supplies --out inside BOSS dataRoot (`招聘档案/boss/...`)
      await runner.channelInbox('boss', { jobId: 'bs-1' })
      const bsInbox = calls.at(-1)!.args
      expect(bsInbox).toContain('inbox')
      expect(bsInbox).toContain('--out')
      const outArg = bsInbox[bsInbox.indexOf('--out') + 1] ?? ''
      expect(outArg).toContain(path.join('招聘档案', 'boss'))
      expect(bsInbox).not.toContain('--input')

      // 51job conversations: MUST NOT emit --page-size / --resume
      await runner.channelConversations('51job', { jobId: 'j51-1', pageSize: 10, resume: true })
      const j51Conv = calls.at(-1)!.args
      expect(j51Conv).toContain('--job-id')
      expect(j51Conv).not.toContain('--page-size')
      expect(j51Conv).not.toContain('--resume')
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('treats exitCode=2 status=partial RESULT_INCOMPLETE with data as ok (never false auth_required)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-partial-'))
    const executor: CommandExecutor = async () => ({
      exitCode: 2,
      stdout: JSON.stringify({
        ok: false,
        status: 'partial',
        data: { items: [{ uid: 'b1' }, { uid: 'b2' }], hasMore: true },
        error: { code: 'RESULT_INCOMPLETE', message: '读取结果不完整或达到本次返回上限' }
      }),
      stderr: ''
    })
    try {
      const runner = new NodeCliRunner({
        recruitingSkillsPath: tmpDir,
        hrWorkspace: tmpDir,
        executor
      })
      const res = await runner.channelConversations('boss', { jobId: 'bs-1', pageSize: 2 })
      expect(res.ok).toBe(true)
      expect(res.category).toBe('success')
      expect(res.signal.isAuthLost).toBe(false)
      expect((res.data as { items: unknown[] }).items).toHaveLength(2)
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })
})
