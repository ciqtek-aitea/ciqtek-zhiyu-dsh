import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const THIS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(THIS_DIR, '../../..')
const BRIDGE_PATCH_PATH = resolve(REPO_ROOT, 'patches/dsh-desktop-recruiting-bridge.patch')

const PDF_VIEWER_EXTENSION_ID = 'mhjfbmdgcfjbbpaeojofohoefgiehjai'

type GuestRequestPredicate = (
  rawUrl: string,
  isApplicationHost?: (url: URL) => boolean
) => boolean

function readBridgePatch(): string {
  return readFileSync(BRIDGE_PATCH_PATH, 'utf8')
}

function extractPatchSection(patchText: string, relativePath: string): string {
  const marker = `diff --git a/${relativePath} b/${relativePath}\n`
  const start = patchText.indexOf(marker)
  if (start === -1) {
    throw new Error(`Missing patch section for ${relativePath}`)
  }
  const nextDiff = patchText.indexOf('\ndiff --git ', start + marker.length)
  return nextDiff === -1 ? patchText.slice(start) : patchText.slice(start, nextDiff)
}

function extractAddedLines(patchSection: string): string {
  return patchSection
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .map((line) => line.slice(1))
    .join('\n')
}

function loadPatchedGuestRequestPredicate(browserGuestsSection: string): GuestRequestPredicate {
  const addedCode = extractAddedLines(browserGuestsSection)
  const startMarker = 'export const BUILTIN_PDF_VIEWER_EXTENSION_ID ='
  const endMarker = 'export const RECRUIT_PERSISTENT_PARTITION ='
  const startIdx = addedCode.indexOf(startMarker)
  const endIdx = addedCode.indexOf(endMarker, startIdx)
  if (startIdx === -1 || endIdx === -1) {
    throw new Error('Could not locate isAllowedBrowserGuestRequestUrl block in browser-guests.ts patch')
  }

  const tsSnippet = addedCode.slice(startIdx, endIdx)
  const transpiled = ts.transpileModule(tsSnippet, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.CommonJS
    }
  })

  const moduleExports: Record<string, unknown> = {}
  const runner = new Function('exports', transpiled.outputText) as (
    exportsObj: Record<string, unknown>
  ) => void
  runner(moduleExports)

  const predicate = moduleExports.isAllowedBrowserGuestRequestUrl
  if (typeof predicate !== 'function') {
    throw new Error('Patched snippet did not export isAllowedBrowserGuestRequestUrl')
  }
  return predicate as GuestRequestPredicate
}

