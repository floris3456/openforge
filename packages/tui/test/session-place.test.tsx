import { describe, expect, test } from "bun:test"
import type { OpenCodeEvent, SessionInfo } from "@opencode/client"
import { SESSION_SIDEBAR_WIDTH } from "../src/ui/layout"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"
import { within, words } from "./fixture/wait"

// Workspace spec `docs/specs/enter-remote-folder.md`, section 8: while a chat is inside a folder on a machine, the
// prompt bar names the folder and the sidebar adds two lines (the machine with the folder's project, and the folder),
// red with the time the machine went while it is down; at home neither shows anything of it. Tool calls made inside
// carry the machine's tag, and the person's /enter and /leave replace /cd.

const INSIDE = { machine: "devbox", folder: "/root/projects/app", project: { id: "prj_app", name: "App" } }

const chat = (inside?: typeof INSIDE): SessionInfo => ({
  id: "ses_place",
  title: "Fix the counter",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
  ...(inside ? { inside } : {}),
})

const tool = (id: string, command: string, place?: string) => ({
  type: "tool",
  id,
  name: "lookup",
  time: { created: 1, completed: 2 },
  state: {
    status: "completed",
    input: { pattern: command },
    metadata: { count: 1, ...(place ? { place } : {}) },
    content: [{ type: "text", text: `${place ? `[${place}]\n` : ""}src/${id}.ts` }],
  },
})

const messages = [
  {
    id: "msg_place",
    type: "assistant",
    agent: "build",
    model: { providerID: "fixture", id: "fixture" },
    time: { created: 1, completed: 2 },
    content: [tool("home_call", "home-pattern"), tool("inside_call", "inside-pattern", "devbox")],
  },
  {
    id: "msg_place_more",
    type: "assistant",
    agent: "build",
    model: { providerID: "fixture", id: "fixture" },
    time: { created: 3, completed: 4 },
    content: [
      {
        type: "tool",
        id: "agent_enter",
        name: "enter",
        time: { created: 3, completed: 3 },
        state: {
          status: "completed",
          input: { folder: "devbox:/root/projects/app" },
          metadata: {},
          content: [{ type: "text", text: "Entered devbox:/root/projects/app (Linux x86_64, bash)." }],
        },
      },
      {
        type: "tool",
        id: "inside_shell",
        name: "shell",
        time: { created: 3, completed: 4 },
        state: {
          status: "completed",
          input: { command: "echo shell-inside" },
          metadata: { output: "shell-inside\n", exit: 0, place: "devbox" },
          content: [{ type: "text", text: "[devbox]\nshell-inside" }],
        },
      },
      {
        type: "tool",
        id: "inside_read",
        name: "read",
        time: { created: 3, completed: 4 },
        state: {
          status: "completed",
          input: { path: "src/counter.ts" },
          metadata: { place: "devbox" },
          content: [{ type: "text", text: "[devbox]\nexport const size = 48" }],
        },
      },
    ],
  },
]

