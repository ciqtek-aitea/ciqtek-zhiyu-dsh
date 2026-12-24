import { normalizeDisabledPlatforms } from '../../shared/channels.js'
import type {
  PlatformId,
  RecruitingGuideReadinessResponse
} from '../../shared/types.js'

export type GuideChapterId = 'start' | 'sourcing' | 'multi' | 'beisen' | 'faq'
export type GuideExportMode = 'device' | 'full'

export type GuideNavigationTarget =
  | { readonly kind: 'platform'; readonly platform: PlatformId }
  | { readonly kind: 'calibration' }
  | { readonly kind: 'zhiyu' }
  | { readonly kind: 'beisen'; readonly subView?: 'web' | 'phone' }
  | { readonly kind: 'commission' }
  | { readonly kind: 'bot'; readonly handle: 'zp' | 'beisen' | 'xs'; readonly prefillText?: string }
  | { readonly kind: 'mobile-pairing' }
  | { readonly kind: 'incident' }

export interface GuideTextSegment {
  readonly text: string
  readonly strong?: boolean
}

export interface GuidePromptItem {
  readonly id: string
  readonly text: string
  readonly botHandle?: 'zp' | 'beisen' | 'xs'
  readonly tags?: readonly string[]
}

export interface GuideStepCard {
  readonly id: string
  readonly num: string
  readonly title: string
  readonly segments: readonly GuideTextSegment[]
  readonly action?: {
    readonly label: string
    readonly target: GuideNavigationTarget
  }
  readonly variant?: 'default' | 'commission'
  readonly tags?: readonly string[]
}

export interface GuideReadinessCard {
  readonly id: 'ready-platforms' | 'ready-zhiyu' | 'ready-beisen' | 'ready-mobile'
  readonly icon: string
  readonly title: string
  readonly done: boolean
  readonly degraded: boolean
  readonly statusText: string
  readonly desc: string
  readonly ctaLabel: string
  readonly target: GuideNavigationTarget
}

export interface GuideChapterViewModel {
  readonly id: GuideChapterId
  readonly shortLabel: string
  readonly title: string
  readonly subtitle: string
  readonly steps: readonly GuideStepCard[]
  readonly commissionCard: GuideStepCard | null
  readonly prompts: readonly GuidePromptItem[]
}

export interface GuideViewModel {
  readonly enabledPlatforms: readonly PlatformId[]
  readonly disabledPlatforms: readonly PlatformId[]
  readonly enabledPlatformLabels: readonly string[]
  readonly isAllPlatformsEnabled: boolean
  readonly commissionVisible: boolean
  readonly scopeBadgeText: string
  readonly readinessCards: readonly GuideReadinessCard[]
  readonly doneCount: number
  readonly totalReadinessCount: number
  readonly pendingCount: number
  readonly chapters: readonly GuideChapterViewModel[]
}

export interface GuideSearchCardHit {
  readonly id: string
  readonly chapterId: GuideChapterId
  readonly chapterShortLabel: string
  readonly title: string
  readonly segments: readonly GuideTextSegment[]
  readonly action?: {
    readonly label: string
    readonly target: GuideNavigationTarget
  }
}

export interface GuideSearchResult {
  readonly query: string
  readonly totalHits: number
  readonly cards: readonly GuideSearchCardHit[]
  readonly prompts: readonly GuidePromptItem[]
}

export const GUIDE_PLATFORM_ORDER: readonly PlatformId[] = Object.freeze([
  'boss',
  'zhilian',
  'liepin',
  '51job'
])

export const GUIDE_PLATFORM_SHORT_LABELS: Readonly<Record<PlatformId, string>> = Object.freeze({
  boss: 'BOSS',
  zhilian: '智联',
  liepin: '猎聘',
  '51job': '51job'
})

export const USER_GUIDE_SEEN_STORAGE_KEY = 'dsh.recruiting.userGuideSeen.v1'

/** Automated guard: HR-facing guide copy & DingTalk export must have ZERO engineering jargon. */
export const FORBIDDEN_JARGON_RE =
  /\b(JSON|SQLite|SHA-256|cordis|CLI|RECRUITING_STATE_ROOT|UUID|requestId|jobId|applyId|localStorage|EventSource|SSE|API\s*Key|OpenAPI|HTTP|webview|Electron|DOM|MutationObserver)\b/i

/** Automated guard: guide copy & exports must NEVER expose local paths, tokens, or IPs. */
export const FORBIDDEN_SECRET_OR_PATH_RE =
  /(\/Users\/|\/home\/|[A-Z]:\\|~\/\.dsh|\.env\b|Bearer\s+[A-Za-z0-9._-]+|sk-[A-Za-z0-9]+|dshbots:\/\/pair|\b\d{1,3}(?:\.\d{1,3}){3}\b)/i

