// oxlint-disable no-await-in-loop -- files are read one at a time so a dropped
// batch appears in the report as it goes, and one unreadable document does not
// take the rest of the batch down with it.
import { lazy, Suspense, useCallback, useMemo, useRef, useState } from 'react'
import { cleanContainer, type ContainerFormat } from '../core/container/index.ts'
import { FILE_ACCEPT, FORMAT_LABELS } from '../core/container/formats.ts'
import type { Finding } from '../core/report.ts'
import { FindingsTable, Limits, Section } from './parts.tsx'
import { decodeUtf8 } from '../core/container/types.ts'
import { IconDownload, IconTrash } from './icons.tsx'
import { saveBlob } from './download.ts'
import { cleanedName, formatBytes } from './format.ts'

// Its own chunk, loaded when a reader opens the assessment of a document.
const DocumentAssessment = lazy(() => import('./DocumentAssessment.tsx'))

/** Containers whose prose `detect` reads. */
const PROSE: ReadonlySet<ContainerFormat> = new Set<ContainerFormat>([
  'DOCX',
  'PDF',
  'Text',
  'Markdown',
  'HTML',
])

/** The writing assessment of one file, mounted only while it is open. */
function Assessment({ entry }: { entry: Entry }) {
  const [open, setOpen] = useState(false)
  // Stable across the tab's re-renders — a drag over the drop zone renders it
  // on every mouse move — so the assessment is not recomputed for nothing.
  const findings = useMemo(() => [...entry.findings, ...entry.preserved], [entry])
  if (!entry.input) return undefined
  return (
    <details
      className="mt-4 border-t border-[var(--color-rule)] pt-3"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer text-sm">Was the writing done by AI?</summary>
      <div className="mt-4">
        {open ? (
          <Suspense fallback={<p className="text-xs text-[var(--color-muted)]">Loading…</p>}>
            <DocumentAssessment name={entry.name} input={entry.input} findings={findings} />
          </Suspense>
        ) : undefined}
      </div>
    </details>
  )
}

function originalOnly(entry: Entry) {
  return entry.format === 'unknown' || entry.preserved.some((finding) => finding.refusal)
}

interface Entry {
  id: string
  name: string
  format: ContainerFormat
  findings: Finding[]
  preserved: Finding[]
  before: number
  after: number
  output: Uint8Array
  /**
   * The bytes as they arrived, so a finding can be shown where it sits.
   *
   * Undefined above `KEEPABLE`: the cleaned output is already held for the
   * download, and holding a second copy of a large video to render sixty-four
   * bytes of it is a bad trade. The row says so rather than showing an empty
   * panel.
   */
  input: Uint8Array | undefined
  textual: boolean
  /** What was looked at inside the file, so "nothing found" can be told from "not searched". */
  coverage: string[]
}

/**
 * Below this, the original is kept so a finding can be looked at.
 *
 * Chosen against what the tab already costs rather than as a round number: the
 * output is retained for every file regardless, so this doubles the footprint
 * of anything under it and nothing above.
 */
const KEEPABLE = 32 * 1024 * 1024

/** How much of the file to show around a finding. */
const WINDOW = 64

/** Which row's byte window is open, and what kind of location it has. */
interface Opened {
  id: string
  offset: number
  /** Set when the finding names a part rather than a position. */
  where?: string
}

// Both of these used to live here, privately. The Image tab needs them too,
// and a second copy that formats megabytes differently is how two panels come
// to disagree about the size of the same file.
const bytes = formatBytes

/**
 * Sixty-four bytes of the file around a finding, as hex and as characters.
 *
 * The Files tab's answer to "show me where". There is no cursor to place —
 * these are bytes in a binary, not a paragraph someone is editing — so the
 * honest equivalent is the bytes themselves: a `tEXtSoftware\0Adobe…` is
 * legible at a glance and settles what the row's one-line label could only
 * assert.
 */
