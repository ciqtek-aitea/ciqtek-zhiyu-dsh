import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { inflateRawSync, inflateSync } from 'node:zlib'

const execFileAsync = promisify(execFile)

export type LocalAttachmentKind = 'pdf' | 'word' | 'image' | 'text' | 'other' | 'none'
export type AttachmentTextStatus = 'extracted' | 'binary_or_scanned' | 'image_only' | 'none'

export interface ExtractedAttachmentTextResult {
  kind: LocalAttachmentKind
  status: AttachmentTextStatus
  text: string | null
  truncated: boolean
  totalChars: number
}

const MAX_READ_BYTES = 16 * 1024 * 1024
const SUBPROCESS_TIMEOUT_MS = 5_000
const SUBPROCESS_MAX_BUFFER = 4 * 1024 * 1024
const MAX_DOCX_CD_ENTRIES = 4_096
const MAX_DOCX_XML_INFLATED_BYTES = 16 * 1024 * 1024
const MAX_PDF_STREAMS = 96
const MAX_PDF_STREAM_RAW_BYTES = 2 * 1024 * 1024
const MAX_PDF_STREAM_INFLATED_BYTES = 2 * 1024 * 1024
const MAX_PDF_TOTAL_INFLATED_BYTES = 8 * 1024 * 1024
const MAX_PDF_DIRECT_SCAN_BYTES = 2 * 1024 * 1024
const MAX_PDF_LITERAL_CHARS = 16 * 1024
const MAX_PDF_ARRAY_BYTES = 64 * 1024
const MAX_PDF_EXTRACTED_CHARS = 256 * 1024
const PDF_STREAM_TOKEN = Buffer.from('stream')
const PDF_ENDSTREAM_TOKEN = Buffer.from('endstream')
const PDF_TJ_LOWER_TOKEN = Buffer.from('Tj')
const PDF_TJ_UPPER_TOKEN = Buffer.from('TJ')

export function detectLocalAttachmentKind(
  filename?: string | null,
  mimeType?: string | null
): LocalAttachmentKind {
  const mime = (mimeType ?? '').toLowerCase()
  const ext = path.extname((filename ?? '').trim()).toLowerCase()
  if (mime === 'application/pdf' || ext === '.pdf') return 'pdf'
  if (
    mime === 'application/msword' ||
    mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
    ext === '.docx' ||
    ext === '.doc' ||
    ext === '.rtf'
  ) {
    return 'word'
  }
  if (mime.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)) {
    return 'image'
  }
  if (mime.startsWith('text/') || ['.txt', '.md', '.html', '.htm'].includes(ext)) {
    return 'text'
  }
  return filename || mimeType ? 'other' : 'none'
}

function normalizeExtractedText(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\0')
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function safeFromCodePoint(cp: number, fallback: string): string {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return fallback
  try {
    return String.fromCodePoint(cp)
  } catch {
    return fallback
  }
}

function decodeXmlEntities(xml: string): string {
  return xml
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]{1,8});/g, (full, hex: string) =>
      safeFromCodePoint(parseInt(hex, 16), full)
    )
    .replace(/&#(\d{1,8});/g, (full, dec: string) => safeFromCodePoint(Number(dec), full))
}

/**
 * Strictly O(N) linear tag stripper immune to O(N^2) regex backtracking on malformed `<` runs.
 */
function stripTagsLinear(input: string, replacement: string): string {
  const firstOpen = input.indexOf('<')
  if (firstOpen < 0) return input
  const chunks: string[] = []
  let cursor = 0
  let i = firstOpen
  let close = -1
  while (i >= 0 && i < input.length) {
    if (close <= i) {
      close = input.indexOf('>', i + 1)
      if (close < 0) break
    }
    // If another `<` appears before `>`, skip past the unclosed literal `<` without rescanning
    const nextOpen = input.indexOf('<', i + 1)
    if (nextOpen >= 0 && nextOpen < close) {
      i = nextOpen
      continue
    }
    if (i > cursor) chunks.push(input.slice(cursor, i))
    if (replacement) chunks.push(replacement)
    cursor = close + 1
    i = input.indexOf('<', cursor)
  }
  if (cursor < input.length) chunks.push(input.slice(cursor))
  return chunks.join('')
}

