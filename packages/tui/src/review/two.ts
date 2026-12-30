import type { PacerReviewWaiting } from "@opencode/client"
import { ReplyHeader } from "@opencode/util/reply-header"

// openforge (the workspace's spec `docs/specs/review-in-openforge.md`, section 3, "In two parts"): the person's review
// list in two parts, what needs him and what its reviewer passed, while CLIProxyPacer's setting says so (`inTwo`). It says
// each entry's part and why it needs him; nothing is worked out here.

type Item = PacerReviewWaiting["items"][number]

/** What its reviewer passed, where nothing waits for his answer; none while he sees one list. */
export const passedOf = (list: PacerReviewWaiting) =>
  list.inTwo ? list.items.filter((item) => item.part === "passed") : []

/** What waits for him, and what every count is of: the whole list while he sees one. */
export const waitingOf = (list: PacerReviewWaiting) =>
  list.inTwo ? list.items.filter((item) => item.part !== "passed") : list.items

const WORDS: Partial<Record<string, string>> = {
  question: ReplyHeader.LABELS.question,
  unsent: "Not sent yet",
  denied_before: "You denied an earlier version",
  not_passed: "No reviewer has passed it",
  look: "For your look",
  handed: "Handed to you",
}

/** Why an item needs him, in words; none for one that doesn't, or for a reason openforge doesn't know. */
export const reasonOf = (why: string | null | undefined) => (why ? WORDS[why] : undefined)

/** Why an entry needs him, in words, the first reason first; one openforge doesn't know is left out. */
export const reasonsOf = (item: Item) =>
  (item.needs ?? []).flatMap(({ why, items }) => {
    const words = reasonOf(why)
    return words ? [{ words, items }] : []
  })

/** The number at an entry: how many of its items need him; all that wait where that isn't said, or where none does. */
export const neededOf = (item: Item) => (item.needs ?? []).reduce((sum, need) => sum + need.items, 0) || item.waiting
