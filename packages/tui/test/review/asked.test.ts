import { describe, expect, test } from "bun:test"
import type { PacerReviewItem } from "@opencode/client"
import { askedOf, coveredBy, coveredIn, coveredLines, coveredWords, passesPart } from "../../src/review/asked"
import { endedWords } from "../../src/review/parts"

// The workspace's task gncx2d9r4kfy: what to judge of an item, and what a pass covers wherever one is told. The owner, 28 Dec
// 2026: "it is however important that anything that wasn't meant to be judged doesn't get assumed somewhere along the way
// that wasn't actually passed to be good".

const item = (toJudge?: PacerReviewItem["toJudge"], extra: Partial<PacerReviewItem> = {}): PacerReviewItem => ({
  n: 1,
  kind: "picture",
  name: "after.png",
  ...(toJudge ? { toJudge } : {}),
  ...extra,
})
const everything = item({ scope: "everything" })
const partly = (rest?: NonNullable<PacerReviewItem["toJudge"]>["rest"]) =>
  item({ scope: "part", text: "The counter's size", ...(rest ? { rest } : {}) })
const part = partly("not_judged")
const unwritten = item({ scope: "not_written" })
const decision = item(undefined, { kind: "decision" })
const LONG = Array.from({ length: 60 }, (_, at) => `word-${at}`).join(" ")
const room = { width: 100, most: 3 }

describe("the block over an item", () => {
  test("everything, a part, and what nobody wrote each have a look and words of their own", () => {
    expect(askedOf(everything, undefined, room)).toMatchObject({
      look: "everything",
      label: "What to judge",
      lines: [{ text: "Everything" }],
    })
    expect(askedOf(part, undefined, room)).toMatchObject({
      look: "part",
      label: "What to judge",
      lines: [{ text: "The counter's size", soft: "   The rest: not judged" }],
    })
    expect(askedOf(unwritten, undefined, room)).toMatchObject({
      look: "none",
      label: "What to judge",
      lines: [{ text: "Not written" }],
    })
  })

  test("none on a decision, and none where CLIProxyPacer doesn't send it", () => {
    expect(askedOf(decision, undefined, room)).toBeUndefined()
    expect(askedOf(item(), "pass", room)).toBeUndefined()
  })

  test("a pass says what it covers, in the same rows; on one not written it reads as before", () => {
    expect(askedOf(everything, "pass", room)).toMatchObject({ look: "passed", label: "✓ Passed for everything" })
    const passed = askedOf(part, "pass", room)!
    expect(passed).toMatchObject({ look: "passed", label: "◐ Passed for:" })
    expect(passed.lines).toEqual(askedOf(part, undefined, room)!.lines)
    expect(askedOf(part, "deny", room)).toMatchObject({ look: "part", label: "What to judge" })
    expect(askedOf(unwritten, "pass", room)).toEqual(askedOf(unwritten, undefined, room)!)
  })

  test("a long part keeps its few lines and says how many follow; opened, all of it is there, in every width", () => {
    for (const width of [60, 78, 123]) {
      const asked = item({ scope: "part", text: LONG })
      const short = askedOf(asked, undefined, { width, most: 3 })!
      expect(short.longer).toBe(true)
      expect(short.lines.filter((line) => line.text !== "")).toHaveLength(3)
      expect(short.lines.findLast((line) => line.text !== "")!.text).toMatch(/^↓ \d+ more lines?$/)
      expect(short.lines.at(-1)!.soft).toContain("The rest: not judged")
      const read = new Set<string>()
      for (let from = 0; ; from++) {
        const { lines, last } = askedOf(asked, undefined, { width, most: 7, from })!
        for (const line of lines) {
          expect(line.text.length + (line.soft?.length ?? 0)).toBeLessThanOrEqual(width - 16)
          line.text.split(" ").forEach((word) => read.add(word))
        }
        if (from >= last) break
      }
      expect(LONG.split(" ").filter((word) => !read.has(word))).toEqual([])
    }
  })

  // The owner's words go on: "unless it had already been passed before".
  test("the rest says whether it had passed before; a pass leaves nothing to judge only where it is unchanged since", () => {
    for (const [rest, words, sign] of [
      ["not_judged", "The rest: not judged", "◐"],
      ["not_compared", "The rest: passed before, not compared yet", "◐"],
      ["unchanged", "The rest: passed before, unchanged", "✓"],
      ["changed", "The rest: changed, not judged", "◐"],
    ] as const) {
      const lines = [{ text: "The counter's size", soft: `   ${words}` }]
      expect(askedOf(partly(rest), undefined, room)).toMatchObject({ look: "part", label: "What to judge", lines })
      expect(askedOf(partly(rest), "pass", room)).toMatchObject({ look: "passed", label: `${sign} Passed for:`, lines })
      expect(passesPart(partly(rest))).toBe(sign === "◐")
    }
  })
})

