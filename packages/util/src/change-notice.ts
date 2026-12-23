export * as ChangeNotice from "./change-notice.js"

import { createPatch, diffWordsWithSpace } from "diff"
import { Option, Schema } from "effect"

/**
 * What a chat is told when its prompt, a tool or an instruction file changes, read back for showing to the person
 * (workspace spec `docs/specs/change-notices.md`). Two producers in core write it, and the model gets it unchanged:
 *
 * - the reminder of what changed in a warm chat's prompt (`SessionPromptStart.reminder`): a header line, then per
 *   system part a unified diff in a `diff` fence or its whole text, and per tool its new description and input, or
 *   what changed in them where the tool's definition goes along with it;
 * - an instruction file's update (`InstructionDiscovery`), among the other instruction sources' updates of one
 *   message: a unified diff of the file in a `diff` fence, the file whole, or that it no longer applies.
 *
 * Both TUI and web app read the stored text through `parse`, which turns it into changes: a heading, the removed,
 * added and context lines without the `@@` headers and fences, and the words that changed within a pair of lines.
 * Reminders of 0.0.5x, from before the system parts were recorded, read the same.
 */

export type Level = "low" | "medium" | "high"

/** A run of a line's characters, `[start, end)`. */
export type Mark = { readonly start: number; readonly end: number }

export type Line =
  /**
   * A line of the diff; `marks` are the words that changed against its pair, when it has one that is alike. With
   * `input`, a tool's input field that came or went, or (as context) the fields it takes, by name.
   */
  | {
      readonly type: "removed" | "added" | "context"
      readonly text: string
      readonly marks: ReadonlyArray<Mark>
      readonly input?: true
    }
  /**
   * What the text can't show of a tool's change: `whole`, its new description and input given whole by a reminder that
   * keeps no earlier ones (0.0.5x); `input`, a change within its input that keeps the same fields.
   */
  | { readonly type: "note"; readonly note: "whole" | "input" }
  /** Unchanged lines left out between two changes: `skipped` of them, unknown when a hunk header lacks its numbers. */
  | { readonly type: "gap"; readonly skipped?: number }

export type State = "changed" | "added" | "removed" | "rewritten" | "coming"

export type Change = {
  readonly kind: "prompt" | "part" | "file" | "tool"
  /** The part's number, the file's path as written or the tool's name; empty for the agent's prompt. */
  readonly subject: string
  readonly state: State
  readonly lines: ReadonlyArray<Line>
  readonly added: number
  readonly removed: number
}

export type Notice = {
  /** The reminder of what changed in the chat's prompt, or an update of its instructions. */
  readonly kind: "prompt" | "instructions"
  readonly changes: ReadonlyArray<Change>
  /** The text's other paragraphs, as written: an instruction update's other sources (the date, a catalog). */
  readonly other: ReadonlyArray<string>
}

/** A run of a line's text alike in how it shows. */
export type Segment = {
  readonly text: string
  /** Within a word that changed. */
  readonly mark: boolean
  /** Markdown's syntax (`**`, a backtick, a link's brackets and address), which rendered markdown hides. */
  readonly syntax: boolean
  readonly bold: boolean
  readonly italic: boolean
  readonly code: boolean
  readonly link: boolean
  /** A list item's marker (`-`, `*` or `+`), which rendered markdown shows as a bullet. */
  readonly bullet: boolean
}

export type Options = {
  /**
   * The message's metadata: a reminder's `tools` holds each changed tool's earlier description and input fields, and
   * its new ones (`now`) where the text gives neither.
   */
  readonly metadata?: unknown
  /** The message's id: a message parses once, while its text stays the same. */
  readonly id?: string
}