/** Automated guard: Group B devices (liepin & 51job disabled) must have ZERO leakage. */
export const GROUP_B_FORBIDDEN_RE = /(猎聘|前程无忧|51job|liepin|job51)/i

export function flattenGuideSegments(segments: readonly GuideTextSegment[]): string {
  return segments.map((seg) => seg.text).join('')
}

function resolveBrowserStorage(): Storage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage
    }
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage
    }
  } catch {
    // Ignore storage access restrictions
  }
  return null
}

export function readUserGuideSeen(storage?: Pick<Storage, 'getItem'> | null): boolean {
  const store = storage === undefined ? resolveBrowserStorage() : storage
  if (!store) return false
  try {
    return store.getItem(USER_GUIDE_SEEN_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function writeUserGuideSeen(
  seen: boolean,
  storage?: Pick<Storage, 'setItem' | 'removeItem'> | null
): void {
  const store = storage === undefined ? resolveBrowserStorage() : storage
  if (!store) return
  try {
    if (seen) {
      store.setItem(USER_GUIDE_SEEN_STORAGE_KEY, '1')
    } else {
      store.removeItem(USER_GUIDE_SEEN_STORAGE_KEY)
    }
  } catch {
    // Ignore quota/private-mode errors
  }
}

export function shouldShowUserGuideUnreadDot(input: {
  readonly seen: boolean
  readonly readinessLoaded: boolean
  readonly loggedInPlatformCount: number
}): boolean {
  return input.readinessLoaded && !input.seen && input.loggedInPlatformCount === 0
}

export function resolveOrderedEnabledPlatforms(
  disabledPlatforms?: readonly PlatformId[] | null
): PlatformId[] {
  const disabledSet = new Set<PlatformId>(normalizeDisabledPlatforms(disabledPlatforms))
  return GUIDE_PLATFORM_ORDER.filter((p) => !disabledSet.has(p))
}

export function createFallbackGuideReadiness(
  disabledPlatforms?: readonly PlatformId[] | null,
  commissionVisible = false,
  enableBeisen = true
): RecruitingGuideReadinessResponse {
  const normalizedDisabled = normalizeDisabledPlatforms(disabledPlatforms)
  const enabledPlatforms = resolveOrderedEnabledPlatforms(normalizedDisabled)
  return {
    enabledPlatforms,
    disabledPlatforms: normalizedDisabled,
    platforms: {
      ready: false,
      loggedInPlatformCount: 0,
      enabledPlatformCount: enabledPlatforms.length,
      totalOnlineAccounts: 0,
      totalConfiguredAccounts: enabledPlatforms.length,
      items: enabledPlatforms.map((platform) => ({
        platform,
        label: GUIDE_PLATFORM_SHORT_LABELS[platform],
        totalSlots: 1,
        onlineSlots: 0,
        loggedIn: false,
        needsAttention: false
      }))
    },
    zhiyu: {
      ready: false,
      expired: false
    },
    beisen: {
      ready: false,
      personalWebReady: false,
      personalWebState: 'logged_out',
      openApiReady: false
    },
    mobile: {
      ready: false,
      pairedDeviceCount: 0,
      relayConfigured: false
    },
    commissionVisible,
    enableBeisen,
    degradedSubsystems: enableBeisen
      ? ['channels', 'zhiyu', 'beisen', 'mobile']
      : ['channels', 'zhiyu', 'mobile'],
    checkedAt: new Date().toISOString()
  }
}

function buildReadinessCards(
  readiness: RecruitingGuideReadinessResponse,
  enabledPlatforms: readonly PlatformId[],
  enabledLabels: readonly string[]
): GuideReadinessCard[] {
  const degradedSet = new Set(readiness.degradedSubsystems ?? [])
  const primaryPlatform: PlatformId = enabledPlatforms[0] ?? 'boss'
  const primaryLabel = GUIDE_PLATFORM_SHORT_LABELS[primaryPlatform]
  const platNames = enabledLabels.join('、')

  const loggedInItems = readiness.platforms.items.filter((item) => item.loggedIn)
  const loggedInLabels = loggedInItems.map((item) => item.label).join('、')
  const platformsDone = readiness.platforms.loggedInPlatformCount > 0
  const platformsDegraded = degradedSet.has('channels')
  const totalEnabled = Math.max(readiness.platforms.enabledPlatformCount, enabledPlatforms.length)

  const zhiyuDone = readiness.zhiyu.ready
  const zhiyuDegraded = degradedSet.has('zhiyu')

  const beisenEnabled = readiness.enableBeisen !== false
  const beisenDone = readiness.beisen.ready
  const beisenDegraded = degradedSet.has('beisen')

  const mobileDone = readiness.mobile.ready
  const mobileDegraded = degradedSet.has('mobile')

  const cards: GuideReadinessCard[] = [
    {
      id: 'ready-platforms',
      icon: '🌐',
      title: '招聘平台扫码登录',
      done: platformsDone,
      degraded: platformsDegraded,
      statusText: platformsDegraded
        ? '待配置 · 点击查看平台状态'
        : platformsDone
          ? `已就绪 · 已登录 ${readiness.platforms.loggedInPlatformCount}/${totalEnabled} 个平台`
          : `待完成 · 0/${totalEnabled} 个平台已登录`,
      desc: platformsDegraded
        ? `暂时未能读取平台登录状态，可直接点击左下角「${primaryLabel}」查看或重新扫码登录。`
        : platformsDone
          ? `当前在线平台：${loggedInLabels || platNames}（共 ${readiness.platforms.totalOnlineAccounts} 个在线账号）。左侧绿点代表登录有效，可随时让 @zp 开始寻聘。`
          : `点击左下角「${primaryLabel}」等已开放平台图标（${platNames}），扫码登录你的招聘账号即可开跑。`,
      ctaLabel: platformsDone ? `查看 ${primaryLabel} 页签 →` : `去登录 ${primaryLabel} →`,
      target: { kind: 'platform', platform: primaryPlatform }
    },
    {
      id: 'ready-zhiyu',
      icon: '🎯',
      title: '知遇平台一键授权',
      done: zhiyuDone,
      degraded: zhiyuDegraded,
      statusText: zhiyuDegraded
        ? '待配置 · 点击查看知遇授权'
        : zhiyuDone
          ? '已就绪 · 已连接知遇筛选'
          : readiness.zhiyu.expired
            ? '待完成 · 授权已过期，需重新扫码'
            : '待完成 · 尚未完成授权',
      desc: zhiyuDegraded
        ? '暂时未能读取知遇授权状态，点击右侧按钮进入知遇页签检查或扫码授权。'
        : zhiyuDone
          ? '已开通简历一键推送与面试官筛选结论自动回流，校准台可直接查看约面与不合适反馈。'
          : '点左下角「知遇」完成一次扫码授权，之后即可一键推送候选人并自动收回面试官意见。',
      ctaLabel: zhiyuDone ? '打开知遇 →' : '去授权知遇 →',
      target: { kind: 'zhiyu' }
    }
  ]

  if (beisenEnabled) {
    cards.push({
      id: 'ready-beisen',
      icon: '📞',
      title: '北森工作台登录',
      done: beisenDone,
      degraded: beisenDegraded,
      statusText: beisenDegraded
        ? '待配置 · 点击查看北森工作台'
        : beisenDone
          ? readiness.beisen.openApiReady
            ? '已就绪 · 双通道与 AI 电话已连通'
            : '已就绪 · 支持流程与 AI 电话'
          : readiness.beisen.openApiReady
            ? '待完成 · 请扫码登录个人工作台'
            : '待完成 · 未登录北森',
      desc: beisenDegraded
        ? '暂时未能读取北森状态，可点右侧按钮打开北森工作台完成登录与核对。'
        : beisenDone
          ? '已就绪。可在「北森」顶栏切换 AI 电话外呼，或在对话中请 @beisen 协助查流程与起草 Offer。'
          : '点左下角「北森」扫码登录个人工作台，解锁候选人进度查询、Offer 预览与 AI 电话外呼。',
      ctaLabel: beisenDone ? '打开北森 →' : '去登录北森 →',
      target: { kind: 'beisen', subView: 'web' }
    })
  }

  cards.push({
    id: 'ready-mobile',
    icon: '📱',
    title: '手机端扫码配对',
    done: mobileDone,
    degraded: mobileDegraded,
    statusText: mobileDegraded
      ? '待配置 · 点击查看手机配对'
      : mobileDone
        ? `已就绪 · 已连接 ${readiness.mobile.pairedDeviceCount} 台手机`
        : '待完成 · 暂未配对手机',
    desc: mobileDegraded
      ? '暂时未能读取手机配对状态，点击右侧按钮前往「设置 → 手机」查看配对二维码。'
      : mobileDone
        ? '外出通勤也能在手机上浏览校准台、查知遇进度与收异常提醒，电脑离线时照常查看历史缓存。'
        : beisenEnabled
          ? '用手机打开 DSH Bots 扫一扫电脑配对码，外出也能随时看简历、推知遇、听 AI 电话结果。'
          : '用手机打开 DSH Bots 扫一扫电脑配对码，外出也能随时看简历、推知遇与查看筛选进度。',
    ctaLabel: mobileDone ? '查看已连手机 →' : '打开手机配对 →',
    target: { kind: 'mobile-pairing' }
  })

  return cards
}

export function buildGuideViewModel(readiness: RecruitingGuideReadinessResponse): GuideViewModel {
  const normalizedDisabled = normalizeDisabledPlatforms(readiness.disabledPlatforms)
  const enabledPlatforms = resolveOrderedEnabledPlatforms(normalizedDisabled)
  const enabledLabels = enabledPlatforms.map((p) => GUIDE_PLATFORM_SHORT_LABELS[p])
  const isAllPlatformsEnabled = enabledPlatforms.length === GUIDE_PLATFORM_ORDER.length
  const platJoined = enabledLabels.join('、')
  const platSlash = enabledLabels.join(' / ')
  const primaryLabel = enabledLabels[0] ?? 'BOSS'
  const secondaryLabel = enabledLabels[1] ?? primaryLabel
  const commissionVisible = Boolean(readiness.commissionVisible)
  const beisenEnabled = readiness.enableBeisen !== false

  const readinessCards = buildReadinessCards(readiness, enabledPlatforms, enabledLabels)
  const doneCount = readinessCards.filter((card) => card.done).length
  const totalReadinessCount = readinessCards.length
  const pendingCount = totalReadinessCount - doneCount

  const scopeBadgeText = isAllPlatformsEnabled
    ? '已按本机自动适配：4 平台全开放'
    : `已按本机自动适配：${enabledLabels.join(' · ')}`

  const startPrompts: GuidePromptItem[] = isAllPlatformsEnabled
    ? [
        {
          id: 'p1-1',
          text: `帮我查一下当前 ${platJoined} 哪些账号已登录`,
          tags: ['登录', '开箱', '账号', '状态']
        },
        {
          id: 'p1-2',
          text: '帮我同步一下所有在线平台的在招岗位，准备开始校准',
          tags: ['在招岗', '校准', '同步']
        },
        {
          id: 'p1-3',
          text: '我刚领到新电脑，下一步应该先做哪一步？',
          tags: ['新手', '上手', '开箱']
        }
      ]
    : [
        {
          id: 'p1-1b',
          text: `帮我查一下当前 ${platJoined} 哪些账号已登录`,
          tags: ['登录', '开箱', '账号', '状态']
        },
        {
          id: 'p1-2b',
          text: `帮我同步一下 ${platJoined} 的在招岗位，准备开始校准`,
          tags: ['在招岗', '校准', '同步']
        },
        {
          id: 'p1-3b',
          text: '我刚领到新电脑，下一步应该先做哪一步？',
          tags: ['新手', '上手', '开箱']
        }
      ]

  const chapters: GuideChapterViewModel[] = [
    {
      id: 'start',
      shortLabel: '① 3 分钟上手',
      title: '3 分钟自助上手',
      subtitle: `已自动按本机开放范围（${platJoined}）生成开箱清单，纯读取本机状态、不打扰招聘网站。`,
      steps: [],
      commissionCard: null,
      prompts: startPrompts
    },
    {
      id: 'sourcing',
      shortLabel: '② 寻聘与校准闭环',
      title: '寻聘与校准闭环（从招岗到定时自动跑）',
      subtitle: '先让 AI 对齐你的用人标准，再开启定时自动巡检与自动推知遇，越用越准。',
      steps: [
        {
          id: 's2-1',
          num: '1',
          title: '同步在招岗，新岗位一键借用「过往标准库」',
          segments: [
            { text: '点左下角 ' },
            { text: '「校准台」→「岗位校准与标准库」→「同步在招岗」', strong: true },
            { text: `，系统会自动拉回你当前在线（${platJoined}）的全部在招职位。新岗位还没写条件？直接点右侧推荐的 ` },
            { text: '「一键绑定副本」', strong: true },
            { text: '，复用以前约面率高的过往标准——系统会独立复制一份、默认关闭自动推知遇，绝不会改坏老标准。' }
          ],
          action: { label: '打开校准台 →', target: { kind: 'calibration' } },
          tags: ['在招岗', '标准库', '副本', '复用', '校准台']
        },
        {
          id: 's2-2',
          num: '2',
          title: '小批量试抓，点「认同 / 不合适」3 分钟校出准画像',
          segments: [
            { text: '让 ' },
            { text: '@zp', strong: true },
            { text: ' 先试抓 5~10 位候选人，在校准台大屏纸面上快速翻阅简历。觉得不匹配时点 ' },
            { text: '「不合适」', strong: true },
            { text: ' 选一句原因，系统会自动给出用人条件的修改对比，等你点确认才生效。满意后点 ' },
            { text: '「定稿并移交 @zp」', strong: true },
            { text: '，可按需开启自动推知遇。' }
          ],
          tags: ['试抓', '画像', '定稿', '自动推知遇', '校准']
        },
        {
          id: 's2-3',
          num: '3',
          title: '回收知遇面试官反馈，再开启定时自动寻聘',
          segments: [
            { text: '面试官在知遇标了 ' },
            { text: '「约面 / 不合适 / 待定」', strong: true },
            { text: ' 后会自动回到校准台；点顶部 ' },
            { text: '「将业务不合适反馈带入优化画像」', strong: true },
            { text: '，一键把业务拒因沉淀进筛人标准。标准稳了以后，一句话就能让 ' },
            { text: '@zp', strong: true },
            { text: ' 按天/按小时自动巡检。' }
          ],
          tags: ['知遇', '回流', '约面', '拒因', '定时轮', '自动巡检']
        }
      ],
      commissionCard: null,
      prompts: [
        {
          id: 'p2-1',
          text: `帮我用 ${primaryLabel} 试抓 8 位硬件工程师候选人，先放校准台给我看`,
          tags: ['试抓', '校准台', primaryLabel]
        },
        {
          id: 'p2-2',
          text: '这个岗位已经定稿，帮我开启每天上午 10 点和下午 4 点自动巡检',
          tags: ['定稿', '定时', '自动巡检']
        },
        {
          id: 'p2-3',
          text: '帮我汇总一下本周推到知遇的约面率，看看业务主要因为什么不合适',
          tags: ['知遇', '约面率', '拒因', '反馈']
        }
      ]
    },
    {
      id: 'multi',
      shortLabel: '③ 一账号一专属 Bot',
      title: '一账号一专属 Bot（多账号并行不串号）',
      subtitle: '同平台有主号和多个副号？每个账号配一位专属助手，独立并行干活、绝不串岗位。',
      steps: [
        {
          id: 's3-1',
          num: '1',
          title: '新加副账号：1 步同时建好专属 Bot，扫码自动同步实名',
          segments: [
            { text: `在 ${platSlash} 页签顶栏点 ` },
            { text: '「+ 添加账号」', strong: true },
            { text: '，保持默认勾选 ' },
            { text: '「同时一键创建专属 Bot」', strong: true },
            { text: '，1 秒内左侧 Bots 栏就会多出对应小助手。扫码登录后会自动把名字同步成你的真实姓名（如 ' },
            { text: `${primaryLabel}·李敏`, strong: true },
            { text: '）；如果你手动改过名字，系统会锁定你的手改名不再覆盖。' }
          ],
          action: { label: `前往 ${primaryLabel} 管理账号 →`, target: { kind: 'platform', platform: enabledPlatforms[0] ?? 'boss' } },
          tags: ['副号', '副账号', '专属 Bot', '实名', '添加账号']
        },
        {
          id: 's3-2',
          num: '2',
          title: '存量老副号：点 1 下「一键补建」，点 @名字 直达对话',
          segments: [
            { text: '之前已经登录过的副账号，直接在顶栏胶囊里点 ' },
            { text: '「+ 一键创建 Bot」', strong: true },
            { text: '，或点右上角 ' },
            { text: '「一键补建全部副号 Bot」', strong: true },
            { text: ' 一次补齐。之后点胶囊上的 ' },
            { text: '🔒 @boss-limin', strong: true },
            { text: ' 就能直达该账号专属对话，系统严格锁死只操作这一个号，绝不会串号。' }
          ],
          tags: ['补建', '副号', '直达', '串号']
        },
        {
          id: 's3-3',
          num: '3',
          title: '多号真正并行、风控零连坐、删号默认留历史',
          segments: [
            { text: '给 ' },
            { text: '@zp', strong: true },
            { text: ' 交代不同账号分别跑什么岗位，多个专属 Bot 会同时独立推进。就算某个号临时遇到滑块验证码暂停，同平台其他副号照常运行不受连坐。移除副账号时，对应专属 Bot 默认 ' },
            { text: '「归档停放」', strong: true },
            { text: '（从左侧栏隐藏并停止派单），聊天记录和校准台历史简历全部完整保留。' }
          ],
          tags: ['并行', '风控', '零连坐', '软停放', '删号', '历史']
        }
      ],
      commissionCard: null,
      prompts: [
        {
          id: 'p3-1',
          text: `帮我把 ${primaryLabel} 上还没建助手的副账号一次性补建好专属 Bot`,
          tags: ['副号', '补建', 'Bot']
        },
        {
          id: 'p3-2',
          text: `硬件岗用陈帆的 ${primaryLabel} 号跑，工艺岗用李敏的 ${secondaryLabel} 号跑，两个号同时推进`,
          tags: ['并行', '多账号', primaryLabel, secondaryLabel]
        },
        {
          id: 'p3-3',
          text: '帮我查一下当前所有招聘账号和各自专属助手的在线状态',
          tags: ['在线状态', '账号', '助手']
        }
      ]
    },
    {
      id: 'beisen',
      shortLabel: '④ 北森与 AI 电话',
      title: '北森双引擎与 AI 电话外呼',
      subtitle: '从自动初筛外呼到面试推进与 Offer 预览，全程确认把关、结果自动回读。',
      steps: [
        {
          id: 's4-1',
          num: '1',
          title: '北森顶栏一键切「AI 电话」，两段确认才外呼',
          segments: [
            { text: '点左下角 ' },
            { text: '「北森」', strong: true },
            { text: ' 页签，在顶栏切到 ' },
            { text: '「AI 电话」', strong: true },
            { text: ' 即可发起意向沟通或约面外呼。发起前会先弹出确认卡片让你核对候选人、手机号与可选时段，' },
            { text: '你亲自点确认后系统才会拨打', strong: true },
            { text: '，绝不私自给候选人打电话。' }
          ],
          action: { label: '打开 AI 电话 →', target: { kind: 'beisen', subView: 'phone' } },
          tags: ['北森', 'AI 电话', '外呼', '约面', '确认']
        },
        {
          id: 's4-2',
          num: '2',
          title: '挂机约 5 分钟自动回读纪要，顺手推流程与 Offer',
          segments: [
            { text: '外呼结束后约 5 分钟，通话纪要、候选人意向和确认时段会自动回填进列表与候选人详情；你可以直接找 ' },
            { text: '@beisen', strong: true },
            { text: ' 推进招聘阶段、核对审批进度或起草预览 Offer 函件。' }
          ],
          tags: ['回读', '通话纪要', 'Offer', '北森', '流程']
        },
        {
          id: 's4-3',
          num: '3',
          title: '电脑离开工位？手机端同样可切「AI 电话」与「知遇」',
          segments: [
            { text: '手机端 DSH Bots 顶栏支持一键切换 ' },
            { text: '「校准台 | 知遇 | AI 电话」', strong: true },
            { text: '，外出路上也能随时看最新外呼结果与面试官筛选进展。' }
          ],
          tags: ['手机端', 'AI 电话', '知遇', '外出']
        }
      ],
      commissionCard: commissionVisible
        ? {
            id: 's4-commission',
            num: '提',
            title: '提成中台与 @xs 首次上手（仅本机已开放）',
            segments: [
              { text: '点击左下角 ' },
              { text: '「提成中台」', strong: true },
              { text: ' 或在左侧找 ' },
              { text: '@xs（销售提成专员）', strong: true },
              {
                text: '，薪酬与招聘数据完全物理隔离。① 首次必做：进 @xs →「连接」页依次登录「提成中台」与「Horizon」，并一键拉取/更新最新提成规则包；② 传表方法：发 .xlsx / .csv 提成表须点聊天输入框的 '
              },
              { text: '「文件引用按钮」或直接拖进输入框', strong: true },
              {
                text: '（不要点图片按钮，顶部「资料」页签是设置页不能传文件；旧版 .xls 请先另存为 .xlsx）；③ 审批放行：首次核算如弹出确认框点「允许」即可（高频使用可在「资料 → 审批」开启自动批准）。'
              }
            ],
            action: { label: '进入提成中台 →', target: { kind: 'commission' } },
            variant: 'commission',
            tags: ['提成', '提成中台', '薪酬', '隔离', '@xs', '传表', 'Horizon', '连接', '审批', '自动批准']
          }
        : null,
      prompts: [
        {
          id: 'p4-1',
          text: '帮我看看今天通过北森 AI 电话外呼回读的候选人里，有哪些约好了面试时间',
          botHandle: 'beisen',
          tags: ['北森', 'AI 电话', '回读', '面试']
        },
        {
          id: 'p4-2',
          text: '帮我查一下硬件工程师近一周的北森招聘进展与待筛简历',
          botHandle: 'beisen',
          tags: ['北森', '进展', '简历']
        },
        {
          id: 'p4-3',
          text: '帮我准备一份候选人 Offer 草稿先给我预览核对，暂不发送',
          botHandle: 'beisen',
          tags: ['Offer', '草稿', '预览', '北森']
        }
      ]
    },
    {
      id: 'faq',
      shortLabel: '⑤ 常见排障 & 手机端',
      title: '常见排障 & 手机端安装更新',
      subtitle: '遇到验证弹窗、任务卡住或手机安装拦截，按下面 3 条 10 秒就能自助搞定。',
      steps: [
        {
          id: 's5-1',
          num: '1',
          title: '遇到验证码、登录过期或任务疑似卡住怎么办？',
          segments: [
            { text: '偶发网络中断留下的卡死状态，系统会自动静默恢复；如果页面顶部出现 ' },
            { text: '黄色提示条', strong: true },
            { text: '，按指引完成滑块验证或重新扫码再点解除即可。若感觉某个任务一直不动，直接对 ' },
            { text: '@zp', strong: true },
            { text: ' 说一句 ' },
            { text: '「帮我安全清一下死锁」', strong: true },
            { text: ' 即可安全重置。' }
          ],
          tags: ['验证码', '滑块', '风控', '登录过期', '死锁', '清锁', '卡住']
        },
        {
          id: 's5-2',
          num: '2',
          title: '手机端 DSH Bots 配对与自动升级',
          segments: [
            { text: '电脑端打开手机配对二维码，用手机端 ' },
            { text: 'DSH Bots', strong: true },
            { text: ' 扫码即可绑定当前工位电脑。平时看到新版本通知时，在手机 App 里点 ' },
            { text: '「我的 → 设置 → 检查更新」', strong: true },
            { text: ' 就能自动下载安装最新版本。' }
          ],
          action: { label: '打开手机配对 →', target: { kind: 'mobile-pairing' } },
          tags: ['手机', '配对', '扫码', '更新', '升级', '检查更新']
        },
        {
          id: 's5-3',
          num: '3',
          title: '华为 / 鸿蒙手机提示「拦截安装」怎么办？',
          segments: [
            { text: '华为手机默认开启的纯净模式会误拦企业内部安装包：打开手机 ' },
            { text: '「设置 → 系统和更新 → 纯净模式 → 关闭增强防护」', strong: true },
            { text: '，即可顺利安装 DSH Bots；装好后可根据个人习惯重新开启。' }
          ],
          tags: ['华为', '鸿蒙', '纯净模式', '增强防护', '拦截', '安装']
        }
      ],
      commissionCard: null,
      prompts: [
        {
          id: 'p5-1',
          text: '帮我安全清一下死锁，再检查一遍当前各平台登录状态',
          tags: ['死锁', '清锁', '登录状态']
        },
        {
          id: 'p5-2',
          text: '华为手机安装 DSH Bots 提示风险被拦截怎么处理？',
          tags: ['华为', '鸿蒙', '安装', '纯净模式']
        }
      ]
    }
  ]

  const visibleChapters = beisenEnabled
    ? chapters
    : chapters
        .filter((ch) => ch.id !== 'beisen')
        .map((ch) => (ch.id === 'faq' ? { ...ch, shortLabel: '④ 常见排障 & 手机端' } : ch))

  return {
    enabledPlatforms,
    disabledPlatforms: normalizedDisabled,
    enabledPlatformLabels: enabledLabels,
    isAllPlatformsEnabled,
    commissionVisible,
    scopeBadgeText,
    readinessCards,
    doneCount,
    totalReadinessCount,
    pendingCount,
    chapters: visibleChapters
  }
}

export function searchGuideContent(
  viewModel: GuideViewModel,
  rawQuery: string
): GuideSearchResult {
  const trimmed = rawQuery.trim()
  if (!trimmed) {
    return {
      query: '',
      totalHits: 0,
      cards: [],
      prompts: []
    }
  }
  const tokens = trimmed
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0)

  const matchesAllTokens = (haystack: string): boolean => {
    const lower = haystack.toLowerCase()
    return tokens.every((token) => lower.includes(token))
  }

  const cards: GuideSearchCardHit[] = []
  const prompts: GuidePromptItem[] = []

  for (const r of viewModel.readinessCards) {
    if (matchesAllTokens(`${r.title} ${r.statusText} ${r.desc} ${r.ctaLabel}`)) {
      cards.push({
        id: r.id,
        chapterId: 'start',
        chapterShortLabel: '① 3 分钟上手',
        title: r.title,
        segments: [{ text: r.desc }],
        action: { label: r.ctaLabel, target: r.target }
      })
    }
  }

  for (const chapter of viewModel.chapters) {
    for (const step of chapter.steps) {
      const text = `${step.title} ${flattenGuideSegments(step.segments)} ${(step.tags ?? []).join(' ')}`
      if (matchesAllTokens(text)) {
        cards.push({
          id: step.id,
          chapterId: chapter.id,
          chapterShortLabel: chapter.shortLabel,
          title: step.title,
          segments: step.segments,
          action: step.action
        })
      }
    }
    if (chapter.commissionCard) {
      const cc = chapter.commissionCard
      const text = `${cc.title} ${flattenGuideSegments(cc.segments)} ${(cc.tags ?? []).join(' ')}`
      if (matchesAllTokens(text)) {
        cards.push({
          id: cc.id,
          chapterId: chapter.id,
          chapterShortLabel: chapter.shortLabel,
          title: cc.title,
          segments: cc.segments,
          action: cc.action
        })
      }
    }
    for (const prompt of chapter.prompts) {
      const text = `${prompt.text} ${(prompt.tags ?? []).join(' ')}`
      if (matchesAllTokens(text)) {
        prompts.push(prompt)
      }
    }
  }

  return {
    query: trimmed,
    totalHits: cards.length + prompts.length,
    cards,
    prompts
  }
}

export function buildDingTalkGuideMarkdown(options: {
  readonly mode: GuideExportMode
  readonly enabledPlatforms: readonly PlatformId[]
  readonly commissionVisible?: boolean
  readonly enableBeisen?: boolean
}): string {
  const isFull = options.mode === 'full'
  const enableBeisen = options.enableBeisen !== false
  const orderedEnabled = GUIDE_PLATFORM_ORDER.filter((p) => options.enabledPlatforms.includes(p))
  const effectivePlatforms = orderedEnabled.length > 0 ? orderedEnabled : (['boss', 'zhilian'] as const)
  const localLabels = effectivePlatforms.map((p) => GUIDE_PLATFORM_SHORT_LABELS[p]).join('、')
  const scopeLine = isFull
    ? 'BOSS、智联、猎聘、前程无忧（四平台完整版）'
    : `${localLabels}（本机精简版）`

  const lines: string[] = [
    '# 知遇 AI 招聘桌面端 · HR 上手指南',
    `> 适用范围：${scopeLine}`,
    '',
    '## 一、3 分钟开箱准备',
    `1. 点左下角已开放招聘平台图标（${isFull ? 'BOSS、智联、猎聘、前程无忧' : localLabels}）完成扫码登录；`,
    enableBeisen
      ? '2. 点左下角「知遇」与「北森」分别完成一次扫码授权；'
      : '2. 点左下角「知遇」完成一次扫码授权；',
    enableBeisen
      ? '3. 打开电脑左上角「⚙️ 设置 → 手机」，用手机端 DSH Bots 扫码配对，外出也能随时看校准台、知遇与 AI 电话。'
      : '3. 打开电脑左上角「⚙️ 设置 → 手机」，用手机端 DSH Bots 扫码配对，外出也能随时看校准台与知遇进展。',
    '',
    '## 二、日常寻聘与校准闭环',
    '- 同步在招岗：点「校准台 → 岗位校准与标准库 → 同步在招岗」，新岗可一键复用「过往标准库」副本；',
    '- 校画像开自动跑：试抓 5~10 人点「认同 / 不合适」修订标准，定稿移交 @zp 开启定时轮；',
    '- 知遇反馈反修：面试官标「约面 / 不合适 / 待定」自动回流，可一键把业务拒因带入优化画像。',
    '',
    '## 三、多账号一账号一专属 Bot',
    '- 平台顶栏点「+ 添加账号」（默认勾选同时一键创建专属 Bot），扫码自动同步实名；',
    '- 已有副号点「一键补建全部副号 Bot」，点击 @名字 直达专属助手，多号并行零串号、风控零连坐。',
    '',
    enableBeisen ? '## 四、北森 AI 电话与常见排障' : '## 四、常见排障',
    ...(enableBeisen
      ? ['- 北森 AI 电话：在「北森」顶栏切「AI 电话」，两段确认后拨打，挂机约 5 分钟自动回读通话纪要；']
      : []),
    '- 任务疑似卡住：直接告诉 @zp「帮我安全清一下死锁」；',
    '- 手机端升级：打开 App「我的 → 设置 → 检查更新」；',
    '- 华为/鸿蒙装不上：手机「设置 → 系统和更新 → 纯净模式 → 关闭增强防护」后即可安装；',
    '- 仍未解决：点电脑左下角「🐞 报障反馈」一键上报。'
  ]

  if (!isFull && options.commissionVisible) {
    lines.push(
      '- 提成中台（仅本机已开放）：薪酬核算请点左下角「提成中台」或找 @xs（与招聘数据完全物理隔离）；首次先在 @xs「连接」页依次登录提成中台与 Horizon 并一键更新提成规则包，传 .xlsx / .csv 表格请点输入框「文件引用按钮」或直接拖入（勿点图片按钮或顶部「资料」页签，旧版 .xls 先另存为 .xlsx），首次核算弹窗点「允许」即可。'
    )
  }

  return lines.join('\n')
}

export function collectGuideVisibleStrings(viewModel: GuideViewModel): string[] {
  const out: string[] = [viewModel.scopeBadgeText]
  for (const r of viewModel.readinessCards) {
    out.push(r.title, r.statusText, r.desc, r.ctaLabel)
  }
  for (const ch of viewModel.chapters) {
    out.push(ch.shortLabel, ch.title, ch.subtitle)
    for (const s of ch.steps) {
      out.push(s.title, flattenGuideSegments(s.segments))
      if (s.action) out.push(s.action.label)
      if (s.tags) out.push(...s.tags)
    }
    if (ch.commissionCard) {
      out.push(
        ch.commissionCard.title,
        flattenGuideSegments(ch.commissionCard.segments)
      )
      if (ch.commissionCard.action) out.push(ch.commissionCard.action.label)
      if (ch.commissionCard.tags) out.push(...ch.commissionCard.tags)
    }
    for (const p of ch.prompts) {
      out.push(p.text)
      if (p.tags) out.push(...p.tags)
    }
  }
  return out
}
