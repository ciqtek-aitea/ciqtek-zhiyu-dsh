import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { normalizeDisabledPlatforms } from '../../shared/channels.js'
import type { PlatformId, RecruitingGuideReadinessResponse } from '../../shared/types.js'
import {
  buildDingTalkGuideMarkdown,
  buildGuideViewModel,
  createFallbackGuideReadiness,
  searchGuideContent,
  type GuideChapterId,
  type GuideExportMode,
  type GuideNavigationTarget,
  type GuidePromptItem,
  type GuideTextSegment
} from '../lib/user-guide-content.js'
import type { RecruitingApiClient } from '../types.js'

export interface RecruitingUserGuideViewProps {
  apiClient: RecruitingApiClient
  isActive?: boolean
  disabledPlatforms?: readonly PlatformId[]
  enableBeisen?: boolean
  initialReadiness?: RecruitingGuideReadinessResponse | null
  initialChapter?: GuideChapterId
  initialSearchQuery?: string
  initialDingTalkOpen?: boolean
  onNavigate: (target: GuideNavigationTarget) => boolean | void
  onClose: () => void
  onReadinessLoaded?: (readiness: RecruitingGuideReadinessResponse) => void
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Fall through to legacy textarea copy
  }
  if (typeof document === 'undefined') return false
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', 'true')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    area.style.pointerEvents = 'none'
    document.body.append(area)
    area.select()
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false
    area.remove()
    return ok
  } catch {
    return false
  }
}

function renderSegments(segments: readonly GuideTextSegment[]) {
  return segments.map((seg, idx) =>
    seg.strong ? <strong key={idx}>{seg.text}</strong> : <span key={idx}>{seg.text}</span>
  )
}

