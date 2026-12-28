import {
  checkAccountlessSinglePlatformAmbiguity,
  resolveCalibrationNoteOrigin,
  resolveTargetCalibrationScope,
  validateCalibrationSampleAgainstScope
} from '../../shared/calibration-scope.js'
import type {
  JobPromptCalibrateRequest,
  JobPromptCalibrateResponse,
  JobPromptGenerateRequest,
  JobPromptGenerateResponse,
  JobPromptPlatform,
  LiveJobDescriptionSourceSummary,
  PlatformKeywordsMap
} from '../../shared/types.js'
import { assessJobPromptQuality } from './calibration-truth-gate.js'
import { normalizePlatformKeywords } from './job-prompt-store.js'
import {
  formatLiveJdForPrompt,
  type LiveJobDescriptionService,
  type NormalizedLiveJobDescription
} from './live-job-description-service.js'
import type { TalentPoolStore } from './talent-pool-store.js'

export interface DshLlmProviderInfoLike {
  readonly id: string
  readonly name: string
}

export interface DshLlmModelInfoLike {
  readonly provider: string
  readonly id: string
  readonly name: string
  readonly description?: string
}

export type DshLlmStreamChunkLike =
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'reasoning-delta'; index: number; text: string }
  | { type: 'block-end'; index: number; block: { type: string; text?: string } }
  | {
      type: 'finish'
      reason: { kind: string; failure?: { message?: string; code?: string } }
    }
  | { type: string; [key: string]: unknown }

export interface DshLlmGenerateOptionsLike {
  provider: string
  model: string
  system?: string
  messages: Array<{
    readonly role: 'user'
    readonly content: Array<{ readonly type: 'text'; readonly text: string }>
  }>
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
  [key: string]: unknown
}

export interface DshLlmPreparedCallLike {
  readonly config: Record<string, unknown>
  stream: (options: DshLlmGenerateOptionsLike) => AsyncIterable<DshLlmStreamChunkLike>
}

export interface DshLlmModelInfoRuntimeLike {
  readonly defaultMaxTokens?: number
  readonly reasoning?: {
    readonly efforts?: ReadonlyArray<{ readonly id: string }>
    readonly defaultEffort?: string
  }
  readonly context?: {
    readonly maxOutputTokens?: number
  }
}

export interface DshLlmServiceLike {
  listProviders: () => readonly DshLlmProviderInfoLike[]
  listModels: (provider: string) => Promise<readonly DshLlmModelInfoLike[]>
  prepareCall?: (
    config: { provider: string; model: string; maxTokens?: number; reasoningEffort?: string },
    signal?: AbortSignal,
    configure?: (
      controls: { maxTokens?: number; reasoningEffort?: string },
      modelInfo: DshLlmModelInfoRuntimeLike
    ) => { maxTokens?: number; reasoningEffort?: string }
  ) => Promise<DshLlmPreparedCallLike>
  stream: (options: DshLlmGenerateOptionsLike) => AsyncIterable<DshLlmStreamChunkLike>
}

export interface DshSettingsServiceLike {
  describe?: (options?: { redactSecrets?: boolean }) => ReadonlyArray<{
    ns?: string
    value?: unknown
  }>
}

export interface DshAgentsServiceLike {
  list?: () => Iterable<{
    model?: { current?: () => { provider?: string; model?: string } | undefined }
    options?: { provider?: string; model?: string }
  }>
}

export interface JobPromptGenerateRuntimeContext {
  input: Required<Pick<JobPromptGenerateRequest, 'jobTitle' | 'platform'>> & {
    jobId: string | null
    accountId: string | null
    currentPrompt: string
    extraHint: string
  }
  mode: 'create' | 'polish'
  systemPrompt: string
  userPrompt: string
  candidateSnippets: string[]
  liveJd?: NormalizedLiveJobDescription | null
  jdSource?: LiveJobDescriptionSourceSummary
}

export type CustomJobPromptGeneratorFn = (
  context: JobPromptGenerateRuntimeContext,
  signal: AbortSignal
) => Promise<{ prompt: string; provider: string; model: string }>

export interface JobPromptCalibrateRuntimeContext {
  input: JobPromptCalibrateRequest
  systemPrompt: string
  userPrompt: string
}

export type CustomJobPromptCalibratorFn = (
  context: JobPromptCalibrateRuntimeContext,
  signal: AbortSignal
) => Promise<{ rawText: string; provider: string; model: string }>

export interface JobPromptGeneratorOptions {
  talentPoolStore?: TalentPoolStore
  liveJobDescriptionService?: LiveJobDescriptionService
  getLlm?: () => DshLlmServiceLike | null | undefined
  getSettings?: () => DshSettingsServiceLike | null | undefined
  getAgents?: () => DshAgentsServiceLike | null | undefined
  customGenerator?: CustomJobPromptGeneratorFn
  customCalibrator?: CustomJobPromptCalibratorFn
  timeoutMs?: number
}

export class JobPromptGeneratorError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, status: number, message: string) {
    super(message)
    this.name = 'JobPromptGeneratorError'
    this.code = code
    this.status = status
  }
}

const DEFAULT_TIMEOUT_MS = 90_000
const DEFAULT_MAX_TOKENS = 8_192
const MAX_PROMPT_CHARS = 20_000

