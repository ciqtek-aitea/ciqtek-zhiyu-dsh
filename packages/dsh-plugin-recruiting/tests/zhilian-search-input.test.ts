import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  NodeCliRunner,
  normalize51jobChannelInput,
  normalizeBossChannelInput,
  normalizeZhilianChannelInput,
  sanitizeZhilianSearchKeyword,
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
      expectedCityIds: [664],
      activeTime: '不限',
      sort: 'RELEVANCE'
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
      { jobNumber: 'CC123', keyword: '光学', pageNo: 1, pageSize: 50 }
    )

    expect(normalized.filters).toEqual({
      educations: ['4', '3'],
      schoolTypes: ['985', '211', '海外院校'],
      schoolNatures: ['SCHOOL985', 'DOUBLE_FIRST_CLASS'],
      expectedCityIds: [],
      activeTime: '不限',
      sort: 'RELEVANCE'
    })
  })

  it('normalizes Chinese single-word education and university name vs tier tag cleanly', () => {
    const normalized = normalizeZhilianChannelInput(
      'search',
      {
        学历要求: '硕士以上',
        school: ['985', '清华大学']
      },
      { jobNumber: 'CC123', keyword: '电镜', pageNo: 2, pageSize: 50 }
    )

    expect(normalized).toEqual({
      jobNumber: 'CC123',
      keyword: '电镜',
      pageNo: 2,
      pageSize: 50,
      filters: {
        education: '硕士及以上',
        schoolTypes: ['985'],
        schoolKeywords: ['清华大学'],
        expectedCityIds: [],
        activeTime: '不限',
        sort: 'RELEVANCE'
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
      { jobNumber: 'CC999', pageNo: 1, pageSize: 50 }
    )

    expect(normalized.jobNumber).toBe('CC999')
    expect(normalized.keyword).toBe('嵌入式')
    expect(normalized.filters).toEqual({
      education: '本科及以上',
      schoolTypes: ['双一流', '统招'],
      expectedCityIds: [],
      activeTime: '不限',
      sort: 'RELEVANCE'
    })
  })

  it('enforces single specialty experience keyword + strips meta-noise while preserving clean single words', () => {
    // Clean single specialty words are untouched
    expect(sanitizeZhilianSearchKeyword('低温')).toEqual({
      keyword: '低温',
      original: '低温',
      strippedMetaTokens: [],
      deferredKeywords: [],
      changed: false
    })
    expect(sanitizeZhilianSearchKeyword('C/C++').keyword).toBe('C/C++')
    expect(sanitizeZhilianSearchKeyword('STM32').changed).toBe(false)

    // Strips structured meta-noise (`硕士`, `校招`, `27届硕士`, `方向`)
    const emb = sanitizeZhilianSearchKeyword('嵌入式软件 硕士 校招')
    expect(emb.keyword).toBe('嵌入式软件')
    expect(emb.strippedMetaTokens).toEqual(['硕士', '校招'])
    expect(emb.deferredKeywords).toEqual([])
    expect(emb.changed).toBe(true)

    const hw = sanitizeZhilianSearchKeyword('27届硕士、硬件方向')
    expect(hw.keyword).toBe('硬件')
    expect(hw.strippedMetaTokens).toContain('27届硕士')
    expect(hw.deferredKeywords).toEqual([])

    // Multi-specialty phrase keeps primary word and defers remaining words for separate calls
    const nmr = sanitizeZhilianSearchKeyword('固体核磁 探头 研发')
    expect(nmr.keyword).toBe('固体核磁')
    expect(nmr.strippedMetaTokens).toContain('研发')
    expect(nmr.deferredKeywords).toEqual(['探头'])

    // Applied automatically inside normalizeZhilianChannelInput('search', ...) and respects explicit sort/activeTime
    const withCustomSort = normalizeZhilianChannelInput(
      'search',
      { sort: '综合排序', activeTime: 180, graduationYears: ['2027'] },
      { jobNumber: 'CC777', keyword: '低温 超导 硕士', pageNo: 1, pageSize: 50 }
    )
    expect(withCustomSort.keyword).toBe('低温')
    expect(withCustomSort.filters).toEqual({
      sort: 'COMPLEX',
      activeTime: 180,
      expectedCityIds: [],
      workYears: [{ minGraduationYear: 2027, maxGraduationYear: 2027 }]
    })
  })

  it('unifies recommend schoolTypes/schoolNatures -> numeric schoolType and normalizes graduationYears', () => {
    const normalized = normalizeZhilianChannelInput(
      'recommend',
      {
        educations: ['3'],
        schoolTypes: ['985', '统招'],
        graduationYears: ['2027'],
        expectedCityIds: []
      },
      { jobNumber: 'CC888', pageNo: 0, pageSize: 20 }
    )
    expect(normalized.filters).toEqual({
      educations: ['3'],
      schoolType: [1],
      isUnified: true,
      graduationYears: [{ minGraduationYear: 2027, maxGraduationYear: 2027 }],
      expectedCityIds: []
    })
  })

  it('tracks round-by-round hard exhaustion, hit1000Cap slicing tip, and dual-sort complementary tip on channelSearch(zhilian)', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-zl-tip-'))
    const sentInputs: Array<Record<string, unknown>> = []
    let callCount = 0
    const executor: CommandExecutor = async ({ args }) => {
      const idx = args.indexOf('--input')
      if (idx >= 0 && args[idx + 1]) {
        sentInputs.push(
          JSON.parse(await fs.readFile(args[idx + 1]!, 'utf8')) as Record<string, unknown>
        )
      }
      callCount += 1
      if (callCount === 1) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              response: {
                data: {
                  total: 80,
                  foundTotal: 80,
                  list: [{ userMasterId: 'u1' }, { userMasterId: 'u2' }]
                }
              }
            }
          }),
          stderr: ''
        }
      }
      if (callCount === 2) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            ok: true,
            data: {
              response: {
                data: {
                  total: 80,
                  foundTotal: 80,
                  list: [{ userMasterId: 'u3' }]
                }
              }
            }
          }),
          stderr: ''
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          data: {
            response: {
              data: {
                total: 1000,
                foundTotal: 9581,
                list: [{ userMasterId: 'u4' }]
              }
            }
          }
        }),
        stderr: ''
      }
    }
    try {
      const runner = new NodeCliRunner({
        recruitingSkillsPath: tmpDir,
        hrWorkspace: tmpDir,
        executor
      })
      // Page 1: keyword sanitized + default pageSize=50 + nationwide + unlimited active + RELEVANCE
      const p1 = await runner.channelSearch('zhilian', {
        jobId: 'CC123',
        keyword: '低温 超导 硕士 校招',
        input: { schoolTypes: ['985'] }
      })
      expect(p1.ok).toBe(true)
      expect(sentInputs[0]?.keyword).toBe('低温')
      expect(sentInputs[0]?.pageSize).toBe(50)
      expect(sentInputs[0]?.pageNo).toBe(1)
      expect((sentInputs[0]?.filters as Record<string, unknown>)?.sort).toBe('RELEVANCE')
      expect((sentInputs[0]?.filters as Record<string, unknown>)?.expectedCityIds).toEqual([])
      expect((sentInputs[0]?.filters as Record<string, unknown>)?.activeTime).toBe('不限')
      expect(p1.data?.hardExhausted).toBe(false)
      expect(p1.data?.hasMore).toBe(true)
      expect(p1.data?.complementarySort).toBe('COMPLEX')
      expect(String(p1.data?.searchTip ?? '')).toContain('严禁因中间几页相关性低提前停翻')

      // Page 2 via resume=true reaches hard exhaustion (2 * 50 >= 80) and prompts complementary 综合排序
      const p2 = await runner.channelSearch('zhilian', {
        jobId: 'CC123',
        keyword: '低温',
        resume: true,
        input: { schoolTypes: ['985'] }
      })
      expect(p2.ok).toBe(true)
      expect(sentInputs[1]?.pageNo).toBe(2)
      expect(p2.data?.hardExhausted).toBe(true)
      expect(p2.data?.hasMore).toBe(false)
      expect(String(p2.data?.searchTip ?? '')).toContain('综合排序')

      // Further resume=true after hard exhaustion returns immediately with zero network
      const p3 = await runner.channelSearch('zhilian', {
        jobId: 'CC123',
        keyword: '低温',
        resume: true,
        input: { schoolTypes: ['985'] }
      })
      expect(p3.ok).toBe(true)
      expect(callCount).toBe(2)
      expect(p3.data?.hardExhausted).toBe(true)

      // Complementary COMPLEX channel hitting 1000 cap emits structured slicing tip
      const comp = await runner.channelSearch('zhilian', {
        jobId: 'CC123',
        keyword: '低温',
        input: { schoolTypes: ['985'], sort: '综合排序' }
      })
      expect(comp.ok).toBe(true)
      expect(comp.data?.hit1000Cap).toBe(true)
      expect(comp.data?.complementarySort).toBe('RELEVANCE')
      expect(String(comp.data?.searchTip ?? '')).toContain('1000')
      expect(String(comp.data?.searchTip ?? '')).toContain('学历')
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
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
