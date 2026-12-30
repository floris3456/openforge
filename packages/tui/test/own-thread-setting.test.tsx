import { expect, test } from "bun:test"
import { settings } from "../src/component/dialog-config"
import { createAppFixture } from "./fixture/app"
import { json } from "./fixture/tui-client"

// Settings › Service "Database on its own thread": off by default, read from the service's config and written to its
// global config, never to cli.json, and apart from the service's other settings.

test("the row shows the service's value and writes the service's global config, not cli.json", async () => {
  expect(settings.find((setting) => setting.title === "Database on its own thread")).toMatchObject({
    category: "Service",
    path: ["database", "own_thread"],
    default: false,
    service: "ownThread",
  })
  const writes: unknown[] = []
  const state = { own: undefined as boolean | undefined }
  await using setup = await createAppFixture({
    width: 120,
    height: 40,
    config: { animations: false, keybinds: { "opencode.settings": "f6" } },
    fetch: async (url, request) => {
      if (url.pathname === "/api/config" && request.method === "GET")
        return json([
          { type: "document", info: { media: { image: { optimize: true } } } },
          { type: "document", info: state.own === undefined ? {} : { database: { own_thread: state.own } } },
        ])
      if (url.pathname !== "/api/experimental/config") return undefined
      const body = (await request.json()) as { database: { own_thread: boolean } }
      writes.push(body)
      state.own = body.database.own_thread
      return new Response(null, { status: 204 })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  setup.mockInput.pressKey("F6")
  await setup.waitForFrame((frame) => frame.includes("Settings"))
  await setup.mockInput.typeText("Database on its own")
  await setup.waitForFrame((frame) => /Database on its own thread\s+off/.test(frame))
  setup.mockInput.pressArrow("right")
  await setup.waitForFrame((frame) => /Database on its own thread\s+on/.test(frame))
  setup.mockInput.pressArrow("right")
  await setup.waitForFrame((frame) => /Database on its own thread\s+off/.test(frame))
  expect(writes).toEqual([{ database: { own_thread: true } }, { database: { own_thread: false } }])
  expect(setup.config()).not.toHaveProperty("database")
})
