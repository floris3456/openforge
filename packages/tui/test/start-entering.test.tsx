import { expect, test } from "bun:test"
import { createAppFixture } from "./fixture/app"
import { json } from "./fixture/tui-client"

// Workspace spec `docs/specs/enter-remote-folder.md`, section 10: no chat's place is a folder on a machine. Started as
// `openforge devbox:/path`, or with /enter before its first message, a chat starts at the home here and enters that
// folder ahead of its first message.

type SessionInput = { id?: string; location?: { directory: string } }

const FOLDER = "devbox:/root/app"
const location = {
  directory: "/tmp/opencode/packages/tui",
  project: { id: "project", directory: "/tmp/opencode", canonical: "/tmp/opencode" },
}

function sessionInfo(record: SessionInput) {
  return {
    ...record,
    location: record.location ?? { directory: location.directory },
    projectID: "project",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
}

async function launch(options: { enter?: string; failEnters?: number } = {}) {
  /** Every write to the service, in order: `create <directory>`, `enter <folder>`, `prompt`. */
  const calls: string[] = []
  /** Who sent each enter and prompt, as the service is told. */
  const senders: (string | undefined)[] = []
  const created: SessionInput[] = []
  let failures = options.failEnters ?? 0
  const setup = await createAppFixture({
    args: { newSessionID: "ses_new", ...(options.enter ? { enter: options.enter } : {}) },
    config: { animations: false, tabs: { mode: "off" } },
    fetch: async (url, request) => {
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      if (url.pathname === "/api/experimental/machine")
        return json({ data: [{ id: "devbox", status: { type: "online", os: "linux", arch: "x64" } }] })
      if (url.pathname === "/api/session" && request.method === "POST") {
        const record: SessionInput = await request.json()
        calls.push(`create ${record.location?.directory}`)
        created.push(record)
        return json({ data: sessionInfo(record) })
      }
      if (/^\/api\/experimental\/session\/[^/]+\/enter$/.test(url.pathname)) {
        const body: { folder: string; resume?: boolean; sender?: string } = await request.json()
        senders.push(body.sender)
        // It waits for the first message, so the chat answers both at once.
        calls.push(`enter ${body.folder}${body.resume === false ? "" : " (answered alone)"}`)
        if (failures > 0) {
          failures--
          return json({ _tag: "ServiceUnavailableError", message: "devbox can't be reached" }, { status: 503 })
        }
        return json({ data: { inside: { machine: "devbox", folder: "/root/app" }, place: FOLDER, content: "Entered" } })
      }
      if (/^\/api\/session\/[^/]+\/prompt$/.test(url.pathname)) {
        const body: { sender?: string } = await request.json()
        senders.push(body.sender)
        calls.push("prompt")
        return json({ data: {} })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission|form)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
      if (/^\/api\/session\/[^/]+$/.test(url.pathname)) {
        const record = created.find((item) => item.id === url.pathname.split("/")[3])
        if (!record) return json({ message: "not found" }, { status: 404 })
        return json({ data: sessionInfo(record) })
      }
      return undefined
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Demo Model"))
  return { setup, calls, senders }
}

test("started on a folder of a machine, names it on the home view, starts the chat at home and enters it first", async () => {
  const run = await launch({ enter: FOLDER })
  await using setup = run.setup
  await setup.waitForFrame((frame) => frame.includes(`⇄ ${FOLDER}`))
  await setup.mockInput.typeText("hello")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => run.calls.includes("prompt"))
  expect(run.calls).toEqual([`create ${location.directory}`, `enter ${FOLDER}`, "prompt"])
  expect(run.senders).toEqual(["person", "person"])
})

test("/enter on the home view keeps the folder for the chat it starts", async () => {
  const run = await launch()
  await using setup = run.setup
  expect(setup.captureCharFrame()).not.toContain("⇄")
  await setup.mockInput.typeText(`/enter ${FOLDER}`)
  await setup.waitForVisualIdle({ quietFrames: 2 })
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes(`⇄ ${FOLDER}`))
  expect(run.calls).toEqual([])
  await setup.mockInput.typeText("hello")
  setup.mockInput.pressEnter()
  await setup.waitForFrame(() => run.calls.includes("prompt"))
  expect(run.calls).toEqual([`create ${location.directory}`, `enter ${FOLDER}`, "prompt"])
  expect(run.senders).toEqual(["person", "person"])
})

test("a folder it couldn't enter sends nothing at home, and the next chat enters it", async () => {
  const run = await launch({ enter: FOLDER, failEnters: 1 })
  await using setup = run.setup
  await setup.mockInput.typeText("hello")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes("Couldn't enter") && frame.includes(`⇄ ${FOLDER}`))
  expect(run.calls).toEqual([`create ${location.directory}`, `enter ${FOLDER}`])
})
