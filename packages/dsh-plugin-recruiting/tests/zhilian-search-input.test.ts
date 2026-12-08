import { describe, expect, it } from 'vitest'
import { normalizeZhilianChannelInput } from '../src/host/services/node-cli-runner.js'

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
})
