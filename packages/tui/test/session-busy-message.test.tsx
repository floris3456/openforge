import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

// Messages reach busy agents (the workspace's spec docs/specs/messages-reach-busy-agents.md, section 2): under his
// waiting message the person reads which call can't move to the background, once the call has had its grace.

const session = {
  id: "ses_busy_message",
  title: "Busy message",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const BUSY = "Busy with websearch, which can't move to the background. Read when it ends."
const HOUR = 3_600_000

const open = (options: {
  tool: string
  metadata: Record<string, unknown>
  delivery: string
  sent: number
  on: boolean
}) =>
  createAppFixture({
    width: 112,
    height: 34,
    config: { animations: false, tabs: { enabled: false } },
    args: { sessionID: session.id },
    fetch: (url) => {
      if (url.pathname === "/api/experimental/flag")
        return json({ location: { directory }, data: { message_moves: options.on } })
      if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (url.pathname === `/api/session/${session.id}/permission`) return json({ data: [] })
      if (url.pathname === `/api/session/${session.id}/inbox`)
        return json({
          data: [
            {
              id: "msg_c",
              sessionID: session.id,
              type: "user",
              delivery: options.delivery,
              payload: { text: "Use the other branch" },
              time: { created: options.sent },
            },
          ],
        })
      if (url.pathname === `/api/session/${session.id}/message`)
        return json({
          data: [
            {
              type: "assistant",
              id: "msg_b",
              agent: "build",
              model: { providerID: "fixture", id: "fixture" },
              time: { created: 2 },
              content: [
                { type: "text", text: "Looking it up" },
                {
                  type: "tool",
                  id: "call_1",
                  name: options.tool,
                  state: { status: "running", input: { query: "branches" }, metadata: options.metadata, content: [] },
                  time: { created: 3, ran: 3 },
                },
              ],
            },
            { type: "user", id: "msg_a", text: "First prompt", time: { created: 1 } },
          ],
          cursor: {},
        })
      return undefined
    },
  })

const search = { tool: "websearch", metadata: {}, delivery: "steer", sent: 4, on: true }

test("names the call a waiting message waits for", async () => {
  await using setup = await open(search)
  await setup.waitForFrame((frame) => frame.includes("Use the other branch") && frame.includes(BUSY))
}, 20_000)

for (const [name, change] of [
  // A message from an hour ahead stands for one whose call still has its grace.
  ["the call has its grace", { sent: Date.now() + HOUR }],
  ["the call moves", { tool: "shell", metadata: { shellID: "sh_1" } }],
  ["the flag is off", { on: false }],
] as const)
  test(`says nothing while ${name}`, async () => {
    await using setup = await open({ ...search, ...change })
    await setup.waitForFrame((frame) => frame.includes("Use the other branch") && frame.includes("Looking it up"))
    await setup.renderOnce()
    expect(setup.captureCharFrame()).not.toContain("Busy with")
  }, 20_000)
