import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"

// 23 Dec 2026: a window's list of agents lacked the chat's own one, and the next message switched the chat to the first
// agent of that list. Only the person switches a chat's agent.
test("a chat whose agent the list lacks keeps it, shows it as unavailable, and is switched only by hand", async () => {
  await using state = await tmpdir()
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const listed = { agents: ["build", "planner"] }
  const sent: { type: string; body: unknown }[] = []
  const session = {
    id: "ses_kept",
    projectID: "project",
    title: "Kept agent fixture",
    agent: "planner",
    model: { providerID: "demo", id: "first" },
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  await using setup = await createAppFixture({
    state: state.path,
    config: { animations: false, keybinds: { "agent.cycle": "f6" } },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/agent")
        return json({
          location,
          data: listed.agents.map((id) => ({ id, mode: "primary", hidden: false, permissions: [] })),
        })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            { id: "first", providerID: "demo", name: "first model", variants: [], cost: [], time: { released: 0 } },
          ],
        })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      const type = url.pathname.match(/^\/api\/session\/[^/]+\/(agent|model|prompt)$/)?.[1]
      if (!type) return
      const body = await request.json()
      sent.push({ type, body })
      return type === "prompt" ? json({ data: {} }) : new Response(null, { status: 204 })
    },
  })
  const prompts = () => sent.filter((item) => item.type === "prompt").length
  const switches = () => sent.filter((item) => item.type === "agent").map((item) => item.body)
  const reload = (agents: string[]) => {
    listed.agents = agents
    setup.events.emit({
      id: `evt_${agents.length}`,
      created: 0,
      type: "agent.updated",
      data: {},
      location: { directory },
    })
  }
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Planner · first model"))
  reload(["build"])
  const without = await setup.waitForFrame((frame) => !frame.includes("Planner · first model"))
  await setup.mockInput.typeText("first")
  setup.mockInput.pressEnter()
  await setup.waitFor(() => prompts() === 1)
  expect(switches()).toEqual([])
  expect(without).toContain("Planner (unavailable) · first model")

  reload(["build", "planner"])
  await setup.waitForFrame((frame) => frame.includes("Planner · first model"))
  setup.mockInput.pressKey("F6")
  await setup.waitForFrame((frame) => frame.includes("Build · first model"))
  await setup.mockInput.typeText("second")
  setup.mockInput.pressEnter()
  await setup.waitFor(() => prompts() === 2)
  expect(switches()).toEqual([{ agent: "build" }])
})
