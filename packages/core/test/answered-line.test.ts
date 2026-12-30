import { describe, expect, test } from "bun:test"
import { AnsweredLine } from "@opencode/core/session/runner/answered-line"

/** The text as clients get it, piece by piece. */
const streamed = (...pieces: string[]) => {
  const lines = AnsweredLine.make()
  const out = [...pieces.map(lines.add), lines.end()]
  return { out, text: out.join(""), numbers: [...lines.numbers()] }
}

describe("the line that says a question is answered", () => {
  test("goes with its line break, wherever it stands and however it is cut", () => {
    for (const text of ["[answered: 2]\nOak.", "Oak.\n[Answered:2]", "Oak.\n  [answered: 2 ] \nThen."])
      for (const pieces of [[text], [...text], text.match(/[^]{1,5}/g)!]) {
        const { text: left, numbers } = streamed(...pieces)
        expect(numbers).toEqual([2])
        expect(left).not.toMatch(/answered|\[/i)
      }
    expect(streamed("Oak.\n[answered: 1, 3]\nThen.")).toMatchObject({ text: "Oak.\nThen.", numbers: [1, 3] })
  })

  test("nothing of it shows before it is whole, and what only began like it comes after all", () => {
    expect(streamed("Oak.\n", "[answ", "ered: 2", "]").out).toEqual(["Oak.\n", "", "", "", ""])
    expect(streamed("[answ", "ers] below").out).toEqual(["", "[answers] below", ""])
    expect(streamed("[an").text).toBe("[an")
    expect(streamed("[a]", " b")).toMatchObject({ text: "[a] b", numbers: [] })
  })

  test("within a line, or without a number, it is ordinary text", () => {
    for (const text of ["Write `[answered: 2]` so.", "[answered: 2] as said", "[answered: ]", "[answered: two]\n"])
      expect(streamed(...text)).toMatchObject({ text, numbers: [] })
  })

  test("a whole text loses the empty lines beside it too, and stays as it was without one", () => {
    expect(AnsweredLine.strip("Oak.\n\n[answered: 2]\n").text).toBe("Oak.")
    expect(AnsweredLine.strip("  Oak.\n").text).toBe("  Oak.\n")
  })
})
