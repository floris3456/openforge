import { beforeEach, expect, test } from "bun:test"
import { takeDraft } from "../src/component/prompt/draft-stash"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"
import { shows, until, words } from "./fixture/wait"

// The owner opened openforge on a folder of a stopped machine (18 Dec 2026): it looked as if it loaded without end. The
// screen now says over the prompt that the machine can't be reached and why, tries again by itself and on Enter, and
// goes on once it is back; one that only takes long is said to be connecting, and is not cut off.

// Drafts outlive a screen within the process: Enter would send one another test left.
beforeEach(() => takeDraft(undefined))

const FOLDER = "devbox:/root/app"
const place = { directory: FOLDER, project: { id: "project", directory: FOLDER, canonical: FOLDER } }

const unavailable = {
  _tag: "LocationUnavailableError",
  location: { directory: FOLDER },
  message: "devbox can't be reached (its container devbox is stopped).",
  reason: "its container devbox is stopped",
  machine: "devbox",
}
const down = () => json(unavailable, { status: 503 })
const up = () => json({ ...place, location: place, data: [] })

async function launch(input: { answer: () => Response | Promise<Response>; width?: number }) {
  /** What the service was asked about the folder and the chat, in order. */
  const calls: string[] = []
  const setup = await createAppFixture({
    width: input.width ?? 100,
    args: { newSessionID: "ses_new", enter: FOLDER },
    config: { animations: false, tabs: { mode: "off" } },
    fetch: async (url, request) => {
      const location = { directory, project: { id: "project", directory, canonical: directory } }
      if (/^\/api\/(location|fs\/list)$/.test(url.pathname) && url.searchParams.get("location[directory]") === FOLDER) {
        calls.push("folder")
        return input.answer()
      }
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      if (url.pathname === "/api/experimental/machine")
        return json({ data: [{ id: "devbox", status: { type: "offline" } }] })
      if (url.pathname === "/api/session" && request.method === "POST") {
        const record = await request.json()
        calls.push("create")
        return json({
          data: {
            ...record,
            projectID: "project",
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 0, updated: 0 },
          },
        })
      }
      if (/\/enter$/.test(url.pathname)) {
        calls.push("enter")
        return json({ data: { inside: { machine: "devbox", folder: "/root/app" }, place: FOLDER, content: "Entered" } })
      }
      if (/\/prompt$/.test(url.pathname)) {
        calls.push("prompt")
        return json({ data: {} })
      }
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission|form)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (/^\/api\/session\/[^/]+\/(agent|model)$/.test(url.pathname)) return new Response(null, { status: 204 })
      return undefined
    },
  })
  await setup.ready
  return {
    setup,
    calls,
    has: (text: string) => words(setup).includes(text),
    shows: (text: string, timeout?: number) => shows(setup, (frame) => frame.includes(text), timeout),
    hides: (text: string, timeout?: number) => shows(setup, (frame) => !frame.includes(text), timeout),
  }
}

for (const width of [100, 44])
  test(`says which machine can't be reached and why, and what he can do, at ${width} columns`, async () => {
    const run = await launch({ answer: down, width })
    await using _ = run.setup
    await run.shows("devbox can't be reached: its container devbox is stopped")
    expect(run.has("Trying again by itself · enter tries now · ctrl+x l opens your chats")).toBe(true)
    // The chat list opens over it, to read from.
    run.setup.mockInput.pressKey("x", { ctrl: true })
    run.setup.mockInput.pressKey("l")
    await run.shows("Sessions")
  })

test("Enter on an empty prompt tries again now, and the notice goes once the machine answers", async () => {
  const machine = { up: false }
  const run = await launch({ answer: () => (machine.up ? up() : down()) })
  await using _ = run.setup
  await run.shows("devbox can't be reached")
  const before = run.calls.length
  machine.up = true
  run.setup.mockInput.pressEnter()
  // Well before it would try again by itself.
  await run.hides("devbox can't be reached", 2_000)
  expect(run.calls.slice(before)).toEqual(["folder"])
  expect(run.has(`⇄ ${FOLDER}`)).toBe(true)
})

test("goes on by itself when the machine comes back", async () => {
  const machine = { up: false }
  const run = await launch({ answer: () => (machine.up ? up() : down()) })
  await using _ = run.setup
  await run.shows("devbox can't be reached")
  machine.up = true
  await run.hides("devbox can't be reached", 8_000)
})

test("a machine that takes long is said to be connecting, and the message waits for it", async () => {
  const answered = Promise.withResolvers<Response>()
  const run = await launch({ answer: async () => (await answered.promise).clone() })
  await using _ = run.setup
  await run.shows("Demo Model")
  await run.shows("Connecting to devbox… 1 s")
  await run.setup.mockInput.typeText("hello")
  run.setup.mockInput.pressEnter()
  await until(() => run.calls.includes("create"))
  await run.shows("No answer yet: slow, or down. Still trying", 8_000)
  expect(run.has("can't be reached")).toBe(false)
  expect(run.calls).not.toContain("enter")
  answered.resolve(up())
  await until(() => run.calls.includes("prompt"))
  expect(run.calls.filter((call) => call !== "folder")).toEqual(["create", "enter", "prompt"])
})