function pickLightestReasoningEffort(
  modelInfo: DshLlmModelInfoRuntimeLike
): string | undefined {
  const efforts = modelInfo.reasoning?.efforts
  if (!Array.isArray(efforts) || efforts.length === 0) return undefined
  const preferredOrder = ['none', 'off', 'disabled', 'minimal', 'low', 'medium']
  for (const wanted of preferredOrder) {
    const hit = efforts.find((e) => typeof e?.id === 'string' && e.id.toLowerCase() === wanted)
    if (hit) return hit.id
  }
  return modelInfo.reasoning?.defaultEffort ?? efforts[0]?.id
}

const SYSTEM_PROMPT_CREATE = [
  '你是资深技术招聘与简历初筛专家，正在为 HR 撰写给 AI 招聘助手使用的「岗位提示词」。',
  '请直接输出一段结构清晰、可直接粘贴保存的纯文本「岗位筛选与审阅提示词」，严禁输出开场寒暄、解释说明或 Markdown 代码块（不要用 ``` 包裹）。',
  '如果输入中提供了「在招岗位真实 JD 原文」，请以该原文为权威事实来源提炼核心职责、学历/经验/薪资/地点与关键技术硬门槛，严禁编造未出现的硬性条件；输出有效字数不少于 220 字，便于校准台直接定稿启用。',
  '必须包含以下 4 个部分（用简洁中文编号列出，条理清晰、可执行）：',
  '1. 核心聚焦方向与硬门槛（明确核心技术/业务能力、学历或经验底线，不编造未提供的硬性条件）',
  '2. 检索同义词 / 可迁移背景与卡片宽召回要点（给出 3~6 个「单个特殊经验/核心技术短词」如「低温」「超导」「核磁」「真空」「STM32」，每次只搜一个词、严禁多词拼接或混入硕士/校招/工程师等泛词，并列出上下游可迁移方向防止误杀）',
  '3. 优先加分项（贴合该岗位场景的行业、产品交付或项目深度特征）',
  '4. 明确排除项与在线简历全文初筛核查重点（列出常见易误判背景、通用排除项及「待 HR 补充排除公司/团队细分红线」占位引导，以及需在完整简历中重点核查的经历细节）'
].join('\n')

const SYSTEM_PROMPT_POLISH = [
  '你是资深技术招聘与简历初筛专家，正在帮 HR 润色并完善已有的「岗位提示词」。',
  '请保留 HR 原有硬要求与业务偏好不丢失，结合补充说明与在招岗位真实 JD 原文（如有）对其进行结构化润色与补全；严禁编造未出现的硬性条件，输出有效字数不少于 220 字。',
  '直接输出一段可直接粘贴保存的纯文本「岗位筛选与审阅提示词」，严禁输出开场寒暄、改动说明或 Markdown 代码块（不要用 ``` 包裹）。',
  '输出应清晰覆盖以下 4 个部分：',
  '1. 核心聚焦方向与硬门槛',
  '2. 检索同义词 / 可迁移背景与卡片宽召回要点（给出独立的「单个特殊经验/核心技术短词」，严禁多词拼接或混入学历/届别/工程师等泛词，避免高阶/细分岗位仅凭字面头衔误杀）',
  '3. 优先加分项',
  '4. 明确排除项与在线简历全文初筛核查重点（保留原有排除项并给出待 HR 补充红线提示）'
].join('\n')

function sanitizePii(text: string): string {
  return text
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[已脱敏号码]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[已脱敏邮箱]')
    .replace(/\s+/g, ' ')
    .trim()
}

function stripCodeFences(raw: string): string {
  let text = raw.trim()
  const fenceMatch = /^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/.exec(text)
  if (fenceMatch) {
    text = fenceMatch[1].trim()
  }
  return text
}

function platformDisplayName(platform: JobPromptPlatform): string {
  switch (platform) {
    case 'liepin':
      return '猎聘'
    case 'boss':
      return 'BOSS直聘'
    case 'zhilian':
      return '智联招聘'
    case '51job':
      return '前程无忧'
    case 'all':
      return '全平台'
  }
}

function extractRoutesFromObject(
  value: unknown,
  registeredProviderIds: ReadonlySet<string>,
  out: Array<{ provider: string; model: string }> = [],
  depth = 0
): Array<{ provider: string; model: string }> {
  if (depth > 4 || !value || typeof value !== 'object') return out
  if (Array.isArray(value)) {
    for (const entry of value) {
      extractRoutesFromObject(entry, registeredProviderIds, out, depth + 1)
    }
    return out
  }
  const obj = value as Record<string, unknown>
  const directProvider =
    typeof obj.provider === 'string'
      ? obj.provider.trim()
      : typeof obj.defaultProvider === 'string'
        ? obj.defaultProvider.trim()
        : ''
  const directModel =
    typeof obj.model === 'string'
      ? obj.model.trim()
      : typeof obj.defaultModel === 'string'
        ? obj.defaultModel.trim()
        : ''
  if (directProvider && directModel && registeredProviderIds.has(directProvider)) {
    out.push({ provider: directProvider, model: directModel })
  }
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'secrets' || k === 'schema') continue
    extractRoutesFromObject(v, registeredProviderIds, out, depth + 1)
  }
  return out
}

function providerPreferenceRank(id: string): number {
  const lower = id.toLowerCase()
  if (lower === 'cas') return 0
  if (lower.includes('cas')) return 1
  if (lower === 'deepseek-account') return 2
  if (lower === 'deepseek-official' || lower === 'deepseek') return 4
  if (lower.includes('deepseek')) return 3
  return 2
}

