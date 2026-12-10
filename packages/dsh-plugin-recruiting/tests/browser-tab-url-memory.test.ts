import { describe, expect, it, vi } from 'vitest'
import {
  attachBrowserTabUrlMemory,
  BROWSER_TAB_URL_MEMORY_PREFIX,
  clearRememberedBrowserUrl,
  getBrowserTabUrlStorageKey,
  hasSensitiveQueryParams,
  isPersistableBrowserUrl,
  loadRememberedBrowserUrl,
  sanitizePersistableBrowserUrl,
  saveRememberedBrowserUrl,
  type BrowserTabMemoryChannel,
  type BrowserUrlMemoryWebviewTarget,
  type StorageLike
} from '../src/client/lib/browser-tab-url-memory.js'
import {
  resolveChannelInitialUrl,
  type WebviewNavigationEventLike
} from '../src/client/lib/channel-auto-sync.js'
import { getChannelDescriptor } from '../src/shared/channels.js'

function createMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>()
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value)
    },
    removeItem: (key) => {
      store.delete(key)
    }
  }
}

type WebviewNavListener = (event: Event & WebviewNavigationEventLike) => void

class FakeMemoryWebview implements BrowserUrlMemoryWebviewTarget {
  currentUrl = 'about:blank#lease-1'
  readonly listeners = new Map<string, Set<WebviewNavListener>>()
  readonly addSpy = vi.fn()
  readonly removeSpy = vi.fn()

  getURL(): string {
    return this.currentUrl
  }

  addEventListener(type: string, listener: WebviewNavListener): void {
    this.addSpy(type, listener)
    let bucket = this.listeners.get(type)
    if (!bucket) {
      bucket = new Set()
      this.listeners.set(type, bucket)
    }
    bucket.add(listener)
  }

  removeEventListener(type: string, listener: WebviewNavListener): void {
    this.removeSpy(type, listener)
    this.listeners.get(type)?.delete(listener)
  }