async function window(input: {
  width: number
  height: number
  inside?: typeof INSIDE
  down?: number
  posted?: { path: string; body: string }[]
}) {
  const setup = await createAppFixture({
    width: input.width,
    height: input.height,
    config: { animations: false, tabs: { mode: "off" }, session: { sidebar: "auto" } },
    args: { sessionID: "ses_place" },
    fetch: async (url, request) => {
      if (url.pathname === "/api/session/ses_place") return json({ data: chat(input.inside) })
      if (url.pathname === "/api/session/ses_place/message") return json({ data: messages, cursor: {} })
      if (/^\/api\/session\/ses_place\/(inbox|permission|form)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      // The commands of the folder the chat is inside, read from its Location on the machine, and the home's.
      const at = url.searchParams.get("location[directory]") ?? directory
      const location = { directory: at, project: { id: "proj_test", directory: at, canonical: at } }
      if (url.pathname === "/api/fs/list" && at !== directory && input.down !== undefined)
        return json(
          {
            _tag: "LocationUnavailableError",
            location: { directory: at },
            message: "devbox can't be reached (ssh: connection refused).",
            reason: "ssh: connection refused",
            machine: "devbox",
          },
          { status: 503 },
        )
      if (url.pathname === "/api/command")
        return json({
          location,
          data:
            at === "devbox:/root/projects/app"
              ? [{ name: "ship", description: "Ships it from the folder" }]
              : [{ name: "homecmd", description: "Runs at home" }],
        })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      if (request.method === "POST" && /^\/api\/session\/ses_place\/(agent|model)$/.test(url.pathname))
        return new Response(null, { status: 204 })
      if (request.method === "POST" && url.pathname === "/api/session/ses_place/command") {
        input.posted?.push({ path: url.pathname, body: await request.text() })
        return new Response(null, { status: 204 })
      }
      if (url.pathname === "/api/experimental/machine")
        return json({
          data: [
            {
              id: "devbox",
              status:
                input.down === undefined
                  ? { type: "online", os: "linux", arch: "x64" }
                  : { type: "reconnecting", since: input.down, reason: "ssh: connection refused" },
            },
          ],
        })
      if (/^\/api\/experimental\/session\/ses_place\/(enter|leave)$/.test(url.pathname)) {
        input.posted?.push({ path: url.pathname + url.search, body: await request.text() })
        return url.pathname.endsWith("/leave")
          ? new Response(null, { status: 204 })
          : json({ data: { inside: INSIDE, place: "devbox:/root/projects/app", content: "Entered" } })
      }
      return undefined
    },
  })
  await setup.ready
  return setup
}

type Window = Awaited<ReturnType<typeof window>>

const sidebar = (setup: Window, width: number) =>
  setup
    .captureCharFrame()
    .split("\n")
    .map((line) => line.slice(width - SESSION_SIDEBAR_WIDTH))
    .join("\n")

async function shows(setup: Window, match: (frame: string) => boolean) {
  await within(
    () => match(setup.captureCharFrame()),
    10_000,
    () => `the frame did not match within 10 s:\n${setup.captureCharFrame()}`,
  )
}

const clock = (at: number) =>
  `${String(new Date(at).getHours()).padStart(2, "0")}:${String(new Date(at).getMinutes()).padStart(2, "0")}`

describe("a chat inside a folder on a machine", () => {
  test("names the folder in the prompt bar and adds the sidebar's two lines, at 127 × 48", async () => {
    await using setup = await window({ width: 127, height: 48, inside: INSIDE })
    await shows(setup, (frame) => frame.includes("⇄ devbox:/root/projects/app") && frame.includes("inside-pattern"))
    const side = sidebar(setup, 127)
    expect(side).toContain("⇄ devbox · App")
    expect(side).toContain("/root/projects/app")
  })

  test("cuts the folder in the prompt bar to fit at 80 × 24", async () => {
    await using setup = await window({ width: 80, height: 24, inside: INSIDE })
    await shows(setup, (frame) => frame.includes("⇄ devbox:") && frame.includes("app"))
  })

  test("tags a call made inside with its machine and hides the mark the model reads", async () => {
    await using setup = await window({ width: 127, height: 48, inside: INSIDE })
    await shows(setup, (frame) => frame.includes("inside-pattern"))
    const lines = setup.captureCharFrame().split("\n")
    const inside = lines.find((line) => line.includes("inside-pattern"))!
    const home = lines.find((line) => line.includes("home-pattern"))!
    expect(inside).toMatch(/ devbox .*inside-pattern/)
    expect(home).not.toContain("devbox")
    expect(setup.captureCharFrame()).not.toContain("[devbox]")
    // The agent's enter is one line; a shell block carries the tag beside its command, a run of reads on its summary.
    expect(lines.find((line) => line.includes("Enter devbox:/root/projects/app"))).toMatch(
      /^\s*⇥ Enter devbox:\/root\/projects\/app\s{2,}/,
    )
    expect(lines.find((line) => line.includes("$ echo shell-inside"))).toMatch(/ devbox .*\$ echo shell-inside/)
    expect(lines.find((line) => line.includes("Explored"))).toMatch(/ devbox .*Explored/)
  })

  test("turns red with the time the machine went while it is down", async () => {
    const since = new Date(2026, 11, 20, 17, 40).getTime()
    await using setup = await window({ width: 127, height: 48, inside: INSIDE, down: since })
    await shows(setup, (frame) => frame.includes(`unreachable since ${clock(since)}`))
    expect(sidebar(setup, 127)).toContain(`⇄ devbox · App · down since ${clock(since)}`)
    // Over the prompt: why, and what he can do.
    expect(words(setup)).toContain("devbox can't be reached: ssh: connection refused")
    expect(words(setup)).toContain("Trying again by itself · enter tries now")
  })

  test("at home shows nothing of it, and shows it once the chat enters", async () => {
    await using setup = await window({ width: 127, height: 48 })
    await shows(setup, (frame) => frame.includes("home-pattern"))
    expect(setup.captureCharFrame()).not.toContain("⇄")
    const event: OpenCodeEvent = {
      id: "evt_place_1",
      created: 3,
      type: "session.place.updated",
      durable: { aggregateID: "ses_place", seq: 1, version: 1 },
      data: { sessionID: "ses_place", inside: INSIDE },
    }
    setup.events.emit(event)
    await shows(setup, (frame) => frame.includes("⇄ devbox:/root/projects/app"))
    expect(sidebar(setup, 127)).toContain("⇄ devbox · App")
  })
})

describe("the person's /enter and /leave", () => {
  test("/enter takes the chat into the folder typed, /leave takes it home", async () => {
    const posted: { path: string; body: string }[] = []
    await using setup = await window({ width: 127, height: 48, inside: INSIDE, posted })
    await shows(setup, (frame) => frame.includes("inside-pattern"))
    // One Enter runs it, with the folder picker open on a folder it doesn't offer.
    setup.mockInput.typeText("/enter devbox:/root/other")
    await shows(setup, (frame) => frame.includes("No matching directories"))
    setup.mockInput.pressEnter()
    await within(
      () => posted.length === 1,
      10_000,
      () => `no enter was sent:\n${setup.captureCharFrame()}`,
    )
    expect(posted[0]).toEqual({
      path: "/api/experimental/session/ses_place/enter",
      body: JSON.stringify({ folder: "devbox:/root/other", sender: "person" }),
    })
    setup.mockInput.typeText("/leave")
    await setup.waitForVisualIdle({ quietFrames: 2 })
    setup.mockInput.pressEnter()
    await within(
      () => posted.length === 2,
      10_000,
      () => `no leave was sent:\n${setup.captureCharFrame()}`,
    )
    expect(posted[1]!.path).toBe("/api/experimental/session/ses_place/leave?sender=person")
  })

  test("inside, the slash list offers the folder's commands and runs them; at home the home's", async () => {
    const posted: { path: string; body: string }[] = []
    await using setup = await window({ width: 127, height: 48, inside: INSIDE, posted })
    await shows(setup, (frame) => frame.includes("Demo Model"))
    setup.mockInput.typeText("/homecm")
    await setup.waitForVisualIdle({ quietFrames: 3 })
    expect(setup.captureCharFrame()).not.toContain("Runs at home")
    for (const _ of "/homecm") setup.mockInput.pressBackspace()
    setup.mockInput.typeText("/shi")
    await shows(setup, (frame) => frame.includes("Ships it from the folder"))
    setup.mockInput.pressEnter()
    await setup.waitForVisualIdle({ quietFrames: 2 })
    setup.mockInput.pressEnter()
    await within(
      () => posted.some((item) => item.path.endsWith("/command")),
      10_000,
      () => `the folder's command was not run:\n${setup.captureCharFrame()}`,
    )
    expect(JSON.parse(posted.find((item) => item.path.endsWith("/command"))!.body)).toMatchObject({ name: "ship" })
  })

  test("at home, the slash list offers the home's commands only", async () => {
    await using setup = await window({ width: 127, height: 48 })
    await shows(setup, (frame) => frame.includes("Demo Model"))
    setup.mockInput.typeText("/shi")
    await setup.waitForVisualIdle({ quietFrames: 3 })
    expect(setup.captureCharFrame()).not.toContain("Ships it from the folder")
    for (const _ of "/shi") setup.mockInput.pressBackspace()
    setup.mockInput.typeText("/homecm")
    await shows(setup, (frame) => frame.includes("Runs at home"))
    // A draft left in the composer is kept for the chat across windows; leave none for the next test.
    for (const _ of "/homecm") setup.mockInput.pressBackspace()
    await setup.waitForVisualIdle({ quietFrames: 2 })
  })

  test("/cd is gone", async () => {
    await using setup = await window({ width: 127, height: 48 })
    await shows(setup, (frame) => frame.includes("home-pattern"))
    setup.mockInput.typeText("/en")
    await shows(setup, (frame) => frame.includes("/enter"))
    for (const _ of "/en") setup.mockInput.pressBackspace()
    setup.mockInput.typeText("/cd")
    await shows(setup, (frame) => /┃ \/\w+ {2,}\S/.test(frame))
    await setup.waitForVisualIdle({ quietFrames: 2 })
    expect(setup.captureCharFrame()).not.toContain("Change working directory")
  })
})