export function RecruitingUserGuideView({
  apiClient,
  isActive = true,
  disabledPlatforms,
  enableBeisen,
  initialReadiness = null,
  initialChapter = 'start',
  initialSearchQuery = '',
  initialDingTalkOpen = false,
  onNavigate,
  onClose,
  onReadinessLoaded
}: RecruitingUserGuideViewProps) {
  const normalizedDisabledProp = useMemo(
    () => normalizeDisabledPlatforms(disabledPlatforms),
    [disabledPlatforms]
  )
  const [readiness, setReadiness] = useState<RecruitingGuideReadinessResponse>(
    () =>
      initialReadiness ??
      createFallbackGuideReadiness(normalizedDisabledProp, false, enableBeisen !== false)
  )
  const [activeChapter, setActiveChapter] = useState<GuideChapterId>(initialChapter)
  const [searchQuery, setSearchQuery] = useState<string>(initialSearchQuery)
  const [dingtalkOpen, setDingtalkOpen] = useState<boolean>(initialDingTalkOpen)
  const [dingtalkMode, setDingtalkMode] = useState<GuideExportMode>('device')
  const [copiedPromptId, setCopiedPromptId] = useState<string | null>(null)
  const [toastMessage, setToastMessage] = useState<string | null>(null)

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const dtAnchorRef = useRef<HTMLDivElement | null>(null)
  const onReadinessLoadedRef = useRef(onReadinessLoaded)
  onReadinessLoadedRef.current = onReadinessLoaded

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg)
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => {
      setToastMessage(null)
    }, 3000)
  }, [])

  useEffect(() => {
    return () => {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  // Fetch pure-local readiness whenever Guide becomes active (zero external platform network calls)
  useEffect(() => {
    if (!isActive || initialReadiness) return
    if (!apiClient.getGuideReadiness) {
      setReadiness((prev) =>
        prev.disabledPlatforms.join(',') === normalizedDisabledProp.join(',')
          ? prev
          : createFallbackGuideReadiness(normalizedDisabledProp, prev.commissionVisible)
      )
      return
    }
    let cancelled = false
    void apiClient
      .getGuideReadiness()
      .then((res) => {
        if (cancelled || !res) return
        setReadiness(res)
        onReadinessLoadedRef.current?.(res)
      })
      .catch(() => {
        if (cancelled) return
        setReadiness((prev) =>
          prev.degradedSubsystems.length > 0
            ? prev
            : createFallbackGuideReadiness(normalizedDisabledProp, prev.commissionVisible)
        )
      })
    return () => {
      cancelled = true
    }
  }, [apiClient, isActive, initialReadiness, normalizedDisabledProp])

  // Close DingTalk popover on Escape or outside click
  useEffect(() => {
    if (!dingtalkOpen) return
    const handleKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setDingtalkOpen(false)
      }
    }
    const handlePointerDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null
      if (target && dtAnchorRef.current && !dtAnchorRef.current.contains(target)) {
        setDingtalkOpen(false)
      }
    }
    window.addEventListener('keydown', handleKey)
    document.addEventListener('mousedown', handlePointerDown)
    return () => {
      window.removeEventListener('keydown', handleKey)
      document.removeEventListener('mousedown', handlePointerDown)
    }
  }, [dingtalkOpen])

  const effectiveReadiness = useMemo<RecruitingGuideReadinessResponse>(() => {
    const base =
      initialReadiness ??
      (normalizedDisabledProp.length > 0 &&
      readiness.disabledPlatforms.length === 0 &&
      readiness.degradedSubsystems.includes('channels')
        ? createFallbackGuideReadiness(
            normalizedDisabledProp,
            readiness.commissionVisible,
            enableBeisen !== false && readiness.enableBeisen !== false
          )
        : readiness)
    if (enableBeisen === false && base.enableBeisen !== false) {
      return { ...base, enableBeisen: false }
    }
    return base
  }, [initialReadiness, normalizedDisabledProp, readiness, enableBeisen])

  const viewModel = useMemo(
    () => buildGuideViewModel(effectiveReadiness),
    [effectiveReadiness]
  )

  const searchResult = useMemo(
    () => searchGuideContent(viewModel, searchQuery),
    [viewModel, searchQuery]
  )

  const dingtalkMarkdown = useMemo(
    () =>
      buildDingTalkGuideMarkdown({
        mode: dingtalkMode,
        enabledPlatforms: viewModel.enabledPlatforms,
        commissionVisible: viewModel.commissionVisible,
        enableBeisen: effectiveReadiness.enableBeisen !== false
      }),
    [dingtalkMode, viewModel.enabledPlatforms, viewModel.commissionVisible, effectiveReadiness.enableBeisen]
  )

  const handleNavigate = useCallback(
    (target: GuideNavigationTarget) => {
      setDingtalkOpen(false)
      const handled = onNavigate(target)
      if (handled === false && target.kind === 'mobile-pairing') {
        showToast('请点击左上角 ⚙️ 设置图标，向下滑动到「手机」区域扫码配对')
      }
    },
    [onNavigate, showToast]
  )

  const handleCopyPrompt = useCallback(
    (prompt: GuidePromptItem) => {
      void copyTextWithFallback(prompt.text).then(() => {
        setCopiedPromptId(prompt.id)
        const targetHandle = prompt.botHandle === 'beisen' ? '@beisen' : '@zp'
        showToast(`已复制话术，可直接粘贴发给 ${targetHandle}`)
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => {
          setCopiedPromptId((curr) => (curr === prompt.id ? null : curr))
        }, 1800)
      })
    },
    [showToast]
  )

  const handleCopyDingTalk = useCallback(() => {
    void copyTextWithFallback(dingtalkMarkdown).then(() => {
      setDingtalkOpen(false)
      const modeLabel = dingtalkMode === 'device' ? '本机精简版' : '四平台完整版'
      showToast(`已复制《知遇 AI 招聘 HR 上手指南》（${modeLabel}），可直接粘贴发钉钉`)
    })
  }, [dingtalkMarkdown, dingtalkMode, showToast])

  const currentChapter =
    viewModel.chapters.find((c) => c.id === activeChapter) ?? viewModel.chapters[0]
  const isSearching = searchQuery.trim().length > 0

  const renderPromptChip = (prompt: GuidePromptItem) => {
    const copied = copiedPromptId === prompt.id
    return (
      <button
        key={prompt.id}
        type="button"
        className={`ug-prompt-chip${copied ? ' is-copied' : ''}`}
        data-testid={`guide-prompt-${prompt.id}`}
        onClick={() => handleCopyPrompt(prompt)}
      >
        <span className="ug-prompt-text">「{prompt.text}」</span>
        <span className="ug-prompt-copy-tag">{copied ? '✓ 已复制' : '复制'}</span>
      </button>
    )
  }

  return (
    <div className="ug-root" data-testid="recruiting-user-guide-view">
      {/* 52px Sticky Compact Header */}
      <header className="ug-header">
        <div className="ug-header-left">
          <span className="ug-header-ico" aria-hidden="true">
            📖
          </span>
          <span className="ug-title">HR 使用指南</span>
          <span className="ug-scope-pill" data-testid="guide-scope-pill">
            {viewModel.scopeBadgeText}
          </span>
        </div>

        <div className="ug-header-right">
          <div className="ug-search-wrap">
            <span className="ug-search-ico" aria-hidden="true">
              ⌕
            </span>
            <input
              type="text"
              className="ug-search-input"
              data-testid="guide-search-input"
              aria-label="搜索使用指南"
              value={searchQuery}
              onChange={(ev) => setSearchQuery(ev.target.value)}
              placeholder="搜功能、话术或排障（如：副号 / 华为）"
            />
            {searchQuery.length > 0 && (
              <button
                type="button"
                className="ug-search-clear"
                data-testid="guide-search-clear"
                aria-label="清空搜索"
                title="清空"
                onClick={() => setSearchQuery('')}
              >
                ✕
              </button>
            )}
          </div>

          <div className="ug-dt-anchor" ref={dtAnchorRef}>
            <button
              type="button"
              className="ug-btn ug-btn-outline"
              data-testid="copy-dingtalk-btn"
              aria-expanded={dingtalkOpen}
              onClick={() => setDingtalkOpen((open) => !open)}
            >
              📋 复制发钉钉 ▾
            </button>

            {dingtalkOpen && (
              <div
                className="ug-dt-popover"
                role="dialog"
                aria-label="导出钉钉图文版指南"
                data-testid="dingtalk-popover"
              >
                <div className="ug-dt-popover-head">
                  <strong>导出钉钉图文版指南</strong>
                  <button
                    type="button"
                    className="ug-btn ug-btn-outline ug-btn-xs"
                    aria-label="关闭导出浮层"
                    onClick={() => setDingtalkOpen(false)}
                  >
                    ✕
                  </button>
                </div>

                <label className={`ug-dt-option${dingtalkMode === 'device' ? ' is-active' : ''}`}>
                  <input
                    type="radio"
                    name="ug-dingtalk-mode"
                    value="device"
                    checked={dingtalkMode === 'device'}
                    onChange={() => setDingtalkMode('device')}
                  />
                  <div>
                    <div className="ug-dt-opt-title">本机精简版（推荐）</div>
                    <div className="ug-dt-opt-sub">
                      仅含本机已开放平台（{viewModel.enabledPlatformLabels.join('、')}），发给同组新同事零困惑
                    </div>
                  </div>
                </label>

                <label className={`ug-dt-option${dingtalkMode === 'full' ? ' is-active' : ''}`}>
                  <input
                    type="radio"
                    name="ug-dingtalk-mode"
                    value="full"
                    checked={dingtalkMode === 'full'}
                    onChange={() => setDingtalkMode('full')}
                  />
                  <div>
                    <div className="ug-dt-opt-title">四平台完整版</div>
                    <div className="ug-dt-opt-sub">包含全部四平台上手说明，适合全员通发</div>
                  </div>
                </label>

                <div className="ug-dt-preview" data-testid="dingtalk-preview">
                  {dingtalkMarkdown}
                </div>

                <div className="ug-dt-foot">
                  <button
                    type="button"
                    className="ug-btn ug-btn-primary ug-btn-sm"
                    data-testid="confirm-copy-dingtalk-btn"
                    onClick={handleCopyDingTalk}
                  >
                    一键复制到剪贴板
                  </button>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            className="ug-btn ug-btn-ai"
            data-testid="guide-ask-zp-btn"
            onClick={() => handleNavigate({ kind: 'bot', handle: 'zp' })}
          >
            💬 去问 @zp
          </button>

          <button
            type="button"
            className="ug-btn ug-btn-outline ug-btn-icon"
            data-testid="guide-close-btn"
            aria-label="关闭指南"
            title="关闭指南返回原页面"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
      </header>

      {/* 40px 5-Chapter Segmented Navigation */}
      <nav
        className={`ug-tabs-bar${isSearching ? ' is-searching' : ''}`}
        data-testid="guide-tabs-bar"
        data-searching={isSearching ? 'true' : 'false'}
        aria-label="使用指南章节导航"
      >
        <div className="ug-tabs-inner">
          {viewModel.chapters.map((ch) => {
            const isTabActive = !isSearching && activeChapter === ch.id
            return (
              <button
                key={ch.id}
                type="button"
                className={`ug-tab-btn${isTabActive ? ' is-active' : ''}`}
                data-testid={`guide-tab-${ch.id}`}
                aria-current={isTabActive ? 'page' : undefined}
                onClick={() => {
                  setActiveChapter(ch.id)
                  setSearchQuery('')
                  setDingtalkOpen(false)
                }}
              >
                <span>{ch.shortLabel}</span>
                {ch.id === 'start' && (
                  <span
                    className={`ug-tab-pill tabular-nums ${viewModel.pendingCount > 0 ? 'is-warn' : 'is-ok'}`}
                  >
                    {viewModel.pendingCount > 0 ? `待完成 ${viewModel.pendingCount}` : '✓'}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      </nav>

      {/* Centered Editorial Reading Body (max-w-860px) */}
      <div className="ug-scroll">
        <div className="ug-container">
          {isSearching ? (
            searchResult.totalHits === 0 ? (
              <div className="ug-search-empty" data-testid="guide-search-empty">
                <div className="ug-search-empty-ico" aria-hidden="true">
                  🔎
                </div>
                <strong className="ug-search-empty-title">
                  没有找到与「{searchResult.query}」相关的指南内容
                </strong>
                <p className="ug-search-empty-sub">
                  可以换个关键词（如：副号、华为、死锁、电话、标准库），或者直接去问{' '}
                  <strong>@zp</strong>，它会用大白话直接解答。
                </p>
                <div className="ug-search-empty-actions">
                  <button
                    type="button"
                    className="ug-btn ug-btn-ai ug-btn-sm"
                    onClick={() => handleNavigate({ kind: 'bot', handle: 'zp' })}
                  >
                    💬 直接去问 @zp
                  </button>
                  <button
                    type="button"
                    className="ug-btn ug-btn-outline ug-btn-sm"
                    onClick={() => setSearchQuery('')}
                  >
                    清空搜索
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="ug-chap-intro">
                  <div>
                    <h2 className="ug-chap-h2">搜索「{searchResult.query}」</h2>
                    <p className="ug-chap-sub">
                      跨全部章节找到{' '}
                      <strong className="tabular-nums">{searchResult.totalHits}</strong>{' '}
                      条匹配结果（已自动过滤本机未开放平台）
                    </p>
                  </div>
                  <button
                    type="button"
                    className="ug-btn ug-btn-outline ug-btn-sm"
                    onClick={() => setSearchQuery('')}
                  >
                    清空搜索
                  </button>
                </div>

                {searchResult.cards.length > 0 && (
                  <div className="ug-step-stack">
                    {searchResult.cards.map((hit, idx) => (
                      <div key={hit.id} className="ug-step-card">
                        <span className="ug-step-num tabular-nums">{idx + 1}</span>
                        <div className="ug-step-body">
                          <div className="ug-step-title">
                            <span>{hit.title}</span>
                            <span className="ug-scope-pill ug-scope-pill-xs">
                              {hit.chapterShortLabel}
                            </span>
                          </div>
                          <div className="ug-step-desc">{renderSegments(hit.segments)}</div>
                          {hit.action && (
                            <div className="ug-step-action-row">
                              <button
                                type="button"
                                className="ug-btn ug-btn-outline ug-btn-sm"
                                onClick={() => handleNavigate(hit.action!.target)}
                              >
                                {hit.action.label}
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {searchResult.prompts.length > 0 && (
                  <div className="ug-prompts-block">
                    <div className="ug-prompts-head">
                      <span className="ug-prompts-title">
                        💬 匹配的高频 @zp 话术（点一下即复制）
                      </span>
                    </div>
                    <div className="ug-prompts-grid">
                      {searchResult.prompts.map(renderPromptChip)}
                    </div>
                  </div>
                )}
              </>
            )
          ) : (
            <>
              <div className="ug-chap-intro">
                <div>
                  <h2 className="ug-chap-h2">{currentChapter.title}</h2>
                  <p className="ug-chap-sub">{currentChapter.subtitle}</p>
                </div>
                {currentChapter.id === 'start' && (
                  <span
                    className={`ug-progress-pill tabular-nums ${
                      viewModel.pendingCount === 0 ? 'is-done' : 'is-pending'
                    }`}
                    data-testid="guide-readiness-progress"
                  >
                    {viewModel.pendingCount === 0
                      ? `✓ ${viewModel.totalReadinessCount}/${viewModel.totalReadinessCount} 项全部就绪，可以直接开跑`
                      : `开箱进度 ${viewModel.doneCount}/${viewModel.totalReadinessCount} · 还有 ${viewModel.pendingCount} 项待完成`}
                  </span>
                )}
              </div>

              {currentChapter.id === 'start' ? (
                <div className="ug-ready-grid">
                  {viewModel.readinessCards.map((card) => (
                    <div
                      key={card.id}
                      className="ug-ready-card"
                      data-testid={`guide-card-${card.id}`}
                    >
                      <div>
                        <div className="ug-ready-card-top">
                          <span className="ug-ready-card-title">
                            <span aria-hidden="true">{card.icon}</span>
                            <span>{card.title}</span>
                          </span>
                          <span className={`ug-ready-badge ${card.done ? 'is-ok' : 'is-warn'}`}>
                            {card.done ? '已就绪' : card.degraded ? '待配置' : '待完成'}
                          </span>
                        </div>
                        <div
                          className={`ug-ready-status-line ${card.done ? 'is-ok' : 'is-warn'}`}
                        >
                          {card.statusText}
                        </div>
                        <p className="ug-ready-card-desc">{card.desc}</p>
                      </div>
                      <div className="ug-ready-card-foot">
                        <span className="ug-ready-footnote">实时本机状态 · 零外网打扰</span>
                        <button
                          type="button"
                          className={`ug-btn ${card.done ? 'ug-btn-outline' : 'ug-btn-ai'} ug-btn-sm`}
                          data-testid={`guide-cta-${card.id}`}
                          onClick={() => handleNavigate(card.target)}
                        >
                          {card.ctaLabel}
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="ug-step-stack">
                  {currentChapter.steps.map((step) => (
                    <div key={step.id} className="ug-step-card" data-testid={`guide-step-${step.id}`}>
                      <span className="ug-step-num tabular-nums">{step.num}</span>
                      <div className="ug-step-body">
                        <div className="ug-step-title">
                          <span>{step.title}</span>
                          {step.action && (
                            <button
                              type="button"
                              className="ug-btn ug-btn-outline ug-btn-sm"
                              data-testid={`guide-step-cta-${step.id}`}
                              onClick={() => handleNavigate(step.action!.target)}
                            >
                              {step.action.label}
                            </button>
                          )}
                        </div>
                        <div className="ug-step-desc">{renderSegments(step.segments)}</div>
                      </div>
                    </div>
                  ))}

                  {currentChapter.commissionCard && (
                    <div
                      className="ug-step-card is-commission"
                      data-testid="commission-quick-card"
                    >
                      <span className="ug-step-num is-commission">
                        {currentChapter.commissionCard.num}
                      </span>
                      <div className="ug-step-body">
                        <div className="ug-step-title">
                          <span>{currentChapter.commissionCard.title}</span>
                          {currentChapter.commissionCard.action && (
                            <button
                              type="button"
                              className="ug-btn ug-btn-outline ug-btn-sm"
                              data-testid="commission-quick-cta"
                              onClick={() =>
                                handleNavigate(currentChapter.commissionCard!.action!.target)
                              }
                            >
                              {currentChapter.commissionCard.action.label}
                            </button>
                          )}
                        </div>
                        <div className="ug-step-desc">
                          {renderSegments(currentChapter.commissionCard.segments)}
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {currentChapter.id === 'faq' && (
                <div className="ug-incident-bar" data-testid="guide-incident-bar">
                  <div>
                    <strong className="ug-incident-title">按上面排查完还没解决？</strong>
                    <div className="ug-incident-sub">
                      点右侧按钮一键附带本机脱敏诊断信息上报，研发同学最快定位处理。
                    </div>
                  </div>
                  <button
                    type="button"
                    className="ug-btn ug-btn-primary ug-btn-sm"
                    data-testid="guide-open-incident-btn"
                    onClick={() => handleNavigate({ kind: 'incident' })}
                  >
                    🐞 打开报障反馈 →
                  </button>
                </div>
              )}

              <div className="ug-prompts-block">
                <div className="ug-prompts-head">
                  <span className="ug-prompts-title">
                    💬 本章高频话术（点一下直接复制，粘贴发给 @zp）
                  </span>
                  <button
                    type="button"
                    className="ug-btn ug-btn-outline ug-btn-sm"
                    onClick={() => handleNavigate({ kind: 'bot', handle: 'zp' })}
                  >
                    去 @zp 对话框 →
                  </button>
                </div>
                <div className="ug-prompts-grid">
                  {currentChapter.prompts.map(renderPromptChip)}
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      {toastMessage && (
        <div className="ug-toast" role="status" aria-live="polite" data-testid="guide-toast">
          {toastMessage}
        </div>
      )}
    </div>
  )
}
