import { expect, test } from "bun:test"
import { directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { createAppFixture } from "./fixture/app"

// Benchmark (task 6aghfbm2zdq2, Planner tree lag). Opening a chat with subagents asks the server once per location
// for the pending permissions and forms of the chats below it, however many there are. Measured on 0.0.109 with
// TheorySnap's tree: opening the Planner sent 60 permission and form requests, a lead with 43 subagents 89, and every
// move back up into a tree 40 to 60 more, two per chat it had just learned of. Each costs the server's main thread
// 1 to 3 ms, and on a busy server they queue behind its stalls, so the chat shown fills in late. Budget: the chat's
// own two, the location's form list the TUI asks for at start anyway, and one permission list and one form list for
// the location its subagents share, whatever their number.
const CHILDREN = 60
const BUDGET = 5

test(`opening a chat with ${CHILDREN} subagents asks for permissions and forms at most ${BUDGET} times`, async () => {
  await using state = await tmpdir()
  const base = {
    projectID: "project",
    location: { directory },
    agent: "build",
    model: { providerID: "fixture", id: "model" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  }
  const root = { ...base, id: "ses_tree_root", title: "Tree root", time: { created: 1, updated: 2 } }
  const children = Array.from({ length: CHILDREN }, (_, index) => ({
    ...base,
    id: `ses_tree_child_${String(index).padStart(3, "0")}`,
    parentID: root.id,
    title: `Worker ${index}`,
    time: { created: 10 + index, updated: 10 + index },
  }))
  // A request one subagent made before the TUI opened: the list for the location brings it to the parent chat.
  const waiting = { id: "per_tree_child", sessionID: children[7]!.id, action: "shell", resources: ["echo TREE_CHILD"] }
  const asked: string[] = []
  const listed = Promise.withResolvers<void>()
  let last = performance.now()
  await using setup = await createAppFixture({
    state: state.path,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: root.id },
    fetch: (url) => {
      const path = url.pathname
      if (path.endsWith("/permission") || path.endsWith("/form") || path === "/api/permission/request") {
        asked.push(path)
        last = performance.now()
        if (path.startsWith("/api/session/")) return json({ data: [] })
        if (path === "/api/permission/request") return json({ location: { directory }, data: [waiting] })
        return json({ location: { directory }, data: [] })
      }
      if (path === "/api/session" && url.searchParams.get("parentID") === root.id) {
        listed.resolve()
        return json({ data: children, cursor: {} })
      }
      const session = [root, ...children].find((item) => path === `/api/session/${item.id}`)
      if (session) return json({ data: session })
      if (path.endsWith("/message")) return json({ data: [], cursor: {} })
      if (path.endsWith("/inbox")) return json({ data: [] })
      return undefined
    },
  })
  await setup.ready
  await listed.promise
  last = performance.now()
  // The requests follow the children list; wait until none has come for half a second (at most 10 s).
  const deadline = performance.now() + 10_000
  while (performance.now() - last < 500 && performance.now() < deadline) await Bun.sleep(50)
  expect(asked.length).toBeGreaterThan(0)
  expect(asked.length).toBeLessThanOrEqual(BUDGET)
  await setup.waitForFrame((frame) => frame.includes("echo TREE_CHILD"))
})
