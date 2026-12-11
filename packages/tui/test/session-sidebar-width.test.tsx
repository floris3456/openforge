import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { EmbeddedTerminalRenderable, TextareaRenderable } from "@opentui/core"
import type { SessionInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { tmpdir } from "./fixture/fixture"
import { directory, json } from "./fixture/tui-client"
import { until, within } from "./fixture/wait"

// Workspace spec sidebar-width, approved by the owner on 2026-12-11: the sidebar's left edge is dragged to resize it,
// a double click puts the default back; Ctrl+X Shift+B starts resizing from the keyboard, ← widens and → narrows by 2
// columns a press, each press kept at once, and Enter and Esc both end it. The width is kept per chat on each client, a
// chat without its own taking its root chat's, then the width last set on this client; 30 to 72 columns, and the
// session keeps at least its 44.

const location = { directory, project: { id: "proj_test", directory, canonical: directory } }
const session = (id: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
  id,
  projectID: "proj_test",
  location: { directory },
  agent: "build",
  model: { providerID: "fixture", id: "model" },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
  ...extra,
})

const PARENT = session("ses_width_parent", { title: "Parent chat" })
const CHILD = session("ses_width_child", { title: "Subagent chat", parentID: PARENT.id, agent: "general" })
const OTHER = session("ses_width_other", { title: "Other chat" })
const FRESH = session("ses_width_fresh", { title: "Fresh chat" })
const CHATS = [PARENT, CHILD, OTHER, FRESH]
const title = (sessionID: string) => CHATS.find((item) => item.id === sessionID)!.title!
const WIDE = 170

/** A persistent terminal of PARENT's, as the server's terminal routes and its WebSocket give it. */
const PTY = {
  id: "pty_fixture",
  sessionID: PARENT.id,
  title: "Terminal",
  command: "/bin/sh",
  args: [],
  cwd: directory,
  status: "running",
  pid: 1,
  foregroundProcess: null,
  size: { cols: 60, rows: 28 },
  output: { head: 0, tail: 0 },
}
const PTY_TEXT = "Terminal ready"

/** A TUI window on `sessionID`, its client-local storage in `state` (shared by every window and restart of a test). */
async function window(input: { state: string; sessionID: string; width?: number; terminal?: boolean }) {
  const width = input.width ?? WIDE
  // What the prompt sent: a resize's Enter must send nothing.
  const sent: string[] = []
  const setup = await createAppFixture({
    width,
    height: 30,
    state: input.state,
    config: { animations: false, tabs: { mode: "off" } },
    args: { sessionID: input.sessionID },
    fetch: (url, request) => {
      if (url.pathname.endsWith("/prompt")) {
        sent.push(url.pathname)
        return json({ data: {} })
      }
      // A model the prompt can send with, so an Enter that reached it would send.
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "fixture", name: "Model", variants: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "fixture", name: "Fixture" }] })
      const known = CHATS.find((item) => url.pathname === `/api/session/${item.id}`)
      if (known) return json({ data: known })
      if (/^\/api\/session\/ses_\w+\/(message|inbox|permission|form)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (url.pathname === "/api/session" && url.searchParams.get("parentID") === PARENT.id)
        return json({ data: [CHILD], cursor: {} })
      if (!input.terminal) return undefined
      if (url.pathname === `/api/experimental/session/${PARENT.id}/terminal`)
        return json({ data: request.method === "POST" ? PTY : [PTY] })
      if (url.pathname === `/api/experimental/persistent-pty/${PTY.id}/snapshot`)
        return json({
          data: {
            info: PTY,
            text: PTY_TEXT,
            checkpoint: Buffer.from(PTY_TEXT).toString("base64"),
            cursor: { x: 14, y: 0 },
          },
        })
      if (url.pathname === `/api/experimental/persistent-pty/${PTY.id}/connect-token`)
        return json({ data: { ticket: "fixture" } })
      return undefined
    },
    websocket: input.terminal
      ? {
          open(socket) {
            socket.send(JSON.stringify({ type: "attached", inputProtocol: 1, role: "controller", info: PTY }))
            socket.send(JSON.stringify({ type: "replay_complete" }))
          },
          message() {},
        }
      : undefined,
  })
  await setup.ready
  // The chat's screen is up once its prompt has the focus, a subagent's once its Subagents tab shows: keys pressed
  // before go nowhere.
  await within(
    () =>
      input.sessionID === CHILD.id
        ? setup.captureCharFrame().includes("No subagents")
        : setup.renderer.currentFocusedEditor instanceof TextareaRenderable,
    10_000,
    () => `the chat's screen is not up:\n${setup.captureCharFrame()}`,
  )
  return Object.assign(setup, { sessionID: input.sessionID, sent })
}