describe("what a pass covers, in words", () => {
  test("an item's", () => {
    expect(coveredBy(everything)).toBe(" for everything")
    expect(coveredBy(part)).toBe(" for: The counter's size")
    expect(coveredBy(part, 1)).toBe(" for: …")
    expect(coveredBy(unwritten)).toBe("")
    expect(coveredBy(item())).toBe("")
  })

  test("a round's: everything only when every item was asked and passed whole", () => {
    const pass = (...items: PacerReviewItem[]) => items.map((one) => ({ item: one, verdict: "pass" as const }))
    expect(coveredIn(pass(everything, everything, decision))).toBe("everything")
    expect(coveredIn(pass(part))).toEqual({ part: "The counter's size", rest: "The rest: not judged" })
    expect(coveredIn(pass(partly("unchanged"), decision))).toEqual({
      part: "The counter's size",
      rest: "The rest: passed before, unchanged",
    })
    expect(coveredIn(pass(everything, partly("unchanged")))).toBe("everything")
    expect(coveredIn(pass(everything, partly("unchanged"), partly("changed")))).toEqual({ parts: 1, of: 3 })
    expect(coveredIn(pass(everything, part, part))).toEqual({ parts: 2, of: 3 })
    expect(coveredIn(pass(everything, unwritten))).toBeUndefined()
    expect(coveredIn([...pass(everything), { item: everything, verdict: "dismiss" }])).toBeUndefined()
    expect(coveredIn(pass(unwritten))).toBeUndefined()
    expect(coveredIn(pass(item()))).toBeUndefined()
    expect(coveredIn(pass(decision))).toBeUndefined()
    expect(coveredIn([])).toBeUndefined()
    expect(coveredWords({ parts: 2, of: 3 })).toBe(", 2 of 3 only for a part")
    expect(coveredWords(undefined)).toBe("")
    for (const covered of [undefined, "everything", { part: "x", rest: "" }, { parts: 100, of: 100 }] as const)
      for (const line of coveredLines(covered)) expect(line.length).toBeLessThanOrEqual(11)
  })

  test("of a review just ended, also where its title has no room", () => {
    const ended = { verdict: "pass", title: "Draw the counter" } as const
    expect(endedWords({ ...ended, covered: "everything" }, 80)).toBe(
      "Passed for everything: Draw the counter. Ctrl+Z takes it back.",
    )
    expect(endedWords({ ...ended, covered: { part: "Its size", rest: "The rest: not judged" } }, 80)).toBe(
      "Passed for: Its size · Draw the counter. Ctrl+Z takes it back.",
    )
    expect(endedWords({ ...ended, covered: { part: "Its size", rest: "The rest: not judged" } }, 45)).toBe(
      "Passed for: Its size. Ctrl+Z undoes it.",
    )
    expect(endedWords(ended, 80)).toBe("Passed: Draw the counter. Ctrl+Z takes it back.")
  })
})