function isPdfDelimiterOrWs(code: number): boolean {
  return (
    code === 0x00 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x20 ||
    code === 0x28 || // (
    code === 0x29 || // )
    code === 0x3c || // <
    code === 0x3e || // >
    code === 0x5b || // [
    code === 0x5d || // ]
    code === 0x7b || // {
    code === 0x7d || // }
    code === 0x2f || // /
    code === 0x25 // %
  )
}

function isPdfNumberByte(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    code === 0x2d || // -
    code === 0x2b || // +
    code === 0x2e // .
  )
}

/**
 * Pure-Node zero-dependency extractor for DOCX `word/document.xml` via ZIP central directory.
 */
export function extractDocxXmlTextFromBuffer(buf: Buffer): string | null {
  // Locate End of Central Directory (EOCD) signature `PK\x05\x06`
  const minOffset = Math.max(0, buf.length - 65_557)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (
      buf[i] === 0x50 &&
      buf[i + 1] === 0x4b &&
      buf[i + 2] === 0x05 &&
      buf[i + 3] === 0x06
    ) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) return null

  const cdEntries = Math.min(buf.readUInt16LE(eocdOffset + 10), MAX_DOCX_CD_ENTRIES)
  let offset = buf.readUInt32LE(eocdOffset + 16)
  for (let idx = 0; idx < cdEntries && offset + 46 <= buf.length; idx += 1) {
    if (
      buf[offset] !== 0x50 ||
      buf[offset + 1] !== 0x4b ||
      buf[offset + 2] !== 0x01 ||
      buf[offset + 3] !== 0x02
    ) {
      break
    }
    const method = buf.readUInt16LE(offset + 10)
    const compressedSize = buf.readUInt32LE(offset + 20)
    const nameLen = buf.readUInt16LE(offset + 28)
    const extraLen = buf.readUInt16LE(offset + 30)
    const commentLen = buf.readUInt16LE(offset + 32)
    const localHeaderOffset = buf.readUInt32LE(offset + 42)
    const entryName = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8')
    offset += 46 + nameLen + extraLen + commentLen

    if (entryName !== 'word/document.xml') continue
    if (localHeaderOffset + 30 > buf.length) return null
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > buf.length) return null
    const rawSlice = buf.subarray(dataStart, dataEnd)
    let xmlBuf: Buffer
    if (method === 0) {
      if (rawSlice.length > MAX_DOCX_XML_INFLATED_BYTES) return null
      xmlBuf = rawSlice
    } else if (method === 8) {
      xmlBuf = inflateRawSync(rawSlice, { maxOutputLength: MAX_DOCX_XML_INFLATED_BYTES })
    } else {
      return null
    }
    const xml = xmlBuf.toString('utf8')
    const withBreaks = stripTagsLinear(
      xml
        .replace(/<w:tab\b[^>]*\/>/g, '\t')
        .replace(/<w:br\b[^>]*\/>/g, '\n')
        .replace(/<\/w:p>/g, '\n')
        .replace(/<\/w:tr>/g, '\n')
        .replace(/<\/w:tc>/g, ' | '),
      ''
    )
    const cleaned = normalizeExtractedText(decodeXmlEntities(withBreaks))
    return cleaned.length > 0 ? cleaned : null
  }
  return null
}

/**
 * Reads a PDF literal string starting at `(` in strictly O(L) linear time with hard length cap.
 * Advances cursor monotonically so malformed/binary streams can never trigger quadratic rescanning.
 */
function readPdfLiteralStringLinear(
  content: string,
  startIdx: number
): { value: string | null; nextIdx: number } {
  const len = content.length
  const maxEnd = Math.min(len, startIdx + 1 + MAX_PDF_LITERAL_CHARS)
  let i = startIdx + 1
  let depth = 1
  let out = ''
  while (i < maxEnd) {
    const code = content.charCodeAt(i)
    if (code === 0x5c) {
      // Backslash escape
      i += 1
      if (i >= maxEnd) return { value: null, nextIdx: i }
      const esc = content.charCodeAt(i)
      if (esc === 0x6e) {
        out += '\n'
        i += 1
      } else if (esc === 0x72) {
        out += '\r'
        i += 1
      } else if (esc === 0x74) {
        out += '\t'
        i += 1
      } else if (esc === 0x62) {
        out += '\b'
        i += 1
      } else if (esc === 0x66) {
        out += '\f'
        i += 1
      } else if (esc === 0x0d) {
        // Line continuation: `\` + CR or CRLF
        i += i + 1 < maxEnd && content.charCodeAt(i + 1) === 0x0a ? 2 : 1
      } else if (esc === 0x0a) {
        i += 1
      } else if (esc >= 0x30 && esc <= 0x37) {
        // Octal escape \ddd (1-3 octal digits)
        let octal = esc - 0x30
        let digits = 1
        while (digits < 3 && i + digits < maxEnd) {
          const d = content.charCodeAt(i + digits)
          if (d < 0x30 || d > 0x37) break
          octal = octal * 8 + (d - 0x30)
          digits += 1
        }
        out += String.fromCharCode(octal & 0xff)
        i += digits
      } else {
        out += content[i]
        i += 1
      }
      continue
    }
    if (code === 0x28) {
      // Balanced nested `(`
      depth += 1
      out += '('
      i += 1
      continue
    }
    if (code === 0x29) {
      depth -= 1
      i += 1
      if (depth === 0) {
        return { value: out, nextIdx: i }
      }
      out += ')'
      continue
    }
    out += content[i]
    i += 1
  }
  return { value: null, nextIdx: i }
}