function Window({ entry, open }: { entry: Entry; open: Opened | undefined }) {
  const mine = open?.id === entry.id ? open : undefined
  const offset = mine?.offset ?? 0

  /**
   * The characters around the finding, for a container whose offsets are
   * characters rather than bytes.
   *
   * Memoised, and it has to be: this decodes the whole retained buffer — up to
   * the 32 MB `KEEPABLE` allows — to produce sixty-four characters, and it ran
   * on every render of the tab. Dragging a second file over the drop zone
   * fires `setDragging` on every `dragover`, so an open window on a 20 MB log
   * paid a full UTF-8 decode per mouse move.
   */
  const text = useMemo(() => {
    if (!mine || mine.where !== undefined || !entry.input || !entry.textual) return undefined
    const from = Math.max(0, offset - WINDOW / 2)
    return decodeUtf8(entry.input).slice(from, from + WINDOW)
  }, [mine, entry.input, entry.textual, offset])

  if (!mine) return undefined

  if (!entry.input) {
    return (
      <p className="mt-3 text-xs text-[var(--color-muted)]">
        {bytes(entry.before)} is too large to keep a second copy of in the tab, so there is nothing
        to show here. The report above is unaffected.
      </p>
    )
  }

  // The formats built on a zip name the part they live in and report offset 0,
  // because a byte offset into a zip means nothing on its own — the sixty-four
  // bytes there are the local file header, which tells the reader nothing.
  //
  // `where` is what says so. This used to test `offset === 0` as a stand-in for
  // it, which is true of every zip-part finding and also of a `.txt` whose
  // first character is a zero-width space, or an `.html` opening on a generator
  // comment. Clicking those — the most legible case there is, a mark at the
  // very start — answered with a sentence about ZIP archives.
  if (mine.where !== undefined) {
    return (
      <p className="mt-3 text-xs text-[var(--color-muted)]">
        This one is named by the part it lives in rather than by a position in the file.
      </p>
    )
  }

  const start = Math.max(0, offset - WINDOW / 2)
  // Only when there is no decoded text to show. A textual container's offsets
  // index characters rather than bytes, so slicing the array would land in the
  // middle of a multi-byte one — and computing it anyway was a slice nothing
  // read.
  const slice =
    text === undefined
      ? entry.input.subarray(start, Math.min(entry.input.length, start + WINDOW))
      : new Uint8Array()

  return (
    <div className="mt-3 overflow-x-auto rounded-md border border-[var(--color-rule)] bg-[var(--color-panel)] p-3">
      <p className="tnum mb-2 font-mono text-[10px] tracking-wide text-[var(--color-muted)] uppercase">
        {entry.textual ? 'characters' : 'bytes'} {start}–{start + (text?.length ?? slice.length)}
      </p>
      {text === undefined ? (
        <p className="tnum font-mono text-xs whitespace-pre text-[var(--color-bone)]">
          {[...slice].map((byte) => byte.toString(16).padStart(2, '0')).join(' ')}
          {'\n'}
          {[...slice]
            .map((byte) => (byte >= 0x20 && byte < 0x7f ? String.fromCharCode(byte) : '.'))
            .join('  ')}
        </p>
      ) : (
        <p className="font-mono text-xs break-all whitespace-pre-wrap text-[var(--color-bone)]">
          {text}
        </p>
      )}
    </div>
  )
}

