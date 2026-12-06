import { expect, test } from "bun:test"
import { directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { createAppFixture } from "./fixture/app"

// Benchmark (task 2gxea2qs4gy6, Planner tree lag). A tree whose workers each run in a worktree of their own is spread
// over as many locations: on 5 Dec a TUI opening TheorySnap's Planner on a copy whose tree spanned 24 of them read 25
// permission lists and 26 form lists at once, one of each per location. Budget: the chat's own two, the location's
// form list the TUI asks for at start anyway, and at most two lists of every location's pending permissions and two of
// their forms (one read, and one for the chats learned of while it ran), whatever the number of locations.
const CHILDREN = 60
const LOCATIONS = 40
const BUDGET = 7

const base = {
  projectID: "project",
  agent: "build",
  model: { providerID: "fixture", id: "model" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
}
const root = {
  ...base,
  location: { directory },
  id: "ses_spread_root",
  title: "Spread root",
  time: { created: 1, updated: 2 },
}
const children = Array.from({ length: CHILDREN }, (_, index) => ({
  ...base,
  location: { directory: `${directory}/worktrees/worker-${index % LOCATIONS}` },
  id: `ses_spread_child_${String(index).padStart(3, "0")}`,
  parentID: root.id,
  title: `Worker ${index}`,
  time: { created: 10 + index, updated: 10 + index },
}))
// A request one subagent made before the TUI opened, in its own worktree: the list brings it to the parent chat.
const waiting = {
  id: "per_spread_child",
  sessionID: children[7]!.id,
  action: "shell",
  resources: ["echo SPREAD_CHILD"],
}

/** Opens the root chat and records every permission and form read until none has come for half a second. */
async function open(input: { everywhere: boolean }) {
  await using state = await tmpdir()
  const asked: string[] = []
  const listed = Promise.withResolvers<void>()
  let last = performance.now()
  await using setup = await createAppFixture({
    state: state.path,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "hide" } },
    args: { sessionID: root.id },
    fetch: (url) => {
      const path = url.pathname
      const everywhere = path === "/api/experimental/permission/request" || path === "/api/experimental/form"
      const perLocation = path === "/api/permission/request" || path === "/api/form"
      if (path.endsWith("/permission") || path.endsWith("/form") || everywhere || perLocation) {
        asked.push(`${path}${url.search}`)
        last = performance.now()
        if (everywhere && !input.everywhere) return new Response(null, { status: 404 })
        if (everywhere) return json({ data: path.endsWith("/request") ? [waiting] : [] })
        if (path.startsWith("/api/session/")) return json({ data: [] })
        const location = { directory: url.searchParams.get("location[directory]") ?? directory }
        const mine = path === "/api/permission/request" && location.directory === children[7]!.location.directory
        return json({ location, data: mine ? [waiting] : [] })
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
  // The reads follow the children list; wait until none has come for half a second (at most 10 s).
  const deadline = performance.now() + 10_000
  while (performance.now() - last < 500 && performance.now() < deadline) await Bun.sleep(50)
  await setup.waitForFrame((frame) => frame.includes("echo SPREAD_CHILD"))
  return asked
}

test(`opening a chat with ${CHILDREN} subagents in ${LOCATIONS} locations asks for permissions and forms at most ${BUDGET} times`, async () => {
  const asked = await open({ everywhere: true })
  console.log(`${asked.length} permission and form reads for ${LOCATIONS} locations`)
  expect(asked.length).toBeLessThanOrEqual(BUDGET)
  expect(asked.filter((path) => path === "/api/experimental/permission/request").length).toBeGreaterThan(0)
  expect(asked.filter((path) => path.startsWith("/api/permission/request"))).toEqual([])
})

test("a service without the lists of every location is read per location, and asked for those lists once", async () => {
  const asked = await open({ everywhere: false })
  expect(asked.filter((path) => path === "/api/experimental/permission/request")).toHaveLength(1)
  expect(asked.filter((path) => path === "/api/experimental/form")).toHaveLength(1)
  const locations = new Set(asked.filter((path) => path.startsWith("/api/permission/request")))
  expect(locations.size).toBe(LOCATIONS)
})