function modelPreferenceRank(id: string): number {
  const lower = id.toLowerCase()
  if (lower.includes('deepseek') && lower.includes('flash')) return 0
  if (lower.includes('deepseek') && (lower.includes('chat') || lower.includes('v3') || lower.includes('v4'))) {
    return 1
  }
  if (lower.includes('deepseek')) return 2
  if (lower.includes('gpt-4') || lower.includes('gpt-5') || lower.includes('claude')) return 3
  if (lower.includes('image') || lower.includes('embedding') || lower.includes('tts') || lower.includes('whisper')) {
    return 9
  }
  return 5
}

function isFallbackableRouteError(err: unknown): boolean {
  if (err instanceof JobPromptGeneratorError) {
    if (err.code === 'LLM_TIMEOUT') return false
    if (err.code === 'LLM_EMPTY_RESPONSE') return true
  }
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase()
  return (
    msg.includes('no api key') ||
    msg.includes('api key') ||
    msg.includes('api_key') ||
    msg.includes('not configured') ||
    msg.includes('unauthorized') ||
    msg.includes('unauthenticated') ||
    msg.includes('no_adapter') ||
    msg.includes('no adapter') ||
    msg.includes('model_not_found') ||
    msg.includes('无可用渠道') ||
    msg.includes('no channel') ||
    msg.includes('not_found') ||
    msg.includes('404:') ||
    msg.includes('auth') ||
    msg.includes('401') ||
    msg.includes('403')
  )
}

async function resolveCandidateLlmRoutes(
  llm: DshLlmServiceLike,
  settings?: DshSettingsServiceLike | null,
  agents?: DshAgentsServiceLike | null
): Promise<Array<{ provider: string; model: string }>> {
  const providers = llm.listProviders()
  if (!providers || providers.length === 0) {
    throw new JobPromptGeneratorError(
      'LLM_UNAVAILABLE',
      503,
      '当前 DSH 未注册可用的语言模型服务（ctx.llm 无可用 provider），请先在模型设置中启用后再试。'
    )
  }

  const registeredIds = new Set(providers.map((p) => p.id))
  const routes: Array<{ provider: string; model: string }> = []
  const seen = new Set<string>()
  const pushUnique = (route: { provider: string; model: string }) => {
    const key = `${route.provider}::${route.model}`
    if (seen.has(key)) return
    seen.add(key)
    routes.push(route)
  }

  // 1a. Active DSH Agent/session current model selection
  try {
    const activeAgents = agents?.list?.()
    if (activeAgents) {
      for (const agent of activeAgents) {
        const current = agent.model?.current?.()
        if (
          current?.provider &&
          current?.model &&
          registeredIds.has(current.provider)
        ) {
          pushUnique({ provider: current.provider, model: current.model })
        }
        if (
          agent.options?.provider &&
          agent.options?.model &&
          registeredIds.has(agent.options.provider)
        ) {
          pushUnique({ provider: agent.options.provider, model: agent.options.model })
        }
      }
    }
  } catch {
    // Non-fatal fallback
  }

  // 1b. Redacted DSH Settings descriptors (NEVER touches credentials), preferring `cas` / configured providers
  try {
    const descriptors = settings?.describe?.({ redactSecrets: true })
    if (descriptors && descriptors.length > 0) {
      const settingsRoutes: Array<{ provider: string; model: string }> = []
      for (const desc of descriptors) {
        extractRoutesFromObject(desc.value, registeredIds, settingsRoutes)
      }
      settingsRoutes.sort(
        (a, b) => providerPreferenceRank(a.provider) - providerPreferenceRank(b.provider)
      )
      for (const hit of settingsRoutes) {
        pushUnique(hit)
      }
    }
  } catch {
    // Non-fatal fallback
  }

  // 2. Fallback to all registered providers preferring `cas` / configured providers before unauthenticated defaults
  const sortedProviders = [...providers].sort(
    (a, b) => providerPreferenceRank(a.id) - providerPreferenceRank(b.id)
  )

  for (const provider of sortedProviders) {
    try {
      const models = await llm.listModels(provider.id)
      const validModels = models
        .filter((m) => typeof m.id === 'string' && m.id.trim().length > 0)
        .sort((a, b) => modelPreferenceRank(a.id) - modelPreferenceRank(b.id))
      for (const m of validModels.slice(0, 6)) {
        pushUnique({ provider: provider.id, model: m.id.trim() })
      }
    } catch {
      // Try next registered provider
    }
  }

  if (routes.length === 0) {
    throw new JobPromptGeneratorError(
      'LLM_UNAVAILABLE',
      503,
      '当前 DSH 已注册的模型服务均未返回可用模型列表，请检查模型配置后重试。'
    )
  }

  return routes
}

