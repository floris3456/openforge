export * as EarlierMessages from "./earlier-messages.js"

/**
 * The earlier messages that CLIProxyPacer appends to a summary it writes (its guide for clients, "The earlier messages
 * after a summary"), for showing below the summary (spec checkpoint, section 5): what the person typed, then what
 * others sent, each list with numbers of its own and left out when nothing is in it:
 *
 *   <earlier-user-messages>
 *   <message n="1">first text…</message>
 *   <gap from="5" to="23">see the summary</gap>
 *   </earlier-user-messages>
 *
 *   <earlier-agent-messages>
 *   Sent to this chat by other agents and by scripts, not by the person:
 *   <message n="1" from="agent">first text…</message>
 *   </earlier-agent-messages>
 *
 * A server from before the second list has everything in the first.
 */

export type Entry =
  /** `from`: the kind of its sender, as `agent` or `script`, in the others' list. */
  | { readonly type: "message"; readonly n: number; readonly from?: string; readonly text: string }
  | { readonly type: "gap"; readonly from: number; readonly to: number }

const PERSON = "earlier-user-messages"
const OTHERS = "earlier-agent-messages"

// The tags that CLIProxyPacer writes with `&lt;` in a message of each list; any other `&lt;` was typed.
const ESCAPED = {
  [PERSON]: ["</message", `</${PERSON}`],
  [OTHERS]: ["</message", `</${PERSON}`, `<${PERSON}`, `<${OTHERS}`, `</${OTHERS}`],
}

/**
 * The summary without its lists, and the entries of each, a message's text on one line; `undefined` when it holds no
 * whole list.
 */
export function split(summary: string) {
  const { person, others } = found(summary)
  const lists = [person, others].filter((list) => list !== undefined)
  if (lists.length === 0) return undefined
  return {
    summary: lists
      .reduceRight(
        (text, list) => text.slice(0, list.start).trimEnd() + "\n\n" + text.slice(list.end).trimStart(),
        summary,
      )
      .trim(),
    person: person?.entries ?? [],
    others: others?.entries ?? [],
  }
}

/** Where the first of its lists starts; `undefined` when it holds no whole list. */
export function start(summary: string) {
  const { person, others } = found(summary)
  return (person ?? others)?.start
}

function found(summary: string) {
  const person = find(summary, PERSON, "last")
  return { person, others: find(summary, OTHERS, person ? "first" : "last", person?.end) }
}

/** What each list stands under where a person reads it. */
export const HEADINGS = { person: "Your earlier messages", others: "Earlier messages from others" }

/** What a list's line opens with: `n.`, or `n. sender:`; for a gap `n–m:`. */
export function label(entry: Entry) {
  if (entry.type === "message") return entry.from ? `${entry.n}. ${entry.from}:` : `${entry.n}.`
  return entry.from === entry.to ? `${entry.from}:` : `${entry.from}–${entry.to}:`
}

type Lists = Pick<NonNullable<ReturnType<typeof split>>, "person" | "others">

/** The lists as plain lines, each under its heading; one with nothing in it is left out. */
export function lines(lists: Lists) {
  return sections(lists)
    .map(({ heading, entries }) =>
      [heading, ...entries.map((entry) => `${label(entry)} ${entry.type === "message" ? entry.text : GAP}`)].join("\n"),
    )
    .join("\n\n")
}

/**
 * The summary with its lists as Markdown, for a client that draws it: each message shows as it was typed. As it came
 * when it holds no whole list.
 */
export function markdown(summary: string) {
  const lists = split(summary)
  if (!lists) return summary
  // Bullets, since a numbered list would count on over a gap; the dot is escaped so that `n.` opens none in the bullet.
  const line = (entry: Entry) =>
    entry.type === "message"
      ? `- ${literal(label(entry)).replace(".", "\\.")} ${literal(entry.text)}`
      : `- ${label(entry)} ${GAP}`
  return [
    lists.summary,
    ...sections(lists).flatMap(({ heading, entries }) => [`**${heading}**`, entries.map(line).join("\n")]),
  ]
    .filter(Boolean)
    .join("\n\n")
}

const GAP = "see the summary"

const sections = (lists: Lists) =>
  [
    { heading: HEADINGS.person, entries: lists.person },
    { heading: HEADINGS.others, entries: lists.others },
  ].filter((section) => section.entries.length > 0)

/** `text` for Markdown that shows it as it is; a `_` inside a word marks nothing, and escaped would break a link. */
function literal(text: string) {
  return text.replace(/[\\`*[\]<&~]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\$&")
}

/** The first or last whole list of `tag` from `after` on. Its opening tag starts a line: one inside a line is quoted. */
function find(text: string, tag: typeof PERSON | typeof OTHERS, which: "first" | "last", after = 0) {
  const open = Array.from(text.matchAll(new RegExp(`^<${tag}>`, "gm")))
    .filter((match) => match.index >= after)
    .at(which === "first" ? 0 : -1)
  if (!open) return undefined
  const inner = open.index + open[0].length
  const close = text.indexOf(`</${tag}>`, inner)
  if (close === -1) return undefined
  return { start: open.index, end: close + `</${tag}>`.length, entries: parse(text.slice(inner, close), ESCAPED[tag]) }
}

// As CLIProxyPacer's `parse`: the entries in order. A tag may gain attributes after those known here.
function parse(inner: string, escaped: ReadonlyArray<string>) {
  const pattern =
    /<message n="(\d+)"(?: from="([^"]*)")?(?: [\w-]+="[^"]*")*>([\s\S]*?)<\/message>|<gap from="(\d+)" to="(\d+)"(?: [\w-]+="[^"]*")*>[\s\S]*?<\/gap>/g
  return Array.from(
    inner.matchAll(pattern),
    ([, n, from, text, first, last]): Entry =>
      n !== undefined
        ? { type: "message", n: Number(n), ...(from ? { from } : {}), text: oneLine(unescape(text ?? "", escaped)) }
        : { type: "gap", from: Number(first), to: Number(last) },
  )
}

function unescape(text: string, escaped: ReadonlyArray<string>) {
  return escaped.reduce((result, tag) => result.replaceAll(tag.replace("<", "&lt;"), tag), text)
}

function oneLine(text: string) {
  return text.replace(/\s*\n\s*/g, " ").trim()
}
