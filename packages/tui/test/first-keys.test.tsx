import { expect, test } from "bun:test"
import { InputRenderable, TextareaRenderable } from "@opentui/core"
import { createAppFixture } from "./fixture/app"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"

// A fast typist's keys reach the program in one go: the key that opens a field, and the first letters for it.

async function chat() {
  const sessionID = "ses_first_keys"
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const model = { providerID: "demo", id: "model" }
  const app = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID },
    config: { animations: false, tabs: { mode: "off" }, experimental: { "session-find": true } },
    fetch: async (url) => {
      if (url.pathname === `/api/session/${sessionID}`)
        return json({
          data: {
            id: sessionID,
            projectID: "project",
            title: "First keys",
            agent: "build",
            model,
            location: { directory },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: 0, updated: 0 },
          },
        })
      if (url.pathname === `/api/session/${sessionID}/message`)
        return json({
          data: [{ id: "message-00", type: "user", text: "Which floor?", time: { created: 1 } }],
          cursor: {},
        })
      if (url.pathname === `/api/session/${sessionID}/inbox`) return json({ data: [] })
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            { id: "model", providerID: "demo", name: "Demo Model", variants: [], cost: [], time: { released: 0 } },
          ],
        })
      return undefined
    },
  })
  await app.ready
  await waitForHighlightedFrame(app, (frame) => frame.includes("Which floor?") && frame.includes("Demo Model"))
  const keys = app.mockInput
  return {
    app,
    keys,
    /** Presses each letter at once, waiting for nothing. */
    type: (text: string) => {
      for (const letter of text) keys.pressKey(letter)
    },
    /** What the field with the focus holds. */
    field: () => {
      const field = app.renderer.currentFocusedRenderable
      if (field instanceof InputRenderable) return { search: field.value }
      if (field instanceof TextareaRenderable) return { prompt: field.plainText }
      return undefined
    },
    [Symbol.asyncDispose]: () => app[Symbol.asyncDispose](),
  }
}

type Chat = Awaited<ReturnType<typeof chat>>
const commands = (s: Chat) => s.keys.pressKey("p", { ctrl: true })
const models = (s: Chat) => {
  s.keys.pressKey("x", { ctrl: true })
  s.keys.pressKey("m")
}

test.each([
  ["the commands", commands],
  ["the models", models],
])("a list's search holds all he types right after the key that opens it, and not that key: %s", async (_, open) => {
  await using s = await chat()
  open(s)
  s.type("demo")
  expect(s.field()).toEqual({ search: "demo" })
  await s.app.waitForFrame((frame) => frame.includes("demo"))

  s.keys.pressEscape()
  await s.app.waitFor(() => s.field()?.prompt === "")
  s.type("oak")
  expect(s.field()).toEqual({ prompt: "oak" })
  open(s)
  expect(s.field()).toEqual({ search: "" })
})

test("a list opened with Enter from another one gets what he types next", async () => {
  await using s = await chat()
  commands(s)
  await s.app.waitFor(() => s.field()?.search === "")
  s.type("switch model")
  await s.app.waitForFrame((frame) => frame.includes("Switch model") && !frame.includes("New session"))
  s.keys.pressEnter()
  s.type("demo")
  expect(s.field()).toEqual({ search: "demo" })
  await s.app.waitForFrame((frame) => frame.includes("demo") && !frame.includes("Switch model"))
})

test("Find holds all he types right after the key that opens it, and the prompt what follows its Esc", async () => {
  await using s = await chat()
  const find = () => {
    s.keys.pressKey("x", { ctrl: true })
    s.keys.pressKey("f")
  }
  find()
  s.type("floor")
  expect(s.field()).toEqual({ search: "floor" })
  await s.app.waitForFrame((frame) => frame.includes("Find · 1 of 1"))

  s.keys.pressEscape()
  s.type("oak")
  expect(s.field()).toEqual({ prompt: "oak" })
  await s.app.waitForFrame((frame) => frame.includes("oak") && !frame.includes("Find ·"))
})
