import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { deflateRawSync, deflateSync } from 'node:zlib'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  extractDocxXmlTextFromBuffer,
  extractLocalAttachmentText,
  extractPdfOperatorsText,
  extractSimplePdfTextFromBuffer
} from '../src/host/services/attachment-text-extractor.js'
import { CommissionPlatformTab } from '../src/client/components/CommissionPlatformTab.js'
import { ReviewWorkbench } from '../src/client/components/ReviewWorkbench.js'
import {
  DEFAULT_API_FETCH_TIMEOUT_MS,
  LIVE_JOBS_SYNC_FETCH_TIMEOUT_MS,
  createFetchRecruitingApiClient,
  type RecruitingApiClient
} from '../src/client/types.js'
import type { CaptureBatchView, ReviewCandidate } from '../src/shared/types.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-item-403-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

function buildSyntheticPdfWithFlateStreams(streams: Buffer[], extraRaw = ''): Buffer {
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')]
  if (extraRaw) {
    chunks.push(Buffer.from(extraRaw, 'latin1'))
  }
  streams.forEach((rawPayload, idx) => {
    const compressed = deflateSync(rawPayload)
    chunks.push(
      Buffer.from(
        `${idx + 1} 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`,
        'latin1'
      ),
      compressed,
      Buffer.from('\nendstream\nendobj\n', 'latin1')
    )
  })
  chunks.push(Buffer.from('%%EOF\n', 'latin1'))
  return Buffer.concat(chunks)
}

function buildMinimalDocxBuffer(documentXml: string): Buffer {
  const nameBuf = Buffer.from('word/document.xml', 'utf8')
  const rawXml = Buffer.from(documentXml, 'utf8')
  const compressed = deflateRawSync(rawXml)

  const localHeader = Buffer.alloc(30)
  localHeader.writeUInt32LE(0x04034b50, 0) // local file header sig
  localHeader.writeUInt16LE(20, 4) // version
  localHeader.writeUInt16LE(8, 8) // deflate
  localHeader.writeUInt32LE(compressed.length, 18)
  localHeader.writeUInt32LE(rawXml.length, 22)
  localHeader.writeUInt16LE(nameBuf.length, 26)
  localHeader.writeUInt16LE(0, 28)

  const cdOffset = localHeader.length + nameBuf.length + compressed.length
  const cdHeader = Buffer.alloc(46)
  cdHeader.writeUInt32LE(0x02014b50, 0) // central dir sig
  cdHeader.writeUInt16LE(20, 4)
  cdHeader.writeUInt16LE(20, 6)
  cdHeader.writeUInt16LE(8, 10) // deflate
  cdHeader.writeUInt32LE(compressed.length, 20)
  cdHeader.writeUInt32LE(rawXml.length, 24)
  cdHeader.writeUInt16LE(nameBuf.length, 28)
  cdHeader.writeUInt32LE(0, 42) // local header offset

  const cdSize = cdHeader.length + nameBuf.length
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(1, 8)
  eocd.writeUInt16LE(1, 10)
  eocd.writeUInt32LE(cdSize, 12)
  eocd.writeUInt32LE(cdOffset, 16)

  return Buffer.concat([localHeader, nameBuf, compressed, cdHeader, nameBuf, eocd])
}

function makeCandidate(overrides: Partial<ReviewCandidate> = {}): ReviewCandidate {
  return {
    uid: overrides.uid ?? 'zhilian:c-403',
    name: overrides.name ?? '测试候选人',
    decision: overrides.decision ?? 'recommend',
    score: overrides.score ?? 86,
    summary: overrides.summary ?? '6年仪器研发与嵌入式系统经验',
    evidence: overrides.evidence ?? [],
    gaps: overrides.gaps ?? [],
    draftReason: overrides.draftReason ?? '',
    attachment: overrides.attachment ?? {
      kind: 'original_attachment',
      verified: true,
      localPath: '/tmp/sample.pdf',
      filename: 'sample.pdf'
    },
    pushState: overrides.pushState ?? { status: 'not_pushed' },
    jobTitle: overrides.jobTitle ?? '嵌入式软件工程师',
    platform: overrides.platform ?? 'zhilian',
    currentTitle: overrides.currentTitle ?? '资深嵌入式工程师',
    company: overrides.company ?? '精密仪器科技',
    experienceYears: overrides.experienceYears ?? '6年',
    ...overrides
  }
}

