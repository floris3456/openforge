import { describe, expect, test } from "bun:test"
import { SummaryText } from "./summary-text.js"

const header =
  "## TheorySnap planner handoff summary: 27 Dec 2026, about 12:42 CET (unverified; check what matters)"
const body = `${header}\n\n- **Goal:** ship it.\n- Next: the map.`
const lists = [
  "<earlier-user-messages>",
  '<message n="1">Take the marker\n<summary>\nout.</message>',
  "</earlier-user-messages>",
].join("\n")
const intro = `${SummaryText.INTRO} ${SummaryText.UNVERIFIED}`

/** What a screen shows of `summary` as it comes in pieces of `size`. */
const written = (summary: string, size: number) => {
  const live = SummaryText.live()
  const pieces = summary.match(new RegExp(`[^]{1,${size}}`, "g")) ?? []
  return pieces.map((piece) => live(piece)).join("")
}

const wrapped: Record<string, string> = {
  "the owner's example": `<summary>\n${body}`,
  "one closed at its end": `<summary>\n${body}\n</summary>`,
  "one on the text's own lines": `<summary>${body}</summary>`,
  "nested ones on the text's own lines": `<conversation-checkpoint><summary>${body}</summary></conversation-checkpoint>`,
  "a template": `<template>\n${body}\n</template>\n`,
  "nested ones": `<summary>\n<conversation-checkpoint>\n<summary>\n${body}\n</summary>\n</conversation-checkpoint>\n</summary>`,
  "the same one twice": `<summary>\n<summary>\n${body}\n</summary>`,
  "the whole wrapper with its sentences": `<conversation-checkpoint>\n${intro}\n\n<summary>\n${body}\n</summary>\n</conversation-checkpoint>`,
  "its sentences alone": `${intro}\n\n${body}`,
}

describe("a summary without the wrapper its writer copied", () => {
  for (const [name, summary] of Object.entries(wrapped))
    test(name, () => {
      expect(SummaryText.clean(summary)).toBe(body)
      expect(SummaryText.clean(`${summary}\n\n${lists}`)).toBe(`${body}\n\n${lists}`)
      for (const size of [1, 5, 1_000]) expect(written(summary, size)).toBe(body)
    })

  test("a wrapper that ends before the summary does, and one that starts after it, keep every word", () => {
    const early = `<summary>\n${body}\n</summary>\n\n## Important Context\n- One more.`
    const analysis = `<analysis>\nWhat happened, in order.\n</analysis>\n\n<summary>\n${body}\n</summary>`
    const twice = `<summary>\n${body}\n</summary>\n\n## Important Context\n- One more.\n</summary>`
    const recent = `<summary>\n${body}\n</summary>\n\n<recent-context>\nThe last words.\n</recent-context>\n</conversation-checkpoint>`
    for (const [summary, text] of [
      [early, `${body}\n\n## Important Context\n- One more.`],
      [analysis, `What happened, in order.\n\n${body}`],
      [twice, `${body}\n\n## Important Context\n- One more.`],
      [recent, `${body}\n\nThe last words.`],
    ] as const) {
      expect(SummaryText.clean(summary)).toBe(text)
      for (const size of [1, 5, 1_000]) expect(written(summary, size)).toBe(text)
    }
  })

  test("a summary that writes about the markers keeps them, and one without any stays byte for byte", () => {
    const about = [
      "## Decisions",
      "- `<summary>` goes; a line may end in </summary>",
      "<template>",
      "its form",
      "</template>",
      "```",
      "</summary>",
      "```",
      "- Done.",
    ].join("\n")
    for (const text of [about, `\n${body}\n\n`, `${body}\n\n\n${lists}\n`, "a line ends in </summary>", ""])
      expect(SummaryText.clean(text)).toBe(text)
    expect(SummaryText.clean(`<summary>\n${about}\n</summary>`)).toBe(about)
    for (const size of [1, 5, 1_000]) expect(written(about, size)).toBe(about)
  })

  test("while it is written, half a marker waits, and what turns out to be text comes", () => {
    const live = SummaryText.live()
    expect(["<", "summ", "ary>\n", "\n## Goal\nA", "\n</summ", "it> is no marker", "\n</summary>"].map(live)).toEqual([
      "",
      "",
      "",
      "## Goal\nA",
      "",
      "\n</summit> is no marker",
      "",
    ])
  })
})

describe("whether a summary was written at all", () => {
  // As `deepseek-v4.1-flash` answered on 27 December 2026.
  const call = [
    "<｜DSML｜ calls>",
    '<｜DSML｜ invoke name="subagent">',
    '<｜DSML｜ parameter name="agent" string="true">stager</｜DSML｜ parameter>',
    "</｜DSML｜ invoke>",
    "</｜DSML｜ calls>",
  ].join("\n")

  test("not when it is only calls of tools, or nothing, in a wrapper or before the earlier messages too", () => {
    const others = '<function_calls>\n<invoke name="read">\n</invoke>\n</function_calls>'
    for (const text of [call, `${call}\n${call}`, call.slice(0, 90), others, "<tool_call>{}</tool_call>", "", " \n"]) {
      expect(SummaryText.written(text)).toBe(false)
      expect(SummaryText.written(`<summary>\n${text}\n</summary>\n\n${lists}`)).toBe(false)
    }
  })

  test("a summary of any form counts, also with a call in it", () => {
    for (const text of ["Done.", body, `${call}\n\n${body}`, `${body}\n\n${call}`, "<calls> are free today", "{}"])
      expect(SummaryText.written(text)).toBe(true)
  })
})