/**
 * Strictly O(N) single-pass PDF `Tj` / `TJ` operator text extractor.
 * Replaces backtracking regexes so binary/image/malformed streams can NEVER freeze the event loop.
 */
export function extractPdfOperatorsText(
  content: string,
  maxOutputChars: number = MAX_PDF_EXTRACTED_CHARS
): string {
  if (!content || maxOutputChars <= 0) return ''
  // Fast native C++ pre-check: streams without any Tj/TJ operator cannot yield text
  if (!content.includes('Tj') && !content.includes('TJ')) return ''

  const len = content.length
  const parts: string[] = []
  let collectedChars = 0

  let inArray = false
  let arrayStart = 0
  let arrayParts: string[] = []
  let lastLiteral: string | null = null
  let lastArrayText: string | null = null

  let i = 0
  while (i < len && collectedChars < maxOutputChars) {
    const code = content.charCodeAt(i)

    // Skip whitespace
    if (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x0c ||
      code === 0x00
    ) {
      i += 1
      continue
    }

    // PDF comment `% ... \n`
    if (code === 0x25) {
      while (i < len && content.charCodeAt(i) !== 0x0a && content.charCodeAt(i) !== 0x0d) {
        i += 1
      }
      continue
    }

    if (inArray && i - arrayStart > MAX_PDF_ARRAY_BYTES) {
      inArray = false
      arrayParts = []
    }

    if (code === 0x28) {
      // Literal string `(...)`
      const parsed = readPdfLiteralStringLinear(content, i)
      i = parsed.nextIdx
      if (parsed.value !== null) {
        if (inArray) {
          arrayParts.push(parsed.value)
        } else {
          lastLiteral = parsed.value
          lastArrayText = null
        }
      } else {
        inArray = false
        arrayParts = []
        lastLiteral = null
        lastArrayText = null
      }
      continue
    }

    if (code === 0x5b) {
      // Array start `[` (restarts cleanly on unclosed `[` without rewinding)
      inArray = true
      arrayStart = i
      arrayParts = []
      lastLiteral = null
      lastArrayText = null
      i += 1
      continue
    }

    if (code === 0x5d) {
      // Array end `]`
      if (inArray) {
        lastArrayText = arrayParts.join('')
        inArray = false
        arrayParts = []
      } else {
        lastArrayText = null
      }
      lastLiteral = null
      i += 1
      continue
    }

    if (inArray) {
      // Inside `[...]`: allow kerning numbers and hex tokens `<...>`; anything else aborts broken array
      if (isPdfNumberByte(code)) {
        i += 1
        while (i < len && isPdfNumberByte(content.charCodeAt(i))) {
          i += 1
        }
        continue
      }
      if (code === 0x3c) {
        // Hex string `<...>` inside TJ array — skip cleanly in linear time
        const closeHex = content.indexOf('>', i + 1)
        if (closeHex >= 0 && closeHex - i <= MAX_PDF_LITERAL_CHARS) {
          i = closeHex + 1
          continue
        }
      }
      inArray = false
      arrayParts = []
      i += 1
      continue
    }

    // Check `Tj` / `TJ` operator boundary
    if (
      code === 0x54 &&
      i + 1 < len &&
      (content.charCodeAt(i + 1) === 0x6a || content.charCodeAt(i + 1) === 0x4a)
    ) {
      const after = i + 2 < len ? content.charCodeAt(i + 2) : 0x20
      if (isPdfDelimiterOrWs(after)) {
        const isArrayOp = content.charCodeAt(i + 1) === 0x4a
        const emitted = isArrayOp ? lastArrayText : lastLiteral
        if (emitted && emitted.length > 0) {
          parts.push(emitted)
          collectedChars += emitted.length + 1
        }
        lastLiteral = null
        lastArrayText = null
        i += 2
        continue
      }
    }

    // Any other token resets pending Tj/TJ operand and advances monotonically
    lastLiteral = null
    lastArrayText = null
    if (isPdfDelimiterOrWs(code)) {
      i += 1
    } else {
      i += 1
      while (i < len && !isPdfDelimiterOrWs(content.charCodeAt(i))) {
        i += 1
      }
    }
  }

  return parts.join('\n')
}

