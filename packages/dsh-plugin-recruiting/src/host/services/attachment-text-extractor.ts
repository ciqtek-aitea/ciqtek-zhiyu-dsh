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

function decodeXmlEntities(xml: string): string {
  return xml
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16))
    )
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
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

  const cdEntries = buf.readUInt16LE(eocdOffset + 10)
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
      xmlBuf = rawSlice
    } else if (method === 8) {
      xmlBuf = inflateRawSync(rawSlice)
    } else {
      return null
    }
    const xml = xmlBuf.toString('utf8')
    const withBreaks = xml
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<\/w:tr>/g, '\n')
      .replace(/<\/w:tc>/g, ' | ')
      .replace(/<[^>]+>/g, '')
    const cleaned = normalizeExtractedText(decodeXmlEntities(withBreaks))
    return cleaned.length > 0 ? cleaned : null
  }
  return null
}

function extractPdfOperatorsText(content: string): string {
  const parts: string[] = []
  const literalRegex = /\(((?:\\.|[^\\()])*)\)\s*Tj|\[((?:\\.|[^\]])*)\]\s*TJ/g
  let m: RegExpExecArray | null
  while ((m = literalRegex.exec(content)) !== null) {
    if (m[1] !== undefined) {
      parts.push(unescapePdfString(m[1]))
    } else if (m[2] !== undefined) {
      const innerRe = /\(((?:\\.|[^\\()])*)\)/g
      let im: RegExpExecArray | null
      let seg = ''
      while ((im = innerRe.exec(m[2])) !== null) {
        seg += unescapePdfString(im[1])
      }
      if (seg) parts.push(seg)
    }
  }
  return parts.join('\n')
}

function unescapePdfString(raw: string): string {
  return raw
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\([()\\])/g, '$1')
}

/**
 * Lightweight pure-Node PDF literal text fallback (handles uncompressed & FlateDecode text streams).
 */
export function extractSimplePdfTextFromBuffer(buf: Buffer): string | null {
  const latin1 = buf.toString('latin1')
  const collected: string[] = []

  const direct = extractPdfOperatorsText(latin1)
  if (direct.trim()) collected.push(direct)

  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g
  let match: RegExpExecArray | null
  while ((match = streamRe.exec(latin1)) !== null) {
    const startIdx = match.index + match[0].indexOf('\n') + 1
    const endIdx = match.index + match[0].lastIndexOf('endstream')
    if (endIdx <= startIdx) continue
    const slice = buf.subarray(startIdx, endIdx)
    try {
      const inflated = inflateSync(slice)
      const txt = extractPdfOperatorsText(inflated.toString('utf8'))
      if (txt.trim()) collected.push(txt)
    } catch {
      // Not a FlateDecode stream or non-text object; ignore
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
      const stripped = ext === '.html' || ext === '.htm' ? raw.replace(/<[^>]+>/g, ' ') : raw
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
