// Text containers: SVG, HTML and Markdown.
//
// These are edited as text rather than parsed into a tree and re-serialised,
// which is a deliberate trade. A round trip through a parser would reformat the
// whole document — reordering attributes, normalising quotes, collapsing
// whitespace — and hand back a file that differs everywhere for the sake of
// removing one tag. Surgical string edits keep the diff to what was removed.
//
// The cost is that these patterns are not a parser and will not follow markup
// that is pathological on purpose. For metadata blocks, which are written by
// tools and look like it, that trade is worth making.

import type { Finding, FindingKind, Verdict } from '../report.ts'
import { snippet } from './types.ts'
import { splice, type Splice } from '../text/frame.ts'

export interface TextCleanResult {
  output: string
  findings: Finding[]
  /**
   * What this pass removed, so the invisible-character pass that runs on its
   * output can have its offsets read back into the file as it arrived.
   */
  splices: Splice[]
  /** Ranges in the edited string that must survive the subsequent prose pass. */
  protectedRanges?: { start: number; end: number }[]
}

// Consume a whole tag, including quoted values, before looking for another
// tag. Attributes in examples, scripts and other attribute values are prose.
function cleanMarkup(text: string, svg: boolean): TextCleanResult {
  const findings: Finding[] = []
  const splices: Splice[] = []
  const protectedRanges: { start: number; end: number }[] = []
  let removed = 0
  const protect = (start: number, end: number) => {
    protectedRanges.push({ start: start - removed, end: end - removed })
  }
  function remove(
    start: number,
    end: number,
    label: string,
    verdict: Verdict,
    kind: FindingKind = 'generator_tag',
    evidence = text.slice(start, end),
  ) {
    findings.push({
      kind,
      verdict,
      label,
      offset: start,
      length: end - start,
      ...(evidence ? { evidence: snippet(evidence) } : {}),
    })
    removed += end - start
    splices.push({ start, end, to: '' })
  }

  const tag = /<([a-z][\w:.-]*)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/iy
  const attr = /\s+([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>\x60]+)))?/gy
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf('<', cursor)
    if (start < 0) break
    cursor = start + 1
    if (text.startsWith('<!--', start)) {
      const end = text.indexOf('-->', start + 4)
      if (end < 0) break
      cursor = end + 3
      if (/\b(?:generator|generated (?:by|with)|created with)\b/i.test(text.slice(start + 4, end)))
        remove(start, cursor, 'Generator comment', 'informational')
      continue
    }
    if (text.startsWith('<![CDATA[', start)) {
      const end = text.indexOf(']]>', start + 9)
      if (end < 0) break
      cursor = end + 3
      protect(start, cursor)
      continue
    }
    if (svg && text.startsWith('<?xpacket', start)) {
      const close = /<\?xpacket\s+end\b[^>]*\?>/gi
      close.lastIndex = cursor
      if (!close.exec(text)) break
      cursor = close.lastIndex
      remove(start, cursor, 'XMP packet', 'probable', 'xmp')
      continue
    }
    tag.lastIndex = start
    const match = tag.exec(text)
    if (!match?.[1]) {
      // Do not guess where a malformed opening tag or quoted string ends.
      if (/[a-z]/i.test(text[cursor] ?? '')) break
      continue
    }
    cursor = tag.lastIndex
    const name = match[1].toLowerCase()
    const attrs = new Map<string, string>()
    const marks: [number, number][] = []
    attr.lastIndex = start + 1 + name.length
    while (attr.lastIndex < cursor) {
      const item = attr.exec(text)
      if (!item?.[1]) break
      const key = item[1].toLowerCase()
      const value = item[2] ?? item[3] ?? item[4]
      if (!attrs.has(key)) attrs.set(key, value ?? '')
      if (/^data-ai(?:-[\w-]+)?$/.test(key) && value !== undefined)
        marks.push([item.index, attr.lastIndex])
    }
    if (!svg && name === 'meta') {
      const meta = attrs.get('name')?.toLowerCase()
      if (meta === 'generator') {
        remove(
          start,
          cursor,
          '<meta name="generator">',
          'informational',
          'generator_tag',
          attrs.get('content') ?? '',
        )
        continue
      }
      if (meta && /^[a-z-]*ai-generated$/.test(meta)) {
        remove(start, cursor, '<meta> AI-generated declaration', 'confirmed')
        continue
      }
    }
    const metadata = svg && (name === 'metadata' || name === 'x:xmpmeta')
    const raw = /^(?:script|style|textarea|title|xmp|iframe|noembed|noframes)$/.test(name)
    const bodyStart = cursor
    if ((metadata || raw) && !(svg && match[0].endsWith('/>'))) {
      const close = new RegExp('</' + name + '\\s*>', 'gi')
      close.lastIndex = cursor
      const end = close.exec(text)
      if (!end) {
        protect(start, text.length)
        break
      }
      const content = text.slice(cursor, end.index)
      cursor = close.lastIndex
      if (metadata) {
        if (name === 'metadata')
          remove(start, cursor, '<metadata> block', 'informational', 'doc_property')
        else remove(start, cursor, 'XMP metadata element', 'probable', 'xmp')
        continue
      }
      if (
        !svg &&
        name === 'script' &&
        attrs.get('type')?.toLowerCase() === 'application/ld+json' &&
        softwareProvenance(content)
      ) {
        remove(start, cursor, 'JSON-LD provenance block', 'probable')
        continue
      }
    }
    for (const [from, to] of marks) remove(from, to, 'data-ai attribute', 'probable')
    if (cursor > bodyStart && (name === 'script' || name === 'style')) protect(bodyStart, cursor)
  }
  return {
    output: splice(text, splices).text,
    findings,
    splices,
    ...(protectedRanges.length ? { protectedRanges } : {}),
  }
}