async function collectTextFromStream(stream: AsyncIterable<DshLlmStreamChunkLike>): Promise<string> {
  const deltaByIndex = new Map<number, string>()
  const finalByIndex = new Map<number, string>()
  const orderedIndices: number[] = []

  const recordIndex = (idx: number) => {
    if (!orderedIndices.includes(idx)) {
      orderedIndices.push(idx)
    }
  }

  let terminalFailure: { kind: string; message?: string; code?: string } | null = null

  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== 'object') continue
    if ((chunk.type === 'text-delta' || chunk.type === 'text') && typeof chunk.text === 'string') {
      const idx = typeof chunk.index === 'number' ? chunk.index : 0
      recordIndex(idx)
      deltaByIndex.set(idx, (deltaByIndex.get(idx) ?? '') + chunk.text)
    } else if (chunk.type === 'block-end') {
      const block = chunk.block as { type?: string; text?: string } | undefined
      if (block?.type === 'text' && typeof block.text === 'string') {
        const idx = typeof chunk.index === 'number' ? chunk.index : 0
        recordIndex(idx)
        finalByIndex.set(idx, block.text)
      }
    } else if (chunk.type === 'finish') {
      const reason = chunk.reason as
        | { kind?: string; failure?: { message?: string; code?: string } }
        | undefined
      if (reason?.kind === 'error' || reason?.kind === 'aborted') {
        terminalFailure = {
          kind: reason.kind,
          message: reason.failure?.message,
          code: reason.failure?.code
        }
      }
    }
  }

  if (terminalFailure) {
    const isAborted =
      terminalFailure.kind === 'aborted' || terminalFailure.code === 'ABORTED'
    throw new JobPromptGeneratorError(
      isAborted ? 'LLM_TIMEOUT' : 'LLM_REQUEST_FAILED',
      isAborted ? 504 : 502,
      isAborted
        ? 'AI 撰写岗位提示词超时或已取消，请稍后重试。'
        : `AI 模型调用失败：${terminalFailure.message || terminalFailure.code || '未知错误'}`
    )
  }

  const parts: string[] = []
  for (const idx of orderedIndices) {
    const text = finalByIndex.get(idx) ?? deltaByIndex.get(idx) ?? ''
    if (text) parts.push(text)
  }
  return parts.join('')
}

export class JobPromptGenerator {
  private readonly talentPoolStore?: TalentPoolStore
  private readonly liveJobDescriptionService?: LiveJobDescriptionService
  private readonly getLlm?: () => DshLlmServiceLike | null | undefined
  private readonly getSettings?: () => DshSettingsServiceLike | null | undefined
  private readonly getAgents?: () => DshAgentsServiceLike | null | undefined
  private readonly customGenerator?: CustomJobPromptGeneratorFn
  private readonly customCalibrator?: CustomJobPromptCalibratorFn
  private readonly timeoutMs: number

  constructor(options: JobPromptGeneratorOptions = {}) {
    this.talentPoolStore = options.talentPoolStore
    this.liveJobDescriptionService = options.liveJobDescriptionService
    this.getLlm = options.getLlm
    this.getSettings = options.getSettings
    this.getAgents = options.getAgents
    this.customGenerator = options.customGenerator
    this.customCalibrator = options.customCalibrator
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  }

  private async collectCandidateContext(jobTitle: string): Promise<string[]> {
    if (!this.talentPoolStore) return []
    try {
      const list = await this.talentPoolStore.listTalentPool({ jobTitle })
      if (!list.items.length) return []
      const snippets: string[] = []
      for (const item of list.items.slice(0, 5)) {
        const decisionText =
          item.latestDecision === 'recommend'
            ? '推荐'
            : item.latestDecision === 'reject'
              ? '不推荐'
              : '待核'
        const scorePart = typeof item.latestScore === 'number' ? `${item.latestScore}分` : ''
        const summaryPart = item.latestSummary
          ? sanitizePii(item.latestSummary).slice(0, 140)
          : ''
        const gapsPart = (item.latestGaps ?? [])
          .slice(0, 3)
          .map((g) => sanitizePii(g).slice(0, 60))
          .filter(Boolean)
          .join('；')
        const line = [
          `[${decisionText}${scorePart ? ` ${scorePart}` : ''}]`,
          summaryPart ? `摘要：${summaryPart}` : '',
          gapsPart ? `关注缺项：${gapsPart}` : ''
        ]
          .filter(Boolean)
          .join(' ')
        if (line) snippets.push(line)
      }
      return snippets
    } catch {
      return []
    }
  }

