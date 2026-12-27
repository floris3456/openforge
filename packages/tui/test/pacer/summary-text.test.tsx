import { expect, test } from "bun:test"
import { createAppFixture } from "../fixture/app"
import { waitForHighlightedFrame } from "../fixture/frame"
import { tmpdir } from "../fixture/fixture"
import { directory, json } from "../fixture/tui-client"

// Workspace task xf0ws7pa7dy4: a stored summary that starts with a marker its writer copied opens formatted.

const session = {
  id: "ses_marker",
  title: "A marker before a summary",
  projectID: "project",
  location: { directory },
  agent: "build",
  model: { providerID: "cliproxypacer", id: "claude-haiku-5-5" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
}

test("the owner's example: neither the marker nor the header's signs show", async () => {
  const state = await tmpdir()
  await using _state = state
  const title = "TheorySnap planner handoff summary: 27 Dec 2026, about 12:42 CET (unverified; check what matters)"
  const messages = [
    {
      id: "msg_c1",
      type: "compaction",
      time: { created: 1 },
      status: "completed",
      reason: "auto",
      summary: `<summary>\n## ${title}\n\n- **Goal:** ship it.\n</summary>`,
    },
  ]
  const setup = await createAppFixture({
    width: 130,
    height: 30,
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
  const frame = await waitForHighlightedFrame(setup, (frame) => frame.includes("ship it."))
  expect(frame).not.toMatch(/<\/?summary>|##|\*\*/)
  expect(frame.split("\n").map((line) => line.trim())).toContain(title)
})