type Window = Awaited<ReturnType<typeof window>>

const columns = (setup: Window) => setup.renderer.width

/**
 * The sidebar's width as drawn: the chat's title starts 2 columns in from the sidebar's left edge, on its first row
 * (the sidebar's padding), the session's own title being further left.
 */
function drawn(setup: Window, frame = setup.captureCharFrame()) {
  const column = frame.split("\n")[1]?.lastIndexOf(title(setup.sessionID)) ?? -1
  if (column === -1) return undefined
  return columns(setup) - column + 2
}

/** Resolves once the sidebar is drawn `width` columns wide; fails with the frame after 10 s. */
async function width(setup: Window, expected: number) {
  await within(
    () => drawn(setup) === expected,
    10_000,
    () => `the sidebar was not ${expected} columns wide (${drawn(setup)}):\n${setup.captureCharFrame()}`,
  )
}

/** The column of the sidebar's edge for a sidebar `width` wide: its handle's left column, the session's last. */
const edge = (setup: Window, width: number) => columns(setup) - width - 1

/** Drags the sidebar's edge, now `from` columns from the right, to make it `to` columns wide. */
async function drag(setup: Window, from: number, to: number) {
  await setup.mockMouse.drag(edge(setup, from), 10, edge(setup, to), 10)
}

function leader(setup: Window, key: string, modifiers: { shift?: boolean } = {}) {
  setup.mockInput.pressKey("x", { ctrl: true })
  if (key === "left" || key === "right") return setup.mockInput.pressArrow(key)
  setup.mockInput.pressKey(key, modifiers)
}

const resize = (setup: Window) => leader(setup, "b", { shift: true })

const HINT = "← → width · Enter or Esc done"

/** The chats with state of their own in the storage file, and the width last set, none before its first write. */
function stored(state: string) {
  const file = path.join(state, "test", "tui", "session-sidebar.json")
  if (!existsSync(file)) return { sessions: {} as Record<string, { width?: number }>, width: undefined }
  return JSON.parse(readFileSync(file, "utf8")) as { sessions: Record<string, { width?: number }>; width?: number }
}

describe("the sidebar's edge", () => {
  test("dragged, sets the chat's width; a double click puts the default back", async () => {
    await using state = await tmpdir()
    await using setup = await window({ state: state.path, sessionID: PARENT.id })
    await width(setup, 42)
    await drag(setup, 42, 50)
    await width(setup, 50)
    await until(() => stored(state.path).sessions[PARENT.id]?.width === 50, 5_000, "the width stored")
    await drag(setup, 50, 34)
    await width(setup, 34)
    await setup.mockMouse.doubleClick(edge(setup, 34), 10)
    await width(setup, 42)
    await until(() => stored(state.path).sessions[PARENT.id]?.width === 42, 5_000, "the default stored")
  })

  test.each([
    // At 80 and 120 columns the sidebar lies over the session; at 200 beside it.
    [80, 36],
    [120, 72],
    [200, 72],
  ])("at %i columns it is 30 to %i columns wide, the session keeping its 44", async (total, widest) => {
    await using state = await tmpdir()
    await using setup = await window({ state: state.path, sessionID: PARENT.id, width: total })
    if (total <= 120) leader(setup, "b")
    const start = Math.min(42, widest)
    await width(setup, start)
    await drag(setup, start, total - 1)
    await width(setup, widest)
    await drag(setup, widest, 10)
    await width(setup, 30)
    // Its sections take the width they are given: the folder's path is shortened to fit its 26 columns, by its
    // folders, its end whole.
    await within(
      () => setup.captureCharFrame().includes("/…/open…/packages/tui:main"),
      5_000,
      () => `the sidebar's path was not shortened to fit:\n${setup.captureCharFrame()}`,
    )
  })

  test("a width larger than the window allows is shown clamped and kept as set", async () => {
    await using state = await tmpdir()
    await using setup = await window({ state: state.path, sessionID: PARENT.id, width: 200 })
    await width(setup, 42)
    await drag(setup, 42, 72)
    await width(setup, 72)
    await until(() => stored(state.path).sessions[PARENT.id]?.width === 72, 5_000, "the width stored")
    setup.resize(80, 30)
    leader(setup, "b")
    await width(setup, 36)
    await setup.waitForVisualIdle({ quietFrames: 2 })
    expect(stored(state.path).sessions[PARENT.id]?.width).toBe(72)
    setup.resize(200, 30)
    await width(setup, 72)
    // A double click in the narrow window puts the default back as set, so a wider window shows it whole.
    setup.resize(80, 30)
    await width(setup, 36)
    await setup.mockMouse.doubleClick(edge(setup, 36), 10)
    await until(() => stored(state.path).sessions[PARENT.id]?.width === 42, 5_000, "the default stored as set")
    expect(drawn(setup)).toBe(36)
    setup.resize(200, 30)
    await width(setup, 42)
  })
})