// A chat on a model whose reasoning is tied to the start keeps it until a compaction, any other until its cache is cold.
const HEADERS: ReadonlyArray<string | undefined> = [
  "While this chat's prompt cache is warm, its system prompt and tool list stay as they were sent; these changes apply from now on, and come into them at its next cold point:",
  "This chat's system prompt and tool list stay as they were sent until it is compacted; these changes apply from now on:",
]
const PART = "(The agent's prompt|Part \\d+ of the system prompt)"
const HEADINGS = {
  partDiff: new RegExp(`^${PART} changed; the new passages apply from now on\\. Here's the diff:$`),
  partWhole: new RegExp(`^${PART} changed; from now on it is:$`),
  partRemoved: new RegExp(`^${PART} no longer applies\\. It was:$`),
  partAdded: new RegExp(`^${PART} is new, and applies from now on:$`),
  toolChanged: /^The tool (.+) changed; its calls follow this from now on:$/,
  toolRedefined: /^The tool (.+) changed; its calls follow its new definition from now on\.(.*)$/,
  toolRemoved: /^The tool (.+) is gone: its calls answer that it is unavailable\.$/,
  toolAdded: /^A new tool, (.+), can be called from now on\.$/,
  toolComing:
    /^A new tool, (.+), comes with this chat's next (?:cold point \(such as a compaction\)|compaction); until then it is in no list you have\.$/,
  fileDiff: /^The instructions from (.+) changed\. Here's the diff:$/,
  fileRemoved: /^The instructions from (.+) no longer apply\.$/,
  fileAdded: /^New instructions apply from:$/,
  fileWhole: /^The instructions changed:$/,
} as const
type Heading = keyof typeof HEADINGS

/** Lines around each change in the producers' diffs, which a tool's description diff follows. */
const CONTEXT = 3
/** A pair of lines longer than this together is left without word marks. */
const MARK_LIMIT = 20_000
/** A pair's words are marked only when this share of its shorter line stays. */
const ALIKE = 0.5
const CACHE = 256

const Told = Schema.Struct({ description: Schema.String, fields: Schema.Array(Schema.String) })
type Told = typeof Told.Type
const decodeTools = Schema.decodeUnknownOption(
  Schema.Record(Schema.String, Schema.Struct({ ...Told.fields, now: Schema.optional(Told) })),
)
const decodeInput = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ properties: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)) })),
)

const cache = new Map<string, { readonly text: string; readonly notice: Notice | undefined }>()

/** The changes a stored reminder or instruction update holds; undefined for a text that holds none. */
export function parse(text: string, options: Options = {}): Notice | undefined {
  const held = options.id === undefined ? undefined : cache.get(options.id)
  if (held?.text === text) return held.notice
  const notice = read(text, options)
  if (options.id === undefined) return notice
  cache.delete(options.id)
  cache.set(options.id, { text, notice })
  if (cache.size > CACHE) cache.delete(cache.keys().next().value!)
  return notice
}

// The English words below are the TUI's; the web app says the same through its own translations.

/**
 * The notice's line: what changed and how much, as `Prompt changed: the agent's prompt +4 −2, tool subagent` or
 * `tools/AGENTS.md changed +3 −1`; a file's path from `root`, the chat's directory, when it lies within it.
 */
export function summary(notice: Notice, root?: string) {
  const more = notice.other.length > 0 ? ", other instructions" : ""
  if (notice.kind === "instructions" && notice.changes.length === 1) {
    const change = notice.changes[0]!
    return `${name(change, root)} ${FILE_STATE[change.state]}${counts(change)}${more}`
  }
  const items = notice.changes.map((change) => `${name(change, root)}${state(change)}${counts(change)}`).join(", ")
  return `${notice.kind === "prompt" ? "Prompt changed" : "Instructions changed"}: ${items}${more}`
}

/** A change's heading: the agent's prompt, a part of the system prompt, the file's path (from `root`) or the tool. */
export function heading(change: Change, root?: string) {
  if (change.kind === "prompt") return "The agent's prompt"
  if (change.kind === "part") return `Part ${change.subject} of the system prompt`
  if (change.kind === "tool") return `Tool ${change.subject}`
  return path(change.subject, root)
}

/** A change as the summary names it. */
export function name(change: Change, root?: string) {
  const shown = heading(change, root)
  return change.kind === "file" ? shown : shown[0]!.toLowerCase() + shown.slice(1)
}

/** A file's path from `root`, the chat's directory, when it lies within it; else as written. */
export function path(file: string, root: string | undefined) {
  const base = root?.replace(/\/+$/, "")
  return base && file.startsWith(`${base}/`) ? file.slice(base.length + 1) : file
}

/** A note's words. */
export function note(line: Extract<Line, { readonly type: "note" }>) {
  return line.note === "whole"
    ? "Its new description and input, given whole: this reminder keeps no earlier ones."
    : "Its input changed; its fields are the same."
}

/** A gap's words: how many unchanged lines it leaves out. */
export function gap(line: Extract<Line, { readonly type: "gap" }>) {
  if (line.skipped === undefined) return "Unchanged lines skipped"
  return `${line.skipped} unchanged ${line.skipped === 1 ? "line" : "lines"} skipped`
}

