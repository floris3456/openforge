import type { MarkdownInlineSpan } from "@opentui/core"
import { remember, shorten } from "../review/names"
import type { Place } from "./store"

// openforge: how a place in a text shows, by its kind and name ("Task: Rear lamps"), and where Markdown drew it.

/** A name's most cells: longer ones end in "…". */
const NAME = 60
/** Between the kind and the name: it looks like a space and nobody types it, so copying finds what was written again. */
const NBSP = "\u00a0"

/** `Task: Rear lamps`, with the round and item unless the text says them itself, and the project when it is another. */
export function shownOf(place: Pick<Place, "word" | "name"> & Partial<Place>, source: string) {
  const where = place.beside
    ? ""
    : [
        ...(place.round === undefined ? [] : [`round ${place.round}`]),
        ...(place.item === undefined ? [] : [`item ${place.item}`]),
      ].join(", ")
  const name = shorten(place.name.replace(/\s+/g, " ").trim(), NAME)
  const of = (told?: string) =>
    `${place.word}:${NBSP}${[name, where, place.project?.name, told].filter(Boolean).join(" · ")}`
  return remember(of, source, place.id ?? place.chat ?? place.name)
}

/** Part of a drawn span that is a place: `keep` leaves its words, which are the writer's own for a link's address. */
export type Hit = { readonly start: number; readonly end: number; readonly place: Place; readonly keep: boolean }

/** A code span's words, without the backticks raw Markdown shows. */
const bare = (span: MarkdownInlineSpan) => (span.code ? span.text.replace(/^`+\s?|\s?`+$/g, "") : span.text)

function occurrences(text: string, word: string) {
  const found: number[] = []
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + word.length)) found.push(at)
  return found
}

/**
 * Where the `places` of `source` stand in the spans Markdown drew of it, by span. A place's word stands unchanged in a
 * span, or is a link's address. A word that stands in the source as often as it is drawn is the same one by its count;
 * else the first one free.
 */
export function placed(spans: readonly MarkdownInlineSpan[], source: string, places: readonly Place[]) {
  const hits = new Map<number, Hit[]>()
  const taken = (index: number, start: number, end: number) =>
    hits.get(index)?.some((hit) => hit.start < end && start < hit.end) === true
  const take = (index: number, hit: Hit) => hits.set(index, [...(hits.get(index) ?? []), hit])
  for (const place of places) {
    const word = source.slice(place.start, place.end)
    if (!word) continue
    const links = spans.flatMap((span, index) => (span.link?.url === word ? [index] : []))
    if (links.length > 0) {
      links.forEach((index) => {
        const { text } = spans[index]!
        if (!taken(index, 0, text.length)) take(index, { start: 0, end: text.length, place, keep: text !== word })
      })
      continue
    }
    const drawn = spans.flatMap((span, index) => {
      if (span.link || span.target) return []
      const whole = span.code && bare(span) === word
      return occurrences(span.text, word).map((start) => ({
        ...{ index, open: !span.code || whole },
        ...(whole ? { start: 0, end: span.text.length } : { start, end: start + word.length }),
      }))
    })
    const written = occurrences(source, word)
    const same = drawn.length === written.length ? drawn[written.indexOf(place.start)] : undefined
    const one = same?.open === true ? same : drawn.find((each) => each.open && !taken(each.index, each.start, each.end))
    if (one && !taken(one.index, one.start, one.end))
      take(one.index, { start: one.start, end: one.end, place, keep: false })
  }
  hits.forEach((list) => list.sort((a, b) => a.start - b.start))
  return hits
}
