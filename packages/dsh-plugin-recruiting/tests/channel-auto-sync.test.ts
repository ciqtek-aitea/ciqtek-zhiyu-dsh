import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attachChannelWebviewAutoSync,
  attachLiepinWebviewAutoSync,
  DEFAULT_AUTO_SYNC_COOLDOWN_MS,
  DEFAULT_AUTO_SYNC_DEBOUNCE_MS,
  formatChannelSyncStatus,
  formatLiepinSyncStatus,
  formatSyncTimeHms,
  isAutoSyncEligibleChannelUrl,
  isAutoSyncEligibleLiepinUrl,
  isSilentAutoSyncError,
  isTransportAutoSyncError,
  resolveChannelInitialUrl,
  shouldAutoRedirectWebviewToLogin,
  shouldTriggerAutoSync,
  type AutoSyncWebviewTarget,
  type WebviewNavigationEventLike
} from '../src/client/lib/channel-auto-sync.js'
import { getChannelDescriptor } from '../src/shared/channels.js'
import type { ChannelSessionStatus } from '../src/shared/types.js'

type WebviewListener = (event: Event & WebviewNavigationEventLike) => void

class FakeWebview implements AutoSyncWebviewTarget {
  src = 'about:blank#lease-1'
  currentUrl = 'about:blank#lease-1'
  readonly listeners = new Map<string, Set<WebviewListener>>()
  readonly addSpy = vi.fn()
  readonly removeSpy = vi.fn()

  getURL(): string {
    return this.currentUrl
  }

  getAttribute(name: string): string | null {
    return name === 'src' ? this.src : null
  }

  addEventListener(type: string, listener: WebviewListener): void {
    this.addSpy(type, listener)
    let bucket = this.listeners.get(type)
    if (!bucket) {
      bucket = new Set()
      this.listeners.set(type, bucket)
    }
    bucket.add(listener)
  }

  removeEventListener(type: string, listener: WebviewListener): void {
    this.removeSpy(type, listener)
    this.listeners.get(type)?.delete(listener)
  }

