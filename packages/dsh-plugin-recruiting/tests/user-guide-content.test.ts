import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  buildDingTalkGuideMarkdown,
  buildGuideViewModel,
  collectGuideVisibleStrings,
  createFallbackGuideReadiness,
  FORBIDDEN_JARGON_RE,
  FORBIDDEN_SECRET_OR_PATH_RE,
  GROUP_B_FORBIDDEN_RE,
  readUserGuideSeen,
  searchGuideContent,
  shouldShowUserGuideUnreadDot,
  USER_GUIDE_SEEN_STORAGE_KEY,
  writeUserGuideSeen
} from '../src/client/lib/user-guide-content.js'
import type { RecruitingGuideReadinessResponse } from '../src/shared/types.js'

function makeReadiness(
  overrides: Partial<RecruitingGuideReadinessResponse> = {}
): RecruitingGuideReadinessResponse {
  const base = createFallbackGuideReadiness(
    overrides.disabledPlatforms ?? [],
    overrides.commissionVisible ?? false
  )
  return {
    ...base,
    degradedSubsystems: [],
    ...overrides
  }
}

describe('user-guide-content engine (Item #387)', () => {
  it('E-387-05: 5 chapters and both DingTalk exports have ZERO engineering jargon and ZERO secrets/paths', () => {
    const groupA = buildGuideViewModel(
      makeReadiness({
        disabledPlatforms: [],
        commissionVisible: true
      })
    )
    expect(groupA.chapters[0]?.prompts[0]?.text).toBe(
      '帮我查一下当前 BOSS、智联、猎聘、51job 哪些账号已登录'
    )
    expect(groupA.chapters[3]?.prompts[1]?.text).toBe(
      '帮我查一下硬件工程师近一周的北森招聘进展与待筛简历'
    )
    const groupB = buildGuideViewModel(
      makeReadiness({
        disabledPlatforms: ['liepin', '51job'],
        commissionVisible: false
      })
    )

    expect(groupA.chapters).toHaveLength(5)
    expect(groupB.chapters).toHaveLength(5)

    // Verify <= 3 main step cards per chapter (excluding chapter 1's 2x2 readiness grid and conditional commission card)
    for (const ch of groupA.chapters) {
      expect(ch.steps.length).toBeLessThanOrEqual(3)
      expect(ch.prompts.length).toBeGreaterThanOrEqual(2)
      expect(ch.prompts.length).toBeLessThanOrEqual(4)
    }
    expect(groupA.readinessCards).toHaveLength(4)

    const allStrings = [
      ...collectGuideVisibleStrings(groupA),
      ...collectGuideVisibleStrings(groupB),
      buildDingTalkGuideMarkdown({
        mode: 'device',
        enabledPlatforms: groupA.enabledPlatforms,
        commissionVisible: true
      }),
      buildDingTalkGuideMarkdown({
        mode: 'device',
        enabledPlatforms: groupB.enabledPlatforms,
        commissionVisible: false
      }),
      buildDingTalkGuideMarkdown({
        mode: 'full',
        enabledPlatforms: groupB.enabledPlatforms,
        commissionVisible: false
      })
    ]

    for (const text of allStrings) {
      expect(text, `Unexpected jargon in: ${text}`).not.toMatch(FORBIDDEN_JARGON_RE)
      expect(text, `Unexpected secret/path in: ${text}`).not.toMatch(FORBIDDEN_SECRET_OR_PATH_RE)
    }
  })

  it('E-387-04: Group B (liepin & 51job disabled, commissionVisible=false) has ZERO leakage across chapters, search, and device export', () => {
    const groupB = buildGuideViewModel(
      makeReadiness({
        disabledPlatforms: ['liepin', '51job'],
        commissionVisible: false
      })
    )

    expect(groupB.enabledPlatforms).toEqual(['boss', 'zhilian'])
    expect(groupB.scopeBadgeText).toBe('已按本机自动适配：BOSS · 智联')

    const beisenChapter = groupB.chapters.find((c) => c.id === 'beisen')
    expect(beisenChapter?.commissionCard).toBeNull()

    const visibleStrings = collectGuideVisibleStrings(groupB)
    for (const text of visibleStrings) {
      expect(text, `Group B leaked disabled platform in: ${text}`).not.toMatch(GROUP_B_FORBIDDEN_RE)
      expect(text, `Group B leaked commission card in: ${text}`).not.toContain('提成中台')
    }

    // Search for disabled platforms or commission on Group B yields 0 results
    expect(searchGuideContent(groupB, '猎聘').totalHits).toBe(0)
    expect(searchGuideContent(groupB, '51job').totalHits).toBe(0)
    expect(searchGuideContent(groupB, '前程无忧').totalHits).toBe(0)
    expect(searchGuideContent(groupB, '提成').totalHits).toBe(0)

    // Device DingTalk export has 0 leakage, while full export includes all 4 platforms
    const deviceMd = buildDingTalkGuideMarkdown({
      mode: 'device',
      enabledPlatforms: groupB.enabledPlatforms,
      commissionVisible: false
    })
    expect(deviceMd).toContain('BOSS、智联（本机精简版）')
    expect(deviceMd).not.toMatch(GROUP_B_FORBIDDEN_RE)
    expect(deviceMd).not.toContain('提成中台')

    const fullMd = buildDingTalkGuideMarkdown({
      mode: 'full',
      enabledPlatforms: groupB.enabledPlatforms,
      commissionVisible: false
    })
    expect(fullMd).toContain('BOSS、智联、猎聘、前程无忧（四平台完整版）')
  })

  it('E-387-04: Group A with commissionVisible=true shows all 4 platforms and conditional commission card in chapter 4', () => {
    const groupA = buildGuideViewModel(
      makeReadiness({
        disabledPlatforms: [],
        commissionVisible: true
      })
    )

    expect(groupA.enabledPlatforms).toEqual(['boss', 'zhilian', 'liepin', '51job'])
    expect(groupA.scopeBadgeText).toBe('已按本机自动适配：4 平台全开放')
    const beisenChapter = groupA.chapters.find((c) => c.id === 'beisen')
    expect(beisenChapter?.commissionCard).not.toBeNull()
    expect(beisenChapter?.commissionCard?.action?.target).toEqual({ kind: 'commission' })
    expect(searchGuideContent(groupA, '提成').totalHits).toBeGreaterThan(0)
  })

  it('E-387-05: cross-chapter keyword search finds Huawei/deadlock/secondary-bot topics and returns clean empty hit for unknown query', () => {
    const vm = buildGuideViewModel(makeReadiness({ disabledPlatforms: [], commissionVisible: true }))

    const huawei = searchGuideContent(vm, '华为')
    expect(huawei.totalHits).toBeGreaterThanOrEqual(2)
    expect(huawei.cards.some((c) => c.chapterId === 'faq' && c.title.includes('华为'))).toBe(true)

    const deadlock = searchGuideContent(vm, '死锁')
    expect(deadlock.totalHits).toBeGreaterThanOrEqual(2)

    const multi = searchGuideContent(vm, '副号 补建')
    expect(multi.totalHits).toBeGreaterThanOrEqual(1)

    const missing = searchGuideContent(vm, '不存在的功能词XYZ')
    expect(missing.totalHits).toBe(0)
    expect(missing.cards).toEqual([])
    expect(missing.prompts).toEqual([])
  })

  it('E-387-02: unread blue dot shows ONLY when readinessLoaded && !seen && loggedInPlatformCount === 0, and persists seen state', () => {
    // Cold start before readiness finishes loading -> never flashes blue dot
    expect(
      shouldShowUserGuideUnreadDot({ seen: false, readinessLoaded: false, loggedInPlatformCount: 0 })
    ).toBe(false)

    // New device, loaded, unread, 0 logged in -> blue dot ON
    expect(
      shouldShowUserGuideUnreadDot({ seen: false, readinessLoaded: true, loggedInPlatformCount: 0 })
    ).toBe(true)

    // Existing device with >= 1 logged in -> blue dot OFF even if never opened
    expect(
      shouldShowUserGuideUnreadDot({ seen: false, readinessLoaded: true, loggedInPlatformCount: 1 })
    ).toBe(false)

    // After opening guide once -> blue dot permanently OFF
    const bag = new Map<string, string>()
    const mockStorage = {
      getItem: (k: string) => bag.get(k) ?? null,
      setItem: (k: string, v: string) => {
        bag.set(k, v)
      },
      removeItem: (k: string) => {
        bag.delete(k)
      }
    }
    expect(readUserGuideSeen(mockStorage)).toBe(false)
    writeUserGuideSeen(true, mockStorage)
    expect(bag.get(USER_GUIDE_SEEN_STORAGE_KEY)).toBe('1')
    expect(readUserGuideSeen(mockStorage)).toBe(true)
    expect(
      shouldShowUserGuideUnreadDot({
        seen: readUserGuideSeen(mockStorage),
        readinessLoaded: true,
        loggedInPlatformCount: 0
      })
    ).toBe(false)
  })

  it('E-387-08: @zp persona in presets/bots-team.json includes self-help Q&A bullets and preserves 59-tool invariant', () => {
    const presetPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../presets/bots-team.json'
    )
    const raw = fs.readFileSync(presetPath, 'utf8')
    const parsed = JSON.parse(raw) as {
      primary: { persona: string }
      commonRules: string
    }
    const persona = parsed.primary.persona
    expect(persona).toContain('📖 使用指南')
    expect(persona).toContain('一账号一专属 Bot')
    expect(persona).toContain('过往标准库')
    expect(persona).toContain('AI 电话')
    expect(persona).toContain('纯净模式')
    expect(persona).toContain('增强防护')
    expect(parsed.commonRules).toContain('共 59 个')
  })
})
