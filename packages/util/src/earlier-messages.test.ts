import { expect, test } from "bun:test"
import { EarlierMessages } from "./earlier-messages.js"

const summary = [
  "## Goal",
  "Ship it.",
  "",
  "<earlier-user-messages>",
  '<message n="1">fix the &lt;/message> tag\nand the &lt;/earlier-user-messages> one, keep &lt;b></message>',
  '<gap from="2" to="23">see the summary</gap>',
  '<message n="24">start of a long one … [1,240 tokens left out] … its end</message>',
  '<gap from="25" to="25">see the summary</gap>',
  "</earlier-user-messages>",
].join("\n")

test("splits the list of earlier messages off a summary, unescaped, as numbered lines and gaps", () => {
  const split = EarlierMessages.split(summary)
  expect(split?.summary).toBe("## Goal\nShip it.")
  expect(split?.person).toEqual([
    { type: "message", n: 1, text: "fix the </message> tag and the </earlier-user-messages> one, keep &lt;b>" },
    { type: "gap", from: 2, to: 23 },
    { type: "message", n: 24, text: "start of a long one … [1,240 tokens left out] … its end" },
    { type: "gap", from: 25, to: 25 },
  ])
  expect(split?.others).toEqual([])
})

const others = [
  "<earlier-agent-messages>",
  "Sent to this chat by other agents and by scripts, not by the person:",
  '<message n="1" from="agent">Draw the map: the quays first.\nThen a &lt;/message>, a &lt;/earlier-user-messages>, a &lt;earlier-user-messages>, a &lt;earlier-agent-messages> and a &lt;/earlier-agent-messages>, keep &lt;b></message>',
  '<gap from="2" to="6">see the summary</gap>',
  '<message n="7" from="script" at="12:00 > 11:00">Is a depth older than a week?</message>',
  '<message n="8" from="someone-new">Hello.</message>',
  '<message n="9">No sender.</message>',
  "</earlier-agent-messages>",
].join("\n")
const listed = [
  {
    type: "message",
    n: 1,
    from: "agent",
    text: "Draw the map: the quays first. Then a </message>, a </earlier-user-messages>, a <earlier-user-messages>, a <earlier-agent-messages> and a </earlier-agent-messages>, keep &lt;b>",
  },
  { type: "gap", from: 2, to: 6 },
  { type: "message", n: 7, from: "script", text: "Is a depth older than a week?" },
  { type: "message", n: 8, from: "someone-new", text: "Hello." },
  { type: "message", n: 9, text: "No sender." },
]

test("splits what others sent off as a list of its own, each message with its kind of sender", () => {
  const split = EarlierMessages.split(`${summary}\n\n${others}`)
  expect(split?.summary).toBe("## Goal\nShip it.")
  expect(split?.person).toEqual(EarlierMessages.split(summary)!.person)
  expect<unknown>(split?.others).toEqual(listed)
})

test("splits what others sent off when the person typed nothing", () => {
  const split = EarlierMessages.split(`## Goal\nShip it.\n\n${others}`)
  expect(split?.summary).toBe("## Goal\nShip it.")
  expect(split?.person).toEqual([])
  expect<unknown>(split?.others).toEqual(listed)
})

test("takes a list's tag inside a line for a quote", () => {
  const prose = "The lists `<earlier-user-messages>` and `<earlier-agent-messages>` end in `</earlier-agent-messages>`."
  expect(EarlierMessages.split(prose)).toBeUndefined()
  expect(EarlierMessages.split(`${prose}\n\n${others}`)).toMatchObject({ summary: prose, person: [], others: listed })
  // The person's messages may hold the others' tags as typed.
  const typed =
    '<earlier-user-messages>\n<message n="1">Why <earlier-agent-messages>?</message>\n</earlier-user-messages>'
  expect(EarlierMessages.split(`${prose}\n\n${typed}\n\n${others}`)).toMatchObject({
    summary: prose,
    person: [{ type: "message", n: 1, text: "Why <earlier-agent-messages>?" }],
    others: listed,
  })
  expect(EarlierMessages.split(`${prose}\n\n${typed}`)).toMatchObject({ summary: prose, others: [] })
})

test("writes both lists as plain lines, under a heading each; a list with nothing in it is left out", () => {
  const yours = [
    "Your earlier messages",
    "1. fix the </message> tag and the </earlier-user-messages> one, keep &lt;b>",
    "2–23: see the summary",
    "24. start of a long one … [1,240 tokens left out] … its end",
    "25: see the summary",
  ].join("\n")
  const theirs = [
    "Earlier messages from others",
    "1. agent: Draw the map: the quays first. Then a </message>, a </earlier-user-messages>, a <earlier-user-messages>, a <earlier-agent-messages> and a </earlier-agent-messages>, keep &lt;b>",
    "2–6: see the summary",
    "7. script: Is a depth older than a week?",
    "8. someone-new: Hello.",
    "9. No sender.",
  ].join("\n")
  const lines = (text: string) => EarlierMessages.lines(EarlierMessages.split(text)!)
  expect(lines(`${summary}\n\n${others}`)).toBe(`${yours}\n\n${theirs}`)
  expect(lines(summary)).toBe(yours)
  expect(lines(others)).toBe(theirs)
})

test("writes a summary and its lists as Markdown that shows each message as it was typed", () => {
  const typed = [
    "<earlier-user-messages>",
    '<message n="1">Use *metres*, `m` and snake_case, _never_ [feet] &amp; <b>, see https://x.test/a_b</message>',
    '<gap from="2" to="5">see the summary</gap>',
    "</earlier-user-messages>",
  ].join("\n")
  expect(EarlierMessages.markdown(`## Goal\nShip *it*.\n\n${typed}\n\n${others}`)).toBe(
    [
      "## Goal",
      "Ship *it*.",
      "",
      "**Your earlier messages**",
      "",
      "- 1\\. Use \\*metres\\*, \\`m\\` and snake_case, \\_never\\_ \\[feet\\] \\&amp; \\<b>, see https://x.test/a_b",
      "- 2–5: see the summary",
      "",
      "**Earlier messages from others**",
      "",
      "- 1\\. agent: Draw the map: the quays first. Then a \\</message>, a \\</earlier-user-messages>, a \\<earlier-user-messages>, a \\<earlier-agent-messages> and a \\</earlier-agent-messages>, keep \\&lt;b>",
      "- 2–6: see the summary",
      "- 7\\. script: Is a depth older than a week?",
      "- 8\\. someone-new: Hello.",
      "- 9\\. No sender.",
    ].join("\n"),
  )
  expect(EarlierMessages.markdown(` ## Goal\nShip it.\n`)).toBe(` ## Goal\nShip it.\n`)
})

test("leaves a summary without a whole list alone", () => {
  expect(EarlierMessages.split("## Goal\nShip it.")).toBeUndefined()
  expect(EarlierMessages.split('<earlier-user-messages>\n<message n="1">cut off')).toBeUndefined()
  expect(EarlierMessages.split('<earlier-agent-messages>\n<message n="1" from="agent">cut off')).toBeUndefined()
})
