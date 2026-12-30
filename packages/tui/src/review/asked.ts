import type { PacerReviewAnswer, PacerReviewItem } from "@opencode/client"
import { markedLines, plainOf, type Line } from "./markdown"
import { firstWords } from "./notes"
import { paged, shortened } from "./words"

// openforge (the workspace's task gncx2d9r4kfy): what the person is asked to judge of an item, over the panel's whole
// width as it holds for the item and its comparison alike, and what a pass covers wherever one is told. A pass counts for
// what was asked and nothing else, so the rest is named too, and whether it had passed before. An item nobody wrote it for
// reads as it did before.

type Answered = { readonly item: PacerReviewItem; readonly verdict: PacerReviewAnswer | null | undefined }

const REST = {
  not_judged: "The rest: not judged",
  not_compared: "The rest: passed before, not compared yet",
  unchanged: "The rest: passed before, unchanged",
  changed: "The rest: changed, not judged",
} as const
/** The columns of the label with the space after it: "What to judge" and "✓ Passed for:" are as wide, so nothing moves. */
export const LABEL = 16
/** The characters of a part told in passing, where the item isn't on show. */
const BRIEF = 24

const flat = (text: string) => plainOf(text).replace(/\s+/g, " ").trim()

/** How the rest of an item asked for in part stands, in words; nothing on any other. */
export const restWords = (item: PacerReviewItem) =>
  item.toJudge?.scope === "part" ? REST[item.toJudge.rest ?? "not_judged"] : undefined

/** Whether a pass on the item leaves some of it to judge: a part's, unless the rest passed before and is unchanged. */
export const passesPart = (item: PacerReviewItem) => item.toJudge?.scope === "part" && item.toJudge.rest !== "unchanged"

/** What a pass on the item covers, after "Passed" or "passed": the part's first words with `width`. */
export function coveredBy(item: PacerReviewItem, width = Number.POSITIVE_INFINITY) {
  if (item.toJudge?.scope === "everything") return " for everything"
  if (item.toJudge?.scope === "part") return ` for: ${firstWords(flat(item.toJudge.text ?? ""), width)}`
  return ""
}

/**
 * What a passed round covers: its one item's part, with how the rest stands; all of its items whole, or how many of them
 * only for a part; else nothing.
 */
export type Covered =
  | "everything"
  | { readonly part: string; readonly rest: string }
  | { readonly parts: number; readonly of: number }

export function coveredIn(answered: readonly Answered[]): Covered | undefined {
  // A decision takes no request: what was chosen says it.
  const files = answered.filter((one) => one.item.kind !== "decision")
  const passed = files.filter((one) => one.verdict === "pass")
  const rest = files.length === 1 && passed[0] ? restWords(passed[0].item) : undefined
  if (rest) return { part: flat(passed[0]!.item.toJudge?.text ?? ""), rest }
  const parts = passed.filter((one) => passesPart(one.item)).length
  if (parts > 0) return { parts, of: files.length }
  const whole =
    passed.length === files.length &&
    passed.every(({ item }) => item.toJudge?.scope === "everything" || item.toJudge?.scope === "part")
  return files.length > 0 && whole ? "everything" : undefined
}

/** The same in words, after "Passed", "passed" or "passes it". */
export function coveredWords(covered: Covered | undefined, width = BRIEF) {
  if (covered === undefined) return ""
  if (covered === "everything") return " for everything"
  if ("part" in covered) return ` for: ${firstWords(covered.part, width)}`
  return `, ${covered.parts} of ${covered.of} only for a part`
}

/** The same under the round's count, where a line has 11 columns. */
export function coveredLines(covered: Covered | undefined) {
  if (covered === undefined) return ["passed"]
  if (covered === "everything") return ["passed for", "everything"]
  return "part" in covered ? ["passed for", "a part"] : ["passed", `${covered.parts} in part`]
}

/** What the block over an item shows: its label, and the request's lines, each with softer words after it. */
export type Asked = {
  /** How it is recognised: all of it, only a part, nobody wrote it, or passed. */
  readonly look: "everything" | "part" | "none" | "passed"
  readonly label: string
  readonly lines: readonly (Line & { readonly soft?: string })[]
  /** Whether it has more lines than are shown, and how far down it goes once opened. */
  readonly longer: boolean
  readonly last: number
}

/**
 * The block over `item` in a panel of `width` columns: at most `most` lines of the request, the last then saying how
 * many follow, or once opened as many as `most` from `from` on. Nothing on a decision, nor where CPP sends no request.
 */
export function askedOf(
  item: PacerReviewItem,
  verdict: PacerReviewAnswer | null | undefined,
  room: { readonly width: number; readonly most: number; readonly from?: number },
): Asked | undefined {
  const asked = item.kind === "decision" ? undefined : item.toJudge
  if (!asked) return
  const short = { longer: false, last: 0 }
  if (asked.scope === "not_written")
    return { look: "none", label: "What to judge", lines: [{ text: "Not written" }], ...short }
  const passed = verdict === "pass"
  if (asked.scope === "everything")
    return passed
      ? { look: "passed", label: "✓ Passed for everything", lines: [{ text: "" }], ...short }
      : { look: "everything", label: "What to judge", lines: [{ text: "Everything" }], ...short }
  const width = room.width - LABEL - 1
  const rest = restWords(item)!
  const all = markedLines(asked.text ?? "", width)
  const opened = room.from === undefined ? undefined : paged(all, room.most, room.from)
  const lines = opened?.lines ?? shortened(all, width, room.most)
  const beside = lines.at(-1)!.text.length + 3 + rest.length <= width
  return {
    look: passed ? "passed" : "part",
    label: passed ? `${passesPart(item) ? "◐" : "✓"} Passed for:` : "What to judge",
    lines: [
      ...lines.slice(0, -1),
      ...(beside ? [{ ...lines.at(-1)!, soft: `   ${rest}` }] : [lines.at(-1)!, { text: "", soft: rest }]),
    ],
    longer: all.length > room.most,
    last: opened?.last ?? 0,
  }
}