/** How the change came, short, for the summary; a whole new text tells by its count. */
export function state(change: Change) {
  return { changed: "", added: " (new)", removed: " (gone)", rewritten: "", coming: " (new)" }[change.state]
}

/** `+4 −2`, with a space before it, for the lines a change adds and removes; empty for none. */
export function counts(change: Change) {
  return `${change.added > 0 ? ` +${change.added}` : ""}${change.removed > 0 ? ` −${change.removed}` : ""}`
}

/** What the heading adds about how the change came, empty for a change within it. */
export function stateLabel(change: Change) {
  if (change.kind === "tool")
    return { changed: "", added: "new", removed: "gone", rewritten: "", coming: "comes with the next compaction" }[
      change.state
    ]
  return { changed: "", added: "new", removed: "no longer applies", rewritten: "its whole new text", coming: "" }[
    change.state
  ]
}

/**
 * The lines a level shows: medium the changed lines and notes, a gap where lines were left out between two changes,
 * counting them; high every line the model got, the lines around each change among them. Low shows none until opened,
 * as medium.
 */
export function visible(change: Change, level: Level): ReadonlyArray<Line> {
  if (level === "high") return change.lines
  const shown: Line[] = []
  // The unchanged lines and gaps since the line shown last: between two shown lines, one gap that counts them.
  const stretch: Line[] = []
  for (const line of change.lines) {
    if (line.type === "context" || line.type === "gap") {
      stretch.push(line)
      continue
    }
    if (stretch.length > 0 && shown.length > 0) {
      const counts = stretch.map((left) => (left.type === "gap" ? left.skipped : 1))
      shown.push(
        counts.includes(undefined)
          ? { type: "gap" }
          : { type: "gap", skipped: counts.reduce<number>((sum, count) => sum + (count ?? 0), 0) },
      )
    }
    shown.push(line)
    stretch.length = 0
  }
  return shown
}

