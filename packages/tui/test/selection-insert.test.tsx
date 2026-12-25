import { expect, test } from "bun:test"
import { MouseButton, TextareaRenderable, type ClipboardService as CoreClipboardService } from "@opentui/core"
import type { SessionMessageInfo } from "@opencode/client"
import { createClipboardAdapter } from "../src/clipboard"
import { createAppFixture } from "./fixture/app"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"

// Each chat its own session, also across reruns: a composer's text outlives its app as the session's draft.
const model = { providerID: "demo", id: "model" }
const messages: SessionMessageInfo[] = [
  { id: "msg_1", type: "user", text: "Please explain the plan", time: { created: 1 } } as SessionMessageInfo,
  {
    id: "msg_2",
    type: "assistant",
    agent: "build",
    model,
    finish: "stop",
    time: { created: 2, completed: 3 },
    content: [{ type: "text", text: "alpha beta gamma delta" }],
  } as SessionMessageInfo,
]

/** The clipboard the app is given: `desktop` is what the local desktop's clipboard holds, unreadable when undefined. */
function clipboard(input: { remote: boolean; desktop?: string }) {
  const events: string[] = []
  const core: CoreClipboardService = {
    async read() {
      if (input.desktop === undefined) return { status: "unsupported" }
      return {
        status: "read",
        representation: { mimeType: "text/plain", bytes: new TextEncoder().encode(input.desktop) },
      }
    },
    async writeText(text) {
      events.push(`write ${text}`)
      return { host: { status: "written" }, terminal: { status: "attempted", capability: "supported" } }
    },
    async clear() {
      events.push("clear")
      return { host: { status: "cleared" }, terminal: { status: "attempted", capability: "supported" } }
    },
    async dispose() {},
  }
  return { events, service: createClipboardAdapter(core, { remote: input.remote }) }
}

