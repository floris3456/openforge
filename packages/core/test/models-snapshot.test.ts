import { expect, test } from "bun:test"
import { committedSnapshot, lines } from "../script/models-snapshot"

// As one line of 10 MB, a `git grep` with `.*` in its pattern got stuck on it for good, three times on 23 Dec 2026 alone
// (task 970n6ks088jz in the QuettaForge workspace). Upstream keeps it as one line, so a merge can bring that back.
test("the bundled catalog has the lines the refresh writes; after a merge, `bun run update-models-snapshot --lines`", async () => {
  const text = await Bun.file(committedSnapshot).text()
  expect(Math.max(...text.split("\n").map((line) => line.length))).toBeLessThan(4_000)
  // Not `toBe`: its failure would print both files.
  expect(text === lines(JSON.parse(text))).toBe(true)
})

test("breaking a catalog into lines changes nothing but the lines", () => {
  const catalog = {
    empty: { id: "empty", models: {} },
    one: {
      models: { "a/b": { id: "a/b", name: 'Quote " and \n break', limit: { context: 1 }, tags: ["x", "y"] }, bare: {} },
      env: ["ONE_KEY"],
    },
  }
  expect(lines(catalog).replaceAll("\n", "")).toBe(JSON.stringify(catalog))
  expect(lines(catalog).split("\n")).toContain('"limit":{"context":1},')
})