function bufferContainsPdfTextOperator(buf: Buffer): boolean {
  return buf.includes(PDF_TJ_LOWER_TOKEN) || buf.includes(PDF_TJ_UPPER_TOKEN)
}

/**
 * Lightweight pure-Node PDF literal text fallback (handles uncompressed & FlateDecode text streams).
 * Strictly linear-time & memory-bounded against ReDoS and decompression bombs.
 */
export function extractSimplePdfTextFromBuffer(buf: Buffer): string | null {
  const collected: string[] = []
  let collectedChars = 0
  let directScannedBytes = 0
  let streamsScanned = 0
  let totalInflatedBytes = 0
  let pos = 0

  const appendText = (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed) return
    collected.push(trimmed)
    collectedChars += trimmed.length + 1
  }

  const scanUncompressedSlice = (slice: Buffer) => {
    if (slice.length === 0 || collectedChars >= MAX_PDF_EXTRACTED_CHARS) return
    if (!bufferContainsPdfTextOperator(slice)) return
    const txt = extractPdfOperatorsText(
      slice.toString('latin1'),
      MAX_PDF_EXTRACTED_CHARS - collectedChars
    )
    if (txt) appendText(txt)
  }

  while (pos < buf.length && streamsScanned < MAX_PDF_STREAMS && collectedChars < MAX_PDF_EXTRACTED_CHARS) {
    const sIdx = buf.indexOf(PDF_STREAM_TOKEN, pos)
    if (sIdx === -1) {
      // Scan trailing non-stream region (capped)
      if (directScannedBytes < MAX_PDF_DIRECT_SCAN_BYTES) {
        const remainingBudget = MAX_PDF_DIRECT_SCAN_BYTES - directScannedBytes
        const tail = buf.subarray(pos, Math.min(buf.length, pos + remainingBudget))
        directScannedBytes += tail.length
        scanUncompressedSlice(tail)
      }
      break
    }

    // Scan gap before `stream` for bare top-level text operators (capped)
    if (sIdx > pos && directScannedBytes < MAX_PDF_DIRECT_SCAN_BYTES) {
      const remainingBudget = MAX_PDF_DIRECT_SCAN_BYTES - directScannedBytes
      const gap = buf.subarray(pos, Math.min(sIdx, pos + remainingBudget))
      directScannedBytes += gap.length
      scanUncompressedSlice(gap)
    }

    let dataStart = sIdx + PDF_STREAM_TOKEN.length
    if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) {
      dataStart += 2
    } else if (buf[dataStart] === 0x0a) {
      dataStart += 1
    } else {
      pos = dataStart
      continue
    }

    const eIdx = buf.indexOf(PDF_ENDSTREAM_TOKEN, dataStart)
    if (eIdx === -1) break

    let slice = buf.subarray(dataStart, eIdx)
    while (slice.length > 0 && (slice[slice.length - 1] === 0x0a || slice[slice.length - 1] === 0x0d)) {
      slice = slice.subarray(0, slice.length - 1)
    }

    streamsScanned += 1
    pos = eIdx + PDF_ENDSTREAM_TOKEN.length

    if (slice.length === 0 || slice.length > MAX_PDF_STREAM_RAW_BYTES) continue

    let inflated: Buffer | null = null
    if (totalInflatedBytes < MAX_PDF_TOTAL_INFLATED_BYTES) {
      try {
        const remainingInflate = Math.min(
          MAX_PDF_STREAM_INFLATED_BYTES,
          MAX_PDF_TOTAL_INFLATED_BYTES - totalInflatedBytes
        )
        inflated = inflateSync(slice, { maxOutputLength: remainingInflate })
        totalInflatedBytes += inflated.length
      } catch {
        // Not a FlateDecode stream or exceeds decompression cap; fall back to uncompressed check below
      }
    }

    if (inflated) {
      if (bufferContainsPdfTextOperator(inflated)) {
        const txt = extractPdfOperatorsText(
          inflated.toString('utf8'),
          MAX_PDF_EXTRACTED_CHARS - collectedChars
        )
        if (txt) appendText(txt)
      }
    } else if (slice.length <= MAX_PDF_STREAM_INFLATED_BYTES) {
      // Uncompressed PDF content stream
      scanUncompressedSlice(slice)
    }
  }

  const merged = normalizeExtractedText(collected.join('\n'))
  return merged.length > 0 ? merged : null
}

