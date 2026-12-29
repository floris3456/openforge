import { expect, test } from "bun:test"
import { leadsNowhere, madeUpLinks } from "./made-up-link.js"

// Put together from parts: a whole one in this file would be read, and perhaps changed, by the server on its way.
const link = (name: string) => "\u2039" + "url:" + name + "\u203a"

test("a target that holds a short link leads nowhere, also as Markdown encodes it or with more after it", () => {
  for (const name of ["github.com/f7d4htd", "5g6sys9"]) {
    expect(leadsNowhere(link(name))).toBe(true)
    expect(leadsNowhere(encodeURI(link(name)))).toBe(true)
    expect(leadsNowhere(link(name) + "/pulls?page=2#top")).toBe(true)
  }
  for (const target of ["https://github.com/f7d4htd", "#url:github.com", "src/url.ts", "", "%E2%80%B9%E2%80%BA"])
    expect(leadsNowhere(target)).toBe(false)
})

test("every short link in a text is found, the form with nothing in it isn't one", () => {
  const [one, two] = [link("github.com/f7d4htd"), link("5g6sys9")]
  expect(madeUpLinks(`see ${one} and ${two}, not ${link("")}`)).toEqual([one, two])
  expect(madeUpLinks("plain")).toEqual([])
})
