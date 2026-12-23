# Reading a report

Two columns answer two different questions, and a report that carries only one
leaves the reader to guess at the other.

## Verdict — how sure the engine is

| Verdict                 | Means                                                                        |
| ----------------------- | ---------------------------------------------------------------------------- |
| `confirmed`             | Structurally certain — a C2PA manifest, a tag-char run that decodes to ASCII |
| `probable`              | Consistent with a mark, but a human could have produced it                   |
| `informational`         | Present, not evidence of anything — EXIF from a camera                       |
| `likely_false_positive` | Matched, but context says it is legitimate; kept by default                  |

**Report `confirmed` findings as facts. Report `probable` ones as what they
are.** "This text contains a zero-width payload that decodes to `recipient-4417`"
is a fact. "This text has a non-breaking space in it" is not evidence of
anything, and saying otherwise trains people to ignore the tool.

## Outcome — what was actually done

| Outcome     | Means                                                              |
| ----------- | ------------------------------------------------------------------ |
| `removed`   | Stripped from the output (`clean` only)                            |
| `removable` | `clean` would strip it; `inspect` and `audit` change nothing, ever |
| `kept`      | Matched, deliberately left in place; the reason is on the row      |
| `available` | A style pass would act on this, and the option is off              |
| `reported`  | Named only; nothing here removes it                                |

A `confirmed` emoji joiner is `kept`. A merely `probable` XMP packet is
`removed` by `clean` and `removable` in `inspect`. The two columns are
independent and you need both to say what happened. Never tell a user an
`inspect` removed anything: the file is byte-identical to what went in.

## `confirmed` is for technical marks

A carrier, a decoded payload, a citation token, a C2PA manifest: those can be
`confirmed`, because they are facts about the file. Style never is. Nothing in
the `stylometry` or `ai_style` kinds reaches `confirmed`, at any threshold. A
tool that says "confirmed: written by AI" on the strength of an em-dash count is
lying, and people have been failed by exactly that guess.

The strongest thing the style report may say is that several independent tells
co-occur, which is a pattern and not proof. The authorship assessment goes one
step further, to `likely_ai`, and only when independent signals agree. When you
relay either, keep that shape.

## Authorship verdicts

A separate scale from the one above: it answers "does this read as AI-written",
not "how sure is this finding". `ai_style` findings are always `reported`,
never `removed`.

| Verdict                 | Means                                                    |
| ----------------------- | -------------------------------------------------------- |
| `likely_ai`             | Several independent habits of generated text agree       |
| `uncertain`             | Mixed signals, or one strong habit on its own            |
| `likely_human`          | Few AI-writing signals found — not "written by a person" |
| `insufficient_evidence` | Under 150 words of prose, or not French or English       |

Every report carries its disclaimer. Copy it; see `authorship.md`.

## Exit codes

| Command   | 0                           | 1                                       | 2                                             |
| --------- | --------------------------- | --------------------------------------- | --------------------------------------------- |
| `detect`  | `likely_human`, `uncertain` | `likely_ai`                             | bad usage, no prose to read                   |
| `inspect` | no confirmed marks          | confirmed marks found                   | usage error, unsupported or refused input     |
| `decode`  | a payload was recovered     | nothing hidden found                    | bad usage                                     |
| `audit`   | complete with no marks      | at least one file carries a mark        | usage error or incomplete audit without marks |
| `verify`  | the rewrite passed          | it was rejected; the reasons are listed | no `--against`                                |
| `rewrite` | accepted, or a prompt       | rejected, or no model answered          | bad usage                                     |

`detect` also exits **3** on `insufficient_evidence`: an abstention that exited
0 would read as "passed" in a script.

For `audit --json`, check `skipped` even on exit 1. Each entry gives the file and
the reason it could not be fully inspected. Refusals alone never count as marks.
For `clean` and `rewrite` with `--in-place --json`, check `writtenInPlace` to see
whether a change was saved.

They compose, so `unmark inspect x && ship` does what it looks like.
