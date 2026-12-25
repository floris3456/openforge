import { expect, test } from "bun:test"
import { InputRenderable } from "@opentui/core"
import { createAppFixture } from "./fixture/app"
import { waitForHighlightedFrame } from "./fixture/frame"
import { directory, json } from "./fixture/tui-client"

// openforge (workspace task pnqybddjqmfn): markdown shows "foobar" for "**foo**bar", whose source has no match, so each
// longer query loses its match until the parts have counted what they show, and gets the same one back.
test("a longer query goes to its first match, also when that is the one before it", async () => {
  const sessionID = "ses_find_jump"
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const model = { providerID: "demo", id: "model" }
  const messages = [
    { id: "message-00", type: "user", text: "First prompt", time: { created: 1 } },
    {
      id: "message-01",
      type: "assistant",
      agent: "build",
      model,
      finish: "stop",
      time: { created: 2, completed: 3 },
      content: [{ type: "text", text: "Here is **foo**bar." }],
    },
    ...Array.from({ length: 16 }, (_, index) => ({
      id: `message-${String(index + 2).padStart(2, "0")}`,
      type: "user",
      text: `Another prompt ${index}`,
      time: { created: index + 10 },
    })),
    { id: "message-99", type: "user", text: "Last prompt", time: { created: 99 } },
  ]
  await using app = await createAppFixture({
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
            title: "Find fixture",
            agent: "build",
            model,
            location: { directory },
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
  await waitForHighlightedFrame(app, (frame) => frame.includes("Last prompt") && frame.includes("Demo Model"))
  app.mockInput.pressKey("x", { ctrl: true })
  app.mockInput.pressKey("f")
  await app.waitForFrame(
    (frame) => frame.includes("Find in session...") && app.renderer.currentFocusedRenderable instanceof InputRenderable,
  )
  await app.mockInput.typeText("fooba")
  await app.waitForFrame((frame) => frame.includes("Find · 1 of 1") && frame.includes("Here is foobar."))

  for (const _ of Array(40)) await app.mockMouse.scroll(20, 10, "down")
  await app.waitForFrame((frame) => frame.includes("Last prompt") && !frame.includes("Here is foobar."))
  await app.mockInput.typeText("r")
  await app.waitForFrame((frame) => frame.includes("Find · 1 of 1") && frame.includes("Here is foobar."))
  expect(app.captureCharFrame()).not.toContain("Last prompt")
})