  emit(type: string, detail: WebviewNavigationEventLike = {}): void {
    const bucket = this.listeners.get(type)
    if (!bucket) return
    const event = detail as Event & WebviewNavigationEventLike
    for (const fn of [...bucket]) {
      fn(event)
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0
  }
}

describe('channel-auto-sync (Liepin webview one-way auto sync)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-06T23:30:00+08:00'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('filters Liepin URLs: accepts post-login liepin.com pages and rejects login/passport/account/foreign URLs', () => {
    expect(isAutoSyncEligibleLiepinUrl('https://lpt.liepin.com/recommend')).toBe(true)
    expect(isAutoSyncEligibleLiepinUrl('https://lpt.liepin.com/')).toBe(true)
    expect(isAutoSyncEligibleLiepinUrl('https://lpt.liepin.com/workbench?tab=jobs')).toBe(true)
    expect(isAutoSyncEligibleLiepinUrl('https://www.liepin.com/home')).toBe(true)
    expect(isAutoSyncEligibleLiepinUrl('https://liepin.com/resume/list')).toBe(true)

    expect(isAutoSyncEligibleLiepinUrl('https://lpt.liepin.com/login')).toBe(false)
    expect(isAutoSyncEligibleLiepinUrl('https://lpt.liepin.com/user/login?from=home')).toBe(false)
    expect(isAutoSyncEligibleLiepinUrl('https://lpt.liepin.com/passport/auth')).toBe(false)
    expect(isAutoSyncEligibleLiepinUrl('https://lpt.liepin.com/account/signin')).toBe(false)
    expect(isAutoSyncEligibleLiepinUrl('https://lpt.liepin.com/#/login')).toBe(false)
    expect(isAutoSyncEligibleLiepinUrl('https://passport.liepin.com/account/login')).toBe(false)
    expect(isAutoSyncEligibleLiepinUrl('https://login.liepin.com/')).toBe(false)
    expect(isAutoSyncEligibleLiepinUrl('https://account.liepin.com/')).toBe(false)
    expect(isAutoSyncEligibleLiepinUrl('about:blank#lease-1')).toBe(false)
    expect(isAutoSyncEligibleLiepinUrl('https://evil-liepin.com/recommend')).toBe(false)
    expect(isAutoSyncEligibleLiepinUrl('https://example.com/recommend')).toBe(false)
    expect(isAutoSyncEligibleLiepinUrl('')).toBe(false)
  })

  it('debounces did-navigate + did-finish-load + did-navigate-in-page and enforces same-URL cooldown', async () => {
    const webview = new FakeWebview()
    const onTriggerSync = vi.fn().mockResolvedValue(undefined)

    const handle = attachLiepinWebviewAutoSync({
      webview,
      debounceMs: DEFAULT_AUTO_SYNC_DEBOUNCE_MS,
      cooldownMs: DEFAULT_AUTO_SYNC_COOLDOWN_MS,
      canSync: () => true,
      onTriggerSync
    })

    expect(webview.listenerCount('did-finish-load')).toBe(1)
    expect(webview.listenerCount('did-navigate')).toBe(1)
    expect(webview.listenerCount('did-navigate-in-page')).toBe(1)

    // Rapid sequence on same page should coalesce into a single debounced sync
    webview.currentUrl = 'https://lpt.liepin.com/recommend'
    webview.emit('did-navigate', { url: 'https://lpt.liepin.com/recommend?t=1' })
    await vi.advanceTimersByTimeAsync(400)
    expect(onTriggerSync).not.toHaveBeenCalled()

    webview.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(799)
    expect(onTriggerSync).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(onTriggerSync).toHaveBeenCalledTimes(1)
    expect(onTriggerSync).toHaveBeenCalledWith('https://lpt.liepin.com/recommend')

    // Re-firing same URL within 15s cooldown is suppressed
    await vi.advanceTimersByTimeAsync(5_000)
    webview.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(onTriggerSync).toHaveBeenCalledTimes(1)

    // Navigating to a different eligible SPA route triggers immediately after debounce
    webview.currentUrl = 'https://lpt.liepin.com/candidates'
    webview.emit('did-navigate-in-page', {
      url: 'https://lpt.liepin.com/candidates',
      isMainFrame: true
    })
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_SYNC_DEBOUNCE_MS)
    expect(onTriggerSync).toHaveBeenCalledTimes(2)
    expect(onTriggerSync).toHaveBeenLastCalledWith('https://lpt.liepin.com/candidates')

    // Sub-frame in-page navigation is ignored
    webview.emit('did-navigate-in-page', {
      url: 'https://lpt.liepin.com/widget',
      isMainFrame: false
    })
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_SYNC_DEBOUNCE_MS)
    expect(onTriggerSync).toHaveBeenCalledTimes(2)

    // After cooldown expires for /recommend, re-entering /recommend syncs again
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_SYNC_COOLDOWN_MS)
    webview.currentUrl = 'https://lpt.liepin.com/recommend'
    webview.emit('did-navigate', { url: 'https://lpt.liepin.com/recommend' })
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_SYNC_DEBOUNCE_MS)
    expect(onTriggerSync).toHaveBeenCalledTimes(3)

    handle.dispose()
  })

  it('skips auto-sync while AI locked or syncing, and cancels pending timers if redirected to login', async () => {
    const webview = new FakeWebview()
    const onTriggerSync = vi.fn().mockResolvedValue(undefined)
    let isAiLocked = true
    let syncing = false

    const handle = attachLiepinWebviewAutoSync({
      webview,
      debounceMs: 800,
      cooldownMs: 15_000,
      canSync: () => !isAiLocked && !syncing,
      onTriggerSync
    })

    // While AI locked, navigation does not schedule sync
    webview.currentUrl = 'https://lpt.liepin.com/recommend'
    webview.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(onTriggerSync).not.toHaveBeenCalled()

    // Unlock, schedule sync, then lock again before debounce fires -> skipped
    isAiLocked = false
    webview.emit('did-navigate', { url: 'https://lpt.liepin.com/recommend' })
    await vi.advanceTimersByTimeAsync(300)
    isAiLocked = true
    await vi.advanceTimersByTimeAsync(600)
    expect(onTriggerSync).not.toHaveBeenCalled()

    // Unlock, schedule sync, then redirect to login page before debounce fires -> cancelled
    isAiLocked = false
    webview.emit('did-navigate', { url: 'https://lpt.liepin.com/recommend' })
    await vi.advanceTimersByTimeAsync(300)
    webview.currentUrl = 'https://passport.liepin.com/login'
    webview.emit('did-navigate', { url: 'https://passport.liepin.com/login' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(onTriggerSync).not.toHaveBeenCalled()

    // While syncing is already in progress, auto-sync is skipped
    syncing = true
    webview.currentUrl = 'https://lpt.liepin.com/workbench'
    webview.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(1_000)
    expect(onTriggerSync).not.toHaveBeenCalled()

    handle.dispose()
  })

  it('removes all webview listeners and cancels pending debounce timer on unmount dispose()', async () => {
    const webview = new FakeWebview()
    const onTriggerSync = vi.fn().mockResolvedValue(undefined)

    const handle = attachLiepinWebviewAutoSync({
      webview,
      debounceMs: 800,
      cooldownMs: 15_000,
      canSync: () => true,
      onTriggerSync
    })

    webview.currentUrl = 'https://lpt.liepin.com/recommend'
    webview.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(300)

    // Unmount before debounce fires
    handle.dispose()

    expect(webview.listenerCount('did-finish-load')).toBe(0)
    expect(webview.listenerCount('did-navigate')).toBe(0)
    expect(webview.listenerCount('did-navigate-in-page')).toBe(0)
    expect(webview.removeSpy).toHaveBeenCalledTimes(3)

    // Advancing timer after dispose MUST NOT fire sync
    await vi.advanceTimersByTimeAsync(2_000)
    expect(onTriggerSync).not.toHaveBeenCalled()

    // Subsequent events after dispose do nothing
    webview.emit('did-navigate', { url: 'https://lpt.liepin.com/jobs' })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(onTriggerSync).not.toHaveBeenCalled()
  })

  it('swallows rejected auto-sync promises safely without throwing', async () => {
    const webview = new FakeWebview()
    const onTriggerSync = vi.fn().mockRejectedValue(new Error('LIEPIN_COOKIES_INCOMPLETE'))

    const handle = attachLiepinWebviewAutoSync({
      webview,
      debounceMs: 800,
      cooldownMs: 15_000,
      canSync: () => true,
      onTriggerSync
    })

    webview.currentUrl = 'https://lpt.liepin.com/recommend'
    webview.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(800)

    expect(onTriggerSync).toHaveBeenCalledTimes(1)
    handle.dispose()
  })

  it('formats top-bar sync status text and classifies silent auto-sync errors', () => {
    const syncedIso = '2026-12-06T15:24:09.000Z'
    const expectedHms = formatSyncTimeHms(syncedIso)
    expect(expectedHms).toMatch(/^\d{2}:\d{2}:\d{2}$/)

    const syncedStatus: ChannelSessionStatus = {
      platform: 'liepin',
      state: 'human_gui',
      accountName: '朱鹏',
      accountId: 'acc-1',
      companyName: '国仪量子',
      quotaSummary: {
        chatCredits: 10,
        resumeViewCredits: 30,
        activeJobCount: 3,
        rawSummary: '30 简历点',
        checkedAt: syncedIso
      },
      interventionReason: null,
      interventionCode: null,
      aiStartedAt: null,
      lastSyncedAt: syncedIso,
      officialViewLocked: false,
      protocolAllowed: false,
      sessionTurnActive: false,
      updatedAt: syncedIso
    }

    const syncedDisplay = formatLiepinSyncStatus(syncedStatus, false)
    expect(syncedDisplay.synced).toBe(true)
    expect(syncedDisplay.text).toBe(`已同步 · 朱鹏 · ${expectedHms}`)

    const unsyncedDisplay = formatLiepinSyncStatus(
      { ...syncedStatus, state: 'logged_out', lastSyncedAt: null },
      false
    )
    expect(unsyncedDisplay.synced).toBe(false)
    expect(unsyncedDisplay.text).toBe('未同步 / 请扫码后自动同步')

    const syncingDisplay = formatLiepinSyncStatus(syncedStatus, true)
    expect(syncingDisplay.text).toBe('单向同步中…')

    const warningDisplay = formatLiepinSyncStatus(
      {
        ...syncedStatus,
        workspaceWarning: { code: 'LOGIN_IDENTITY_MISMATCH', message: '登录账号与工作区绑定账号不一致' }
      },
      false
    )
    expect(warningDisplay.synced).toBe(false)
    expect(warningDisplay.text).toContain('LOGIN_IDENTITY_MISMATCH')

    expect(isSilentAutoSyncError(Object.assign(new Error('missing'), { code: 'LIEPIN_COOKIES_INCOMPLETE' }))).toBe(true)
    expect(
      isSilentAutoSyncError(Object.assign(new Error('locked'), { code: 'CHANNEL_LOCKED_BY_AI_SESSION' }))
    ).toBe(true)
    expect(isSilentAutoSyncError(new Error('缺少猎聘登录态核心 Cookie'))).toBe(true)
    expect(isSilentAutoSyncError(new Error('HTTP 500 Internal Server Error'))).toBe(false)
  })

  it('shouldTriggerAutoSync strictly returns false when channel is ai_running, syncing_to_ai, pausing_ai, officialViewLocked, or sessionTurnActive', () => {
    expect(
      shouldTriggerAutoSync({ state: 'logged_out', officialViewLocked: false, sessionTurnActive: false })
    ).toBe(true)
    expect(
      shouldTriggerAutoSync({ state: 'human_gui', officialViewLocked: false, sessionTurnActive: false })
    ).toBe(true)
    expect(
      shouldTriggerAutoSync({ state: 'ai_running', officialViewLocked: true, sessionTurnActive: false })
    ).toBe(false)
    expect(
      shouldTriggerAutoSync({ state: 'syncing_to_ai', officialViewLocked: true, sessionTurnActive: false })
    ).toBe(false)
    expect(
      shouldTriggerAutoSync({ state: 'pausing_ai', officialViewLocked: true, sessionTurnActive: false })
    ).toBe(false)
    expect(
      shouldTriggerAutoSync({ state: 'human_gui', officialViewLocked: false, sessionTurnActive: true })
    ).toBe(false)
    expect(
      shouldTriggerAutoSync({ state: 'human_gui', officialViewLocked: true, sessionTurnActive: false })
    ).toBe(false)
  })

  it('uses official BOSS recruiter workbench route as homeUrl and validates auto-sync eligibility', () => {
    const boss = getChannelDescriptor('boss')
    expect(boss.homeUrl).toBe('https://www.zhipin.com/web/chat/recommend')
    expect(boss.loginUrl).toBe('https://www.zhipin.com/web/user/')
    expect(isAutoSyncEligibleChannelUrl('boss', boss.homeUrl)).toBe(true)
    expect(isAutoSyncEligibleChannelUrl('boss', boss.loginUrl)).toBe(false)
  })

  it('resolveChannelInitialUrl returns loginUrl when logged out or auth expired, and homeUrl otherwise', () => {
    const boss = getChannelDescriptor('boss')

    expect(
      resolveChannelInitialUrl(boss, {
        state: 'logged_out',
        interventionKind: null,
        interventionCode: null,
        interventionReason: null
      })
    ).toBe(boss.loginUrl)

    expect(
      resolveChannelInitialUrl(boss, {
        state: 'intervention_required',
        interventionKind: 'risk_or_auth',
        interventionCode: 'BOSS_SESSION_INVALID',
        interventionReason: 'BOSS直聘登录态已失效，请重新扫码登录'
      })
    ).toBe(boss.loginUrl)

    expect(
      resolveChannelInitialUrl(boss, {
        state: 'intervention_required',
        interventionKind: 'risk_or_auth',
        interventionCode: 'ZHILIAN_AUTH_EXPIRED',
        interventionReason: null
      })
    ).toBe(boss.loginUrl)

    expect(
      resolveChannelInitialUrl(boss, {
        state: 'intervention_required',
        interventionKind: 'risk_or_auth',
        interventionCode: null,
        interventionReason: '检测到登录态已过期，请重新登录'
      })
    ).toBe(boss.loginUrl)

    expect(
      resolveChannelInitialUrl(boss, {
        state: 'human_gui',
        accountName: null,
        accountId: null,
        interventionKind: null,
        interventionCode: null,
        interventionReason: null
      })
    ).toBe(boss.loginUrl)

    expect(
      resolveChannelInitialUrl(boss, {
        state: 'human_gui',
        accountName: '朱鹏',
        accountId: '123',
        interventionKind: null,
        interventionCode: null,
        interventionReason: null
      })
    ).toBe(boss.homeUrl)

    expect(
      resolveChannelInitialUrl(boss, {
        state: 'intervention_required',
        interventionKind: 'risk_or_auth',
        interventionCode: 'LIEPIN_RISK_BLOCKED',
        interventionReason: '触发安全验证，请人工完成滑块验证'
      })
    ).toBe(boss.homeUrl)

    expect(resolveChannelInitialUrl(boss, undefined)).toBe(boss.homeUrl)
    expect(resolveChannelInitialUrl(boss, null)).toBe(boss.homeUrl)
  })

  it('retries on the same eligible Zhilian business URL when initial auto-sync returns false, then applies 15s cooldown after retry succeeds', async () => {
    const webview = new FakeWebview()
    let calls = 0
    const onTriggerSync = vi.fn(async () => {
      calls += 1
      // First attempt fails (e.g. Zhilian SPA has not written at/rt cookies yet), second attempt succeeds
      return calls >= 2
    })

    const handle = attachChannelWebviewAutoSync({
      platform: 'zhilian',
      webview,
      debounceMs: DEFAULT_AUTO_SYNC_DEBOUNCE_MS,
      cooldownMs: DEFAULT_AUTO_SYNC_COOLDOWN_MS,
      canSync: () => true,
      onTriggerSync
    })

    webview.currentUrl = 'https://rd6.zhaopin.com/app/position'
    webview.emit('did-finish-load', { url: 'https://rd6.zhaopin.com/app/position' })

    // Initial attempt fires after 800ms debounce and returns false -> no cooldown recorded
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_SYNC_DEBOUNCE_MS)
    expect(onTriggerSync).toHaveBeenCalledTimes(1)
    expect(onTriggerSync).toHaveBeenLastCalledWith('https://rd6.zhaopin.com/app/position')

    // Bounded retry #1 fires after 2000ms and succeeds
    await vi.advanceTimersByTimeAsync(1_999)
    expect(onTriggerSync).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(onTriggerSync).toHaveBeenCalledTimes(2)

    // No further retries scheduled after success
    await vi.advanceTimersByTimeAsync(12_000)
    expect(onTriggerSync).toHaveBeenCalledTimes(2)

    // Re-firing same URL within 15s cooldown after success IS suppressed
    webview.emit('did-finish-load', { url: 'https://rd6.zhaopin.com/app/position' })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(onTriggerSync).toHaveBeenCalledTimes(2)

    // After 15s cooldown expires, same URL can sync again
    await vi.advanceTimersByTimeAsync(5_000)
    webview.emit('did-finish-load', { url: 'https://rd6.zhaopin.com/app/position' })
    await vi.advanceTimersByTimeAsync(DEFAULT_AUTO_SYNC_DEBOUNCE_MS)
    expect(onTriggerSync).toHaveBeenCalledTimes(3)

    handle.dispose()
  })

  it('caps bounded auto-sync retries at 2000ms/4000ms/8000ms (max 3 retries) and cancels immediately on lock, navigation away, or dispose', async () => {
    const webview = new FakeWebview()
    const onTriggerSync = vi.fn(async () => false)
    let allowed = true

    const handle = attachChannelWebviewAutoSync({
      platform: 'zhilian',
      webview,
      debounceMs: 800,
      cooldownMs: 15_000,
      canSync: () => allowed,
      onTriggerSync
    })

    webview.currentUrl = 'https://rd6.zhaopin.com/app/position'
    webview.emit('did-finish-load')

    // Initial (800ms) + retry 1 (+2000ms) + retry 2 (+4000ms) + retry 3 (+8000ms) = 4 total calls
    await vi.advanceTimersByTimeAsync(800)
    expect(onTriggerSync).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(onTriggerSync).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(onTriggerSync).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(8_000)
    expect(onTriggerSync).toHaveBeenCalledTimes(4)

    // No 5th attempt even after waiting longer
    await vi.advanceTimersByTimeAsync(30_000)
    expect(onTriggerSync).toHaveBeenCalledTimes(4)

    // Trigger again, then cancel via lock before 2000ms retry fires
    webview.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(800)
    expect(onTriggerSync).toHaveBeenCalledTimes(5)
    allowed = false
    await vi.advanceTimersByTimeAsync(10_000)
    expect(onTriggerSync).toHaveBeenCalledTimes(5)

    // Unlock, trigger again, then navigate to login URL before retry fires -> cancelled
    allowed = true
    webview.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(800)
    expect(onTriggerSync).toHaveBeenCalledTimes(6)
    webview.currentUrl = 'https://passport.zhaopin.com/login'
    webview.emit('did-navigate', { url: 'https://passport.zhaopin.com/login' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(onTriggerSync).toHaveBeenCalledTimes(6)

    handle.dispose()
  })

  it('surfaces non-silent auto-sync hints visibly in formatChannelSyncStatus text and checks live auth-expired redirect guard', () => {
    const unsyncedWithHint = formatChannelSyncStatus('zhilian', undefined, false, 'CLI 执行失败')
    expect(unsyncedWithHint.synced).toBe(false)
    expect(unsyncedWithHint.text).toContain('CLI 执行失败')
    expect(unsyncedWithHint.title).toContain('CLI 执行失败')

    const boss = getChannelDescriptor('boss')
    const humanGui = {
      state: 'human_gui' as const,
      interventionKind: null,
      interventionCode: null,
      interventionReason: null
    }
    const loggedOut = {
      state: 'logged_out' as const,
      interventionKind: null,
      interventionCode: null,
      interventionReason: null
    }
    const bossAuthExpired = {
      state: 'intervention_required' as const,
      interventionKind: 'risk_or_auth' as const,
      interventionCode: 'BOSS_SESSION_INVALID',
      interventionReason: 'BOSS直聘登录态已失效'
    }

    // Live expiration from human_gui -> logged_out or auth-expired intervention on workbench triggers redirect
    expect(
      shouldAutoRedirectWebviewToLogin(boss, humanGui, loggedOut, 'https://www.zhipin.com/web/chat/recommend')
    ).toBe(true)
    expect(
      shouldAutoRedirectWebviewToLogin(
        boss,
        humanGui,
        bossAuthExpired,
        'https://www.zhipin.com/web/chat/recommend'
      )
    ).toBe(true)

    // Already on loginUrl -> never redirect
    expect(
      shouldAutoRedirectWebviewToLogin(boss, humanGui, loggedOut, 'https://www.zhipin.com/web/user/')
    ).toBe(false)

    // Fresh login flow (still logged_out -> logged_out) -> never kick user away from business URL
    expect(
      shouldAutoRedirectWebviewToLogin(boss, loggedOut, loggedOut, 'https://www.zhipin.com/web/chat/recommend')
    ).toBe(false)
  })
})

describe('Item #215: client auto-sync transport-failure cooldown vs incomplete-cookie retries', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-11T16:30:00+08:00'))
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('classifies transport/network/timeout/busy errors distinctly from incomplete-cookie errors', () => {
    expect(isTransportAutoSyncError({ code: 'LIEPIN_TRANSPORT_FAILED', message: '网络异常' })).toBe(true)
    expect(isTransportAutoSyncError({ code: 'FIFTYONEJOB_NETWORK_FAILED', message: 'timeout' })).toBe(true)
    expect(isTransportAutoSyncError({ code: 'CLI_TIMEOUT', message: 'CLI_TIMEOUT' })).toBe(true)
    expect(isTransportAutoSyncError({ code: 'ACCOUNT_BUSY', message: '账号锁被占用' })).toBe(true)
    expect(isTransportAutoSyncError(new Error('getaddrinfo ENOTFOUND api-h.liepin.com'))).toBe(true)

    expect(isTransportAutoSyncError({ code: 'LIEPIN_COOKIES_INCOMPLETE', message: '缺少核心 Cookie' })).toBe(
      false
    )
    expect(isTransportAutoSyncError({ code: 'AUTH_REQUIRED', message: '未登录' })).toBe(false)
  })

  it('records cooldown and skips [2s, 4s, 8s] retry storm on transport failure while keeping incomplete-cookie retries', async () => {
    const webview = new FakeWebview()
    const onTriggerTransportCooldown = vi.fn().mockResolvedValue('cooldown' as const)

    const h1 = attachChannelWebviewAutoSync({
      platform: 'liepin',
      webview,
      debounceMs: 800,
      cooldownMs: 15_000,
      canSync: () => true,
      onTriggerSync: onTriggerTransportCooldown
    })

    webview.currentUrl = 'https://lpt.liepin.com/recommend'
    webview.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(800)
    expect(onTriggerTransportCooldown).toHaveBeenCalledTimes(1)

    // Advancing through [2s, 4s, 8s] MUST NOT fire any retries
    await vi.advanceTimersByTimeAsync(14_000)
    expect(onTriggerTransportCooldown).toHaveBeenCalledTimes(1)

    // Re-emitting same URL within 15s cooldown is also suppressed
    webview.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(800)
    expect(onTriggerTransportCooldown).toHaveBeenCalledTimes(1)
    h1.dispose()

    // Thrown transport error also triggers cooldown (zero retry storm)
    const webview2 = new FakeWebview()
    const transportErr = Object.assign(new Error('getaddrinfo ENOTFOUND api-h.liepin.com'), {
      code: 'LIEPIN_TRANSPORT_FAILED'
    })
    const onTriggerTransportThrow = vi.fn().mockRejectedValue(transportErr)
    const h2 = attachChannelWebviewAutoSync({
      platform: 'liepin',
      webview: webview2,
      debounceMs: 800,
      cooldownMs: 15_000,
      canSync: () => true,
      onTriggerSync: onTriggerTransportThrow
    })
    webview2.currentUrl = 'https://lpt.liepin.com/recommend'
    webview2.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(800)
    expect(onTriggerTransportThrow).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(14_000)
    expect(onTriggerTransportThrow).toHaveBeenCalledTimes(1)
    h2.dispose()

    // Incomplete-cookie failure ('retry' / false) STILL performs bounded [2s, 4s, 8s] retries
    const webview3 = new FakeWebview()
    const onTriggerIncomplete = vi.fn().mockResolvedValue('retry' as const)
    const h3 = attachChannelWebviewAutoSync({
      platform: 'liepin',
      webview: webview3,
      debounceMs: 800,
      cooldownMs: 15_000,
      canSync: () => true,
      onTriggerSync: onTriggerIncomplete
    })
    webview3.currentUrl = 'https://lpt.liepin.com/recommend'
    webview3.emit('did-finish-load')
    await vi.advanceTimersByTimeAsync(800)
    expect(onTriggerIncomplete).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(onTriggerIncomplete).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(4_000)
    expect(onTriggerIncomplete).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(8_000)
    expect(onTriggerIncomplete).toHaveBeenCalledTimes(4)
    h3.dispose()
  })
})