  async generate(rawReq: JobPromptGenerateRequest): Promise<JobPromptGenerateResponse> {
    const jobTitle = rawReq.jobTitle.trim()
    const platform: JobPromptPlatform = rawReq.platform ?? 'liepin'
    const jobId = rawReq.jobId?.trim() || null
    const accountId = rawReq.accountId?.trim() || null
    const currentPrompt = (rawReq.currentPrompt ?? '').trim()
    const extraHint = (rawReq.extraHint ?? '').trim()
    const mode: 'create' | 'polish' = currentPrompt.length > 0 ? 'polish' : 'create'

    let liveJd: NormalizedLiveJobDescription | null = null
    let jdSource: LiveJobDescriptionSourceSummary | undefined
    if (this.liveJobDescriptionService) {
      try {
        const resolvedLive = await this.liveJobDescriptionService.resolveForJobPromptGenerate({
          jobTitle,
          jobId,
          platform,
          accountId,
          refreshLiveJd: rawReq.refreshLiveJd === true
        })
        liveJd = resolvedLive.jd
        jdSource = resolvedLive.jdSource
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        jdSource = {
          applied: false,
          source: 'none',
          platform: platform === 'all' ? null : platform,
          accountId,
          jobId,
          jobTitle,
          cached: false,
          fetchedAt: null,
          summaryZh: '未读取到在招 JD 原文，已按岗位名称与补充要点起草，请核对完善。',
          fallbackReason: msg.slice(0, 120)
        }
      }
    }

    const candidateSnippets = await this.collectCandidateContext(jobTitle)
    const systemPrompt = mode === 'polish' ? SYSTEM_PROMPT_POLISH : SYSTEM_PROMPT_CREATE

    const userLines: string[] = [
      `目标岗位：${jobTitle}`,
      `招聘平台：${platformDisplayName(platform)}${jobId ? `（职位 ID：${jobId}）` : ''}`,
      `任务模式：${mode === 'polish' ? '在已有提示词基础上润色与结构化补全' : '从零起草该岗位专属筛选提示词'}`
    ]

    if (liveJd && liveJd.descriptionAvailable && liveJd.descriptionText) {
      userLines.push(
        '',
        '在招岗位真实 JD 原文（权威事实来源，请据此提炼核心要求、硬门槛与检索短词，严禁编造未出现的硬性条件）：',
        formatLiveJdForPrompt(liveJd)
      )
    }

    if (extraHint) {
      userLines.push('', `HR 补充侧重点：${extraHint}`)
    }

    if (currentPrompt) {
      userLines.push('', 'HR 当前已填写的岗位提示词（请保留其中核心硬要求）：', currentPrompt)
    }

    if (candidateSnippets.length > 0) {
      userLines.push(
        '',
        '本岗位历史初筛留痕参考（已脱敏，仅用于提炼易误判点与核查重点）：',
        ...candidateSnippets.map((s, idx) => `${idx + 1}. ${s}`)
      )
    }

    const userPrompt = userLines.join('\n')

    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new Error('JOB_PROMPT_GENERATE_TIMEOUT'))
    }, this.timeoutMs)
    timer.unref?.()

    try {
      let generatedText = ''
      let provider = ''
      let model = ''

      if (this.customGenerator) {
        const res = await this.customGenerator(
          {
            input: { jobTitle, jobId, accountId, platform, currentPrompt, extraHint },
            mode,
            systemPrompt,
            userPrompt,
            candidateSnippets,
            ...(liveJd !== null ? { liveJd } : {}),
            ...(jdSource ? { jdSource } : {})
          },
          controller.signal
        )
        generatedText = res.prompt
        provider = res.provider
        model = res.model
      } else {
        const llm = this.getLlm?.()
        if (!llm) {
          throw new JobPromptGeneratorError(
            'LLM_UNAVAILABLE',
            503,
            '当前运行环境未挂载 DSH 模型服务（ctx.llm 不可用），无法执行 AI 撰写；您仍可手动编辑并保存岗位提示词。'
          )
        }

        const candidateRoutes = await resolveCandidateLlmRoutes(
          llm,
          this.getSettings?.(),
          this.getAgents?.()
        )

        const messages: DshLlmGenerateOptionsLike['messages'] = [
          {
            role: 'user',
            content: [{ type: 'text', text: userPrompt }]
          }
        ]

        let lastError: unknown = null
        let succeeded = false
        for (let idx = 0; idx < candidateRoutes.length; idx += 1) {
          const route = candidateRoutes[idx]
          provider = route.provider
          model = route.model
          try {
            let stream: AsyncIterable<DshLlmStreamChunkLike>
            if (typeof llm.prepareCall === 'function') {
              const prepared = await llm.prepareCall(
                { provider, model, maxTokens: DEFAULT_MAX_TOKENS },
                controller.signal,
                (controls, modelInfo) => {
                  const maxAllowed =
                    typeof modelInfo?.context?.maxOutputTokens === 'number' &&
                    modelInfo.context.maxOutputTokens > 0
                      ? Math.min(DEFAULT_MAX_TOKENS, modelInfo.context.maxOutputTokens)
                      : DEFAULT_MAX_TOKENS
                  const effort = pickLightestReasoningEffort(modelInfo ?? {})
                  return {
                    ...controls,
                    maxTokens: maxAllowed,
                    ...(effort !== undefined ? { reasoningEffort: effort } : {})
                  }
                }
              )
              stream = prepared.stream({
                ...prepared.config,
                provider,
                model,
                system: systemPrompt,
                messages,
                signal: controller.signal
              })
            } else {
              stream = llm.stream({
                provider,
                model,
                maxTokens: DEFAULT_MAX_TOKENS,
                system: systemPrompt,
                messages,
                signal: controller.signal
              })
            }

            const candidateRaw = await collectTextFromStream(stream)
            const candidateClean = stripCodeFences(candidateRaw).slice(0, MAX_PROMPT_CHARS)
            if (!candidateClean) {
              throw new JobPromptGeneratorError(
                'LLM_EMPTY_RESPONSE',
                502,
                `AI 模型（${model}）返回了空内容（可能因思考 token 占满输出上限），请重试。`
              )
            }
            generatedText = candidateClean
            succeeded = true
            break
          } catch (routeErr) {
            lastError = routeErr
            const hasMore = idx + 1 < candidateRoutes.length
            if (hasMore && !controller.signal.aborted && isFallbackableRouteError(routeErr)) {
              continue
            }
            throw routeErr
          }
        }

        if (!succeeded && lastError) {
          throw lastError
        }
      }

      let cleaned = stripCodeFences(generatedText).slice(0, MAX_PROMPT_CHARS)
      if (!cleaned) {
        throw new JobPromptGeneratorError(
          'LLM_EMPTY_RESPONSE',
          502,
          'AI 模型返回了空内容，请补充一句岗位侧重点后重试。'
        )
      }

      // When drafted from an authoritative live JD, ensure the draft passes Item #803 baseline completeness
      // (>= 200 effective chars + explicit core requirements + exclusion guidance placeholder)
      if (liveJd && liveJd.descriptionAvailable && liveJd.descriptionText) {
        const quality = assessJobPromptQuality(cleaned)
        if (!quality.isComplete) {
          const supplementSections: string[] = []
          if (!quality.hasCoreRequirements) {
            const metaSummary = [
              liveJd.educationText ? `学历：${liveJd.educationText}` : '',
              liveJd.experienceText ? `经验：${liveJd.experienceText}` : '',
              liveJd.city ? `地点：${liveJd.city}` : '',
              liveJd.salaryText ? `薪资：${liveJd.salaryText}` : ''
            ]
              .filter(Boolean)
              .join('；')
            supplementSections.push(
              `核心硬门槛（摘自在招 JD）：${metaSummary || liveJd.title || jobTitle}；具体职责与技能要求须以在线简历全文核验项目交付经历为准。`
            )
          }
          if (!quality.hasExclusionCriteria) {
            supplementSections.push(
              '明确排除项与核查重点（待 HR 按需补充）：排除与岗位核心技术栈完全无关的纯事务/纯外包/纯培训经历；不接受仅凭头衔匹配但缺乏真实项目产出证明的简历；请 HR 补充需排除的公司名单、院校/届别限制或团队特定红线。'
            )
          }
          if (supplementSections.length > 0) {
            cleaned = `${cleaned}\n\n${supplementSections.join('\n')}`
          }
          if (!assessJobPromptQuality(cleaned).isComplete) {
            const jdExcerpt = liveJd.descriptionText.slice(0, 260).trim()
            const checkGuide =
              '在线简历全文初筛与沟通核查重点：必须结合候选人完整项目经历、独立承担模块与真实技术成果逐项核对，不凭单条列表卡片关键词或字面头衔直接定性；对关键硬门槛存在信息缺口时优先在沟通中追问确认，必要时请 HR 补充排除公司与行业偏好红线后再定稿启用。'
            cleaned = `${cleaned}\n\n在招岗位 JD 核心要点摘录（供核对补充）：\n${jdExcerpt}\n${checkGuide}`.slice(
              0,
              MAX_PROMPT_CHARS
            )
          }
        }
      }

      return {
        prompt: cleaned,
        mode,
        provider,
        model,
        usedCandidateContextCount: candidateSnippets.length,
        ...(jdSource ? { jdSource } : {})
      }
    } catch (err) {
      if (err instanceof JobPromptGeneratorError) {
        throw err
      }
      if (controller.signal.aborted) {
        const timeoutSec = Math.max(1, Math.round(this.timeoutMs / 1000))
        throw new JobPromptGeneratorError(
          'LLM_TIMEOUT',
          504,
          `AI 撰写岗位提示词超时（超过 ${timeoutSec} 秒），请稍后重试。`
        )
      }
      const msg = err instanceof Error ? err.message : String(err)
      throw new JobPromptGeneratorError(
        'LLM_REQUEST_FAILED',
        502,
        `AI 撰写岗位提示词失败：${msg}`
      )
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Generates a structured JD master prompt revision from HR calibration feedback (HITL preview only; NEVER writes disk).
   */
  async calibrateFromFeedback(
    rawReq: JobPromptCalibrateRequest
  ): Promise<JobPromptCalibrateResponse> {
    const jobTitle = rawReq.jobTitle.trim()
    const currentPrompt = (rawReq.currentPrompt ?? '').trim()
    const extraHint = (rawReq.extraHint ?? '').trim()
    const incomingFeedback = rawReq.feedbackItems ?? []

    // Item #573 P0-6 & P0-8: Fail-closed target + per-item attribution validation BEFORE calling LLM
    const targetScopeRes = resolveTargetCalibrationScope({
      jobKey: rawReq.jobKey,
      jobTitle,
      platform: rawReq.platform,
      accountId: rawReq.accountId
    })
    if (!targetScopeRes.ok) {
      throw new JobPromptGeneratorError(targetScopeRes.code, 400, targetScopeRes.message)
    }
    const targetScope = targetScopeRes.scope

    for (const item of incomingFeedback) {
      const sampleRes = validateCalibrationSampleAgainstScope(item, targetScope, rawReq.jobKey)
      if (!sampleRes.ok) {
        throw new JobPromptGeneratorError(sampleRes.code, 400, sampleRes.message)
      }
    }

    const ambiguityRes = checkAccountlessSinglePlatformAmbiguity(incomingFeedback, targetScope)
    if (ambiguityRes.ambiguous) {
      throw new JobPromptGeneratorError('FEEDBACK_JOB_MISMATCH', 400, ambiguityRes.message)
    }

    const feedbackItems = incomingFeedback.slice(0, 20)

    const systemPrompt = [
      '你是资深技术招聘校准专家，正在根据 HR 对本轮试抓候选人的真实纠偏反馈，修订该岗位的「通用核心 JD 画像（主提示词）」。',
      '请严格只输出合法 JSON 对象，严禁输出任何 Markdown 代码块、解释文字或寒暄。JSON 结构必须为：',
      '{"revisedPrompt": "修订后的完整纯文本岗位主画像", "changeSummary": ["改动要点1", "改动要点2"], "suggestedPlatformKeywords": {"liepin": [], "boss": [], "zhilian": [], "51job": []}}',
      '严格约束：',
      '1. 保留 HR 原有硬要求不丢失；仅基于本轮 HR 纠偏理由与补充说明收紧排除项、补充加分项或放宽误杀条件。',
      '2. 严禁无中生有编造 HR 未提及的学历、年龄、薪资等硬性门槛。',
      '3. 若有「AI 误报（false_positive）」样本，务必在「明确排除项」中提炼成清晰、可执行的规则；若有「AI 漏报（false_negative）」样本，务必在「可迁移背景/优先加分项」中避免再次误杀。',
      '4. changeSummary 输出 1~6 条简短中文条目，每条明确对应本次改动点。',
      '5. suggestedPlatformKeywords 可选；仅当有明确的平台检索词补充建议时填写简短关键词数组。每个词必须是独立的「单个特殊经验/技术短词」（2~5 字或英文缩写，如「低温」「超导」「核磁」「STM32」「COMSOL」），严禁空格拼多词、严禁长复合词（如「低温超导磁体设计」）、严禁混入硕士/校招/27届/985/工程师等应走结构化筛选项的泛词。'
    ].join('\n')

    const verdictLabel = (v: 'aligned' | 'false_positive' | 'false_negative') =>
      v === 'false_positive'
        ? 'AI误报（AI推荐但HR不要）'
        : v === 'false_negative'
          ? 'AI漏报（AI未推但HR觉得不错）'
          : 'HR认同AI判定'

    const feedbackLines = feedbackItems.map((item, idx) => {
      const roleInfo = [item.currentTitle, item.company, item.experienceYears]
        .filter((s) => typeof s === 'string' && s.trim().length > 0)
        .map((s) => sanitizePii(s!).slice(0, 40))
        .join(' · ')
      const isZhiyuBusinessReject = item.source === 'zhiyu_business_reject'
      const noteOrigin = resolveCalibrationNoteOrigin(item)
      const note = sanitizePii(item.calibrationNote || '').slice(0, 200)
      const rawAiReason =
        item.aiReason ||
        (noteOrigin === 'legacy_copied_ai' ? item.calibrationNote || '' : '')
      const aiReason = rawAiReason.trim() ? sanitizePii(rawAiReason).slice(0, 160) : ''
      const snippet = item.summarySnippet ? sanitizePii(item.summarySnippet).slice(0, 180) : ''
      const tag = isZhiyuBusinessReject
        ? `[知遇业务不合适·面试官:${sanitizePii(item.reviewerName || '业务面试官').slice(0, 30)} | AI原判:${item.aiDecision}]`
        : `[${verdictLabel(item.humanVerdict)} | AI原判:${item.aiDecision}]`
      const parts: string[] = [`${idx + 1}. ${tag}`]
      if (roleInfo) parts.push(`背景：${roleInfo}`)
      if (isZhiyuBusinessReject) {
        if (note) parts.push(`业务面试官评语：${note}`)
        if (aiReason && aiReason !== note) parts.push(`AI原初筛依据：${aiReason}`)
      } else if (noteOrigin === 'hr_manual' && note) {
        parts.push(`HR纠偏理由：${note}`)
        if (aiReason && aiReason !== note) parts.push(`AI原初筛依据：${aiReason}`)
      } else {
        const verdictNoManualText =
          item.humanVerdict === 'false_positive'
            ? 'HR判定不合适（未填写独立手写理由）'
            : item.humanVerdict === 'false_negative'
              ? 'HR判定漏报（未填写独立手写理由）'
              : 'HR认同AI判定（未填写独立手写理由）'
        parts.push(verdictNoManualText)
        if (aiReason) parts.push(`AI原初筛依据：${aiReason}`)
      }
      if (snippet) parts.push(`简历摘要：${snippet}`)
      return parts.join(' | ')
    })

    const userLines: string[] = [
      `目标岗位：${jobTitle}`,
      '',
      currentPrompt
        ? `当前通用主 JD 画像：\n${currentPrompt}`
        : '当前尚未配置主 JD 画像（请结合岗位名与本轮纠偏直接起草结构化主画像）。'
    ]
    if (rawReq.currentPlatformKeywords) {
      userLines.push(
        '',
        `当前各平台补充检索关键词：${JSON.stringify(rawReq.currentPlatformKeywords)}`
      )
    }
    if (feedbackLines.length > 0) {
      userLines.push('', `本轮 HR 校准样本（共 ${feedbackLines.length} 条，已脱敏）：`, ...feedbackLines)
    }
    if (extraHint) {
      userLines.push('', `HR 额外补充说明：${sanitizePii(extraHint)}`)
    }

    const userPrompt = userLines.join('\n')
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new Error('JOB_PROMPT_CALIBRATE_TIMEOUT'))
    }, this.timeoutMs)
    timer.unref?.()

    try {
      let rawText = ''
      let provider = ''
      let model = ''

      if (this.customCalibrator) {
        const res = await this.customCalibrator(
          { input: rawReq, systemPrompt, userPrompt },
          controller.signal
        )
        rawText = res.rawText
        provider = res.provider
        model = res.model
      } else {
        const llm = this.getLlm?.()
        if (!llm) {
          throw new JobPromptGeneratorError(
            'LLM_UNAVAILABLE',
            503,
            '当前运行环境未挂载 DSH 模型服务（ctx.llm 不可用），无法生成 AI 纠偏修订；您仍可手动编辑并保存主画像。'
          )
        }
        const candidateRoutes = await resolveCandidateLlmRoutes(
          llm,
          this.getSettings?.(),
          this.getAgents?.()
        )
        const messages: DshLlmGenerateOptionsLike['messages'] = [
          { role: 'user', content: [{ type: 'text', text: userPrompt }] }
        ]
        let lastError: unknown = null
        let succeeded = false
        for (let idx = 0; idx < candidateRoutes.length; idx += 1) {
          const route = candidateRoutes[idx]
          provider = route.provider
          model = route.model
          try {
            let stream: AsyncIterable<DshLlmStreamChunkLike>
            if (typeof llm.prepareCall === 'function') {
              const prepared = await llm.prepareCall(
                { provider, model, maxTokens: DEFAULT_MAX_TOKENS },
                controller.signal,
                (controls, modelInfo) => {
                  const maxAllowed =
                    typeof modelInfo?.context?.maxOutputTokens === 'number' &&
                    modelInfo.context.maxOutputTokens > 0
                      ? Math.min(DEFAULT_MAX_TOKENS, modelInfo.context.maxOutputTokens)
                      : DEFAULT_MAX_TOKENS
                  const effort = pickLightestReasoningEffort(modelInfo ?? {})
                  return {
                    ...controls,
                    maxTokens: maxAllowed,
                    ...(effort !== undefined ? { reasoningEffort: effort } : {})
                  }
                }
              )
              stream = prepared.stream({
                ...prepared.config,
                provider,
                model,
                system: systemPrompt,
                messages,
                signal: controller.signal
              })
            } else {
              stream = llm.stream({
                provider,
                model,
                maxTokens: DEFAULT_MAX_TOKENS,
                system: systemPrompt,
                messages,
                signal: controller.signal
              })
            }
            const collected = await collectTextFromStream(stream)
            if (!collected.trim()) {
              throw new JobPromptGeneratorError(
                'LLM_EMPTY_RESPONSE',
                502,
                `AI 模型（${model}）返回了空内容，请重试。`
              )
            }
            rawText = collected
            succeeded = true
            break
          } catch (routeErr) {
            lastError = routeErr
            const hasMore = idx + 1 < candidateRoutes.length
            if (hasMore && !controller.signal.aborted && isFallbackableRouteError(routeErr)) {
              continue
            }
            throw routeErr
          }
        }
        if (!succeeded && lastError) throw lastError
      }

      const cleaned = stripCodeFences(rawText).trim()
      const firstBrace = cleaned.indexOf('{')
      const lastBrace = cleaned.lastIndexOf('}')
      const jsonCandidate =
        firstBrace >= 0 && lastBrace > firstBrace
          ? cleaned.slice(firstBrace, lastBrace + 1)
          : cleaned

      let parsedObj: Record<string, unknown>
      try {
        const parsed = JSON.parse(jsonCandidate) as unknown
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('not object')
        }
        parsedObj = parsed as Record<string, unknown>
      } catch {
        throw new JobPromptGeneratorError(
          'LLM_OUTPUT_INVALID',
          502,
          'AI 返回的修订内容格式异常（非有效 JSON），现有画像未受影响，请重试或手动微调。'
        )
      }

      const revisedPrompt =
        typeof parsedObj.revisedPrompt === 'string'
          ? stripCodeFences(parsedObj.revisedPrompt).slice(0, MAX_PROMPT_CHARS)
          : ''
      if (!revisedPrompt) {
        throw new JobPromptGeneratorError(
          'LLM_OUTPUT_INVALID',
          502,
          'AI 未返回有效的修订后主画像正文，现有画像未受影响，请重试。'
        )
      }

      const changeSummary = Array.isArray(parsedObj.changeSummary)
        ? parsedObj.changeSummary
            .map((s) => String(s ?? '').trim())
            .filter(Boolean)
            .slice(0, 8)
        : ['已结合本轮纠偏反馈优化主画像']

      const suggestedPlatformKeywords = normalizePlatformKeywords(
        parsedObj.suggestedPlatformKeywords as PlatformKeywordsMap | undefined
      )

      return {
        revisedPrompt,
        changeSummary: changeSummary.length > 0 ? changeSummary : ['已结合本轮纠偏反馈优化主画像'],
        ...(suggestedPlatformKeywords ? { suggestedPlatformKeywords } : {}),
        usedFeedbackCount: feedbackItems.length,
        provider,
        model,
        ...(rawReq.jobKey ? { jobKey: rawReq.jobKey } : {}),
        jobTitle
      }
    } catch (err) {
      if (err instanceof JobPromptGeneratorError) throw err
      if (controller.signal.aborted) {
        const timeoutSec = Math.max(1, Math.round(this.timeoutMs / 1000))
        throw new JobPromptGeneratorError(
          'LLM_TIMEOUT',
          504,
          `AI 纠偏修订超时（超过 ${timeoutSec} 秒），现有画像未受影响，请稍后重试。`
        )
      }
      const msg = err instanceof Error ? err.message : String(err)
      throw new JobPromptGeneratorError(
        'LLM_REQUEST_FAILED',
        502,
        `AI 纠偏修订失败：${msg}`
      )
    } finally {
      clearTimeout(timer)
    }
  }
}