/** A line's text in runs: its markdown (bold, italics, inline code, links, a heading) and the words that changed. */
export function segments(text: string, marks: ReadonlyArray<Mark> = []): ReadonlyArray<Segment> {
  const flags = new Uint8Array(text.length)
  const set = (start: number, end: number, flag: number) => {
    for (let index = start; index < end; index++) flags[index] = (flags[index] ?? 0) | flag
  }
  const heading = /^(#{1,6} )(.*)$/.exec(text)
  if (heading) {
    set(0, heading[1]!.length, SYNTAX)
    set(heading[1]!.length, text.length, BOLD)
  }
  const item = /^(\s*)[-*+] /.exec(text)
  if (item) set(item[1]!.length, item[1]!.length + 1, BULLET)
  for (const match of text.matchAll(INLINE)) {
    const start = match.index
    const end = start + match[0].length
    const [whole, ticks, code, bold, boldAlt, italic, italicAlt, label] = match
    if (ticks !== undefined && code !== undefined) {
      set(start, start + ticks.length, SYNTAX)
      set(start + ticks.length, end - ticks.length, CODE)
      set(end - ticks.length, end, SYNTAX)
      continue
    }
    if (label !== undefined) {
      set(start, start + 1, SYNTAX)
      set(start + 1, start + 1 + label.length, LINK)
      set(start + 1 + label.length, end, SYNTAX)
      continue
    }
    const inner = bold ?? boldAlt ?? italic ?? italicAlt ?? whole
    const marker = (whole.length - inner.length) / 2
    set(start, start + marker, SYNTAX)
    set(start + marker, end - marker, bold !== undefined || boldAlt !== undefined ? BOLD : ITALIC)
    set(end - marker, end, SYNTAX)
  }
  for (const mark of marks) set(mark.start, mark.end, MARK)
  const runs: Segment[] = []
  let start = 0
  for (let index = 1; index <= text.length; index++) {
    if (index < text.length && flags[index] === flags[start]) continue
    const flag = flags[start] ?? 0
    runs.push({
      text: text.slice(start, index),
      mark: (flag & MARK) !== 0,
      syntax: (flag & SYNTAX) !== 0,
      bold: (flag & BOLD) !== 0,
      italic: (flag & ITALIC) !== 0,
      code: (flag & CODE) !== 0,
      link: (flag & LINK) !== 0,
      bullet: (flag & BULLET) !== 0,
    })
    start = index
  }
  return runs
}

const MARK = 1
const SYNTAX = 2
const BOLD = 4
const ITALIC = 8
const CODE = 16
const LINK = 32
const BULLET = 64
// Inline code first, so nothing within it reads as markdown; then bold, italics and links.
const INLINE =
  /(`+)([^`]|[^`].*?[^`])\1(?!`)|\*\*(?=\S)(.+?)(?<=\S)\*\*|__(?=\S)(.+?)(?<=\S)__|(?<![\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])|(?<![\w_])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\w_])|\[([^\]\n]+)\]\([^)\s]+\)/g

const FILE_STATE: Record<State, string> = {
  changed: "changed",
  added: "is new",
  removed: "no longer applies",
  rewritten: "changed",
  coming: "changed",
}

function read(text: string, options: Options): Notice | undefined {
  const lines = text
    .trim()
    .replace(/^<system-reminder>\s*/, "")
    .replace(/\s*<\/system-reminder>$/, "")
    .split("\n")
  const kind = HEADERS.includes(lines[0]) ? "prompt" : "instructions"
  const starts = lines.flatMap((line, index) =>
    (index === 0 || lines[index - 1] === "") && headingOf(line) !== undefined ? [index] : [],
  )
  if (starts.length === 0) return undefined
  const tools = Option.getOrUndefined(decodeTools(metadataTools(options.metadata)))
  const other: string[] = []
  const changes = starts.flatMap((start, index) => {
    const end = starts[index + 1] ?? lines.length
    const block = trimEnd(lines.slice(start, end))
    const read = block.length > 0 ? change(block, { tools }) : undefined
    if (read?.rest.length) other.push(read.rest.join("\n"))
    return read ? [read.change] : []
  })
  const before = trimEnd(lines.slice(kind === "prompt" ? 1 : 0, starts[0]))
    .join("\n")
    .trim()
  if (changes.length === 0) return undefined
  return { kind, changes, other: [...(before ? [before] : []), ...other] }
}

function metadataTools(metadata: unknown) {
  if (typeof metadata !== "object" || metadata === null || !("tools" in metadata)) return undefined
  return metadata.tools
}

type Context = {
  readonly tools?: Readonly<Record<string, Told & { readonly now?: Told }>>
}

/** A block that starts with a heading, read as its change and the lines after it that are none of it. */
function change(block: ReadonlyArray<string>, context: Context) {
  const heading = headingOf(block[0]!)!
  const match = HEADINGS[heading].exec(block[0]!)!
  const body = block.slice(1)
  if (heading === "partDiff" || heading === "fileDiff") {
    const close = body.indexOf("```", 1)
    if (body[0] !== "```diff" || close < 0) return undefined
    const part = heading === "partDiff" ? partOf(match[1]!) : fileOf(match[1]!)
    return {
      change: made({ ...part, state: "changed", lines: diffLines(body.slice(1, close)) }),
      rest: trimStart(body.slice(close + 1)),
    }
  }
  if (heading === "partWhole") return whole({ ...partOf(match[1]!), state: "rewritten" }, body, "added")
  if (heading === "partAdded") return whole({ ...partOf(match[1]!), state: "added" }, body, "added")
  if (heading === "partRemoved") return whole({ ...partOf(match[1]!), state: "removed" }, body, "removed")
  if (heading === "fileAdded" || heading === "fileWhole") {
    const path = /^Instructions from: (.+)$/.exec(body[0] ?? "")?.[1]
    if (path === undefined) return undefined
    const state = heading === "fileAdded" ? "added" : "rewritten"
    return whole({ ...fileOf(path), state }, body.slice(1), "added")
  }
  if (heading === "fileRemoved")
    return { change: made({ ...fileOf(match[1]!), state: "removed", lines: [] }), rest: body }
  const tool = { kind: "tool" as const, subject: match[1]! }
  if (heading === "toolRemoved") return { change: made({ ...tool, state: "removed", lines: [] }), rest: body }
  if (heading === "toolAdded") return { change: made({ ...tool, state: "added", lines: [] }), rest: body }
  if (heading === "toolComing") return { change: made({ ...tool, state: "coming", lines: [] }), rest: body }
  const told = context.tools?.[match[1]!]
  if (heading === "toolRedefined") return redefined(tool, match[2]!, body, told)
  return toolChange(tool, body, told)
}

function headingOf(line: string): Heading | undefined {
  return (Object.keys(HEADINGS) as Heading[]).find((key) => HEADINGS[key].test(line))
}

function partOf(label: string) {
  const part = /^Part (\d+)/.exec(label)?.[1]
  return part === undefined ? { kind: "prompt" as const, subject: "" } : { kind: "part" as const, subject: part }
}

