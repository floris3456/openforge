import type { PacerReviewAnswer, PacerReviewItem } from "@opencode/client"
import { firstWords } from "./notes"
import { paged, shortened, wrap } from "./words"

// openforge (the workspace's task gncx2d9r4kfy): what the person is asked to judge of an item, over the panel's whole
// width as it holds for the item and its comparison alike, and what a pass covers wherever one is told. A pass counts for
// what was asked and nothing else, so the rest is named too. An item nobody wrote it for reads as it did before.

type Answered = { readonly item: PacerReviewItem; readonly verdict: PacerReviewAnswer | null | undefined }

export const REST = "The rest: not judged"
/** The columns of the label with the space after it: "What to judge" and "✓ Passed for:" are as wide, so nothing moves. */
export const LABEL = 16
/** The characters of a part told in passing, where the item isn't on show. */
const BRIEF = 24

const flat = (text: string) => text.replace(/\s+/g, " ").trim()

/** The part an item is asked for, while the rest of it is still to be judged. */
const partOf = (item: PacerReviewItem) =>
  item.toJudge?.scope === "part" && item.complete !== true ? flat(item.toJudge.text ?? "") : undefined

/** Whether a pass on the item leaves some of it not judged. */
export const passesPart = (item: PacerReviewItem) => partOf(item) !== undefined

/** What a pass on the item covers, after "Passed" or "passed": the part's first words with `width`. */
export function coveredBy(item: PacerReviewItem, width = Number.POSITIVE_INFINITY) {
  if (item.toJudge?.scope === "everything") return " for everything"
  if (item.toJudge?.scope === "part") return ` for: ${firstWords(flat(item.toJudge.text ?? ""), width)}`
  return ""
}

/** What a passed round covers: all of its items whole, one's part, or how many of them only for a part; else nothing. */
export type Covered = "everything" | { readonly part: string } | { readonly parts: number; readonly of: number }

export function coveredIn(answered: readonly Answered[]): Covered | undefined {
  // A decision takes no request: what was chosen says it.
  const files = answered.filter((one) => one.item.kind !== "decision")
  const parts = files
    .flatMap((one) => (one.verdict === "pass" ? [partOf(one.item)] : []))
    .filter((part) => part !== undefined)
  if (parts.length === 1 && files.length === 1) return { part: parts[0]! }
  if (parts.length > 0) return { parts: parts.length, of: files.length }
  const whole = files.every(
    ({ item, verdict }) =>
      verdict === "pass" && (item.toJudge?.scope === "everything" || (item.toJudge?.scope === "part" && item.complete)),
  )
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
  readonly lines: readonly { readonly text: string; readonly soft?: string }[]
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
  const width = Math.max(REST.length, room.width - LABEL - 1)
  const all = wrap(asked.text ?? "", width, "break")
  const opened = room.from === undefined ? undefined : paged(all, room.most, room.from)
  const lines = opened?.lines ?? shortened(all, width, room.most)
  const part = passesPart(item)
  const beside = lines.at(-1)!.length + 3 + REST.length <= width
  return {
    look: passed ? "passed" : "part",
    label: passed ? `${part ? "◐" : "✓"} Passed for:` : "What to judge",
    lines: [
      ...lines.slice(0, -1).map((text) => ({ text })),
      ...(!part
        ? [{ text: lines.at(-1)! }]
        : beside
          ? [{ text: lines.at(-1)!, soft: `   ${REST}` }]
          : [{ text: lines.at(-1)! }, { text: "", soft: REST }]),
    ],
    longer: all.length > room.most,
    last: opened?.last ?? 0,
  }
}
