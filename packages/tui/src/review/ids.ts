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
