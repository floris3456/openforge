import { expect, spyOn, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { ScrollBoxRenderable } from "@opentui/core"
import type { SessionMessageInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"
import { within } from "./fixture/wait"

// Chats a window keeps while it shows another hold only their newest messages (workspace task bx2fvk0j577b). What the
// person sees on going back must not show it.

test("scrolling up inside a long turn shows its older steps, though no prompt is among them", async () => {
  await using app = await window({ chats: { ses_a: 90 }, tabs: ["ses_a"] })
  await app.shows("ses_a note 89")
  await app.pageUp("ses_a", 12)
  expect(app.notes()[0]!.index).toBeLessThan(65)
})

test("a tab left at its end is there again after its chat went on unseen, and its older messages load", async () => {
  await using app = await window({ chats: { ses_a: 60, ses_b: 30 }, tabs: ["ses_a", "ses_b"] })
  await app.shows("ses_a note 59")
  app.press("n")
  await app.shows("ses_b note 29")
  await app.arrive("ses_a", 450)
  // The kept chat was cut back: the window asked for the newest messages alone.
  await within(
    () => app.reads("ses_a").some((read) => read.includes("limit=200") && !read.includes("cursor")),
    5_000,
    () => `never trimmed: ${app.reads("ses_a").join(" ")}`,
  )
  app.press("p")
  await app.shows("ses_a note 509")
  expect(app.setup.captureCharFrame()).not.toContain("Jump to latest")

  app.setup.mockInput.pressKey("HOME")
  await app.shows("ses_a note 0 ")
})

test("a tab left scrolled up is at its place again after its chat went on unseen", async () => {
  await using app = await window({ chats: { ses_a: 60, ses_b: 30 }, tabs: ["ses_a", "ses_b"] })
  await app.shows("ses_a note 59")
  await app.pageUp("ses_a", 3)
  const place = app.notes()
  app.press("n")
  await app.shows("ses_b note 29")
  await app.arrive("ses_a", 450)
  await Bun.sleep(200)
  // Nothing was cut from it: its place lies further up than the newest messages.
  expect(app.reads("ses_a").filter((read) => read.includes("limit=200"))).toEqual([])
  app.press("p")
  await app.at(place)
  // Older messages are still above it, down to the first.
  await app.pageUp("ses_a", 1)
  expect(app.notes()[0]!.index).toBeLessThan(place[0]!.index)
})

test("an answer and a command under way when a kept chat is cut back are there whole on going back", async () => {
  await using app = await window({ chats: { ses_a: 60, ses_b: 30 }, tabs: ["ses_a", "ses_b"] })
  await app.shows("ses_a note 59")
  app.press("n")
  await app.shows("ses_b note 29")
  const cuts = () => app.reads("ses_a").filter((read) => read.includes("limit=200") && !read.includes("cursor")).length
  // The window holds the newest 20 of the 60; the step under way is the one that takes it past 400.
  await app.arrive("ses_a", 380)
  expect(cuts()).toBe(0)
  const under = app.begin("ses_a")
  under.send("session.text.started", { ordinal: 0 })
  under.send("session.text.delta", { ordinal: 0, delta: "first half" })
  under.send("session.tool.input.started", { id: "call_1", name: "shell" })
  under.send("session.tool.called", { id: "call_1", input: { command: "sleep 987" }, executed: false })
  await within(
    () => cuts() > 0,
    5_000,
    () => `never trimmed: ${app.reads("ses_a").join(" ")}`,
  )
  await Bun.sleep(100)
  under.send("session.text.delta", { ordinal: 0, delta: " second half" })
  app.press("p")
  await app.shows("first half second half")
  await app.shows("sleep 987")
})

test("a chat that was let go comes back at the place it was left, though its newest page doesn't hold it", async () => {
  const helpers = ["ses_h1", "ses_h2", "ses_h3", "ses_h4", "ses_h5"]
  await using app = await window({
    chats: { ses_a: 30, ...Object.fromEntries(helpers.map((id) => [id, 300])) },
    tabs: ["ses_a"],
    parent: "ses_a",
  })
  await app.shows("ses_a note 29")
  app.setup.mockInput.pressArrow("down")
  await app.shows("Subagents")
  app.setup.mockInput.pressKey("a", { ctrl: true })
  await app.shows("Title ses_h1")
  const open = async (id: string) => {
    app.setup.mockInput.pressEnter()
    await app.shows(`${id} note`)
  }
  const back = async () => {
    app.setup.mockInput.pressBackspace()
    await app.shows("ses_a note 29")
  }
  await open("ses_h1")
  // As far as can be above the 20 messages a chat opens with.
  app.setup.mockInput.pressKey("HOME")
  await app.shows("ses_h1 note 0 ")
  await app.setup.waitForVisualIdle({ quietFrames: 5 })
  const place = app.notes()
  await back()
  for (const id of helpers.slice(1)) {
    app.setup.mockInput.pressArrow("down")
    await app.setup.renderOnce()
    await open(id)
    await back()
  }
  for (const _ of helpers.slice(1)) {
    app.setup.mockInput.pressArrow("up")
    await app.setup.renderOnce()
  }
  using mounted = spyOn(ScrollBoxRenderable.prototype, "add")
  await open("ses_h1")
  await app.at(place)
  // The end it opens at and the rows around the place, never all between them: on a long chat that froze the window.
  expect(mounted.mock.calls.length).toBeLessThan(250)
})

type Note = { index: number; y: number }

async function window(input: { chats: Record<string, number>; tabs: string[]; parent?: string }) {
  const root = await tmpdir()
  const store = path.join(root.path, "test", "tui")
  await mkdir(store, { recursive: true })
  await Bun.write(
    path.join(store, "tabs.json"),
    JSON.stringify({ global: { tabs: input.tabs.map((sessionID) => ({ sessionID })), unread: {} }, cwd: {} }),
  )
  const ids = Object.keys(input.chats)
  const sessions = ids.map((id, index) => ({
    id,
    ...(input.parent && id !== input.parent ? { parentID: input.parent } : {}),
    title: `Title ${id}`,
    agent: "build",
    projectID: "proj_test",
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: ids.length - index, updated: ids.length - index },
  }))
  const history = new Map(
    ids.map((id) => [id, Array.from({ length: input.chats[id]! }, (_, index) => note(id, index))]),
  )
  const reads: { id: string; search: string }[] = []
  const setup = await createAppFixture({
    width: 100,
    height: 30,
    state: root.path,
    args: { sessionID: input.tabs[0] },
    config: {
      animations: false,
      tabs: { mode: "on", scope: "global" },
      keybinds: {
        "session.page.up": "ctrl+shift+k",
        "session.tab.next": "ctrl+shift+n",
        "session.tab.previous": "ctrl+shift+p",
      },
    },
    fetch: (url) => {
      if (url.pathname === "/api/session") {
        const parent = url.searchParams.get("parentID")
        return json({ data: parent ? sessions.filter((one) => one.parentID === parent) : sessions, cursor: {} })
      }
      const match = url.pathname.match(/^\/api\/session\/(\w+)(\/\w+)?$/)
      const session = sessions.find((one) => one.id === match?.[1])
      if (!session) return
      if (!match![2]) return json({ data: session })
      if (match![2] !== "/message") return json({ data: [] })
      reads.push({ id: session.id, search: url.search })
      // The server's pages: newest first, each with a cursor to the messages before it.
      const all = history.get(session.id)!
      const end = Number(url.searchParams.get("cursor") ?? all.length)
      const start = Math.max(0, end - Number(url.searchParams.get("limit") ?? 20))
      return json({ data: all.slice(start, end).toReversed(), cursor: start > 0 ? { next: String(start) } : {} })
    },
  })
  await setup.ready
  const notes = (): Note[] =>
    setup
      .captureCharFrame()
      .split("\n")
      .flatMap((line, y) => {
        const match = line.match(/ses_\w+ note (\d+) /)
        return match ? [{ index: Number(match[1]), y }] : []
      })
  const frame = () => setup.captureCharFrame()
  let seq = 0
  const send = (sessionID: string, assistantMessageID: string, created: number, type: string, data: object) =>
    setup.events.emit({
      id: `evt_${++seq}`,
      created,
      type,
      // A delta is not kept by the service, so it has no place among the chat's events.
      ...(type.endsWith(".delta") ? {} : { durable: { aggregateID: sessionID, seq, version: 1 } }),
      data: { sessionID, assistantMessageID, ...data },
      location: { directory },
    } as never)
  // One step of a chat at work, as the service streams it.
  const step = (id: string, messageID: string, answer: string, created: number) => {
    const model = { providerID: "fixture", id: "fixture" }
    send(id, messageID, created, "session.step.started", { agent: "build", model, started: created })
    send(id, messageID, created, "session.text.started", { ordinal: 0 })
    send(id, messageID, created, "session.text.ended", { ordinal: 0, text: answer })
    send(id, messageID, created, "session.step.ended", {
      finish: "stop",
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    })
  }
  return {
    setup,
    notes,
    shows: (text: string) =>
      within(
        () => frame().includes(text),
        10_000,
        () => `no "${text}":\n${frame()}`,
      ),
    /** The notes on the screen are those of `place`, on the same rows, and stay there. */
    async at(place: Note[]) {
      const same = () => JSON.stringify(notes()) === JSON.stringify(place)
      await within(same, 10_000, () => `not at ${JSON.stringify(place)}:\n${frame()}`)
      await setup.waitForVisualIdle({ quietFrames: 5 })
      expect(notes()).toEqual(place)
    },
    press: (name: string) => setup.mockInput.pressKey(name, { ctrl: true, shift: true }),
    async pageUp(id: string, pages: number) {
      for (let page = 0; page < pages; page++) {
        const before = JSON.stringify(notes())
        setup.mockInput.pressKey("k", { ctrl: true, shift: true })
        await within(
          () => JSON.stringify(notes()) !== before && notes().length > 0,
          10_000,
          () => `${id} didn't move:\n${frame()}`,
        )
        await setup.waitForVisualIdle({ quietFrames: 3 })
      }
    },
    reads: (id: string) => reads.filter((read) => read.id === id).map((read) => read.search),
    /** A step that starts and doesn't end. */
    begin(id: string) {
      const all = history.get(id)!
      const index = all.length
      const messageID = `msg_${id}_${String(index).padStart(5, "0")}`
      all.push({ ...note(id, index), id: messageID, finish: undefined, content: [], time: { created: index } } as never)
      send(id, messageID, index, "session.step.started", {
        agent: "build",
        model: { providerID: "fixture", id: "fixture" },
        started: index,
      })
      return { send: (type: string, data: object) => send(id, messageID, index, type, data) }
    },
    async arrive(id: string, count: number) {
      const all = history.get(id)!
      for (let added = 0; added < count; added++) {
        const index = all.length
        all.push(note(id, index))
        step(id, all.at(-1)!.id, text(id, index), index)
        if (added % 50 === 49) await Bun.sleep(20)
      }
    },
    async [Symbol.asyncDispose]() {
      await setup[Symbol.asyncDispose]()
      await root[Symbol.asyncDispose]()
    },
  }
}

const text = (id: string, index: number) => `${id} note ${index} `

function note(id: string, index: number): SessionMessageInfo {
  return {
    type: "assistant",
    id: `msg_${id}_${String(index).padStart(5, "0")}`,
    agent: "build",
    model: { providerID: "fixture", id: "fixture" },
    finish: "stop",
    time: { created: index, completed: index },
    content: [{ type: "text", text: text(id, index) }],
  }
}