async function runExtractorCommand(cmd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(cmd, args, {
      timeout: SUBPROCESS_TIMEOUT_MS,
      maxBuffer: SUBPROCESS_MAX_BUFFER,
      encoding: 'utf8'
    })
    const cleaned = normalizeExtractedText(stdout ?? '')
    return cleaned.length > 0 ? cleaned : null
  } catch {
    return null
  }
}

async function extractPdfViaMacOsPdfKit(filePath: string): Promise<string | null> {
  if (process.platform !== 'darwin') return null
  const jxa = [
    'ObjC.import("Foundation");',
    'ObjC.import("PDFKit");',
    'function run(argv) {',
    '  var url = $.NSURL.fileURLWithPath(argv[0]);',
    '  var doc = $.PDFDocument.alloc.initWithURL(url);',
    '  if (!doc) return "";',
    '  var s = doc.string;',
    '  return s ? ObjC.unwrap(s) : "";',
    '}'
  ].join('\n')
  return runExtractorCommand('osascript', ['-l', 'JavaScript', '-e', jxa, filePath])
}

/**
 * Local-only, zero-network best-effort text extractor for verified archived attachments (PDF/DOCX/DOC/TXT).
 * Never throws; returns structured `status` (`extracted` | `binary_or_scanned` | `image_only` | `none`).
 */
export async function extractLocalAttachmentText(options: {
  filePath?: string | null
  filename?: string | null
  mimeType?: string | null
  maxChars: number
}): Promise<ExtractedAttachmentTextResult> {
  const kind = detectLocalAttachmentKind(options.filename, options.mimeType)
  const filePath = options.filePath?.trim()
  if (!filePath || kind === 'none') {
    return { kind, status: 'none', text: null, truncated: false, totalChars: 0 }
  }
  if (kind === 'image') {
    return { kind, status: 'image_only', text: null, truncated: false, totalChars: 0 }
  }

  let stat
  try {
    stat = await fs.stat(filePath)
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_READ_BYTES) {
      return { kind, status: 'binary_or_scanned', text: null, truncated: false, totalChars: 0 }
    }
  } catch {
    return { kind, status: 'binary_or_scanned', text: null, truncated: false, totalChars: 0 }
  }

  let extracted: string | null = null
  if (kind === 'text') {
    try {
      const raw = await fs.readFile(filePath, 'utf8')
      const ext = path.extname(options.filename ?? filePath).toLowerCase()
      const stripped = ext === '.html' || ext === '.htm' ? stripTagsLinear(raw, ' ') : raw
      const cleaned = normalizeExtractedText(stripped)
      extracted = cleaned.length > 0 ? cleaned : null
    } catch {
      extracted = null
    }
  } else if (kind === 'word') {
    try {
      const buf = await fs.readFile(filePath)
      extracted = extractDocxXmlTextFromBuffer(buf)
    } catch {
      extracted = null
    }
    if (!extracted && process.platform === 'darwin') {
      extracted = await runExtractorCommand('textutil', ['-convert', 'txt', '-stdout', filePath])
    }
  } else if (kind === 'pdf') {
    extracted = await runExtractorCommand('pdftotext', ['-q', filePath, '-'])
    if (!extracted) {
      extracted = await extractPdfViaMacOsPdfKit(filePath)
    }
    if (!extracted) {
      try {
        const buf = await fs.readFile(filePath)
        extracted = extractSimplePdfTextFromBuffer(buf)
      } catch {
        extracted = null
      }
    }
  }

  if (!extracted) {
    return { kind, status: 'binary_or_scanned', text: null, truncated: false, totalChars: 0 }
  }

  const totalChars = extracted.length
  const truncated = totalChars > options.maxChars
  return {
    kind,
    status: 'extracted',
    text: truncated ? extracted.slice(0, options.maxChars) : extracted,
    truncated,
    totalChars
  }
}
