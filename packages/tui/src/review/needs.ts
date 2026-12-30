import type { PacerReview, PacerReviewItem } from "@opencode/client"
import { keyOf } from "./stays"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, section 3, "Inside a review"): in a review that
// waits for the person, the items that need him are the row he steps through and the count; the others stand apart, one
// key away, whatever step of the task they are in. CLIProxyPacer says of each item whether it needs him; here they are
// only put in that order, and only while he sees his list in two parts.

/** A part of a task that waits for him: a step's round, or the task's own. */
export type Part = Omit<NonNullable<PacerReview["waiting"]>[number], "needs" | "passed"> & {
  /** Set in a review that holds both kinds: the numbers of those that need him, none in a part its reviewer passed. */
  readonly his?: readonly number[]
  /** Of the others, those their reviewer passed. */
  readonly passed?: readonly number[]
}

/** One of the others: its part's place and its number there. */
export type Other = { readonly at: number; readonly n: number }

/** What an item that needs him is known by, whatever its number is now. */
const knownBy = (task: string, one: { readonly n: number; readonly item?: string }) => one.item ?? `${task} ${one.n}`

/**
 * The parts of `read` that wait, as its own read says. Where some of its items need him and others don't, those with one
 * that does first; in both kinds the newest step on top, on which it opens. In one list they stay as they came. `was` is
 * what needed him when he opened it: one of the others that he has answered since stays among them, though it waits to be
 * sent. `keys` is what needs him now, for the next read's `was`; none in one list, which doesn't tell the two apart.
 */
export function partsIn(
  read: PacerReview,
  was?: ReadonlySet<string>,
): { readonly parts?: readonly Part[]; readonly keys?: ReadonlySet<string> } {
  const own = ownRound(read)
  const waiting = read.waiting ?? (own ? [own] : [])
  const plain = read.waiting?.map(({ needs: _, passed: __, ...part }) => part)
  if (!read.inTwo) return { parts: plain }
  const found = waiting.map((part) => {
    const needs = (part.needs ?? []).filter((one) => one.why !== "unsent" || !was || was.has(knownBy(part.task, one)))
    return { part, needs }
  })
  const keys = new Set(found.flatMap(({ part, needs }) => needs.map((one) => knownBy(part.task, one))))
  const all = waiting.reduce((sum, part) => sum + part.items.length, 0)
  const his = found.reduce((sum, { needs }) => sum + needs.length, 0)
  if (his === 0 || his === all) return { parts: plain?.toReversed(), keys }
  const parts = found.toReversed().map(({ part: { needs: _, passed, ...part }, needs }): Part => {
    const his = new Set(needs.map((one) => one.n))
    return {
      ...part,
      his: part.items.filter((n) => his.has(n)),
      passed: (passed ?? []).filter((n) => !his.has(n)),
    }
  })
  return {
    parts: [...parts.filter((part) => part.his!.length > 0), ...parts.filter((part) => !part.his!.length)],
    keys,
  }
}

/** The task's one round that waits, as a part, from a read that names no parts. */
function ownRound(read: PacerReview): NonNullable<PacerReview["waiting"]>[number] | undefined {
  const round = read.rounds.find((one) => one.items.some((item) => item.needs !== undefined))
  if (!round) return
  return {
    task: read.task.id,
    title: read.task.title,
    round: round.round,
    items: round.items.map((item) => item.n),
    needs: round.items.flatMap((one) => (one.needs ? [{ n: one.n, item: keyOf(one), why: one.needs }] : [])),
    passed: round.items.flatMap((one) => (one.judged?.answer === "pass" ? [one.n] : [])),
  }
}

/** `items`, a part's, with those that need him first, both kinds in their own order. */
export function hisFirst(items: readonly PacerReviewItem[], part: Part | undefined) {
  if (!part?.his?.length) return items
  const his = new Set(part.his)
  return [...items.filter((one) => his.has(one.n)), ...items.filter((one) => !his.has(one.n))]
}

/** The items he doesn't need to look at, part by part. */
export const othersIn = (parts: readonly Part[] | undefined): Other[] =>
  (parts ?? []).flatMap((part, at) =>
    part.his ? part.items.filter((n) => !part.his!.includes(n)).map((n) => ({ at, n })) : [],
  )

/** What holds for all of them, in the two lines under their number. */
export const othersWords = (parts: readonly Part[]) =>
  parts.every((part) => part.items.every((n) => part.his?.includes(n) || part.passed?.includes(n)))
    ? (["passed by", "the reviewer"] as const)
    : (["need nothing", "from you"] as const)
