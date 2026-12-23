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
  const person = find(summary, PERSON, "last")
  const others = find(summary, OTHERS, person ? "first" : "last", person?.end)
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