async function chat(input: { remote: boolean; desktop?: string }) {
  const sessionID = `ses_selection_insert_${Bun.randomUUIDv7().replaceAll("-", "")}`
  const clip = clipboard(input)
  const app = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID },
    clipboard: clip.service,
    // Only the clipboard: Linux copies into the primary selection as well by default (highlight-set.test.tsx has that).
    config: { animations: false, tabs: { mode: "off" }, terminal: { copy: "select" } },
    fetch: async (url) => {
      const location = { directory }
      if (url.pathname === `/api/session/${sessionID}`)
        return json({
          data: {
            id: sessionID,
            projectID: "project",
            title: "Selection fixture",
            agent: "build",
            model,
            location,
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 0, updated: 0 },
          },
        })
      if (url.pathname === `/api/session/${sessionID}/message`) return json({ data: messages.toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${sessionID}/inbox`) return json({ data: [] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({ location, data: [{ id: "model", providerID: "demo", name: "Demo Model", variants: [] }] })
      return undefined
    },
  })
  await app.ready
  await waitForHighlightedFrame(
    app,
    (frame) => frame.includes("alpha beta gamma delta") && frame.includes("Demo Model"),
  )
  const composer = () => {
    const editor = app.renderer.currentFocusedEditor
    return editor instanceof TextareaRenderable ? editor : undefined
  }
  // The composer holds "[]" with its cursor between the brackets: the line you were on.
  await app.mockInput.typeText("[]")
  app.mockInput.pressArrow("left")
  await app.waitFor(() => composer()?.plainText === "[]" && composer()?.cursorOffset === 1)
  const editor = composer()
  if (!editor) throw new Error("The composer is not focused")
  return {
    app,
    clip,
    input: editor,
    /** The cell where `text` starts on screen. */
    at(text: string) {
      const lines = app.captureCharFrame().split("\n")
      const y = lines.findIndex((line) => line.includes(text))
      if (y === -1) throw new Error(`"${text}" is not on screen`)
      return { x: lines[y]!.indexOf(text), y }
    },
    selected: () => app.renderer.getSelection()?.getSelectedText() ?? "",
    async [Symbol.asyncDispose]() {
      await app[Symbol.asyncDispose]()
    },
  }
}

// A click within half a second and a cell of the last press continues it as a double click, so each click below lands
// at least two cells from the press before it.

test("a click on the highlight puts its text at the composer's cursor and gives the clipboard back the desktop's text", async () => {
  await using view = await chat({ remote: false, desktop: "from the desktop" })
  const beta = view.at("beta")
  await view.app.mockMouse.drag(beta.x, beta.y, beta.x + 9, beta.y)
  expect(view.selected()).toBe("beta gamma")
  await view.app.waitFor(() => view.clip.events.length === 1)
  // The copy itself is as before.
  expect(view.clip.events).toEqual(["write beta gamma"])
  await view.app.waitForFrame((frame) => frame.includes("Copied to clipboard"))

  view.input.blur()
  await view.app.mockMouse.click(beta.x + 6, beta.y)
  await view.app.waitFor(() => view.input.plainText === "[beta gamma]")
  expect(view.input.focused).toBeTrue()
  expect(view.input.cursorOffset).toBe(11)
  expect(view.selected()).toBe("")
  await view.app.waitFor(() => view.clip.events.length === 2)
  expect(view.clip.events).toEqual(["write beta gamma", "write from the desktop"])
  await view.app.waitForFrame((frame) => frame.includes("Clipboard restored"))
})

test("over SSH the clipboard gets openforge's own earlier copy back, and is cleared when there is none", async () => {
  await using view = await chat({ remote: true })
  const alpha = view.at("alpha")
  await view.app.mockMouse.drag(alpha.x, alpha.y, alpha.x + 4, alpha.y)
  await view.app.waitFor(() => view.clip.events.length === 1)
  // A click on the highlight: nothing was known before this first copy.
  await view.app.mockMouse.click(alpha.x + 2, alpha.y)
  await view.app.waitFor(() => view.input.plainText === "[alpha]")
  await view.app.waitFor(() => view.clip.events.length === 2)
  expect(view.clip.events).toEqual(["write alpha", "clear"])
  await view.app.waitForFrame((frame) => frame.includes("Clipboard cleared"))

  // openforge copies "delta", then "gamma": a click on "gamma" puts "delta" back.
  const gamma = view.at("gamma")
  const delta = view.at("delta")
  await view.app.mockMouse.drag(delta.x, delta.y, delta.x + 4, delta.y)
  view.app.renderer.clearSelection()
  await view.app.mockMouse.drag(gamma.x, gamma.y, gamma.x + 4, gamma.y)
  await view.app.waitFor(() => view.clip.events.length === 4)
  await view.app.mockMouse.click(gamma.x + 3, gamma.y)
  await view.app.waitFor(() => view.input.plainText === "[alphagamma]")
  await view.app.waitFor(() => view.clip.events.length === 5)
  expect(view.clip.events).toEqual(["write alpha", "clear", "write delta", "write gamma", "write delta"])
})

test("a click outside the highlight, a drag from inside it and a triple click behave as today", async () => {
  await using view = await chat({ remote: false, desktop: "from the desktop" })
  const beta = view.at("beta")
  const alpha = view.at("alpha")

  // Outside: the highlight goes, nothing is inserted, the clipboard keeps the copy.
  await view.app.mockMouse.drag(beta.x, beta.y, beta.x + 9, beta.y)
  await view.app.waitFor(() => view.clip.events.length === 1)
  await view.app.mockMouse.click(alpha.x, alpha.y)
  expect(view.selected()).toBe("")
  await view.app.renderOnce()

  // A drag that starts on the highlight selects anew from there.
  await view.app.mockMouse.drag(beta.x, beta.y, beta.x + 9, beta.y)
  await view.app.waitFor(() => view.clip.events.length === 2)
  await view.app.mockMouse.drag(beta.x + 5, beta.y, beta.x + 15, beta.y)
  expect(view.selected()).toBe("gamma delta")
  await view.app.waitFor(() => view.clip.events.length === 3)

  // A double click selects a word; a third click on it, in time, selects the line.
  view.app.renderer.clearSelection()
  await view.app.mockMouse.click(beta.x + 1, beta.y)
  await view.app.mockMouse.click(beta.x + 1, beta.y)
  expect(view.selected()).toBe("beta")
  await view.app.mockMouse.click(beta.x + 1, beta.y)
  expect(view.selected()).toBe("alpha beta gamma delta")
  await view.app.waitFor(() => view.clip.events.length === 5)

  await view.app.renderOnce()
  expect(view.input.plainText).toBe("[]")
  expect(view.clip.events).toEqual([
    "write beta gamma",
    "write beta gamma",
    "write gamma delta",
    "write beta",
    "write alpha beta gamma delta",
  ])
})

test("a click on a highlight in a message puts the text in and opens no menu", async () => {
  await using view = await chat({ remote: false, desktop: "from the desktop" })
  const plan = view.at("explain the plan")
  await view.app.mockMouse.drag(plan.x, plan.y, plan.x + 15, plan.y)
  expect(view.selected()).toBe("explain the plan")
  await view.app.waitFor(() => view.clip.events.length === 1)
  await view.app.mockMouse.click(plan.x + 8, plan.y)
  await view.app.waitFor(() => view.input.plainText === "[explain the plan]")
  await view.app.renderOnce()
  expect(view.app.captureCharFrame()).not.toContain("Message Actions")
})

test("Ctrl+click and Alt+drag gather words from the transcript, and a click on one puts them all in", async () => {
  await using view = await chat({ remote: false, desktop: "from the desktop" })
  const alpha = view.at("alpha beta")
  const plan = view.at("explain the plan")
  const ctrl = { modifiers: { ctrl: true } }
  // alpha 0-4, beta 6-9, gamma 11-15, delta 17-21; "explain" is a word of the chat's own message.
  await view.app.mockMouse.click(alpha.x + 1, alpha.y, MouseButton.LEFT, ctrl)
  await view.app.waitFor(() => view.clip.events.length === 1)
  await view.app.mockMouse.click(alpha.x + 19, alpha.y, MouseButton.LEFT, ctrl)
  await view.app.waitFor(() => view.clip.events.length === 2)
  await view.app.mockMouse.click(plan.x + 3, plan.y, MouseButton.LEFT, ctrl)
  await view.app.waitFor(() => view.clip.events.length === 3)
  await view.app.mockMouse.drag(alpha.x + 11, alpha.y, alpha.x + 15, alpha.y, MouseButton.LEFT, {
    modifiers: { alt: true },
  })
  await view.app.waitFor(() => view.clip.events.length === 4)
  expect(view.clip.events).toEqual([
    "write alpha ",
    "write alpha delta",
    "write explain alpha delta",
    "write explain alpha gamma delta",
  ])
  await view.app.renderOnce()
  expect(view.app.captureCharFrame()).not.toContain("Message Actions")

  await view.app.mockMouse.click(alpha.x + 13, alpha.y)
  await view.app.waitFor(() => view.input.plainText === "[explain alpha gamma delta]")
  expect(view.input.focused).toBeTrue()
  await view.app.waitFor(() => view.clip.events.length === 5)
  expect(view.clip.events.at(-1)).toBe("write from the desktop")
})
