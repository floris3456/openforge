import type { Read } from "./counter"

/** A statement as one case ran it: how often, and the most one run of it read. */
export interface Ran {
  readonly runs: number
  readonly steps: number
  readonly pages: number
}
const none: Ran = { runs: 0, steps: 0, pages: 0 }

export const ran = (reads: ReadonlyArray<Read>) => {
  const found = new Map<string, Ran>()
  for (const read of reads) {
    const before = found.get(read.sql) ?? none
    found.set(read.sql, {
      runs: before.runs + 1,
      steps: Math.max(before.steps, read.steps),
      pages: Math.max(before.pages, read.pages),
    })
  }
  return found
}

export interface Growing {
  readonly sql: string
  readonly short: Ran
  readonly long: Ran
}

/**
 * The statements that read more in the long chat than in the short one. Neither chat's model is sent more than the
 * other's, so nothing has to. Work beside a turn makes a statement run once more or less, and a row that lies elsewhere
 * takes a page more: `least` is how much more of a count is growth, taken from what the long chat has more of. A statement
 * the short chat ran only at another time is held against the most it read then, by `elsewhere`.
 */
export const growing = (
  short: ReadonlyArray<Read>,
  long: ReadonlyArray<Read>,
  least: Ran,
  elsewhere: ReadonlyArray<Read> = [],
): Growing[] => {
  const before = new Map([...ran(elsewhere)].map(([sql, most]) => [sql, { ...most, runs: 0 }]))
  for (const [sql, was] of ran(short)) before.set(sql, was)
  return [...ran(long)].flatMap(([sql, now]) => {
    const was = before.get(sql) ?? none
    const more = (["runs", "steps", "pages"] as const).some((count) => now[count] - was[count] >= least[count])
    return more ? [{ sql, short: was, long: now }] : []
  })
}

const number = (value: number) => value.toLocaleString("en-US")

/** One statement that grows, as the failure says it. */
export const told = (found: Growing, site: string | undefined, cases: ReadonlyArray<string>) => {
  const count = (name: string, short: number, long: number) => `${name} ${number(short)} -> ${number(long)}`
  const { short, long } = found
  return [
    `${site ?? "written where no statement is followed"}`,
    `  in: ${cases.join("; ")}`,
    `  ${count("runs", short.runs, long.runs)}, the largest run: ${count("steps", short.steps, long.steps)}, ${count("pages of 4 KB", short.pages, long.pages)}`,
    `  ${found.sql.replace(/\s+/g, " ").trim().slice(0, 600)}`,
  ].join("\n")
}
