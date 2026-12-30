import { expect, test } from "bun:test"
import { pictureDays } from "../src/component/dialog-picture-days"
import { settings } from "../src/component/dialog-config"
import { createAppFixture } from "./fixture/app"
import { json } from "./fixture/tui-client"

// Settings › Service "Keep subagents' pictures": the days read from the service's config and written to its global one,
// typed and sent whole, as each value removes pictures at once.

test("only a whole number from 1 is a number of days, and the rest is told why", () => {
  expect([" 7 ", "365", "100000"].map(pictureDays)).toEqual([7, 365, 100_000])
  for (const wrong of ["0", "-1", "7.5", "seven", "1e3", "", "99999999999999999999"])
    expect(pictureDays(wrong)).toStartWith("Type a whole number of days, 1 or more")
})

test("the row shows the days, 30 unless set, and its help says that what goes doesn't come back", async () => {
  const row = settings.find((setting) => setting.title === "Keep subagents' pictures")!
  expect(row).toMatchObject({ category: "Service", default: 30, service: "pictureDays" })
  expect(row.help).toContain("at once, and they don't come back")
  expect(row.help).toContain("type 30 to go back")

  const writes: unknown[] = []
  const state = { days: undefined as number | undefined }
  await using setup = await createAppFixture({
    width: 120,
    height: 40,
    config: { animations: false, keybinds: { "opencode.settings": "f6" } },
    fetch: async (url, request) => {
      if (url.pathname === "/api/config" && request.method === "GET")
        return json([
          { type: "document", info: { media: { subagent_picture_days: state.days } } },
          { type: "document", info: { media: { image: { optimize: true } } } },
        ])
      if (url.pathname !== "/api/experimental/config") return undefined
      const body = (await request.json()) as { media: { subagent_picture_days: number } }
      writes.push(body)
      state.days = body.media.subagent_picture_days
      return new Response(null, { status: 204 })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("commands"))
  setup.mockInput.pressKey("F6")
  await setup.waitForFrame((frame) => frame.includes("Settings"))
  await setup.mockInput.typeText("Keep subagents")
  await setup.waitForFrame((frame) => /Keep subagents' pictures\s+30 days/.test(frame))
  // The arrows step through nothing: only a number typed whole goes out.
  setup.mockInput.pressArrow("left")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => /Now 30,\s+usually 30/.test(frame))
  await setup.mockInput.typeText(".5")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => frame.includes(`"30.5" isn't`))
  expect(writes).toEqual([])
  for (let index = 0; index < 4; index++) setup.mockInput.pressBackspace()
  await setup.mockInput.typeText("60")
  setup.mockInput.pressEnter()
  await setup.waitForFrame((frame) => /Keep subagents' pictures\s+60 days/.test(frame))
  expect(writes).toEqual([{ media: { subagent_picture_days: 60 } }])
  expect(setup.config()).not.toHaveProperty("media")
})