// An organisation elsewhere in a schema does not identify a software creator.
function softwareProvenance(content: string): boolean {
  try {
    const data = JSON.parse(content)
    return ['generator', 'creator', 'producer', 'softwareApplication', 'isBasedOn'].some(
      (key) => data?.[key]?.['@type'] === 'SoftwareApplication',
    )
  } catch {
    return false
  }
}

export const cleanSvg = (text: string): TextCleanResult => cleanMarkup(text, true)
export const cleanHtml = (text: string): TextCleanResult => cleanMarkup(text, false)

// Frontmatter keys that record which tool wrote the document.
const AI_FRONTMATTER_KEY =
  /^(?:ai|ai_generated|ai-generated|generator|generated_by|generated-by|model|llm|assistant|tool|openai|chatgpt|claude|gemini|copilot)\s*:/i

/**
 * Markdown carries provenance in YAML frontmatter, so only the frontmatter is
 * touched — and only the keys that name a tool. Everything else in the block is
 * the author's own metadata.
 */
export function cleanMarkdown(text: string): TextCleanResult {
  const unchanged = { output: text, findings: [], splices: [] }
  const header = /^---\r?\n/.exec(text)
  if (!header) return unchanged
  const close = /^---\r?$/gm
  close.lastIndex = header[0].length
  const end = close.exec(text)
  if (!end) return unchanged

  const findings: Finding[] = []
  const splices: Splice[] = []
  const block = text.slice(header[0].length, end.index)
  const lines = [...block.matchAll(/([^\n]*)\n/g)]
  // Horizontal rules can also surround ordinary paragraphs.
  if (lines.some((line) => !/^(?:\s|#|[\w.$-]+\s*:|- |$)/.test(line[1] ?? ''))) return unchanged
  for (const [index, match] of lines.entries()) {
    const line = (match[1] ?? '').replace(/\r$/, '')
    if (!AI_FRONTMATTER_KEY.test(line)) continue
    // A nested key or continuation belongs to its parent. Only edit a
    // complete, single-line scalar. Leave ambiguous YAML intact.
    const value = line.slice(line.indexOf(':') + 1).trim()
    if (!value || /^[#|>{[&*!]/.test(value)) continue
    if (/^['"]/.test(value) && !/^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')\s*(?:#.*)?$/.test(value))
      continue
    let next = index + 1
    while (next < lines.length && !lines[next]?.[1]?.trim()) next++
    if (/^\s+\S/.test(lines[next]?.[1] ?? '')) continue
    const offset = header[0].length + match.index
    findings.push({
      kind: 'doc_property',
      verdict: 'probable',
      offset,
      length: line.length,
      label: 'AI provenance key in frontmatter',
      evidence: snippet(line),
      replacement: '',
    })
    splices.push({ start: offset, end: offset + match[0].length, to: '' })
  }
  return { output: splice(text, splices).text, findings, splices }
}
