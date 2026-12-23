import { describe, expect, test } from "bun:test"
import { createAppFixture } from "../fixture/app"
import { waitForHighlightedFrame } from "../fixture/frame"
import { tmpdir } from "../fixture/fixture"
import { directory, json } from "../fixture/tui-client"

// Spec checkpoint, section 5: below a compaction's summary, CLIProxyPacer's list of the person's earlier messages shows
// under "Your earlier messages", one message per line as `n. text` and a gap as `n–m: see the summary`, without its
// tags or escapes. What other agents and scripts sent follows under a heading of its own (task 5c8f00pcdhrb).

const session = {
  id: "ses_earlier",
  title: "Earlier messages",
  projectID: "project",
  location: { directory },
  agent: "build",
  model: { providerID: "cliproxypacer", id: "claude-haiku-5-5" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
}
const person = [
  "<earlier-user-messages>",
  '<message n="1">fix the &lt;/message> tag\nin the parser</message>',
  '<gap from="2" to="23">see the summary</gap>',
  '<message n="24">ship it [pasted, 40 lines]</message>',
  "</earlier-user-messages>",
].join("\n")
const others = [
  "<earlier-agent-messages>",
  "Sent to this chat by other agents and by scripts, not by the person:",
  '<message n="1" from="agent">Draw the harbour map: the quays first, then the depths. Report when both are in.</message>',
  '<gap from="2" to="6">see the summary</gap>',
  '<message n="7" from="script">Is a depth older than a week?</message>',
  "</earlier-agent-messages>",
].join("\n")

/** The chat's lines from the summary to the closing rule, blank ones left out. */
async function shown(lists: readonly string[], writer: object, width = 120) {
  const state = await tmpdir()
  await using _state = state
  const summary = ["Summary of the work.", ...lists].join("\n\n")
  const messages = [
    {
      id: "msg_c1",
      type: "compaction",
      time: { created: 1 },
      status: "completed",
      reason: "auto",
      summary,
      model: { providerID: "cliproxypacer", id: "gemini-3.8-flash-high" },
      writer: { by: "cliproxypacer", ...writer },
      size: { output: 200, summary: 200, added: 50, estimated: ["added"] },
    },
  ]
  const setup = await createAppFixture({
    width,
    height: 40,
    state: state.path,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/message`) return json({ data: messages, cursor: {} })
      if (
        url.pathname === `/api/session/${session.id}/inbox` ||
        url.pathname === `/api/session/${session.id}/permission`
      )
        return json({ data: [] })
      return undefined
    },
  })
  await using _ = setup
  const frame = await waitForHighlightedFrame(setup, (frame) => frame.includes("Summary of the work."))
  expect(frame).not.toMatch(/<message|earlier-(user|agent)-messages|&lt;|not by the person/)
  const lines = frame
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.slice(lines.indexOf("Summary of the work."), lines.findIndex((line) => line.startsWith("In all ")) + 1)
}
const yours = [
  "Your earlier messages",
  "1. fix the </message> tag in the parser",
  "2–23: see the summary",
  "24. ship it [pasted, 40 lines]",
]
const theirs = [
  "Earlier messages from others",
  "1. agent: Draw the harbour map: the quays first, then the depths. Report when both are in.",
  "2–6: see the summary",
  "7. script: Is a depth older than a week?",
]
const rule = expect.stringMatching(/^── ✓ Compacted/)
const wrote = "The model wrote 200 tokens"
const added = (what: string) => `In all ~250 tokens: summary 200 + ${what} ~50 (~ estimated, the rest counted)`

describe("the lists of earlier messages below a summary", () => {
  test("the person's alone: one line per message and gap, without tags or escapes", async () => {
    expect(await shown([person], { userMessages: 2 })).toEqual([
      "Summary of the work.",
      ...yours,
      rule,
      wrote,
      added("2 of your messages"),
    ])
  })

  test("those of others below the person's, under a heading of their own, each with its sender", async () => {
    expect(await shown([person, others], { userMessages: 2 })).toEqual([
      "Summary of the work.",
      ...yours,
      ...theirs,
      rule,
      wrote,
      added("2 of your messages and 2 from others"),
    ])
  })

  test("those of others alone, as in most subagents' chats", async () => {
    expect(await shown([others], {})).toEqual([
      "Summary of the work.",
      ...theirs,
      rule,
      wrote,
      added("2 messages from others"),
    ])
  })

  test("a long message wraps beside its number and sender", async () => {
    expect((await shown([others], {}, 60)).slice(1, 6)).toEqual([
      "Earlier messages from others",
      "1. agent: Draw the harbour map: the quays first, then",
      "the depths. Report when both are in.",
      "2–6: see the summary",
      "7. script: Is a depth older than a week?",
    ])
  })
})
