import { describe, expect, test } from "bun:test"
import type { SessionInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"
import { shows } from "./fixture/wait"

// Workspace spec nested-agents, section 3, with planner → lead → worker: the person talks to any agent in the tree. ↑ on
// the subagent list's top row in a subagent's chat opens its message box, ↓ on the empty box shows the list again,
// Escape goes up to the parent's list with the agent it came from selected (in the top chat it does nothing, as
// Backspace), and ctrl+x p goes to the tree's top chat.

const session = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
  id,
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
  ...extra,
})

const PLANNER = session("ses_planner", { title: "Plan the scene", agent: "planner" })
const LEAD = session("ses_lead", { title: "Lead the stage", parentID: PLANNER.id, agent: "lead" })
const WORKER = session("ses_worker", { title: "Build the hall", parentID: LEAD.id, agent: "worker" })
// Idle, nothing of its own running, its last reply without a header: its lead was sent nothing.
const HELPER = session("ses_helper", {
  title: "Paint the doors",
  parentID: LEAD.id,
  agent: "worker",
  outcome: "succeeded",
  unsent: true,
})
const SESSIONS = [PLANNER, LEAD, WORKER, HELPER]

/** Each chat's one message, which shows which chat is on screen. */
const message = (sessionID: string) => ({
  id: `msg_${sessionID}_said`,
  type: "user",
  text: `Said in ${sessionID}`,
  time: { created: 1 },
})

async function window(sessionID: string) {
  const setup = await createAppFixture({
    width: 110,
    height: 30,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID },
    fetch: (url) => {
      const id = url.pathname.match(/^\/api\/session\/(ses_\w+)$/)?.[1]
      if (id) return json({ data: SESSIONS.find((item) => item.id === id) })
      const said = url.pathname.match(/^\/api\/session\/(ses_\w+)\/message$/)?.[1]
      if (said) return json({ data: [message(said)], cursor: {} })
      if (/^\/api\/session\/ses_\w+\/(inbox|permission|form)$/.test(url.pathname)) return json({ data: [], cursor: {} })
      if (url.pathname === "/api/agent")
        return json({
          location: { directory, project: { id: "proj_test", directory } },
          data: [
            { id: "planner", mode: "primary", hidden: false, permissions: [] },
            { id: "lead", mode: "subagent", hidden: false, permissions: [] },
            { id: "worker", mode: "subagent", hidden: false, permissions: [] },
          ],
        })
      if (url.pathname === "/api/session/active")
        return json({ data: { [LEAD.id]: { type: "running" }, [WORKER.id]: { type: "running" } } })
      if (url.pathname === "/api/session" && url.searchParams.has("parentID"))
        return json({ data: SESSIONS.filter((item) => item.parentID === url.searchParams.get("parentID")), cursor: {} })
      return undefined
    },
  })
  await setup.ready
  return setup
}

describe("talking to any agent in a subagent tree", () => {
  test("↑ on the list's top row opens a subagent's message box, ↓ shows its list again, Escape goes up", async () => {
    await using setup = await window(LEAD.id)
    await shows(setup, (frame) => frame.includes(`Said in ${LEAD.id}`) && frame.includes("Build the hall"))
    // One level: the lead's own children, not its parent.
    expect(setup.captureCharFrame()).not.toContain("Lead the stage")

    setup.mockInput.pressArrow("up")
    await shows(setup, (frame) => !frame.includes("Subagents") && !frame.includes("Build the hall"))
    // The message box is the lead's own: its agent, which the primary agents to pick leave out, so a message sent
    // from it never switches the lead to the planner. It has the focus.
    await shows(setup, (frame) => /\bLead\b/.test(frame) && !frame.includes("Planner"))
    setup.mockInput.typeText("taller")
    await shows(setup, (frame) => frame.includes("taller"))
    for (const _ of "taller") setup.mockInput.pressBackspace()
    await shows(setup, (frame) => !frame.includes("taller"))
    setup.mockInput.pressArrow("down")
    await shows(setup, (frame) => frame.includes("Subagents") && frame.includes("Build the hall"))

    setup.mockInput.pressEscape()
    await shows(setup, (frame) => frame.includes(`Said in ${PLANNER.id}`) && frame.includes("Lead the stage"))
    // The lead is selected in the planner's list: Enter goes back down into it.
    setup.mockInput.pressEnter()
    await shows(setup, (frame) => frame.includes(`Said in ${LEAD.id}`) && frame.includes("Build the hall"))
  })

  test("in the top chat's list, Escape and Backspace do nothing", async () => {
    await using setup = await window(PLANNER.id)
    await shows(setup, (frame) => frame.includes(`Said in ${PLANNER.id}`))
    setup.mockInput.pressArrow("down")
    await shows(setup, (frame) => frame.includes("Subagents") && frame.includes("Lead the stage"))

    // ctrl+a, pressed after each, switches the list's filter only while the list is still open, so the frame it
    // gives shows the key before it was taken without closing it.
    setup.mockInput.pressEscape()
    setup.mockInput.pressKey("a", { ctrl: true })
    await shows(setup, (frame) => frame.includes("No inactive subagents") && frame.includes(`Said in ${PLANNER.id}`))
    setup.mockInput.pressBackspace()
    setup.mockInput.pressKey("a", { ctrl: true })
    await shows(setup, (frame) => frame.includes("Lead the stage") && frame.includes(`Said in ${PLANNER.id}`))
  })

  // Workspace spec replies-to-parent: a subagent that ended idle and sent nothing up says so in its parent's list.
  test("an idle subagent whose reply stayed in its chat reads idle · nothing sent up", async () => {
    await using setup = await window(LEAD.id)
    await shows(setup, (frame) => frame.includes(`Said in ${LEAD.id}`) && frame.includes("Build the hall"))
    expect(setup.captureCharFrame()).not.toContain("Paint the doors")
    setup.mockInput.pressKey("a", { ctrl: true })
    await shows(setup, (frame) => frame.includes("Paint the doors") && frame.includes("idle · nothing sent up"))
  })

  test("ctrl+x p goes to the tree's top chat from anywhere in it", async () => {
    await using setup = await window(WORKER.id)
    await shows(setup, (frame) => frame.includes(`Said in ${WORKER.id}`) && frame.includes("No subagents"))
    setup.mockInput.pressKey("x", { ctrl: true })
    setup.mockInput.pressKey("p")
    await shows(setup, (frame) => frame.includes(`Said in ${PLANNER.id}`))
  })
})
