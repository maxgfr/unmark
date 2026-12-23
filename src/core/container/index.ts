// Which handler a file goes to, decided by what it is rather than what it is called.
//
// Sniffing beats the extension every time: a .jpg that is really a PNG is
// common enough that trusting the name would hand the wrong parser a file it
// will quietly mangle. The name is only consulted for the text formats, where
// there are no magic bytes to read and Markdown and HTML genuinely look alike.

import { byPosition, type Finding } from '../report.ts'
import { cleanText, type TextOptions } from '../text/unicode.ts'
import { stegoFindings } from '../text/stego.ts'
import { rebase, splice } from '../text/frame.ts'
import { cleanPng, sniffPng } from './png.ts'
import { cleanJpeg, sniffJpeg } from './jpeg.ts'
import { cleanWebp, sniffWebp } from './webp.ts'
import { cleanGif, sniffGif } from './gif.ts'
import { cleanPdf, sniffPdf } from './pdf/index.ts'
import { cleanIsobmff, sniffIsobmff } from './isobmff/index.ts'
import { cleanZipDocument } from './zipdoc.ts'
import { ooxmlFlavour, readZip, sniffZip, zipDocumentKind } from './zip.ts'
import { cleanHtml, cleanMarkdown, cleanSvg, type TextCleanResult } from './markup.ts'
import { encode, startsWith, type ContainerResult, type MediaEntry } from './types.ts'

import type { ContainerFormat } from './formats.ts'
export type { ContainerFormat } from './formats.ts'

/**
 * Options that are about the container rather than about the text inside it.
 *
 * One field so far. `force` exists because a signed PDF is refused by default —
 * any edit voids the signature — and the only honest way to offer the other
 * choice is to make the user ask for it by name.
 */
export interface ContainerOptions {
  force?: boolean
}

export interface FileResult extends ContainerResult {
  format: ContainerFormat
  /** True when the output is meant to be read as text rather than saved as bytes. */
  textual: boolean
}

/** Formats whose provenance lives in markup rather than in a binary structure. */
const MARKUP: Partial<Record<ContainerFormat, (text: string) => TextCleanResult>> = {
  SVG: cleanSvg,
  HTML: cleanHtml,
  Markdown: cleanMarkdown,
}

const extensionOf = (name?: string) => name?.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? ''

/**
 * Whether these bytes are text at all.
 *
 * The text path decodes UTF-8, edits a string, and encodes it back. That round
 * trip is lossless for text and destructive for anything else: every byte that
 * is not valid UTF-8 comes back as U+FFFD, three bytes wide. A file format
 * nobody here recognises used to fall straight into that path, so
 * `unmark clean mystery.bin --in-place` corrupted the file and reported zero
 * findings — the tool doing damage while saying it had found nothing.
 *
 * A strict decode is the test. A NUL byte is checked separately because it is
 * valid UTF-8 and still means binary in every practical case.
 */
function textOf(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

// TextDecoder consumes the UTF-8 signature. Keep it outside the editable
// string so markup detection and offsets still address the decoded text.
export const hasUtf8Bom = (bytes: Uint8Array) => startsWith(bytes, [0xef, 0xbb, 0xbf])

/** Text formats have no magic bytes, so this is content first and name second. */
function sniffText(text: string, name?: string): ContainerFormat {
  const head = text.slice(0, 1024).trimStart().toLowerCase()
  const extension = extensionOf(name)

  if (head.startsWith('<svg') || (head.startsWith('<?xml') && text.includes('<svg'))) return 'SVG'
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) return 'HTML'
  if (extension === 'svg') return 'SVG'
  if (extension === 'html' || extension === 'htm') return 'HTML'
  if (extension === 'md' || extension === 'markdown') return 'Markdown'
  if (text.startsWith('---\n') || text.startsWith('---\r\n')) return 'Markdown'
  return 'Text'
}

async function sniffBinary(bytes: Uint8Array): Promise<ContainerFormat | undefined> {
  if (sniffPng(bytes)) return 'PNG'
  if (sniffJpeg(bytes)) return 'JPEG'
  if (sniffWebp(bytes)) return 'WebP'
  if (sniffGif(bytes)) return 'GIF'
  if (sniffPdf(bytes)) return 'PDF'

  // ISOBMFF is checked after the still formats above because its `ftyp` box
  // starts at offset 4, not 0 — there is no leading magic to collide with.
  const isobmff = sniffIsobmff(bytes)
  if (isobmff) return isobmff

  if (sniffZip(bytes)) {
    try {
      const entries = await readZip(bytes)
      const kind = zipDocumentKind(entries)
      // One handler covers all three OOXML applications; the flavour is only
      // what the report calls the file.
      if (kind === 'ooxml') return ooxmlFlavour(entries)
      if (kind === 'odf') return 'ODT'
      if (kind === 'epub') return 'EPUB'
    } catch {
      // A zip we cannot read is not a document we can clean. Fall through and
      // report it as unknown rather than returning half a file.
      return 'unknown'
    }
    return 'unknown'
  }

  return undefined
}