function fileOf(path: string) {
  return { kind: "file" as const, subject: path }
}

/** A part or file given whole: each of its lines added or removed. */
function whole(
  change: Omit<Change, "lines" | "added" | "removed">,
  body: ReadonlyArray<string>,
  type: "added" | "removed",
) {
  return { change: made({ ...change, lines: body.map((text) => ({ type, text, marks: [] })) }), rest: [] }
}

/**
 * A tool's new description and input. With its earlier description and fields at hand (the reminder's metadata), the
 * description shows as a diff and the input as the fields that came or went; without them, as the model got them.
 */
function toolChange(
  tool: Pick<Change, "kind" | "subject">,
  body: ReadonlyArray<string>,
  previous: Told | undefined,
) {
  const input = body.findLastIndex((line) => line.startsWith("Input: "))
  const description = (input < 0 ? body : body.slice(0, input)).join("\n").replace(/^Description: /, "")
  const json = input < 0 ? undefined : body[input]!.slice("Input: ".length)
  const fields = Object.keys(
    Option.getOrUndefined(Option.flatMap(Option.fromNullishOr(json), decodeInput))?.properties ?? {},
  )
  const rest = input < 0 ? [] : body.slice(input + 1)
  if (!previous)
    return {
      change: made({
        ...tool,
        state: "changed",
        lines: [
          { type: "note", note: "whole" },
          ...description.split("\n").map((text) => ({ type: "context" as const, text, marks: [] })),
          ...(fields.length > 0
            ? [{ type: "context" as const, text: fields.join(", "), marks: [], input: true as const }]
            : []),
        ],
      }),
      rest,
    }
  return { change: compared(tool, previous, { description, fields }), rest }
}

/**
 * A tool whose new definition went along with the reminder: its metadata's earlier and new description and fields,
 * compared as a definition in words is; without them, the sentences and fields the text names.
 */
