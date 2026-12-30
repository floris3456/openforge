import type { PacerReviewItem, PacerReviewRound } from "@opencode/client"

// openforge (workspace task 98vrrrab8haj; the owner, 30 Dec 2026: "when I am reviewing an item, and when a new item
// comes in, for some reason the current item changes"): the item he is on is known as itself. Its place in the row
// changes with every item that comes in or leaves before it, and a round can number its items anew.

/** An item's number as people and agents know it; `n` is the one it is written by. */
export const numberOf = (one: PacerReviewItem) => one.place ?? one.n

/** What an item is known by in its task, over its rounds and versions; its number and name from a CPP that doesn't say. */
export const keyOf = (one: PacerReviewItem) => one.item ?? `${numberOf(one)} ${one.name}`

/** Whether both are the same version of an item: what he looks at is what an answer is for. */
export const sameVersion = (one: PacerReviewItem, other: PacerReviewItem) =>
  one.version !== undefined && other.version !== undefined
    ? one.version === other.version
    : one.file?.sha256 === other.file?.sha256 && one.compare?.sha256 === other.compare?.sha256

/** Where the item he is on stands among `items` now: its place, or the one it would have there once it has left. */
export function placeOf(items: readonly PacerReviewItem[], on: PacerReviewItem, before: readonly string[]) {
  const at = items.findIndex((one) => keyOf(one) === keyOf(on))
  if (at !== -1) return { at, gone: false }
  return { at: items.findLastIndex((one) => before.includes(keyOf(one))) + 1, gone: true }
}

/** The round that has the items of round `number` now: the one that replaced it, and so on, within the same task. */
export function roundNow(task: string, rounds: readonly PacerReviewRound[], number: number): number {
  const to = rounds.find((one) => one.round === number)?.closed
  return to?.task === task && to.round !== undefined && to.round > number ? roundNow(task, rounds, to.round) : number
}