describe("Ctrl+X Shift+B", () => {
  test("then ← ← ← widens it by 6 columns, each press kept at once, and Enter ends it with the width kept", async () => {
    await using state = await tmpdir()
    await using setup = await window({ state: state.path, sessionID: OTHER.id })
    await width(setup, 42)
    await setup.mockInput.typeText("draft")
    resize(setup)
    await within(
      () => setup.captureCharFrame().includes(HINT),
      5_000,
      () => `no hint:\n${setup.captureCharFrame()}`,
    )
    setup.mockInput.pressArrow("left")
    await width(setup, 44)
    await until(() => stored(state.path).sessions[OTHER.id]?.width === 44, 5_000, "the first press stored")
    setup.mockInput.pressArrow("left")
    setup.mockInput.pressArrow("left")
    await width(setup, 48)
    setup.mockInput.pressEnter()
    await within(
      () => !setup.captureCharFrame().includes(HINT),
      5_000,
      () => `the hint stayed:\n${setup.captureCharFrame()}`,
    )
    await until(() => stored(state.path).sessions[OTHER.id]?.width === 48, 5_000, "the width kept")
    // The arrows and Enter went to the resize, not to the prompt: nothing was sent, the draft is whole, its cursor at
    // the end.
    await setup.waitForVisualIdle({ quietFrames: 2 })
    expect(setup.sent).toEqual([])
    await setup.mockInput.typeText("!")
    await within(
      () => setup.captureCharFrame().includes("draft!"),
      5_000,
      () => `the draft changed:\n${setup.captureCharFrame()}`,
    )
    // After it, ← is the prompt's again and the width stays.
    setup.mockInput.pressArrow("left")
    await setup.waitForVisualIdle({ quietFrames: 2 })
    expect(drawn(setup)).toBe(48)
  })

  test("then → narrows it, and Esc ends it with the width kept, over a narrow window's chat too", async () => {
    await using state = await tmpdir()
    await using setup = await window({ state: state.path, sessionID: PARENT.id, width: 100 })
    leader(setup, "b")
    await width(setup, 42)
    resize(setup)
    await within(
      () => setup.captureCharFrame().includes(HINT),
      5_000,
      () => `no hint:\n${setup.captureCharFrame()}`,
    )
    setup.mockInput.pressArrow("right")
    setup.mockInput.pressArrow("right")
    await width(setup, 38)
    setup.mockInput.pressEscape()
    await within(
      () => !setup.captureCharFrame().includes(HINT),
      5_000,
      () => `the hint stayed:\n${setup.captureCharFrame()}`,
    )
    // Esc ended the resize and left the sidebar open; the next Esc closes it, as before.
    expect(drawn(setup)).toBe(38)
    await until(() => stored(state.path).sessions[PARENT.id]?.width === 38, 5_000, "the width kept")
    setup.mockInput.pressEscape()
    await within(
      () => drawn(setup) === undefined,
      5_000,
      () => `the sidebar stayed open:\n${setup.captureCharFrame()}`,
    )
  })

  test("a click elsewhere ends it with the width kept", async () => {
    await using state = await tmpdir()
    await using setup = await window({ state: state.path, sessionID: FRESH.id })
    await width(setup, 42)
    resize(setup)
    setup.mockInput.pressArrow("left")
    await width(setup, 44)
    expect(setup.captureCharFrame()).toContain(HINT)
    await setup.mockMouse.click(20, 10)
    await within(
      () => !setup.captureCharFrame().includes(HINT),
      5_000,
      () => `the hint stayed:\n${setup.captureCharFrame()}`,
    )
    await until(() => stored(state.path).sessions[FRESH.id]?.width === 44, 5_000, "the width kept")
    expect(drawn(setup)).toBe(44)
  })

  test("in a subagent's chat, the composer's line of hints says it, and ← → resize instead of switching its tabs", async () => {
    await using state = await tmpdir()
    await using setup = await window({ state: state.path, sessionID: CHILD.id })
    // The composer, always open in a subagent's chat, at its Subagents tab.
    const subagents = (frame: string) => frame.includes("No subagents")
    await width(setup, 42)
    resize(setup)
    await within(
      () => setup.captureCharFrame().includes(HINT),
      5_000,
      () => `no hint:\n${setup.captureCharFrame()}`,
    )
    expect(setup.captureCharFrame()).not.toContain("tabs ←/→")
    setup.mockInput.pressArrow("left")
    await width(setup, 44)
    expect(subagents(setup.captureCharFrame())).toBe(true)
    setup.mockInput.pressEnter()
    await within(
      () => !setup.captureCharFrame().includes(HINT) && setup.captureCharFrame().includes("tabs ←/→"),
      5_000,
      () => `the hint stayed:\n${setup.captureCharFrame()}`,
    )
    // ← is the composer's again: it goes to another tab, and the width stays.
    setup.mockInput.pressArrow("left")
    await within(
      () => !subagents(setup.captureCharFrame()),
      5_000,
      () => `the composer kept its tab:\n${setup.captureCharFrame()}`,
    )
    expect(drawn(setup)).toBe(44)
  })
})