function redefined(
  tool: Pick<Change, "kind" | "subject">,
  said: string,
  body: ReadonlyArray<string>,
  told: (Told & { readonly now?: Told }) | undefined,
) {
  const close = body[0] === "```diff" ? body.indexOf("```", 1) : -1
  const rest = trimStart(body.slice(close + 1))
  if (told?.now) return { change: compared(tool, told, told.now), rest }
  const named = (label: string) =>
    [...(new RegExp(`[:;] ${label} ((?:\`[^\`]+\`(?:, )?)+)`).exec(said)?.[1] ?? "").matchAll(/`([^`]+)`/g)].map(
      (match) => match[1]!,
    )
  const lines: Line[] = [
    ...(close < 0 ? [] : diffLines(body.slice(1, close))),
    ...named("gone").map((text) => ({ type: "removed" as const, text, marks: [], input: true as const })),
    ...named("new").map((text) => ({ type: "added" as const, text, marks: [], input: true as const })),
  ]
  return { change: made({ ...tool, state: "changed", lines }), rest }
}

/** A tool's description as a diff, and its input as the fields that came or went. */
function compared(tool: Pick<Change, "kind" | "subject">, previous: Told, current: Told) {
  const came = current.fields.filter((field) => !previous.fields.includes(field))
  const went = previous.fields.filter((field) => !current.fields.includes(field))
  const lines: Line[] = [
    ...(previous.description === current.description
      ? []
      : descriptionLines(previous.description, current.description)),
    ...went.map((field) => ({ type: "removed" as const, text: field, marks: [], input: true as const })),
    ...came.map((field) => ({ type: "added" as const, text: field, marks: [], input: true as const })),
  ]
  // Its description and fields the same, so what changed is within its input.
  const within = lines.length === 0 ? [{ type: "note" as const, note: "input" as const }] : []
  return made({ ...tool, state: "changed", lines: [...lines, ...within] })
}

function descriptionLines(before: string, after: string) {
  const patch = createPatch("", `${before}\n`, `${after}\n`, "", "", { context: CONTEXT })
  return diffLines(patch.slice(patch.indexOf("@@")).replace(/\n$/, "").split("\n"))
}

type DiffLine = Extract<Line, { readonly type: "removed" | "added" | "context" }>

/**
 * A unified diff's lines (without its fence) as lines: `@@` headers as gaps between hunks, each counting the lines
 * between its hunks, `\ No newline` left out, and each run of removed lines paired, one by one, with the run of added
 * lines right after it, their changed words marked.
 */
function diffLines(raw: ReadonlyArray<string>): ReadonlyArray<Line> {
  const headers = raw.flatMap((line, index) => (line.startsWith("@@") ? [index] : []))
  const lines = raw.flatMap((line, index): Line[] => {
    if (line.startsWith("@@")) {
      const before = headers[headers.indexOf(index) - 1]
      if (before === undefined) return []
      const previous = hunkOf(raw[before]!)
      const next = hunkOf(line)
      return [previous && next ? { type: "gap", skipped: next.first - previous.end } : { type: "gap" }]
    }
    if (line.startsWith("\\")) return []
    const text = line.slice(1)
    if (line.startsWith("-")) return [{ type: "removed", text, marks: [] }]
    if (line.startsWith("+")) return [{ type: "added", text, marks: [] }]
    // An empty line's context line may have lost its space to the producers' trimEnd, at the end.
    return [{ type: "context", text, marks: [] }]
  })
  const marked = [...lines]
  let index = 0
  while (index < lines.length) {
    if (lines[index]!.type !== "removed") {
      index++
      continue
    }
    let removedEnd = index
    while (lines[removedEnd + 1]?.type === "removed") removedEnd++
    let addedEnd = removedEnd
    while (lines[addedEnd + 1]?.type === "added") addedEnd++
    const pairs = Math.min(removedEnd - index + 1, addedEnd - removedEnd)
    for (let offset = 0; offset < pairs; offset++) {
      const before = lines[index + offset] as DiffLine
      const after = lines[removedEnd + 1 + offset] as DiffLine
      const found = wordMarks(before.text, after.text)
      marked[index + offset] = { ...before, marks: found.before }
      marked[removedEnd + 1 + offset] = { ...after, marks: found.after }
    }
    index = addedEnd + 1
  }
  return marked
}

/**
 * A hunk header's lines of the earlier text: the first and the one after its last; undefined without its numbers. A
 * hunk of no lines names the line before it, as unified diffs do.
 */
function hunkOf(header: string) {
  const match = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(header)
  if (!match) return undefined
  const count = match[2] === undefined ? 1 : Number(match[2])
  const first = count === 0 ? Number(match[1]) + 1 : Number(match[1])
  return { first, end: first + count }
}

/** The words that changed between two alike lines, each side's; none for lines too unlike to compare by word. */
function wordMarks(before: string, after: string) {
  const none = { before: [] as Mark[], after: [] as Mark[] }
  if (before.length + after.length > MARK_LIMIT) return none
  const parts = diffWordsWithSpace(before, after)
  const at = { before: 0, after: 0, kept: 0 }
  const marks = { before: [] as Mark[], after: [] as Mark[] }
  for (const part of parts) {
    const length = part.value.length
    if (part.removed) {
      if (part.value.trim()) marks.before.push({ start: at.before, end: at.before + length })
      at.before += length
      continue
    }
    if (part.added) {
      if (part.value.trim()) marks.after.push({ start: at.after, end: at.after + length })
      at.after += length
      continue
    }
    at.kept += part.value.replace(/\s/g, "").length
    at.before += length
    at.after += length
  }
  const shorter = Math.min(before.replace(/\s/g, "").length, after.replace(/\s/g, "").length)
  if (shorter === 0 || at.kept / shorter < ALIKE) return none
  return { before: joined(marks.before, before), after: joined(marks.after, after) }
}

/** Marks that only spaces part, as one, each without the spaces at its ends. */
function joined(marks: ReadonlyArray<Mark>, text: string) {
  return marks
    .reduce<Mark[]>((list, mark) => {
      const last = list.at(-1)
      if (last && text.slice(last.end, mark.start).trim() === "")
        return [...list.slice(0, -1), { ...last, end: mark.end }]
      return [...list, mark]
    }, [])
    .map((mark) => {
      const value = text.slice(mark.start, mark.end)
      const start = mark.start + (value.length - value.trimStart().length)
      return { start, end: mark.end - (value.length - value.trimEnd().length) }
    })
}

function made(change: Omit<Change, "added" | "removed">): Change {
  return {
    ...change,
    added: change.lines.filter((line) => line.type === "added").length,
    removed: change.lines.filter((line) => line.type === "removed").length,
  }
}

function trimEnd(lines: ReadonlyArray<string>) {
  const end = lines.findLastIndex((line) => line !== "")
  return lines.slice(0, end + 1)
}

function trimStart(lines: ReadonlyArray<string>) {
  const start = lines.findIndex((line) => line !== "")
  return start < 0 ? [] : lines.slice(start)
}
