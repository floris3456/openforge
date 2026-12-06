import { expect, test } from "bun:test"
import { add, join, remove, slice, word } from "../../src/util/highlight-set"

const text = "alpha beta gamma delta"
const pick = (offset: number, source = text) => {
  const span = word(source, offset)
  return span && slice(source, span)
}

test("a word takes the space after it, else the one before it", () => {
  expect(pick(0)).toBe("alpha ")
  expect(pick(8)).toBe("beta ")
  expect(pick(21)).toBe(" delta")
  expect(pick(5)).toBeUndefined()
  expect(pick(2, "alone")).toBe("alone")
  // A line break is not a space: the word on the line before keeps the space before it.
  expect(pick(4, "one two\nthree")).toBe(" two")
  expect(pick(9, "one two\nthree")).toBe("three")
  // Everything but spaces and line breaks belongs to the word.
  expect(pick(5, "see (a.b), then")).toBe("(a.b), ")
})

test("offsets count display columns, and a line break as one", () => {
  const wide = "世界 hello\nnext"
  // 世 and 界 take two columns each.
  expect(word(wide, 1)).toEqual({ start: 0, end: 5 })
  expect(pick(1, wide)).toBe("世界 ")
  expect(pick(6, wide)).toBe(" hello")
  expect(slice(wide, { start: 5, end: 13 })).toBe("hello\nne")
})

test("adding merges touching and overlapping highlights; removing cuts them", () => {
  expect(add([{ start: 0, end: 6 }], { start: 6, end: 11 })).toEqual([{ start: 0, end: 11 }])
  expect(add([{ start: 11, end: 17 }], { start: 0, end: 6 })).toEqual([
    { start: 0, end: 6 },
    { start: 11, end: 17 },
  ])
  expect(
    add(
      [
        { start: 0, end: 6 },
        { start: 11, end: 17 },
      ],
      { start: 4, end: 12 },
    ),
  ).toEqual([{ start: 0, end: 17 }])
  expect(remove([{ start: 0, end: 17 }], { start: 6, end: 11 })).toEqual([
    { start: 0, end: 6 },
    { start: 11, end: 17 },
  ])
  expect(
    remove(
      [
        { start: 0, end: 6 },
        { start: 11, end: 17 },
      ],
      { start: 3, end: 20 },
    ),
  ).toEqual([{ start: 0, end: 3 }])
  expect(remove([{ start: 6, end: 11 }], { start: 6, end: 11 })).toEqual([])
})

test("joined highlights keep one space between them, never two and never none", () => {
  const block = (texts: string[], row = 0, ends = { opens: false, closes: false }) => ({ texts, row, ...ends })
  // Words that took the space after them.
  expect(join([block(["alpha ", "gamma "])])).toBe("alpha gamma ")
  // A word that took the space before it meets one that took the space after it.
  expect(join([block(["beta ", " delta"])])).toBe("beta delta")
  // Plain ranges without spaces get one.
  expect(join([block(["alpha", "gamma"])])).toBe("alpha gamma")
  // Nothing is added next to a line break.
  expect(join([block(["alpha\n", "gamma"])])).toBe("alpha\ngamma")
  // A highlight across lines keeps its line break.
  expect(join([block(["two\nthree"])])).toBe("two\nthree")
  // A range that runs on into the next text is joined to it by a line break, as a plain selection is.
  expect(
    join([
      block(["gamma delta"], 0, { opens: false, closes: true }),
      block(["Please"], 2, { opens: true, closes: false }),
    ]),
  ).toBe("gamma delta\nPlease")
  // Texts side by side on the same row run on without one.
  expect(
    join([block(["1 "], 4, { opens: true, closes: true }), block(["code"], 4, { opens: true, closes: false })]),
  ).toBe("1 code")
  // Words in different texts are words like any others.
  expect(join([block(["alpha "], 0), block(["plan"], 2)])).toBe("alpha plan")
})