export function FilesTab() {
  const [entries, setEntries] = useState<Entry[]>([])
  const [dragging, setDragging] = useState(false)
  /**
   * One line per file that could not be read, not one line per batch.
   *
   * Isolation worked — the loop carries on, which is what the header promises —
   * and the reporting did not: `setError` held a single string, so dropping
   * twenty files where the third and the eleventh failed showed the eleventh's
   * message and eighteen rows, with no way to tell which two were missing
   * except counting rows against the folder.
   */
  const [errors, setErrors] = useState<{ id: string; message: string }[]>([])
  const picker = useRef<HTMLInputElement>(null)
  const counter = useRef(0)
  const [pending, setPending] = useState(0)
  const queue = useRef(Promise.resolve())
  /**
   * Which finding is open.
   *
   * The entry id is part of it because two dropped files can hold a finding at
   * the same offset, and opening one would otherwise open the other as well.
   * `where` travels with it because it is what distinguishes "this lives in a
   * zip part" from "this is at byte 0", which are not the same thing.
   */
  const [open, setOpen] = useState<Opened | undefined>(undefined)

  const accept = useCallback((files: readonly File[]) => {
    if (!files.length) return
    setPending((count) => count + files.length)
    queue.current = queue.current.then(async () => {
      // One file at a time: a dropped batch appears in the report as it is read,
      // and a DOCX that fails to parse does not take the rest of the batch with it.
      for (const file of files) {
        const id = String(++counter.current)
        try {
          const input = new Uint8Array(await file.arrayBuffer())
          const result = await cleanContainer(input, file.name)
          setEntries((current) => [
            {
              id,
              name: file.name,
              format: result.format,
              findings: result.findings,
              preserved: result.preserved,
              before: input.length,
              after: result.output.length,
              output: result.output,
              input: input.length <= KEEPABLE ? input : undefined,
              textual: result.textual,
              coverage: result.coverage ?? [],
            },
            ...current,
          ])
        } catch (cause) {
          const why = cause instanceof Error ? cause.message : 'unknown error'
          setErrors((current) => [
            ...current,
            { id, message: `${file.name} could not be read: ${why}` },
          ])
        } finally {
          setPending((count) => count - 1)
        }
      }
    })
  }, [])

  // A Blob URL, revoked on the next task: the file never leaves the tab, and
  // holding the URL open would pin the whole buffer in memory. Revoking it in
  // the same task as the click is what broke this outside Chromium — see
  // ui/download.ts.
  const download = useCallback((entry: Entry) => {
    saveBlob(
      new Blob([entry.output as BlobPart]),
      originalOnly(entry) ? entry.name : cleanedName(entry.name),
    )
  }, [])

  return (
    <div className="flex flex-col gap-8">
      <Section
        title="Drop files"
        aside={entries.length > 0 ? `${entries.length} loaded` : undefined}
      >
        <div
          onDragOver={(event) => {
            event.preventDefault()
            setDragging(true)
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault()
            setDragging(false)
            void accept([...event.dataTransfer.files])
          }}
          className={`rounded-md border border-dashed p-10 text-center transition-colors duration-150 ${
            dragging
              ? 'border-[var(--color-signal)] bg-[var(--color-panel)]'
              : 'border-[var(--color-rule-bright)]'
          }`}
        >
          <p className="text-sm text-[var(--color-bone)]">
            Drop an image or a document here, or{' '}
            <button
              type="button"
              onClick={() => picker.current?.click()}
              className="text-[var(--color-signal)] underline decoration-[var(--color-signal-dim)] underline-offset-4 transition-colors duration-150 hover:decoration-[var(--color-signal)]"
            >
              choose one
            </button>
            .
          </p>
          <p className="mt-2 font-mono text-xs text-[var(--color-muted)]">{FORMAT_LABELS}</p>
          <p className="mt-3 text-xs text-[var(--color-muted)]">
            Read in this tab with the File API. Nothing is uploaded.
          </p>
          <input
            ref={picker}
            type="file"
            multiple
            accept={FILE_ACCEPT}
            onChange={(event) => {
              void accept([...(event.target.files ?? [])])
              event.target.value = ''
            }}
            className="sr-only"
          />
        </div>

        {pending > 0 ? (
          <output className="mt-3 block text-sm">Processing files · {pending} remaining</output>
        ) : undefined}
        {errors.length > 0 ? (
          <ul role="alert" className="mt-3 font-mono text-xs text-[var(--color-signal)]">
            {errors.map(({ id, message }) => (
              <li className="[overflow-wrap:anywhere]" key={id}>
                {message}
              </li>
            ))}
            <li>
              <button type="button" className="underline" onClick={() => setErrors([])}>
                Dismiss errors
              </button>
            </li>
          </ul>
        ) : undefined}
      </Section>

      {entries.map((entry) => (
        <Section
          key={entry.id}
          title={entry.name}
          aside={
            <span className="flex flex-wrap items-center gap-3">
              <span className="tnum font-mono">
                {entry.format} · {bytes(entry.before)} → {bytes(entry.after)}
              </span>
              <button
                type="button"
                onClick={() => download(entry)}
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-rule)] px-2.5 py-1 text-xs text-[var(--color-bone)] transition-colors duration-150 hover:border-[var(--color-rule-bright)] hover:bg-[var(--color-panel)]"
              >
                <IconDownload />
                {originalOnly(entry) ? 'Download original' : 'Download cleaned'}
              </button>
              <button
                type="button"
                aria-label={`Remove ${entry.name}`}
                onClick={() => setEntries((current) => current.filter((e) => e.id !== entry.id))}
                className="rounded-md border border-transparent p-1 text-[var(--color-muted)] transition-colors duration-150 hover:text-[var(--color-bone)]"
              >
                <IconTrash />
              </button>
            </span>
          }
        >
          {entry.format === 'unknown' ? (
            <p className="text-sm text-[var(--color-muted)]">
              Unsupported format. This file was not inspected or changed.
            </p>
          ) : (
            <FindingsTable
              findings={[...entry.findings, ...entry.preserved]}
              onLocate={(row) => {
                setOpen((current) =>
                  current?.id === entry.id &&
                  current.offset === row.offset &&
                  current.where === row.where
                    ? undefined
                    : {
                        id: entry.id,
                        offset: row.offset,
                        ...(row.where ? { where: row.where } : {}),
                      },
                )
              }}
            />
          )}
          {/* Under the table rather than inside a row: the window is sixty-four
              bytes wide and a row is one line tall, and threading it through the
              shared table would put a file-shaped concern into the component the
              text tab uses too. */}
          <Window entry={entry} open={open} />
          {entry.coverage.length > 0 ? (
            <ul className="mt-2 text-xs text-[var(--color-muted)]">
              {entry.coverage.map((line) => (
                <li key={line}>Scanned: {line}</li>
              ))}
            </ul>
          ) : undefined}
          {PROSE.has(entry.format) ? <Assessment entry={entry} /> : undefined}
        </Section>
      ))}

      <Limits>
        <p>
          Metadata is what lives beside the content: EXIF, XMP, C2PA manifests, document properties.
          Removing it does not touch a watermark drawn into the pixels — that is the Image tab — and
          it cannot reach metadata inside a PDF's compressed object streams, which unmark reports
          rather than passing over in silence.
        </p>
      </Limits>
    </div>
  )
}
