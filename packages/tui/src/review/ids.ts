// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, section 2): the words of a chat's text that may
// name a task on CLIProxyPacer, and the round a phrase around one names. A task id is 12 characters of `0-9 a-z`
// without `i l o u`; the shape alone can't tell a task (memory entries share it), so a word links only once CPP says
// it is one. CPP writes a round as "round 2 of <id>" or "<id>'s round 2"; ", round 2" and " round 2" after it count too.

/** A task id's shape. */
export const TASK_ID = /^[0-9a-hjkmnp-tv-z]{12}$/

const WORD = /(?<![0-9A-Za-z_])[0-9a-hjkmnp-tv-z]{12}(?![0-9A-Za-z_])/g
const BEFORE = /round (\d{1,4}) of \[?$/i
const AFTER = /^\]?(?:'s|,)? round (\d{1,4})(?![0-9])/i

/** A word that may be a task, `start` to `end` in the text, the phrase around it included when it names a round. */
export interface TaskMention {
  readonly id: string
  readonly start: number
  readonly end: number
  readonly round?: number
}

export function taskMentions(text: string): TaskMention[] {
  return Array.from(text.matchAll(WORD), (match) => {
    const id = match[0]
    const start = match.index
    const end = start + id.length
    const before = BEFORE.exec(text.slice(Math.max(0, start - 20), start))
    if (before) return { id, start: start - before[0].length, end, round: Number(before[1]) }
    const after = AFTER.exec(text.slice(end, end + 20))
    if (after) return { id, start, end: end + after[0].length, round: Number(after[1]) }
    return { id, start, end }
  }).filter((mention) => mention.round === undefined || mention.round >= 1)
}

/** The words of `texts` that may be tasks, each once, in order. */
export function taskWords(texts: Iterable<string>) {
  const words = new Set<string>()
  for (const text of texts) for (const match of text.matchAll(WORD)) words.add(match[0])
  return [...words]
}

// A review across projects (the workspace's spec `docs/specs/links-to-review-items.md`): one word an agent writes and a
// person can read, `review:<project>/<task>/round-2/item-3`, the round and the item optional and a hyphen for each space
// of the project's name. The task decides: the project is there for the reader, so a name written with its own spaces and
// slashes is one too, on one line and no sentence.
const LINK =
  /(?<![\p{L}\p{N}_/:.-])review:(?=\S)(?:(?!review:|[.,;:!?]\s)[^\r\n`"<>]){1,80}?(?<=\S)\/([0-9a-hjkmnp-tv-z]{12})(?:\/round-([1-9]\d{0,3}))?(?:\/item-([1-9]\d{0,4}))?(?![\p{L}\p{N}_-]|\/[\p{L}\p{N}])/gu

// What the dashboard's copy key gives, its lines in this order, with the item the person writes before them.
const PASTED =
  /(?:\bItem ([1-9]\d{0,4}):?[ \t]*(?:\r?\n)?[ \t]*)?(?<![^\s])Project: ([^\r\n]+)\r?\n[ \t]*Task: ([^\r\n]*?) ?\(([0-9a-hjkmnp-tv-z]{12})\)\r?\n[ \t]*Step: (?:its own review|([^\r\n]*?) ?\(([0-9a-hjkmnp-tv-z]{12})\))(?:\r?\n[ \t]*Dashboard: \S+)?/gi

/** What names a review in a text: a task, its round and item when they are said. */
export interface Mention extends TaskMention {
  /** The item's number, as people and agents see it. */
  readonly item?: number
  /** Written to be shown by its names; the other forms are shown as they stand. */
  readonly named?: true
  /** The names the dashboard's copied lines give themselves. */
  readonly pasted?: { readonly title: string; readonly project: { readonly name: string } }
}

const numbers = (round: string | undefined, item: string | undefined) => ({
  ...(round === undefined ? {} : { round: Number(round) }),
  ...(item === undefined ? {} : { item: Number(item) }),
})

/** The dashboard's copied lines in `text`. */
export function pasted(text: string): Mention[] {
  if (!text.includes("Project: ")) return []
  return Array.from(text.matchAll(PASTED), (match) => ({
    id: match[6] ?? match[4]!,
    start: match.index,
    end: match.index + match[0].length,
    ...numbers(undefined, match[1]),
    named: true as const,
    pasted: { title: match[5] ?? match[3]!, project: { name: match[2]!.trim() } },
  }))
}

/**
 * Everything in `text` that names a review, in order; with `pasted`, the dashboard's copied lines too. With `references`
 * false only task ids: a reference is then nothing at all, the id in it included, and copied lines are plain text.
 */
export function mentions(
  text: string,
  options: { readonly pasted?: boolean; readonly references?: boolean } = {},
): Mention[] {
  const named: Mention[] = options.pasted && options.references !== false ? pasted(text) : []
  if (text.includes("review:"))
    for (const match of text.matchAll(LINK)) {
      const start = match.index
      if (named.some((one) => start < one.end && one.start < start + match[0].length)) continue
      named.push({
        id: match[1]!,
        start,
        end: start + match[0].length,
        ...numbers(match[2], match[3]),
        named: true,
      })
    }
  const plain = taskMentions(text)
  if (named.length === 0) return plain
  const free = plain.filter((one) => !named.some((held) => one.start < held.end && held.start < one.end))
  if (options.references === false) return free
  return [...named, ...free].sort((a, b) => a.start - b.start)
}