function makeBatch(candidates: ReviewCandidate[]): CaptureBatchView {
  return {
    batchId: 'batch-403',
    batchNumber: 1,
    platform: 'zhilian',
    jobTitle: candidates[0]?.jobTitle ?? '嵌入式软件工程师',
    createdAt: '2026-12-18T02:28:00.000Z',
    updatedAt: '2026-12-18T02:28:00.000Z',
    candidateCount: candidates.length,
    isLatest: true,
    candidates
  }
}

function baseWorkbenchProps(overrides: Partial<Parameters<typeof ReviewWorkbench>[0]> = {}) {
  return {
    selectedUids: new Set<string>(),
    onToggleSelect: () => undefined,
    onToggleSelectAllVisible: () => undefined,
    onClearSelection: () => undefined,
    inspectorOpen: false,
    activeCandidateUid: null,
    inspectorTab: 'resume' as const,
    highlightedCitation: null,
    onOpenInspector: () => undefined,
    onCloseInspector: () => undefined,
    onChangeInspectorTab: () => undefined,
    onHighlightCitation: () => undefined,
    onUpdateCandidate: () => undefined,
    onOpenPushPreview: () => undefined,
    onOpenUnknownReconcile: () => undefined,
    onOpenAttachmentPreview: () => undefined,
    onOpenZhiyuBatch: () => undefined,
    onStartQuickSourcing: () => undefined,
    ...overrides
  }
}