  emit(type: string, detail: WebviewNavigationEventLike = {}): void {
    const bucket = this.listeners.get(type)
    if (!bucket) return
    const ev = detail as Event & WebviewNavigationEventLike
    for (const fn of [...bucket]) {
      fn(ev)
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0
  }
}

describe('browser-tab-url-memory', () => {
  it('uses canonical localStorage keys zhiyu.recruiting.lastUrl.<channel> for all 6 browser channels', () => {
    const channels: readonly BrowserTabMemoryChannel[] = [
      'beisen',
      'zhiyu',
      'liepin',
      'boss',
      'zhilian',
      '51job'
    ]
    expect(BROWSER_TAB_URL_MEMORY_PREFIX).toBe('zhiyu.recruiting.lastUrl.')
    for (const ch of channels) {
      expect(getBrowserTabUrlStorageKey(ch)).toBe(`zhiyu.recruiting.lastUrl.${ch}`)
    }
  })

  it('accepts valid business URLs on each channel domain allowlist including benign query & hash routes', () => {
    expect(
      isPersistableBrowserUrl('beisen', 'https://cloud.italent.cn/Recruitment/CandidateList?jobId=42&page=2')
    ).toBe(true)
    expect(
      isPersistableBrowserUrl('beisen', 'https://cloud.italent.cn/index.html#/recruitment/resume?id=88')
    ).toBe(true)
    expect(isPersistableBrowserUrl('beisen', 'https://www.italent.cn/')).toBe(true)

    expect(isPersistableBrowserUrl('zhiyu', 'https://zhiyu.ciqtek.com/batches/batch_2026_01')).toBe(true)
    expect(isPersistableBrowserUrl('zhiyu', 'https://zhiyu.ciqtek.com/jobs?status=open&page=3')).toBe(true)

    expect(
      isPersistableBrowserUrl('liepin', 'https://lpt.liepin.com/resume/showresumedetail?res_id_encode=abc123')
    ).toBe(true)
    expect(isPersistableBrowserUrl('liepin', 'https://lpt.liepin.com/recommend?tab=new')).toBe(true)

    expect(isPersistableBrowserUrl('boss', 'https://www.zhipin.com/web/chat/recommend?ka=header')).toBe(true)
    expect(isPersistableBrowserUrl('boss', 'https://www.zhipin.com/web/chat/index')).toBe(true)

    expect(isPersistableBrowserUrl('zhilian', 'https://rd6.zhaopin.com/app/position?tab=online')).toBe(true)
    expect(
      isPersistableBrowserUrl('zhilian', 'https://rd6.zhaopin.com/candidate/recommend?cityCode=010')
    ).toBe(true)

    expect(
      isPersistableBrowserUrl('51job', 'https://ehire.51job.com/Candidate/SearchResume.aspx?page=2')
    ).toBe(true)
  })

  it('rejects cross-domain, spoofed domains, non-https schemes, credentials, and oversized URLs', () => {
    expect(isPersistableBrowserUrl('liepin', 'https://evil-liepin.com/recommend')).toBe(false)
    expect(isPersistableBrowserUrl('boss', 'https://www.zhipin.com.evil.com/web/chat/recommend')).toBe(false)
    expect(isPersistableBrowserUrl('beisen', 'https://www.zhipin.com/web/chat/recommend')).toBe(false)
    // Zhiyu allowlist is exact host (must NOT accept unrelated subdomains like sso.ciqtek.com)
    expect(isPersistableBrowserUrl('zhiyu', 'https://sso.ciqtek.com/dashboard')).toBe(false)
    expect(isPersistableBrowserUrl('zhiyu', 'https://other.ciqtek.com/batches/1')).toBe(false)

    // Non-https and internal browser URLs
    expect(isPersistableBrowserUrl('liepin', 'about:blank#lease-1')).toBe(false)
    expect(isPersistableBrowserUrl('liepin', 'chrome-error://chromewebdata/')).toBe(false)
    expect(isPersistableBrowserUrl('liepin', 'javascript:alert(1)')).toBe(false)
    expect(isPersistableBrowserUrl('liepin', 'file:///etc/passwd')).toBe(false)
    expect(isPersistableBrowserUrl('liepin', 'http://lpt.liepin.com/recommend')).toBe(false)

    // Explicit http:// origin works for local Zhiyu dev/test origin only
    expect(
      isPersistableBrowserUrl('zhiyu', 'http://127.0.0.1:3000/batches/b1', {
        origin: 'http://127.0.0.1:3000'
      })
    ).toBe(true)
    expect(
      isPersistableBrowserUrl('zhiyu', 'http://127.0.0.1:3001/batches/b1', {
        origin: 'http://127.0.0.1:3000'
      })
    ).toBe(false)

    // Embedded credentials & oversized URLs
    expect(isPersistableBrowserUrl('beisen', 'https://user:pass@cloud.italent.cn/Recruitment/Index')).toBe(
      false
    )
    expect(
      isPersistableBrowserUrl('beisen', `https://cloud.italent.cn/Recruitment/${'a'.repeat(2100)}`)
    ).toBe(false)
  })

  it('filters out login, SSO, OAuth, verification/captcha, and error pages across paths and hash routes', () => {
    const rejectedCases: ReadonlyArray<readonly [BrowserTabMemoryChannel, string]> = [
      ['beisen', 'https://www.italent.cn/Login'],
      ['beisen', 'https://login.italent.cn/sso'],
      ['beisen', 'https://passport.italent.cn/auth'],
      ['beisen', 'https://cloud.italent.cn/oauth/callback'],
      ['beisen', 'https://cloud.italent.cn/#/login'],
      ['beisen', 'https://cloud.italent.cn/errors/500'],
      ['zhiyu', 'https://zhiyu.ciqtek.com/login'],
      ['zhiyu', 'https://zhiyu.ciqtek.com/device'],
      ['zhiyu', 'https://zhiyu.ciqtek.com/device/activate'],
      ['zhiyu', 'https://zhiyu.ciqtek.com/auth/callback'],
      ['zhiyu', 'https://zhiyu.ciqtek.com/404'],
      ['liepin', 'https://passport.liepin.com/account/login'],
      ['liepin', 'https://lpt.liepin.com/login'],
      ['liepin', 'https://lpt.liepin.com/captcha/verify'],
      ['liepin', 'https://lpt.liepin.com/#/error'],
      ['boss', 'https://www.zhipin.com/web/user/'],
      ['boss', 'https://www.zhipin.com/web/user/safe/verify-slider'],
      ['boss', 'https://login.zhipin.com/'],
      ['zhilian', 'https://passport.zhaopin.com/login'],
      ['zhilian', 'https://i.zhaopin.com/'],
      ['zhilian', 'https://rd6.zhaopin.com/error/403'],
      ['51job', 'https://ehire.51job.com/MainLogin.aspx'],
      ['51job', 'https://ehire.51job.com/Error.aspx'],
      ['51job', 'https://login.51job.com/']
    ]

    for (const [channel, url] of rejectedCases) {
      expect(isPersistableBrowserUrl(channel, url), `${channel} should reject ${url}`).toBe(false)
    }
  })

  it('blocks URLs carrying sensitive query or hash parameters to prevent OAuth/SSO replay', () => {
    const sensitiveUrls: ReadonlyArray<readonly [BrowserTabMemoryChannel, string]> = [
      ['beisen', 'https://cloud.italent.cn/Recruitment/Index?ticket=ST-123456'],
      ['beisen', 'https://cloud.italent.cn/Recruitment/Index?token=abc987'],
      ['beisen', 'https://cloud.italent.cn/Recruitment/Index?access_token=xyz123'],
      ['beisen', 'https://cloud.italent.cn/Recruitment/Index?authCode=one-time-code'],
      ['beisen', 'https://cloud.italent.cn/#/recruitment?session=sess_123'],
      ['zhiyu', 'https://zhiyu.ciqtek.com/batches/b1?code=oauth_code_1&state=csrf_state_1'],
      ['zhiyu', 'https://zhiyu.ciqtek.com/batches/b1?x=sk_screening_testtoken12345678'],
      ['liepin', 'https://lpt.liepin.com/recommend?password=secret'],
      ['boss', 'https://www.zhipin.com/web/chat/recommend?sid=abc&nonce=xyz'],
      ['zhilian', 'https://rd6.zhaopin.com/app/position?signature=deadbeef'],
      ['51job', 'https://ehire.51job.com/Candidate/SearchResume.aspx?api_key=k123'],
      [
        'beisen',
        'https://cloud.italent.cn/Recruitment/Index?p=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk'
      ]
    ]

    for (const [channel, url] of sensitiveUrls) {
      expect(hasSensitiveQueryParams(url), `${url} must be flagged sensitive`).toBe(true)
      expect(sanitizePersistableBrowserUrl(channel, url), `${channel} must not persist ${url}`).toBeNull()
    }
  })

  it('persists, reloads, self-heals tampered storage entries, and clears remembered URLs', () => {
    const storage = createMemoryStorage()

    expect(
      saveRememberedBrowserUrl('beisen', 'https://cloud.italent.cn/Recruitment/CandidateList?page=2', {
        storage
      })
    ).toBe('https://cloud.italent.cn/Recruitment/CandidateList?page=2')
    expect(storage.store.get('zhiyu.recruiting.lastUrl.beisen')).toBe(
      'https://cloud.italent.cn/Recruitment/CandidateList?page=2'
    )
    expect(loadRememberedBrowserUrl('beisen', { storage })).toBe(
      'https://cloud.italent.cn/Recruitment/CandidateList?page=2'
    )

    // Attempting to save a sensitive or login URL MUST NOT overwrite existing valid remembered URL
    expect(
      saveRememberedBrowserUrl('beisen', 'https://cloud.italent.cn/Recruitment/Index?ticket=ST-999', {
        storage
      })
    ).toBeNull()
    expect(loadRememberedBrowserUrl('beisen', { storage })).toBe(
      'https://cloud.italent.cn/Recruitment/CandidateList?page=2'
    )

    // Tampered/corrupted localStorage value is ignored and auto-removed on read
    storage.store.set('zhiyu.recruiting.lastUrl.beisen', 'https://evil.example.com/phish?token=1')
    expect(loadRememberedBrowserUrl('beisen', { storage })).toBeNull()
    expect(storage.store.has('zhiyu.recruiting.lastUrl.beisen')).toBe(false)

    // Clear removes key cleanly
    saveRememberedBrowserUrl('liepin', 'https://lpt.liepin.com/recommend', { storage })
    expect(loadRememberedBrowserUrl('liepin', { storage })).toBe('https://lpt.liepin.com/recommend')
    clearRememberedBrowserUrl('liepin', { storage })
    expect(loadRememberedBrowserUrl('liepin', { storage })).toBeNull()
  })

  it('attaches to did-navigate, did-navigate-in-page, and did-finish-load, ignores subframes, and disposes cleanly', () => {
    const storage = createMemoryStorage()
    const webview = new FakeMemoryWebview()
    const onPersistedUrl = vi.fn()

    const handle = attachBrowserTabUrlMemory({
      channel: 'beisen',
      webview,
      storage,
      onPersistedUrl
    })

    expect(webview.listenerCount('did-navigate')).toBe(1)
    expect(webview.listenerCount('did-navigate-in-page')).toBe(1)
    expect(webview.listenerCount('did-finish-load')).toBe(1)

    // Valid main-frame navigation persists
    webview.currentUrl = 'https://cloud.italent.cn/Recruitment/Index'
    webview.emit('did-navigate', { url: 'https://cloud.italent.cn/Recruitment/Index', isMainFrame: true })
    expect(loadRememberedBrowserUrl('beisen', { storage })).toBe(
      'https://cloud.italent.cn/Recruitment/Index'
    )
    expect(onPersistedUrl).toHaveBeenCalledWith('https://cloud.italent.cn/Recruitment/Index')

    // Sub-frame navigation is ignored
    webview.emit('did-navigate-in-page', {
      url: 'https://cloud.italent.cn/widget/subframe',
      isMainFrame: false
    })
    expect(loadRememberedBrowserUrl('beisen', { storage })).toBe(
      'https://cloud.italent.cn/Recruitment/Index'
    )

    // SPA in-page main-frame navigation updates persisted URL
    webview.currentUrl = 'https://cloud.italent.cn/Recruitment/Interview?tab=today'
    webview.emit('did-navigate-in-page', {
      url: 'https://cloud.italent.cn/Recruitment/Interview?tab=today',
      isMainFrame: true
    })
    expect(loadRememberedBrowserUrl('beisen', { storage })).toBe(
      'https://cloud.italent.cn/Recruitment/Interview?tab=today'
    )

    // Navigating through an OAuth/ticket redirect does NOT overwrite remembered URL
    webview.currentUrl = 'https://cloud.italent.cn/Recruitment/Interview?ticket=ST-secret'
    webview.emit('did-finish-load')
    expect(loadRememberedBrowserUrl('beisen', { storage })).toBe(
      'https://cloud.italent.cn/Recruitment/Interview?tab=today'
    )

    // did-finish-load reads live webview.getURL() when event has no url field
    webview.currentUrl = 'https://cloud.italent.cn/Recruitment/Jobs'
    webview.emit('did-finish-load')
    expect(loadRememberedBrowserUrl('beisen', { storage })).toBe(
      'https://cloud.italent.cn/Recruitment/Jobs'
    )

    handle.dispose()
    expect(webview.listenerCount('did-navigate')).toBe(0)
    expect(webview.listenerCount('did-navigate-in-page')).toBe(0)
    expect(webview.listenerCount('did-finish-load')).toBe(0)
    expect(webview.removeSpy).toHaveBeenCalledTimes(3)

    // Events after dispose do nothing
    webview.currentUrl = 'https://cloud.italent.cn/Recruitment/AfterDispose'
    webview.emit('did-navigate', { url: webview.currentUrl })
    expect(loadRememberedBrowserUrl('beisen', { storage })).toBe(
      'https://cloud.italent.cn/Recruitment/Jobs'
    )
  })

  it('composes resolveChannelInitialUrl with rememberedUrl while preserving auth-expired login redirects', () => {
    const boss = getChannelDescriptor('boss')
    const liepin = getChannelDescriptor('liepin')
    const rememberedBoss = 'https://www.zhipin.com/web/chat/index'
    const rememberedLiepin = 'https://lpt.liepin.com/resume/list?page=2'

    // Verified human_gui prefers remembered URL over default homeUrl
    expect(
      resolveChannelInitialUrl(
        boss,
        {
          state: 'human_gui',
          accountName: '测试HR',
          accountId: 'acc-1',
          interventionKind: null,
          interventionCode: null,
          interventionReason: null
        },
        rememberedBoss
      )
    ).toBe(rememberedBoss)

    // Null status prefers remembered URL over homeUrl
    expect(resolveChannelInitialUrl(liepin, null, rememberedLiepin)).toBe(rememberedLiepin)
    expect(resolveChannelInitialUrl(liepin, null, null)).toBe(liepin.homeUrl)

    // Logged out / auth expired still routes directly to loginUrl
    expect(
      resolveChannelInitialUrl(
        boss,
        {
          state: 'logged_out',
          interventionKind: null,
          interventionCode: null,
          interventionReason: null
        },
        rememberedBoss
      )
    ).toBe(boss.loginUrl)

    // BOSS disk-hydrated unverified still routes through loginUrl
    expect(
      resolveChannelInitialUrl(
        boss,
        {
          state: 'human_gui',
          accountName: null,
          accountId: null,
          interventionKind: null,
          interventionCode: null,
          interventionReason: null
        },
        rememberedBoss
      )
    ).toBe(boss.loginUrl)
  })

  it('remembers safe commission.ciqtek.com business hash routes and strictly blocks device auth codes, OneID redirects, and foreign domains', () => {
    expect(
      sanitizePersistableBrowserUrl('commission', 'https://commission.ciqtek.com/#batches')
    ).toBe('https://commission.ciqtek.com/#batches')
    expect(
      sanitizePersistableBrowserUrl('commission', 'https://commission.ciqtek.com/#batch/b-2026-12')
    ).toBe('https://commission.ciqtek.com/#batch/b-2026-12')
    expect(
      sanitizePersistableBrowserUrl('commission', 'https://commission.ciqtek.com/#check/c-99')
    ).toBe('https://commission.ciqtek.com/#check/c-99')

    // Must NEVER persist one-time device authorization code in hash query
    expect(
      sanitizePersistableBrowserUrl('commission', 'https://commission.ciqtek.com/#agents?code=ABCDE12345')
    ).toBeNull()
    // Must NEVER persist OneID auth start/callback or foreign domains
    expect(
      sanitizePersistableBrowserUrl('commission', 'https://commission.ciqtek.com/auth/oneid/start')
    ).toBeNull()
    expect(
      sanitizePersistableBrowserUrl('commission', 'https://commission.ciqtek.com/auth/oneid/callback?code=xyz&state=s1')
    ).toBeNull()
    expect(
      sanitizePersistableBrowserUrl('commission', 'https://oneid.ciqtek.com/oauth2/authorize')
    ).toBeNull()
    expect(
      sanitizePersistableBrowserUrl('commission', 'https://zhiyu.ciqtek.com/batches/123')
    ).toBeNull()
  })
})