// The Unicode, provenance and optional style passes work on prose. Running
// them on a script can edit a string literal, even if markup removal was safe.
function cleanProse(stage: TextCleanResult, options?: TextOptions) {
  const { output: text, protectedRanges } = stage
  if (!protectedRanges?.length) return cleanText(text, options)
  const findings: Finding[] = []
  const preserved: Finding[] = []
  let cursor = 0
  let output = ''
  function append(end: number) {
    if (cursor === end) return
    const part = cleanText(text.slice(cursor, end), options)
    output += part.output
    for (const item of part.findings) findings.push({ ...item, offset: cursor + item.offset })
    for (const item of part.preserved) preserved.push({ ...item, offset: cursor + item.offset })
  }
  for (const range of protectedRanges) {
    append(range.start)
    output += text.slice(range.start, range.end)
    cursor = range.end
  }
  append(text.length)
  return { output, findings, preserved }
}

/**
 * Strip a file's provenance metadata.
 *
 * Text formats get two passes: the markup rules that know about generator tags
 * and metadata blocks, then the invisible-character pass — an HTML page can
 * carry a zero-width watermark in its prose just as easily as a .txt can.
 *
 * Every finding in the report addresses the file as it arrived. The markup pass
 * reports there natively; the invisible-character pass runs on the markup pass's
 * output and is read back through the frame that pass returns. Before that,
 * the two sets of offsets differed by whatever the markup pass had removed and
 * were sorted together as though they did not.
 */
export async function cleanContainer(
  bytes: Uint8Array,
  name?: string,
  options?: TextOptions & ContainerOptions,
): Promise<FileResult> {
  const binary = await sniffBinary(bytes)

  if (binary && binary !== 'unknown') {
    const result = await cleanBinary(bytes, binary, options)
    return { ...result, format: binary, textual: false }
  }
  // An unreadable zip, or bytes that are not text, are both handed back exactly
  // as they arrived. Returning half a file, or a file with every invalid byte
  // replaced, is worse than saying the format is not recognised.
  const text = binary === 'unknown' ? undefined : textOf(bytes)
  if (text === undefined) {
    return { output: bytes, findings: [], preserved: [], format: 'unknown', textual: false }
  }

  const format = sniffText(text, name)
  const markup = MARKUP[format]

  const stage1 = markup ? markup(text) : { output: text, findings: [] as Finding[], splices: [] }
  const stage2 = cleanProse(stage1, options)
  const frame = splice(text, stage1.splices).frame

  return {
    output:
      stage2.output === text
        ? bytes
        : encode(hasUtf8Bom(bytes) ? '\uFEFF' + stage2.output : stage2.output),
    findings: [
      ...stage1.findings,
      ...stage2.findings.map((finding) => rebase(frame, finding)),
      ...stegoFindings(text),
    ].sort(byPosition),
    preserved: stage2.preserved.map((finding) => rebase(frame, finding)),
    format,
    textual: true,
  }
}

function cleanBinary(bytes: Uint8Array, format: ContainerFormat, options?: ContainerOptions) {
  switch (format) {
    case 'PNG': {
      return cleanPng(bytes)
    }
    case 'JPEG': {
      return cleanJpeg(bytes)
    }
    case 'WebP': {
      return cleanWebp(bytes)
    }
    case 'GIF': {
      return cleanGif(bytes)
    }
    case 'PDF': {
      return cleanPdf(bytes, options?.force === true ? { force: true } : {})
    }
    case 'HEIC':
    case 'AVIF':
    case 'MP4': {
      return cleanIsobmff(bytes)
    }
    default: {
      return cleanZipDocument(bytes)
    }
  }
}

/**
 * A file's text and its text format, or `undefined` when it is not text.
 *
 * For the commands that read prose rather than containers. A PDF or a DOCX
 * has text inside it, but getting it out faithfully is its own job; reading
 * the bytes as UTF-8 would score the file's structure as if it were writing.
 */
export async function readTextual(
  bytes: Uint8Array,
  name?: string,
): Promise<{ text: string; format: ContainerFormat } | undefined> {
  const binary = await sniffBinary(bytes)
  const text = binary === undefined ? textOf(bytes) : undefined
  if (text === undefined) return undefined
  return { text, format: sniffText(text, name) }
}

/** Report a file's marks without changing it. */
export async function inspectContainer(
  bytes: Uint8Array,
  name?: string,
  options?: TextOptions & ContainerOptions,
): Promise<{
  format: ContainerFormat
  findings: Finding[]
  preserved: Finding[]
  textual: boolean
  coverage?: string[]
  media?: MediaEntry[]
}> {
  const { format, findings, preserved, textual, coverage, media } = await cleanContainer(
    bytes,
    name,
    options,
  )
  return {
    format,
    findings: [...findings, ...preserved].sort(byPosition),
    preserved,
    textual,
    ...(coverage ? { coverage } : {}),
    ...(media ? { media } : {}),
  }
}

export {
  cleanGif,
  cleanHtml,
  cleanJpeg,
  cleanMarkdown,
  cleanPdf,
  cleanPng,
  cleanSvg,
  cleanWebp,
  cleanZipDocument,
  readZip,
}
export { writeZip } from './zip.ts'
export type { ContainerResult, MediaEntry, TextCleanResult }
