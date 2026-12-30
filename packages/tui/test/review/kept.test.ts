import { describe, expect, test } from "bun:test"
import type { PacerReviewItem } from "@opencode/client"
import {
  along,
  keptID,
  keptLine,
  outOf,
  standing,
  taskNoteOf,
  textOf,
  wordsOn,
  type Kept,
  type Word,
} from "../../src/review/kept"
import type { Note } from "../../src/review/notes"

const picture = (letter: string, size = { width: 1200, height: 800 }) => ({
  sha256: letter.repeat(64),
  mime: "image/png",
  ...size,
})
const item = (n: number, extra: Partial<PacerReviewItem> = {}): PacerReviewItem => ({
  n,
  item: "it-door",
  version: 1,
  kind: "picture",
  name: "door.png",
  file: picture("a"),
  ...extra,
})
const box = (extra: Partial<Note> = {}): Note => ({
  ...{ id: "box000000001", item: 2, pane: "result", text: "low", x: 900, y: 600, w: 100, h: 50 },
  ...extra,
})
const comment: Note = { id: "said00000001", item: 2, pane: "item", text: "too dark" }
const word = (note: Note): Word => ({ note, as: "note" })
const kept = (extra: Partial<Kept> = {}): Kept => ({
  id: keptID("task", item(2)),
  ...{ entry: "task", task: "task", title: "The house", on: item(2), why: "refused" },
  words: [word(box()), word(comment)],
  ...extra,
})

test("his words on an item are its marks, those without words too, and a comment that says something", () => {
  const notes = [
    box(),
    box({ id: "empty0000001", text: "" }),
    box({ id: "agent0000001", by: "Reviewer" }),
    box({ id: "o", item: 3 }),
  ]
  expect(wordsOn(notes, 2, comment).map((one) => one.note.id)).toEqual(["box000000001", "empty0000001", "said00000001"])
  expect(wordsOn([], 2, { ...comment, text: "  " })).toEqual([])
})

describe("along to the new version", () => {
  test("a mark goes where it was as a new note; his comment joins the one that is there", () => {
    const to = along([word(box()), word(comment)], item(5, { version: 2 }), "already")
    expect(to.marks).toEqual([{ ...box(), id: expect.not.stringMatching("box000000001"), item: 5 }])
    expect(to.comment).toBe("already\ntoo dark")
  })
  test.each([
    ["a smaller picture", box(), item(5, { file: picture("b", { width: 950, height: 800 }) }), "low"],
    ["no comparison any more", box({ pane: "compare" }), item(5), "low"],
    ["a text now", box(), item(5, { kind: "text", file: { sha256: "t", mime: "text/markdown", lines: 9 } }), "low"],
    [
      "a shorter text",
      { id: "l", item: 2, pane: "text", text: "why", line: 8, to: 12 } as Note,
      item(5, { kind: "text", file: { sha256: "t", mime: "text/markdown", lines: 9 } }),
      "why",
    ],
    [
      "no words, no place",
      box({ text: "" }),
      item(5, { kind: "decision", file: undefined }),
      "A mark without words (at 900, 600, 100 × 50 px)",
    ],
  ])("%s: a mark without a place there goes into the comment", (_, note, to, said) => {
    expect(along([word(note)], to, "")).toEqual({ marks: [], comment: said })
  })
  test("marks alone write no comment", () => {
    expect(along([word(box())], item(5), "already").comment).toBeUndefined()
  })
})

test("as text, and as a note on the task that says what it was on", () => {
  const lines: Note = { id: "l", item: 2, pane: "compare", text: "why", line: 8, to: 9, quote: "the sea" }
  expect(textOf([word(box()), word(lines), word(comment)])).toBe(
    "- low (at 900, 600, 100 × 50 px)\n- why (on the comparison, line 8 to 9, “the sea”)\n- too dark",
  )
  expect(taskNoteOf(kept({ words: [word(comment)] }))).toBe("On “door.png” (item 2, version 1):\n- too dark")
  expect(taskNoteOf(kept({ on: undefined, words: [word(comment)] }))).toStartWith("On the whole review:")
})

test("how it stands goes by the item in the row now, as itself", () => {
  expect(standing(kept(), "task", [item(7)])).toBe("refused")
  expect(standing(kept(), "task", [item(2, { version: 2 })])).toBe("newer")
  expect(standing(kept(), "task", [item(2, { item: "it-roof" })])).toBe("left")
  expect(standing(kept({ why: "newer" }), "task", [item(2)])).toBe("newer")
  expect(standing(kept({ why: "left" }), "other", [item(2)])).toBe("left")
})

test("the line has the reason and the first of his words at every width, and never more than fits", () => {
  const one = kept({ said: "Nothing was saved: the store is busy." })
  expect(keptLine(one, "refused", 90, 2)).toBe("Not saved on “door.png”, “the store is busy” (1 of 2): low · too dark")
  for (const how of ["refused", "newer", "left"] as const)
    for (let width = 34; width < 100; width++) {
      const line = keptLine(one, how, width, 1)
      expect(line.length).toBeLessThanOrEqual(width)
      expect(line).toContain(": l")
    }
})

test("what left the review: not the items of one that ended with his answers", () => {
  const [roof, door] = [item(1, { item: "it-roof" }), item(2)]
  expect(outOf([roof, door], [door], () => true)).toEqual([roof])
  expect(outOf([roof, door], [], () => true)).toEqual([])
  expect(outOf([roof, door], [], (one) => one.n === 1)).toEqual([roof, door])
})