describe("the width of each chat", () => {
  test("is kept after a restart; a subagent opens at its lead's, a chat with none at the width last set", async () => {
    await using state = await tmpdir()
    {
      await using parent = await window({ state: state.path, sessionID: PARENT.id })
      await width(parent, 42)
      resize(parent)
      parent.mockInput.pressArrow("left")
      parent.mockInput.pressArrow("left")
      parent.mockInput.pressArrow("left")
      parent.mockInput.pressEnter()
      await width(parent, 48)
      await until(() => stored(state.path).sessions[PARENT.id]?.width === 48, 5_000, "the width kept")
    }
    {
      await using parent = await window({ state: state.path, sessionID: PARENT.id })
      await width(parent, 48)
    }
    {
      await using child = await window({ state: state.path, sessionID: CHILD.id })
      await width(child, 48)
    }
    {
      await using other = await window({ state: state.path, sessionID: OTHER.id })
      await width(other, 48)
      await drag(other, 48, 40)
      await width(other, 40)
      await until(() => stored(state.path).width === 40, 5_000, "the width last set")
    }
    {
      await using parent = await window({ state: state.path, sessionID: PARENT.id })
      await width(parent, 48)
    }
    {
      // Its lead's own width, not the one set last.
      await using child = await window({ state: state.path, sessionID: CHILD.id })
      await width(child, 48)
    }
    await using fresh = await window({ state: state.path, sessionID: FRESH.id })
    await width(fresh, 40)
  })

  test("two windows on one chat show it at the same width; deleting the chat forgets it", async () => {
    await using state = await tmpdir()
    await using first = await window({ state: state.path, sessionID: PARENT.id })
    await using second = await window({ state: state.path, sessionID: PARENT.id })
    await width(first, 42)
    await width(second, 42)
    await drag(first, 42, 56)
    await width(first, 56)
    await width(second, 56)
    first.events.emit({
      id: "evt_deleted",
      created: 3,
      type: "session.deleted",
      durable: { aggregateID: PARENT.id, seq: 1, version: 2 },
      data: { sessionID: PARENT.id },
    })
    await until(() => !(PARENT.id in stored(state.path).sessions), 5_000, "the deleted chat forgotten")
  })
})

describe("Ctrl+X ← and →", () => {
  test.skipIf(process.platform === "win32")(
    "still move the focus between the session and a docked terminal, which keeps its own width",
    async () => {
      await using state = await tmpdir()
      await using setup = await window({ state: state.path, sessionID: PARENT.id, terminal: true })
      await width(setup, 42)
      resize(setup)
      setup.mockInput.pressArrow("left")
      setup.mockInput.pressEnter()
      await width(setup, 44)
      await setup.mockInput.typeText("/terminal")
      await within(
        () => setup.captureCharFrame().includes("New terminal"),
        5_000,
        () => `no /terminal:\n${setup.captureCharFrame()}`,
      )
      setup.mockInput.pressEnter()
      await within(
        () => setup.captureCharFrame().includes(PTY_TEXT),
        10_000,
        () => `no terminal:\n${setup.captureCharFrame()}`,
      )
      const terminal = () => setup.renderer.currentFocusedRenderable instanceof EmbeddedTerminalRenderable
      await within(terminal, 5_000, () => "the new terminal took no focus")
      // The terminal is as wide as a docked pane is, half the window, not the sidebar's 44.
      const pane = setup.renderer.root.findDescendantById("session-pane")
      expect(columns(setup) - (pane?.width ?? 0)).toBe(WIDE / 2)
      leader(setup, "left")
      await within(
        () => !terminal(),
        5_000,
        () => "Ctrl+X ← left the focus in the terminal",
      )
      leader(setup, "right")
      await within(terminal, 5_000, () => "Ctrl+X → did not focus the terminal")
      leader(setup, "left")
      await within(
        () => !terminal(),
        5_000,
        () => "Ctrl+X ← left the focus in the terminal",
      )
    },
  )
})