describe('Item #403: PDF ReDoS host freeze fix & Calibration Workbench timeout/error recovery', () => {
  it('1. Completes in <50ms with zero event-loop hang on pathological binary PDF FlateDecode stream matching the live Zhilian Stream #3 ReDoS pattern', () => {
    // Reproduces the exact live freeze trigger:
    // FlateDecode stream (~166 KB) containing 134 `[` bytes, 268 `\` bytes, and 0 `]` bytes
    // which previously triggered O(2^267) catastrophic backtracking in `\[((?:\\.|[^\]])*)\]\s*TJ`.
    const patternWithoutClose = Buffer.from(
      'x'.repeat(34_000) + '[' + '\\x'.repeat(270) + '['.repeat(140) + 'a'.repeat(130_000) + 'TJ',
      'latin1'
    )
    const patternManyOpenBrackets = Buffer.from(
      '['.repeat(10_000) + '('.repeat(10_000) + '\\'.repeat(10_000) + 'Tj TJ',
      'latin1'
    )
    const pdfBuf = buildSyntheticPdfWithFlateStreams([patternWithoutClose, patternManyOpenBrackets])

    const startMs = performance.now()
    const extracted = extractSimplePdfTextFromBuffer(pdfBuf)
    const elapsedMs = performance.now() - startMs

    expect(extracted).toBeNull()
    expect(elapsedMs).toBeLessThan(50)

    // Direct call to extractPdfOperatorsText with adversarial `[` + `\` + trailing `TJ`
    const directStart = performance.now()
    const directOut = extractPdfOperatorsText('[' + '\\a'.repeat(500) + ' no closing bracket TJ')
    const directElapsed = performance.now() - directStart
    expect(directOut).toBe('')
    expect(directElapsed).toBeLessThan(20)
  })

  it('2. Accurately extracts valid PDF Tj and TJ literal strings across uncompressed & FlateDecode streams (including escapes and nested parentheses)', () => {
    const flateContent = Buffer.from(
      [
        'BT',
        '/F1 12 Tf',
        '(Senior Engineer \\(Embedded\\)) Tj',
        '[(Quantum) -120 ( ) 40 (Instrument (R&D)) -80 (\\nLead)] TJ',
        '(Line\\tTab \\050Octal\\051 \\\\Slash) Tj',
        'ET'
      ].join('\n'),
      'utf8'
    )
    const bareContent = 'BT (TopLevel Bare Text) Tj ET\n'
    const pdfBuf = buildSyntheticPdfWithFlateStreams([flateContent], bareContent)

    const extracted = extractSimplePdfTextFromBuffer(pdfBuf)
    expect(extracted).not.toBeNull()
    expect(extracted).toContain('TopLevel Bare Text')
    expect(extracted).toContain('Senior Engineer (Embedded)')
    expect(extracted).toContain('Quantum Instrument (R&D)\nLead')
    expect(extracted).toContain('Line\tTab (Octal) \\Slash')
  })

  it('3. Bounds FlateDecode decompression bombs and excessive stream counts without OOM or event-loop stall', () => {
    // 10 MB of zeros compresses to ~10 KB (classic decompression bomb)
    const bombPayload = Buffer.alloc(10 * 1024 * 1024, 0x41)
    const validText = Buffer.from('BT (Survived After Bomb) Tj ET', 'utf8')
    const pdfBuf = buildSyntheticPdfWithFlateStreams([bombPayload, validText])

    const startMs = performance.now()
    const extracted = extractSimplePdfTextFromBuffer(pdfBuf)
    const elapsedMs = performance.now() - startMs

    expect(elapsedMs).toBeLessThan(150)
    expect(extracted).toContain('Survived After Bomb')
  })

  it('4. Handles malformed HTML `<` floods and out-of-range XML entities linearly without throwing or stalling', async () => {
    const dir = await makeTempDir()
    const htmlPath = path.join(dir, 'malformed.html')
    const malformedHtml = '<p>Valid Candidate Summary</p>' + '<'.repeat(60_000) + '<p>Tail Text</p>'
    await fs.writeFile(htmlPath, malformedHtml, 'utf8')

    const startMs = performance.now()
    const res = await extractLocalAttachmentText({
      filePath: htmlPath,
      filename: 'malformed.html',
      mimeType: 'text/html',
      maxChars: 80_000
    })
    const elapsedMs = performance.now() - startMs

    expect(elapsedMs).toBeLessThan(100)
    expect(res.status).toBe('extracted')
    expect(res.text).toContain('Valid Candidate Summary')
    expect(res.text).toContain('Tail Text')

    const docxBuf = buildMinimalDocxBuffer(
      '<w:document><w:body><w:p><w:r><w:t>Hello &#x99999999; &#99999999; &amp; World</w:t></w:r></w:p></w:body></w:document>'
    )
    const docxText = extractDocxXmlTextFromBuffer(docxBuf)
    expect(docxText).toContain('Hello')
    expect(docxText).toContain('& World')
  })

  it('5. Enforces bounded default timeout on workbench & commission API calls (including stalled response body) while preserving LIVE_SYNC_TIMEOUT', async () => {
    expect(DEFAULT_API_FETCH_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000)
    expect(DEFAULT_API_FETCH_TIMEOUT_MS).toBeLessThanOrEqual(60_000)
    expect(LIVE_JOBS_SYNC_FETCH_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000)

    const stallingFetch: typeof globalThis.fetch = vi.fn(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal
          if (signal) {
            signal.addEventListener(
              'abort',
              () => {
                const err = new Error('The operation was aborted')
                err.name = 'AbortError'
                reject(err)
              },
              { once: true }
            )
          }
        })
    )

    const client = createFetchRecruitingApiClient('http://127.0.0.1:7878', stallingFetch, {
      defaultTimeoutMs: 35,
      liveSyncTimeoutMs: 50
    })

    await expect(client.listTalentPool!()).rejects.toMatchObject({
      code: 'REQUEST_TIMEOUT',
      message: expect.stringContaining('超时')
    })
    await expect(client.listBatches!()).rejects.toMatchObject({
      code: 'REQUEST_TIMEOUT',
      message: expect.stringContaining('超时')
    })
    await expect(client.getCommissionStatus!(true)).rejects.toMatchObject({
      code: 'REQUEST_TIMEOUT',
      message: expect.stringContaining('超时')
    })
    await expect(client.syncJobPromptJobs!('all')).rejects.toMatchObject({
      code: 'LIVE_SYNC_TIMEOUT',
      message: expect.stringContaining('超时')
    })

    // Also verify stalled response body (`res.json()` hangs after headers arrive) aborts cleanly
    const stallingBodyFetch: typeof globalThis.fetch = vi.fn(
      async (_input, init) =>
        ({
          ok: true,
          status: 200,
          json: () =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener(
                'abort',
                () => reject(new Error('Body read aborted')),
                { once: true }
              )
            })
        }) as unknown as Response
    )
    const bodyClient = createFetchRecruitingApiClient('http://127.0.0.1:7878', stallingBodyFetch, {
      defaultTimeoutMs: 35
    })
    await expect(bodyClient.listTalentPool!()).rejects.toMatchObject({
      code: 'REQUEST_TIMEOUT',
      message: expect.stringContaining('超时')
    })
  })

  it('6. ReviewWorkbench renders explicit error recovery UI with retry button instead of false empty state or eternal spinner when loading fails', () => {
    const errorHtml = renderToStaticMarkup(
      createElement(
        ReviewWorkbench,
        baseWorkbenchProps({
          batches: [],
          candidates: [],
          loading: false,
          loadError: '请求本地招聘服务超时（可能正在处理耗时任务或服务无响应），请点击重试。',
          onRetryLoad: () => undefined,
          onToggleDiag: () => undefined
        })
      )
    )

    expect(errorHtml).toContain('data-testid="workbench-load-error"')
    expect(errorHtml).toContain('加载招聘审阅台数据失败')
    expect(errorHtml).toContain('请求本地招聘服务超时')
    expect(errorHtml).toContain('data-testid="workbench-retry-load-btn"')
    expect(errorHtml).toContain('重新加载数据')
    expect(errorHtml).toContain('data-testid="workbench-error-diag-btn"')
    expect(errorHtml).not.toContain('当前私有工作区暂无已评审候选人')
    expect(errorHtml).not.toContain('正在加载招聘审阅台数据')

    // When candidates are already loaded and a refresh fails, keep candidates intact + show inline retry banner
    const cand = makeCandidate()
    const bannerHtml = renderToStaticMarkup(
      createElement(
        ReviewWorkbench,
        baseWorkbenchProps({
          batches: [makeBatch([cand])],
          candidates: [cand],
          loading: false,
          loadError: '本地服务暂时无响应',
          onRetryLoad: () => undefined
        })
      )
    )
    expect(bannerHtml).toContain('data-testid="workbench-refresh-error-banner"')
    expect(bannerHtml).toContain('刷新审阅台数据失败：本地服务暂时无响应')
    expect(bannerHtml).toContain('data-testid="workbench-retry-refresh-btn"')
    expect(bannerHtml).toContain('测试候选人')
  })

  it('7. CommissionPlatformTab renders isolated persist:dsh-commission webview fallback cleanly without blocking on status API', () => {
    const stubApiClient = {
      getCommissionStatus: vi.fn(() => new Promise(() => undefined))
    } as unknown as RecruitingApiClient

    const html = renderToStaticMarkup(
      createElement(CommissionPlatformTab, {
        apiClient: stubApiClient,
        browserBridge: null
      })
    )

    expect(html).toContain('提成中台')
    expect(html).toContain('persist:dsh-commission')
    expect(html).toContain('https://commission.ciqtek.com')
  })
})
