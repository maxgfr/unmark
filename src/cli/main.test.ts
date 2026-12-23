import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { main } from './main.ts'
import { jpeg, pdf, png, textChunkData, textPdf, zip, exifSegment } from '../test/containers.ts'
import { c2paStore, CLAUDE_STORE } from '../test/c2pa.ts'
import { encodeStego } from '../core/text/stego.ts'
import { AI_FR, HUMAN_EN, HUMAN_FR } from '../test/authorship-samples.ts'

let dir = ''
let out: string[] = []
let err: string[] = []

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'unmark-cli-'))
  out = []
  err = []
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    out.push(String(chunk))
    return true
  })
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    err.push(String(chunk))
    return true
  })
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

const stdout = () => out.join('')
const stderr = () => err.join('')

const file = async (name: string, content: string | Uint8Array) => {
  const path = join(dir, name)
  await writeFile(path, content)
  return path
}

const MARKED = `Quarterly results.${encodeStego('leaker-4417', 'zero-width')}`

describe('argument handling', () => {
  it('prints the version', async () => {
    expect(await main(['--version'])).toBe(0)
    expect(stdout().trim()).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('prints usage with no arguments', async () => {
    expect(await main([])).toBe(0)
    expect(stdout()).toContain('USAGE')
  })

  it('rejects an unknown command without pretending to work', async () => {
    expect(await main(['sanitise', 'x.txt'])).toBe(2)
    expect(stderr()).toContain('unknown command')
  })

  it('reports a missing file rather than throwing', async () => {
    expect(await main(['inspect', join(dir, 'nope.txt')])).toBe(2)
    expect(stderr()).toContain('unmark:')
  })
})

describe('inspect', () => {
  it('exits 1 when something confirmed is present, so scripts can branch on it', async () => {
    expect(await main(['inspect', await file('marked.txt', MARKED)])).toBe(1)
  })

  it('exits 0 on a clean file', async () => {
    expect(await main(['inspect', await file('clean.txt', 'Nothing here.\n')])).toBe(0)
    expect(stdout()).toContain('nothing found')
  })

  it('changes nothing on disk', async () => {
    const path = await file('marked.txt', MARKED)
    await main(['inspect', path])
    expect(await readFile(path, 'utf8')).toBe(MARKED)
  })

  it('says removable, never removed, because it changed nothing', async () => {
    await main(['inspect', await file('marked.txt', MARKED)])
    expect(stdout()).toContain('removable')
    expect(stdout()).not.toMatch(/\bremoved\b/)
    expect(stdout()).toMatch(/\d+ removable — nothing was changed, `unmark clean` removes them/)
  })

  it('decodes a C2PA manifest and places the picture in a Word document', async () => {
    const docx = zip([
      { name: '[Content_Types].xml', content: '<Types/>' },
      {
        name: 'word/document.xml',
        content:
          '<w:document><w:body><w:p><w:r><w:drawing><a:blip r:embed="rId1"/></w:drawing></w:r></w:p>' +
          '<w:p><w:r><w:t>Figure 4. Classification.</w:t></w:r></w:p></w:body></w:document>',
      },
      {
        name: 'word/_rels/document.xml.rels',
        content:
          '<Relationships><Relationship Id="rId1" Target="media/image1.png"/></Relationships>',
      },
      {
        name: 'word/media/image1.png',
        content: png([{ type: 'caBX', data: c2paStore(CLAUDE_STORE) }]),
      },
    ])
    const path = await file('thesis.docx', docx)
    expect(await main(['inspect', path])).toBe(1)
    const text = stdout()
    expect(text).toContain('file passed through an AI tool (Claude')
    expect(text).toContain('Anthropic Files 1.0.0')
    expect(text).toContain('“Claude provided this file at the request of a user.”')
    expect(text).toContain('paragraph 1 — Figure 4. Classification.')
    expect(text).toContain('Pictures in the document')

    out = []
    await main(['inspect', path, '--json'])
    const report = JSON.parse(stdout())
    expect(report.media).toEqual([
      expect.objectContaining({
        part: 'word/media/image1.png',
        paragraph: 1,
        caption: 'Figure 4. Classification.',
      }),
    ])
    const c2pa = report.findings.find((finding: { kind: string }) => finding.kind === 'c2pa')
    expect(c2pa.c2pa.origin).toBe('ai_tool')
    expect(c2pa.placement).toEqual({ paragraph: 1, caption: 'Figure 4. Classification.' })
  })

  it('says what it scanned inside a PDF', async () => {
    const path = await file(
      'export.pdf',
      pdf({
        images: [
          { data: jpeg([{ marker: 0xe1, data: exifSegment('x') }]), filters: ['DCTDecode'] },
        ],
      }),
    )
    await main(['inspect', path])
    expect(stdout()).toContain('scanned: 1 image XObject (1 JPEG): 0 C2PA, 1 EXIF, 0 XMP')
    expect(stdout()).toContain('scanned: 0 attached files: 0 C2PA')

    out = []
    await main(['inspect', path, '--json'])
    expect(JSON.parse(stdout()).coverage).toHaveLength(2)
  })

  it('folds a crowd of carriers into a line per codepoint', async () => {
    // The payload above is 88 carriers. A report that prints all of them buries
    // the one line worth reading.
    //
    // A line per codepoint rather than one for the lot: the fold keys on the
    // label, so a binary alphabet comes back as its two symbols. That is the
    // scheme rather than a detail — "88 zero-width characters" does not say
    // whether they are one symbol or four.
    await main(['inspect', await file('marked.txt', MARKED)])
    expect(stdout().split('\n').length).toBeLessThan(14)
    expect(stdout()).toMatch(/\d+ × zero-width character/)
  })

  it('emits parseable JSON', async () => {
    await main(['inspect', await file('marked.txt', MARKED), '--json'])
    const report = JSON.parse(stdout())
    expect(report.format).toBe('Text')
    expect(report.findings.length).toBeGreaterThan(0)
  })

  it('reports the writing style of a text file, as the skill says it does', async () => {
    const path = await file('draft.md', STYLED)
    expect(await main(['inspect', path])).toBe(0)
    expect(stdout()).toContain('Writing style')
  })

  it('carries the style report and its findings in JSON', async () => {
    await main(['inspect', await file('draft.md', STYLED), '--json'])
    const report = JSON.parse(stdout())
    expect(report.style.measurable).toBe(true)
    expect(report.stylometryFindings.length).toBeGreaterThan(0)
    expect(report.stylometryFindings.every((f: { kind: string }) => f.kind === 'stylometry')).toBe(
      true,
    )
  })

  it('says nothing about style for a binary file', async () => {
    await main(['inspect', await file('image.png', png([])), '--json'])
    const report = JSON.parse(stdout())
    expect(report.style).toBeUndefined()
  })
})

// Style tells in every layer, and not a single mark. `inspect` must report the
// first and `audit` must still call the file clean: a tree of drafts is not a
// tree of marked files.
const STYLED = Array.from(
  { length: 9 },
  (_, i) =>
    `This rich tapestry is a testament to the ever-evolving landscape of case ${i}. It is not just robust, but seamless. The result is fast, cheap, and reliable, a pivotal and crucial moment.`,
).join(' ')

describe('inspect on an encrypted PDF', () => {
  it('explains once why nothing was read', async () => {
    await main(['inspect', await file('locked.pdf', pdf({ encrypted: true }))])
    expect(stdout().match(/Remove the password/g)).toHaveLength(1)
  })
})

describe('decode', () => {
  it('recovers the payload rather than only reporting that one exists', async () => {
    expect(await main(['decode', await file('marked.txt', MARKED)])).toBe(0)
    expect(stdout()).toContain('leaker-4417')
  })

  it('exits 1 when there is nothing hidden', async () => {
    expect(await main(['decode', await file('clean.txt', 'Nothing.')])).toBe(1)
  })
})

describe('clean', () => {
  it('writes the stripped text to stdout and leaves the file alone', async () => {
    const path = await file('marked.txt', MARKED)
    expect(await main(['clean', path])).toBe(0)
    expect(stdout()).toBe('Quarterly results.')
    expect(await readFile(path, 'utf8')).toBe(MARKED)
  })

  it('rewrites the file with --in-place', async () => {
    const path = await file('marked.txt', MARKED)
    expect(await main(['clean', path, '--in-place'])).toBe(0)
    expect(await readFile(path, 'utf8')).toBe('Quarterly results.')
  })

  it('says removed once it has actually removed something', async () => {
    await main(['clean', await file('marked.txt', MARKED), '--in-place'])
    expect(stderr()).toMatch(/\d+ removed/)
    expect(stderr()).not.toContain('removable')
  })

  it('refuses --in-place on stdin instead of guessing what to write', async () => {
    expect(await main(['clean', '-', '--in-place'])).toBe(2)
    expect(stderr()).toContain('needs a file')
  })

  it('strips a PNG in place and leaves it re-inspectable as clean', async () => {
    const marked = png([
      { type: 'tEXt', data: textChunkData('Software', 'SomeGenerator 3.1') },
      { type: 'caBX', data: 'signed manifest' },
    ])
    const path = await file('marked.png', marked)

    await main(['clean', path, '--in-place'])
    const after = new Uint8Array(await readFile(path))
    expect(after.length).toBeLessThan(marked.length)

    out = []
    expect(await main(['inspect', path])).toBe(0)
    expect(stdout()).toContain('nothing found')
  })

  it('keeps a load-bearing carrier that a naive strip would delete', async () => {
    const family = `${String.fromCodePoint(0x1f468)}${String.fromCodePoint(0x200d)}${String.fromCodePoint(0x1f469)}`
    const path = await file('emoji.txt', family)
    await main(['clean', path, '--in-place'])
    expect(await readFile(path, 'utf8')).toBe(family)
  })

  it('keeps the file it replaces: same link, same mode, no leftovers', async () => {
    // `--in-place` used to be `writeFile(target)`, which opens with 'w' and
    // truncates before a byte goes in: a full disk or a Ctrl-C partway through
    // a large PDF left the user's only copy empty with the original gone. It
    // writes a sibling and renames over the target now.
    //
    // The atomicity is not what this asserts — a torn write is not something a
    // test here can stage. What it asserts is everything the new path could
    // plausibly break and the old one got for free: a symlink must still be a
    // symlink rather than replaced by a regular file, the mode must survive a
    // rename that would otherwise bring the temporary file's own, and the
    // sibling must not be left lying around.
    const path = await file('marked.txt', MARKED)
    await chmod(path, 0o640)
    const link = join(dir, 'link.txt')
    await symlink(path, link)

    expect(await main(['clean', link, '--in-place'])).toBe(0)

    // Followed, not replaced: the old behaviour, and the one nobody is
    // surprised by. A rename would otherwise leave a regular file where the
    // symlink was.
    expect((await lstat(link)).isSymbolicLink()).toBe(true)
    expect(await readFile(path, 'utf8')).toBe('Quarterly results.')
    // A rename carries the temporary file's permissions with it, and 0600 in
    // place of 0640 is a change nobody asked for.
    expect((await stat(path)).mode & 0o777).toBe(0o640)
    // And nothing left behind.
    expect((await readdir(dir)).sort()).toEqual(['link.txt', 'marked.txt'])
  })

  it('strips it anyway under --paranoid', async () => {
    const family = `${String.fromCodePoint(0x1f468)}${String.fromCodePoint(0x200d)}${String.fromCodePoint(0x1f469)}`
    const path = await file('emoji.txt', family)
    await main(['clean', path, '--in-place', '--paranoid'])
    expect(await readFile(path, 'utf8')).not.toBe(family)
  })
})

describe('audit', () => {
  it('walks a tree and lists only the files carrying marks', async () => {
    await file('marked.txt', MARKED)
    await file('clean.txt', 'Nothing here.')
    await file('page.html', '<html><meta name="generator" content="X"></html>')

    expect(await main(['audit', dir])).toBe(1)
    expect(stdout()).toContain('marked.txt')
    expect(stdout()).toContain('page.html')
    expect(stdout()).not.toContain('clean.txt')
  })

  it('exits 0 when a tree is clean', async () => {
    await file('a.txt', 'Nothing.')
    expect(await main(['audit', dir])).toBe(0)
  })

  it('does not count writing style as a mark', async () => {
    // `inspect` reports style; `audit` answers "which files carry marks". A
    // tree of ordinary drafts that audit calls marked would make the answer
    // useless, so style stays out of it.
    await file('draft.txt', STYLED)
    expect(await main(['audit', dir])).toBe(0)
  })

  it('follows a symlinked file instead of silently skipping it', async () => {
    // `Dirent.isFile()` is false for a symlink, so a linked file or directory
    // was dropped with no note at all. In a repo where docs/ is a link,
    // `unmark audit .` answered "nothing marked" and exit 0.
    const hidden = join(dir, 'elsewhere')
    await mkdir(hidden)
    await writeFile(join(hidden, 'marked.txt'), MARKED)
    await symlink(join(hidden, 'marked.txt'), join(dir, 'link.txt'))

    expect(await main(['audit', dir])).toBe(1)
    expect(stdout()).toContain('link.txt')
  })

  it('does not walk a symlink loop forever', async () => {
    await symlink(dir, join(dir, 'self'))
    await file('a.txt', 'Nothing.')
    expect(await main(['audit', dir])).toBe(0)
  })

  it('keeps going when one directory cannot be read, and says which', async () => {
    // `readdir` threw out of the generator, past the per-file catch, into
    // main's handler: exit 2, no partial results, and nothing said about which
    // directory. A folder you cannot read is ordinary in a home directory.
    await file('marked.txt', MARKED)
    const shut = join(dir, 'shut')
    await mkdir(shut)
    await writeFile(join(shut, 'inner.txt'), 'Nothing.')
    await chmod(shut, 0o000)

    try {
      expect(await main(['audit', dir])).toBe(1)
      expect(stdout()).toContain('marked.txt')
      expect(stderr()).toContain('skipped')
    } finally {
      await chmod(shut, 0o755)
    }
  })
})

describe('the rewrite loop', () => {
  const SLOP = [
    '# Strategic Negotiations And Global Partnerships',
    '',
    'In order to understand the landscape, let us delve into this tapestry.',
    'Revenue rose 4.2% in March 2024.',
    '',
    '```js',
    'const utilize = 1 // in order to keep this',
    '```',
    '',
    'I hope this helps!',
  ].join('\n')

  it('briefs what must be fixed and what must survive', async () => {
    await file('slop.md', SLOP)
    expect(await main(['brief', join(dir, 'slop.md')])).toBe(0)

    const brief = JSON.parse(stdout()) as {
      facts: { numbers: string[]; names: string[] }
      protected: { why: string; text: string }[]
    }
    expect(brief.facts.numbers).toContain('4.2%')
    expect(brief.protected.some((span) => span.text.includes('const utilize = 1'))).toBe(true)
    // The heading's words are not names, or the sentence-case fix would be
    // rejected as having lost them.
    expect(brief.facts.names).not.toContain('Partnerships')
  })

  it('prints the prompt and contacts nothing', async () => {
    await file('slop.md', SLOP)
    expect(await main(['rewrite', join(dir, 'slop.md'), '--print-prompt'])).toBe(0)
    expect(stdout()).toContain('PROTECTED SPANS')
    expect(stdout()).toContain('const utilize = 1')
  })

  it('rejects a rewrite that lost a fact, reintroduced a pattern or edited code', async () => {
    await file('slop.md', SLOP)
    await file(
      'bad.md',
      '# Strategic negotiations\n\nLet us delve into this tapestry.\n\n```js\nconst utilize = 2\n```\n\nI hope this helps!',
    )

    expect(await main(['verify', join(dir, 'bad.md'), '--against', join(dir, 'slop.md')])).toBe(1)
    const report = stdout()
    expect(report).toContain('rejected')
    expect(report).toContain('4.2%')
    expect(report).toContain('protected')
  })

  it('refuses to verify without an original to compare against', async () => {
    await file('bad.md', 'anything')
    expect(await main(['verify', join(dir, 'bad.md')])).toBe(2)
    expect(stderr()).toContain('--against')
  })

  it('does not mistake a flag value for the file to read', async () => {
    // `--model x` used to leave `x` looking like a positional argument, so the
    // command would try to read a file named after the model.
    await file('slop.md', SLOP)
    expect(
      await main(['rewrite', join(dir, 'slop.md'), '--model', 'some/model', '--print-prompt']),
    ).toBe(0)
    expect(stdout()).toContain('DOCUMENT')
  })
})

describe('--plain', () => {
  it('is the same preset as the two flags together', async () => {
    const text = 'In order to proceed we utilize the report. I hope this helps!'
    await file('a.md', text)
    await main(['clean', join(dir, 'a.md'), '--plain'])
    const withPreset = stdout()

    out = []
    await main(['clean', join(dir, 'a.md'), '--typography', '--humanise'])
    expect(stdout()).toBe(withPreset)
    expect(withPreset).toContain('To proceed we use the report.')
  })
})

describe('argument parsing', () => {
  it('does not lose the target when it equals a flag value', async () => {
    // `verify x.md --against x.md` used to consume flag values by string, which
    // deleted the positional too. The target fell back to `-`, and the command
    // blocked on stdin that was never coming — a silent hang on the most
    // natural first thing anyone tries.
    await file('same.md', 'The report arrived. In order to proceed we utilize it.')
    const path = join(dir, 'same.md')

    const code = await main(['verify', path, '--against', path])
    expect(code).toBe(1)
    expect(stdout()).toContain('same.md against')
  })

  it('refuses an --attempts that is not a count, rather than using three', async () => {
    // `Number('abc')` is NaN and `--attempts 0` is 0; both are falsy, both were
    // dropped by the spread that built the options, and both came out as the
    // default of 3. Someone writing `--attempts 0` to mean "check, spend
    // nothing" got three paid calls.
    await file('draft.md', 'Some prose here.')
    for (const bad of ['abc', '0', '-2']) {
      // oxlint-disable-next-line no-await-in-loop
      expect(await main(['rewrite', join(dir, 'draft.md'), '--attempts', bad])).toBe(2)
      expect(stderr()).toContain('--attempts')
    }
  })

  it('reads the file named after a --model, not the model', async () => {
    await file('draft.md', 'Some prose here.')
    expect(
      await main(['rewrite', join(dir, 'draft.md'), '--model', 'vendor/model', '--print-prompt']),
    ).toBe(0)
    expect(stdout()).toContain('Some prose here.')
  })

  it('accepts --force, which the documentation promises', async () => {
    // The flag was documented in the skill's format reference and parsed
    // nowhere — so following the docs produced the refusal anyway with no
    // signal that the flag had done nothing.
    await file('plain.txt', 'Nothing hidden.')
    expect(await main(['clean', join(dir, 'plain.txt'), '--force'])).toBe(0)
  })

  it('refuses an option it does not know, rather than ignoring it', async () => {
    // The bug the test above could only work around one flag at a time. Any
    // argument starting with a dash went into a set nobody checked, so a typo
    // was indistinguishable from silence: `--in-plce` exited 0 having written
    // nothing at all, and `unmark clean x --in-place || fail` in CI passed
    // while the file sat untouched.
    await file('plain.txt', 'Nothing hidden.')
    expect(await main(['clean', join(dir, 'plain.txt'), '--in-plce'])).toBe(2)
    expect(stderr()).toContain('--in-plce')
    expect(stdout()).toBe('')
  })

  it('names every unknown option, not just the first', async () => {
    await file('plain.txt', 'Nothing hidden.')
    expect(await main(['clean', join(dir, 'plain.txt'), '--in-plce', '--typograhpy'])).toBe(2)
    expect(stderr()).toContain('--in-plce')
    expect(stderr()).toContain('--typograhpy')
  })

  it('takes a flag written with an equals sign', async () => {
    await file('draft.md', 'Some prose here.')
    expect(
      await main(['rewrite', join(dir, 'draft.md'), '--model=vendor/model', '--print-prompt']),
    ).toBe(0)
  })

  it('leaves a terminal alone rather than writing binary to it', async () => {
    // It used to print "this is binary, redirect stdout" and then write the
    // bytes on the next line, scrambling the terminal it had just said it was
    // protecting. Redirected — which is what a test is — the bytes are the
    // point, so that path is unchanged.
    await file('shot.png', png())
    ;(process.stdout as { isTTY?: boolean }).isTTY = true
    try {
      expect(await main(['clean', join(dir, 'shot.png')])).toBe(2)
      expect(stderr()).toContain('nothing was written')
      expect(stdout()).toBe('')
    } finally {
      delete (process.stdout as { isTTY?: boolean }).isTTY
    }
  })
})

describe('detect', () => {
  // Residue lifts the score to the threshold and the vocabulary corroborates
  // it, so this reads as likely AI under any calibration the guards allow.
  const LOADED = `${AI_FR}\n\nJ'espère que cela vous aide !`
  const parse = () => JSON.parse(stdout())

  it('reports a verdict, located findings and the disclaimer as JSON', async () => {
    const code = await main(['detect', await file('draft.md', LOADED), '--json'])
    const report = parse()
    expect(['likely_ai', 'uncertain', 'likely_human']).toContain(report.verdict)
    expect(report.findings.every((f: { line: number }) => f.line >= 1)).toBe(true)
    expect(report.disclaimer).toMatch(/^Not proof/)
    expect(code).toBe(report.verdict === 'likely_ai' ? 1 : 0)
  })

  it('exits 1 on likely_ai', async () => {
    expect(await main(['detect', await file('draft.md', LOADED)])).toBe(1)
  })

  it('exits 0 on real human prose, and never says a person wrote it', async () => {
    // Which of the two lower verdicts it reaches depends on the calibration;
    // that it is one of them, with the disclaimer, does not.
    expect(await main(['detect', await file('fiche.md', HUMAN_FR)])).toBe(0)
    expect(stdout()).toMatch(
      /Few AI-writing signals found|Uncertain: not enough to call it either way/,
    )
    expect(stdout()).toContain('Not proof')
    expect(stdout()).not.toMatch(/written by a (?:person|human)/i)
  })

  it('exits 3 on a text too short to assess', async () => {
    const short = HUMAN_FR.split(/\s+/).slice(0, 40).join(' ')
    expect(await main(['detect', await file('short.txt', short)])).toBe(3)
    expect(stdout()).toContain('Not enough text')
  })

  it('renders Markdown with a passages table, reading the file and not the flag value', async () => {
    expect(await main(['detect', '--format', 'md', await file('draft.md', LOADED)])).toBe(1)
    expect(stdout()).toContain('| Line |')
    expect(stdout()).toContain('# Authorship assessment')
  })

  it('treats --json and --format json alike', async () => {
    await main(['detect', await file('draft.md', LOADED), '--format', 'json'])
    expect(parse().schemaVersion).toBe(1)
  })

  it('filters the listed passages with --min-score, never the verdict', async () => {
    const path = await file('draft.md', LOADED)
    await main(['detect', path, '--json'])
    const all = parse()
    out = []
    await main(['detect', path, '--json', '--min-score', '0.99'])
    const filtered = parse()
    expect(filtered.verdict).toBe(all.verdict)
    expect(filtered.score).toBe(all.score)
    expect(filtered.spans.length).toBeLessThan(all.spans.length)
  })

  it('takes a language instead of detecting it', async () => {
    await main(['detect', await file('news.md', HUMAN_FR), '--json', '--lang', 'en'])
    expect(parse().language.document).toBe('en')
  })

  it('refuses a bad value with exit 2', async () => {
    const path = await file('draft.md', LOADED)
    expect(await main(['detect', path, '--lang', 'de'])).toBe(2)
    expect(await main(['detect', path, '--format', 'pdf'])).toBe(2)
    expect(await main(['detect', path, '--min-score', '2'])).toBe(2)
    expect(await main(['detect', path, '--min-score', 'abc'])).toBe(2)
    expect(stderr()).toContain('--lang')
  })

  it('refuses a flag given without its value, rather than using the default', async () => {
    const path = await file('draft.md', LOADED)
    expect(await main(['detect', path, '--format'])).toBe(2)
    expect(await main(['detect', path, '--lang', '--json'])).toBe(2)
    expect(await main(['detect', path, '--min-score'])).toBe(2)
    expect(stderr()).toContain('needs a value')
  })

  it('refuses a binary file with exit 2 and says what to do', async () => {
    expect(await main(['detect', await file('image.png', png([]))])).toBe(2)
    expect(stderr()).toMatch(/text/i)
  })

  it('names placeholder residue by its pattern id', async () => {
    await main([
      'detect',
      await file('letter.txt', `${HUMAN_FR}\n\nCordialement, [Votre nom]`),
      '--json',
    ])
    expect(parse().findings.map((f: { patternId: string }) => f.patternId)).toContain(
      'any.residue.placeholder',
    )
  })
})

describe('detect on a .docx or a PDF', () => {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
  const para = (text: string, style?: string) =>
    `<w:p>${style ? `<w:pPr><w:pStyle w:val="${style}"/></w:pPr>` : ''}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
  const paragraphs = HUMAN_EN.split('\n\n')
  const thesis = (media: { name: string; content: Uint8Array }[] = []) =>
    zip([
      { name: '[Content_Types].xml', content: '<Types/>' },
      {
        name: 'word/document.xml',
        content: `<w:document ${W}><w:body>${para('2.4 Methods', 'Heading2')}${paragraphs.map((p) => para(p)).join('')}${para('Figure 1. A caption.')}</w:body></w:document>`,
      },
      ...media,
    ])
  const parse = () => JSON.parse(stdout())

  it('reads the body of a .docx and says what it left out', async () => {
    const code = await main(['detect', await file('thesis.docx', thesis()), '--json'])
    const report = parse()
    expect(code).toBe(0)
    expect(report.words).toBeGreaterThan(150)
    expect(report.document).toMatchObject({
      container: 'DOCX',
      paragraphs: 4,
      skipped: { heading: 1, caption: 1 },
    })
  })

  it('places passages on the pages of the printed PDF', async () => {
    const printed = textPdf([
      `2.4 Methods\n\n${paragraphs.slice(0, 2).join('\n\n')}`,
      paragraphs.slice(2).join('\n\n'),
    ])
    await main([
      'detect',
      await file('thesis.docx', thesis()),
      '--pages',
      await file('thesis.pdf', printed),
      '--min-score',
      '0',
      '--json',
    ])
    const report = parse()
    expect(report.document.placed).toBe(4)
    const [block] = report.blocks
    expect(block.location).toEqual({ paragraph: 2, page: 1, section: '2.4 Methods' })
    expect(block.endLocation).toMatchObject({ paragraph: 5, page: 2 })
  })

  it('says in the terminal how many paragraphs were placed on a page', async () => {
    await main([
      'detect',
      await file('thesis.docx', thesis()),
      '--pages',
      await file('thesis.pdf', textPdf([HUMAN_EN])),
    ])
    expect(stdout()).toContain('read from DOCX, 4 paragraphs')
    expect(stdout()).toMatch(/4 of 4 paragraphs placed on a page of .*thesis\.pdf/)
  })

  it('reads a PDF page by page', async () => {
    await main(['detect', await file('thesis.pdf', textPdf(paragraphs)), '--json'])
    const report = parse()
    expect(report.document).toMatchObject({ container: 'PDF', pages: 4 })
    expect(report.words).toBeGreaterThan(150)
  })

  it('lists the container marks as file marks, apart from the text', async () => {
    const manifest = png([{ type: 'caBX', data: new Uint8Array([0, 0, 0, 8]) }])
    await main([
      'detect',
      await file('thesis.docx', thesis([{ name: 'word/media/image1.png', content: manifest }])),
      '--json',
    ])
    const report = parse()
    expect(report.fileMarks).toEqual([
      expect.objectContaining({ origin: 'file', kind: 'c2pa', where: 'word/media/image1.png' }),
    ])
    expect(report.verdict).not.toBe('likely_human')
  })

  it('says what a C2PA manifest declares, and which figure it is on', async () => {
    const W2 = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    const docx = zip([
      { name: '[Content_Types].xml', content: '<Types/>' },
      {
        name: 'word/document.xml',
        content: `<w:document ${W2} xmlns:r="r"><w:body>${paragraphs.map((p) => para(p)).join('')}<w:p><w:r><w:drawing><a:blip r:embed="rId9"/></w:drawing></w:r></w:p>${para('Figure 4. Classification.')}</w:body></w:document>`,
      },
      {
        name: 'word/_rels/document.xml.rels',
        content:
          '<Relationships><Relationship Id="rId9" Type="image" Target="media/image24.png"/></Relationships>',
      },
      {
        name: 'word/media/image24.png',
        content: png([{ type: 'caBX', data: c2paStore(CLAUDE_STORE) }]),
      },
    ])
    await main(['detect', await file('thesis.docx', docx), '--json'])
    const [mark] = parse().fileMarks
    expect(mark.c2pa.origin).toBe('ai_tool')
    expect(mark.placement).toEqual({ paragraph: 5, caption: 'Figure 4. Classification.' })
  })

  it('gives sweep the same verdict as detect on a file that carries a mark', async () => {
    const manifest = png([{ type: 'caBX', data: c2paStore(CLAUDE_STORE) }])
    const path = await file(
      'thesis.docx',
      thesis([{ name: 'word/media/image1.png', content: manifest }]),
    )
    await main(['detect', path, '--json'])
    const detected = parse()
    out = []
    await main(['sweep', path, '--json'])
    const swept = parse()
    expect(swept.verdict).toBe(detected.verdict)
    expect(swept.verdict).not.toBe('likely_human')
    expect(swept.fileMarks).toHaveLength(1)
  })

  it('does not say "no technical mark" when the file carries one', async () => {
    const manifest = png([{ type: 'caBX', data: c2paStore(CLAUDE_STORE) }])
    const path = await file(
      'thesis.docx',
      thesis([{ name: 'word/media/image1.png', content: manifest }]),
    )
    await main(['detect', path, '--format', 'md'])
    expect(stdout()).not.toContain('no technical mark')
    expect(stdout()).toContain('the file carries 1 mark')
  })

  it('briefs, verifies and rewrites the prose of a .docx, not its zip bytes', async () => {
    const path = await file('thesis.docx', thesis())
    expect(await main(['brief', path])).toBe(0)
    expect(JSON.parse(stdout()).words).toBeLessThan(1000)
    out = []
    expect(
      await main([
        'verify',
        await file('rewritten.md', paragraphs.join('\n\n')),
        '--against',
        path,
      ]),
    ).toBe(0)
    out = []
    expect(await main(['rewrite', path, '--in-place', '--print-prompt'])).toBe(2)
    expect(stderr()).toContain('--in-place')
  })

  it('reads the marks of --source for a text extracted from it', async () => {
    const manifest = png([{ type: 'caBX', data: new Uint8Array([0, 0, 0, 8]) }])
    const source = await file(
      'thesis.docx',
      thesis([{ name: 'word/media/image1.png', content: manifest }]),
    )
    await main(['detect', await file('thesis.txt', HUMAN_EN), '--source', source, '--json'])
    expect(parse().fileMarks).toHaveLength(1)
  })

  it('warns when the --pages PDF does not look like the same document', async () => {
    await main([
      'detect',
      await file('thesis.docx', thesis()),
      '--pages',
      await file('other.pdf', textPdf(['Something else entirely, about a different subject.'])),
    ])
    expect(stderr()).toMatch(/only 0 of 4 paragraphs.*other\.pdf/)
  })

  it('says when --source cannot be read, or is not a document', async () => {
    expect(
      await main(['detect', await file('a.txt', HUMAN_EN), '--source', join(dir, 'missing.docx')]),
    ).toBe(2)
    expect(stderr()).toContain('cannot read')
    err = []
    await main(['detect', await file('a.txt', HUMAN_EN), '--source', await file('b.txt', HUMAN_EN)])
    expect(stderr()).toContain('no file marks')
  })

  it('names an encrypted PDF as unreadable, not as too short', async () => {
    const code = await main([
      'detect',
      await file('locked.pdf', pdf({ encrypted: true })),
      '--json',
    ])
    const report = parse()
    expect(code).toBe(3)
    expect(report.abstainReason).toBe('unreadable')
    expect(report.fileMarks).toEqual([])
  })

  it('refuses --pages that is not a PDF', async () => {
    const code = await main([
      'detect',
      await file('a.txt', HUMAN_EN),
      '--pages',
      await file('b.txt', 'x'),
    ])
    expect(code).toBe(2)
    expect(stderr()).toContain('--pages needs a PDF')
  })
})

describe('sweep', () => {
  const ARTICLE = [
    '## Discussion',
    '',
    'To our knowledge, this is the longest series [12]. These data cannot be directly extrapolated, but they could support the plausibility of a risk [32].',
    '',
    'The result could potentially change with a larger series [4].',
  ].join('\n')
  const parse = () => JSON.parse(stdout())

  it('lists every sentence with a habit, quoted and checked against the file', async () => {
    const path = await file('article.md', ARTICLE)
    expect(await main(['sweep', path, '--json'])).toBe(0)
    const { rows, counts } = parse()
    expect(rows.length).toBe(3)
    expect(counts.stacked_hedge).toBeGreaterThanOrEqual(1)
    for (const row of rows) expect(row.quote.found).toEqual([path])
    expect(rows.at(-1).rewrite).toMatchObject({ verified: true, source: 'rule' })
  })

  it('renders the table current text → replace with', async () => {
    await main(['sweep', await file('article.md', ARTICLE), '--format', 'md'])
    expect(stdout()).toContain('| Where | Current text | Replace with |')
    expect(stdout()).toContain('## Discussion')
  })

  it('prints the prompt for an agent and applies its answer through the gate', async () => {
    const path = await file('article.md', ARTICLE)
    await main(['sweep', path, '--print-prompt'])
    const prompt = stdout()
    const id = /"id": "(S\d+)"/.exec(prompt.slice(prompt.indexOf('cannot be directly') - 200))?.[1]
    expect(id).toBeDefined()
    out = []
    const answers = await file(
      'rewrites.json',
      JSON.stringify([
        { id, rewrite: 'These data concern another device, but they make a risk plausible [32].' },
      ]),
    )
    await main(['sweep', path, '--apply', answers, '--json'])
    const row = parse().rows.find((r: { id: string }) => r.id === id)
    expect(row.rewrite).toMatchObject({ source: 'agent', verified: true })
  })

  it('marks a rewrite that lost a reference call as rejected, never proposed', async () => {
    const path = await file('article.md', ARTICLE)
    await main(['sweep', path, '--json'])
    const { id } = parse().rows.find((r: { text: string }) => r.text.includes('cannot be'))
    out = []
    const answers = await file(
      'rewrites.json',
      JSON.stringify([{ id, rewrite: 'A risk is plausible.' }]),
    )
    await main(['sweep', path, '--apply', answers, '--format', 'md'])
    expect(stdout()).toContain('rewrite rejected')
  })

  it('says when the --apply file cannot be read, rather than calling it not JSON', async () => {
    const code = await main([
      'sweep',
      await file('a.md', ARTICLE),
      '--apply',
      join(dir, 'missing.json'),
    ])
    expect(code).toBe(2)
    expect(stderr()).toContain('cannot read')
    expect(stderr()).not.toContain('not JSON')
  })

  it('names the ids it does not know and exits 1 when a rewrite was rejected', async () => {
    const path = await file('article.md', ARTICLE)
    await main(['sweep', path, '--json'])
    const { id } = parse().rows.find((r: { text: string }) => r.text.includes('cannot be'))
    out = []
    const answers = await file(
      'rewrites.json',
      JSON.stringify([
        { id, rewrite: 'A risk is plausible.' },
        { id: 'S99999', rewrite: 'Anything.' },
      ]),
    )
    expect(await main(['sweep', path, '--apply', answers, '--format', 'md'])).toBe(1)
    expect(stderr()).toContain('S99999')
    expect(stderr()).toMatch(/0 verified, 1 rejected/)
  })

  it('refuses an --apply file that is not JSON', async () => {
    const code = await main([
      'sweep',
      await file('a.md', ARTICLE),
      '--apply',
      await file('r.json', '{'),
    ])
    expect(code).toBe(2)
  })
})

describe('detect --top and --register', () => {
  it('lists the n sentences scoring highest, even below every band', async () => {
    await main(['detect', await file('fiche.md', HUMAN_EN), '--top', '3', '--json'])
    expect(JSON.parse(stdout()).spans).toHaveLength(3)
  })

  it('says Top n in the terminal', async () => {
    await main(['detect', await file('fiche.md', HUMAN_EN), '--top', '2'])
    expect(stdout()).toContain('Top 2')
  })

  it('reads the academic register when asked, and checks its value', async () => {
    const text = `To our knowledge, nobody has done this. ${HUMAN_EN}`
    await main(['detect', await file('a.md', text), '--register', 'academic', '--json'])
    expect(JSON.parse(stdout()).coverage.register).toBe('academic')
    expect(await main(['detect', await file('a.md', text), '--register', 'legal'])).toBe(2)
    expect(await main(['detect', await file('a.md', text), '--top', 'x'])).toBe(2)
  })
})

describe('safe arguments and write-back', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    ['rewrite', '-', '--attempts', '--print-prompt'],
    ['rewrite', '-', '--model', '--print-prompt'],
    ['rewrite', '-', '--attempts=99999999999999999999'],
    ['clean', '-', '--json=false'],
    ['clean', '-', 'ignored.txt'],
    ['sweep', '-', '--apply='],
    ['detect', '-', '--lang=en', '--lang', 'fr'],
    ['rewrite', '-', '--in-place'],
  ])('rejects invalid arguments before reading input: %s %s %s', async (...args) => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    expect(await main(args)).toBe(2)
    expect(stderr()).not.toBe('')
    expect(stdout()).toBe('')
    expect(fetch).not.toHaveBeenCalled()
  })

  it('treats a flag after -- as the file name', async () => {
    expect(await main(['inspect', '--', '--json'])).toBe(2)
    expect(stderr()).toContain('ENOENT')
    expect(stderr()).toContain('--json')
  })

  it('preserves the UTF-8 signature on stdout and on disk', async () => {
    const path = await file('note.txt', '\uFEFFBon\u200bjour')
    expect(await main(['clean', path])).toBe(0)
    expect(stdout()).toBe('\uFEFFBonjour')
    out = []
    expect(await main(['clean', path, '--in-place', '--json'])).toBe(0)
    expect(JSON.parse(stdout()).writtenInPlace).toBe(true)
    expect(await readFile(path, 'utf8')).toBe('\uFEFFBonjour')
    const before = await stat(path)
    out = []
    expect(await main(['clean', path, '--in-place', '--json'])).toBe(0)
    expect(JSON.parse(stdout()).writtenInPlace).toBe(false)
    expect((await stat(path)).ino).toBe(before.ino)
  })

  it('writes an accepted JSON rewrite only when it changed the file', async () => {
    const path = await file('report.txt', '\uFEFFThe report arrived.')
    vi.stubGlobal(
      'fetch',
      async () => new Response(JSON.stringify({ response: 'The report arrived today.' })),
    )
    const args = ['rewrite', path, '--json', '--in-place']
    expect(await main(args)).toBe(0)
    expect(JSON.parse(stdout())).toMatchObject({ kind: 'accepted', writtenInPlace: true })
    expect(await readFile(path, 'utf8')).toBe('\uFEFFThe report arrived today.')
    out = []
    expect(await main(args)).toBe(0)
    expect(JSON.parse(stdout()).writtenInPlace).toBe(false)
  })

  it('never writes a rejected rewrite or a prompt', async () => {
    const path = await file('report.txt', 'The order includes 123 items.')
    vi.stubGlobal(
      'fetch',
      async () => new Response(JSON.stringify({ response: 'The order includes 999 items.' })),
    )
    const args = ['rewrite', path, '--json', '--in-place']
    expect(await main(args)).toBe(1)
    expect(JSON.parse(stdout())).toMatchObject({ kind: 'rejected', writtenInPlace: false })
    out = []
    expect(await main([...args, '--print-prompt'])).toBe(0)
    expect(JSON.parse(stdout())).toMatchObject({ kind: 'prompt', writtenInPlace: false })
    expect(await readFile(path, 'utf8')).toBe('The order includes 123 items.')
  })

  it('reports a refused file separately, without replacing the original', async () => {
    const path = await file('locked.pdf', pdf({ encrypted: true }))
    const before = await stat(path)
    expect(await main(['inspect', path])).toBe(2)
    expect(stdout()).toContain('processing refused')
    out = []
    expect(await main(['clean', path, '--in-place', '--json'])).toBe(2)
    expect(JSON.parse(stdout()).writtenInPlace).toBe(false)
    expect((await stat(path)).ino).toBe(before.ino)
    out = []
    expect(await main(['audit', dir, '--json'])).toBe(2)
    expect(JSON.parse(stdout())).toMatchObject({ files: [], skipped: [{ file: 'locked.pdf' }] })
    out = []
    await file('marked.txt', MARKED)
    expect(await main(['audit', dir, '--json'])).toBe(1)
    expect(JSON.parse(stdout())).toMatchObject({
      files: [{ file: 'marked.txt' }],
      skipped: [{ file: 'locked.pdf' }],
    })
  })
})