describe('Item #263: DSH Desktop <webview> narrow PDF Viewer onBeforeRequest allowlist', () => {
  const patchText = readBridgePatch()
  const browserGuestsSection = extractPatchSection(patchText, 'apps/desktop/src/browser-guests.ts')
  const browserGuestsSpecSection = extractPatchSection(
    patchText,
    'apps/desktop/tests/browser-guests.spec.ts'
  )

  it('patches browser-guests.ts with exact parsed URL host checks and never broadly allows chrome:/chrome-extension:/file:', () => {
    const addedCode = extractAddedLines(browserGuestsSection)

    expect(addedCode).toContain(
      `export const BUILTIN_PDF_VIEWER_EXTENSION_ID = '${PDF_VIEWER_EXTENSION_ID}'`
    )
    expect(addedCode).toContain("export const CHROME_INTERNAL_RESOURCES_HOST = 'resources'")
    expect(addedCode).toContain("parsed.protocol === 'chrome-extension:'")
    expect(addedCode).toContain('parsed.hostname === BUILTIN_PDF_VIEWER_EXTENSION_ID')
    expect(addedCode).toContain("parsed.protocol === 'chrome:'")
    expect(addedCode).toContain('parsed.hostname === CHROME_INTERNAL_RESOURCES_HOST')
    expect(addedCode).toContain(
      'cancel: !isAllowedBrowserGuestRequestUrl(details.url, (url) => this.isApplicationHost(url))'
    )

    // Never allow loose .startsWith('chrome...') prefix matching without parsed URL boundary checks
    expect(addedCode).not.toMatch(/\.startsWith\(\s*['"`]chrome/)

    // Never place chrome:, chrome-extension:, file:, or devtools: into a broad protocol set/array
    expect(addedCode).not.toMatch(
      /(?:Set\(\[|\[)[^\]]*['"](?:chrome:|chrome-extension:|file:|devtools:)['"]/
    )

    // Upstream desktop unit spec inside the patch must also cover allowed + spoofed URLs
    expect(browserGuestsSpecSection).toContain('isAllowedBrowserGuestRequestUrl')
    expect(browserGuestsSpecSection).toContain(
      `chrome-extension://${PDF_VIEWER_EXTENSION_ID}.evil/x`
    )
    expect(browserGuestsSpecSection).toContain('chrome://resources.evil/x')
    expect(browserGuestsSpecSection).toContain('chrome://settings/')
    expect(browserGuestsSpecSection).toContain('file:///etc/passwd')
  })

  it('enforces the exact URL decision matrix against the patched isAllowedBrowserGuestRequestUrl implementation', () => {
    const isAllowed = loadPatchedGuestRequestPredicate(browserGuestsSection)

    const allowedUrls = [
      `chrome-extension://${PDF_VIEWER_EXTENSION_ID}/index.html`,
      `chrome-extension://${PDF_VIEWER_EXTENSION_ID}/pdf_embedder.css`,
      `chrome-extension://${PDF_VIEWER_EXTENSION_ID}/main.js`,
      'chrome://resources/cr_elements/cr_shared_vars.css',
      'chrome://resources/css/text_defaults_md.css',
      'chrome://resources/js/load_time_data.js',
      'http://example.com/resume.pdf',
      'https://zhiyu.ciqtek.com/api/resumes/1/original',
      'ws://example.com/socket',
      'wss://zhiyu.ciqtek.com/ws',
      'about:blank',
      'about:blank#lease-1',
      'data:application/pdf;base64,JVBERi0=',
      'blob:https://zhiyu.ciqtek.com/synthetic-pdf-blob'
    ]

    for (const url of allowedUrls) {
      expect(isAllowed(url), `expected ALLOW for ${url}`).toBe(true)
    }

    const blockedUrls = [
      `chrome-extension://${PDF_VIEWER_EXTENSION_ID}.attacker/x`,
      `chrome-extension://${PDF_VIEWER_EXTENSION_ID}.evil/x`,
      `chrome-extension://${PDF_VIEWER_EXTENSION_ID}-evil/x`,
      'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/x',
      'chrome-extension://otherextensionid/index.html',
      `chrome-extension://${PDF_VIEWER_EXTENSION_ID.toUpperCase()}/index.html`,
      `chrome-extension://user@${PDF_VIEWER_EXTENSION_ID}/index.html`,
      `chrome-extension://${PDF_VIEWER_EXTENSION_ID}:8080/index.html`,
      `chrome-extension:${PDF_VIEWER_EXTENSION_ID}/index.html`,
      `chrome-extension://${PDF_VIEWER_EXTENSION_ID}\\@evil.com/x`,
      'chrome://resources-evil/x',
      'chrome://resources.evil/x',
      'chrome://resources@evil/x',
      'chrome://user@resources/x',
      'chrome://resources:8080/x',
      'chrome:resources/x',
      'chrome://settings/',
      'chrome://extensions/',
      'chrome://gpu/',
      'file:///etc/passwd',
      'file:///etc/hosts',
      'devtools://devtools/bundled/inspector.html',
      'javascript:alert(1)',
      'https://user:pass@zhiyu.ciqtek.com/api/resumes/1/original',
      'http://user@example.com/',
      '',
      'not-a-valid-url'
    ]

    for (const url of blockedUrls) {
      expect(isAllowed(url), `expected BLOCK for ${url}`).toBe(false)
    }

    // Application host isolation remains enforced for network requests
    const isAppHost = (u: URL): boolean =>
      u.port === '3080' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)

    expect(isAllowed('http://127.0.0.1:3080/api/internal', isAppHost)).toBe(false)
    expect(isAllowed('http://localhost:3080/health', isAppHost)).toBe(false)
    expect(isAllowed('https://zhiyu.ciqtek.com/api/resumes/1/original', isAppHost)).toBe(true)
    expect(isAllowed(`chrome-extension://${PDF_VIEWER_EXTENSION_ID}/index.html`, isAppHost)).toBe(
      true
    )
    expect(isAllowed('chrome://resources/cr_elements/cr_shared_vars.css', isAppHost)).toBe(true)
  })
})
