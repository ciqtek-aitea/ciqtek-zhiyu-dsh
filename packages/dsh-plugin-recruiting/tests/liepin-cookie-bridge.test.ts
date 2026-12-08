import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  filterAndNormalizeLiepinCookies,
  normalizeChromeUserAgent,
  syncBrowserSnapshotToLiepinFile,
  validateLiepinAuthCookies,
  writeLiepinSessionAtomically,
  type ElectronCookieLike
} from '../src/host/services/liepin-cookie-bridge.js'
import {
  browserCookieSnapshotSchema,
  browserSessionSnapshotSchema
} from '../src/shared/schemas.js'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'dsh-lp-bridge-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await fs.rm(dir, { recursive: true, force: true })
  }
})

describe('liepin-cookie-bridge (strictly one-way Browser -> Protocol)', () => {
  it('filters *.liepin.com, enforces CHIPS first-party partition, drops expired/foreign/invalid cookies', () => {
    const now = Date.parse('2026-12-06T12:00:00Z')
    const raw: ElectronCookieLike[] = [
      {
        name: 'UniqueKey',
        value: 'uk-123',
        domain: '.liepin.com',
        path: '/',
        secure: true,
        httpOnly: true
      },
      {
        name: 'XSRF-TOKEN',
        value: 'xsrf-abc',
        domain: 'lpt.liepin.com',
        path: '/',
        hostOnly: true,
        secure: true,
        httpOnly: false
      },
      // Valid first-party CHIPS cookie
      {
        name: '__Secure-chips',
        value: 'chips-ok',
        domain: 'lpt.liepin.com',
        path: '/',
        secure: true,
        httpOnly: true,
        partitioned: true,
        partitionKey: { topLevelSite: 'https://liepin.com', hasCrossSiteAncestor: false }
      },
      // Cross-site CHIPS cookie -> MUST reject
      {
        name: '__Secure-cross',
        value: 'bad',
        domain: 'lpt.liepin.com',
        path: '/',
        secure: true,
        partitioned: true,
        partitionKey: { topLevelSite: 'https://evil.example', hasCrossSiteAncestor: true }
      },
      // Foreign domain -> MUST reject
      {
        name: 'SID',
        value: 'foreign',
        domain: '.google.com',
        path: '/',
        secure: true,
        httpOnly: true
      },
      // Expired cookie -> MUST reject
      {
        name: 'old_cookie',
        value: 'expired',
        domain: '.liepin.com',
        path: '/',
        expirationDate: Math.floor(now / 1000) - 60
      }
    ]

    const normalized = filterAndNormalizeLiepinCookies(raw, now)
    expect(normalized.map((c) => c.name)).toEqual(['UniqueKey', 'XSRF-TOKEN', '__Secure-chips'])
    expect(normalized[2].partitionKey).toEqual({
      topLevelSite: 'https://liepin.com',
      hasCrossSiteAncestor: false
    })

    const validation = validateLiepinAuthCookies(normalized)
    expect(validation.valid).toBe(true)
    expect(validation.matchedAuthCookieNames).toEqual(['UniqueKey'])
    expect(validation.hasReadableXsrfToken).toBe(true)
  })

  it('rejects HttpOnly XSRF-TOKEN or missing core auth cookie', () => {
    const onlyHttpOnlyXsrf = filterAndNormalizeLiepinCookies([
      { name: 'UniqueKey', value: 'uk-1', domain: '.liepin.com', httpOnly: true },
      { name: 'XSRF-TOKEN', value: 'x-1', domain: 'lpt.liepin.com', httpOnly: true }
    ])
    const res = validateLiepinAuthCookies(onlyHttpOnlyXsrf)
    expect(res.valid).toBe(false)
    expect(res.hasAuthCookie).toBe(true)
    expect(res.hasReadableXsrfToken).toBe(false)
  })

  it('strips Electron and DSH desktop wrapper tokens from User-Agent', () => {
    const cleaned = normalizeChromeUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) deepseek-harness/0.2.3 Chrome/134.0.0.0 Electron/35.2.1 Safari/537.36'
    )
    expect(cleaned).not.toContain('Electron/')
    expect(cleaned).not.toContain('deepseek-harness/')
    expect(cleaned).toContain('Chrome/134.0.0.0')
  })

  it('writes 0600 session file atomically from BrowserSessionSnapshot and blocks symlinks or git repos', async () => {
    const dir = await makeTempDir()
    const target = path.join(dir, 'sessions', 'liepin.json')

    const result = await syncBrowserSnapshotToLiepinFile({
      snapshot: {
        url: 'https://lpt.liepin.com/recommend',
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) dsh-desktop/1.0 Chrome/134.0.0.0 Electron/35.0.0 Safari/537.36',
        cookies: [
          { name: 'UniqueKey', value: 'uk-snap-1', domain: '.liepin.com', httpOnly: true, secure: true },
          { name: 'XSRF-TOKEN', value: 'xsrf-snap-1', domain: 'lpt.liepin.com', httpOnly: false, secure: true }
        ]
      },
      filePath: target
    })

    expect(result.cookieCount).toBe(2)
    expect(result.session.source).toBe('desktop-browser-oneway')
    expect(result.session.userAgent).not.toContain('Electron/')
    expect(result.session.userAgent).not.toContain('dsh-desktop/')
    const stat = await fs.stat(target)
    expect(stat.mode & 0o777).toBe(0o600)

    // Reject writing inside a git repository
    const repoDir = await makeTempDir('dsh-lp-repo-')
    await fs.mkdir(path.join(repoDir, '.git'))
    await expect(
      writeLiepinSessionAtomically({
        filePath: path.join(repoDir, 'liepin.json'),
        cookies: [
          { name: 'UniqueKey', value: 'uk-1', domain: '.liepin.com', httpOnly: true },
          { name: 'XSRF-TOKEN', value: 'xsrf-1', domain: 'lpt.liepin.com', httpOnly: false }
        ],
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0'
      })
    ).rejects.toThrow('LIEPIN_SESSION_PATH_INSIDE_REPOSITORY')

    // Reject symlink target
    const linkPath = path.join(dir, 'symlink-liepin.json')
    await fs.symlink(target, linkPath)
    await expect(
      writeLiepinSessionAtomically({
        filePath: linkPath,
        cookies: [
          { name: 'UniqueKey', value: 'uk-1', domain: '.liepin.com', httpOnly: true },
          { name: 'XSRF-TOKEN', value: 'xsrf-1', domain: 'lpt.liepin.com', httpOnly: false }
        ],
        userAgent: 'Mozilla/5.0 Chrome/134.0.0.0'
      })
    ).rejects.toThrow('LIEPIN_SESSION_PATH_SYMLINK_FORBIDDEN')
  })

  it('accepts string, object, null, and undefined partitionKey in browserCookieSnapshotSchema and normalizes safely', () => {
    const rawSnapshot = {
      url: 'https://lpt.liepin.com/recommend',
      userAgent: 'Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36',
      cookies: [
        {
          name: 'UniqueKey',
          value: 'uk-str-empty',
          domain: '.liepin.com',
          path: '/',
          secure: true,
          httpOnly: true,
          partitionKey: ''
        },
        {
          name: 'XSRF-TOKEN',
          value: 'xsrf-null',
          domain: 'lpt.liepin.com',
          path: '/',
          secure: true,
          httpOnly: false,
          partitionKey: null
        },
        {
          name: '__Secure-chips-str',
          value: 'chips-str-ok',
          domain: 'lpt.liepin.com',
          path: '/',
          secure: true,
          httpOnly: true,
          partitioned: true,
          partitionKey: 'https://liepin.com'
        },
        {
          name: '__Secure-chips-obj',
          value: 'chips-obj-ok',
          domain: 'lpt.liepin.com',
          path: '/',
          secure: true,
          httpOnly: true,
          partitioned: true,
          partitionKey: {
            topLevelSite: 'https://liepin.com',
            hasCrossSiteAncestor: false
          }
        },
        {
          name: '__Secure-chips-extra-obj',
          value: 'extra-field-drops-safely',
          domain: 'lpt.liepin.com',
          path: '/',
          secure: true,
          httpOnly: true,
          partitioned: true,
          partitionKey: {
            topLevelSite: 'https://liepin.com',
            hasCrossSiteAncestor: false,
            extraVersionField: 'chromium-134'
          }
        },
        {
          name: '__Secure-chips-cross-str',
          value: 'must-drop',
          domain: 'lpt.liepin.com',
          path: '/',
          secure: true,
          partitioned: true,
          partitionKey: 'https://evil.example'
        },
        {
          name: 'regular_undef',
          value: 'ok',
          domain: '.liepin.com',
          path: '/'
        }
      ]
    }

    // Individual cookie schema checks (string, object with/without extra fields, null, undefined)
    for (const cookie of rawSnapshot.cookies) {
      expect(() => browserCookieSnapshotSchema.parse(cookie)).not.toThrow()
    }

    // Full snapshot Zod parse passes without error
    const parsed = browserSessionSnapshotSchema.parse(rawSnapshot)
    expect(parsed.cookies).toHaveLength(7)

    // Normalization preserves empty-string/null/undefined/first-party string & object CHIPS, drops cross-site/unknown-field CHIPS safely
    const normalized = filterAndNormalizeLiepinCookies(parsed.cookies)
    expect(normalized.map((c) => c.name)).toEqual([
      'UniqueKey',
      'XSRF-TOKEN',
      '__Secure-chips-str',
      '__Secure-chips-obj',
      'regular_undef'
    ])
    expect(normalized.find((c) => c.name === '__Secure-chips-str')?.partitionKey).toEqual({
      topLevelSite: 'https://liepin.com',
      hasCrossSiteAncestor: false
    })
    expect(normalized.find((c) => c.name === '__Secure-chips-obj')?.partitionKey).toEqual({
      topLevelSite: 'https://liepin.com',
      hasCrossSiteAncestor: false
    })
  })
})
