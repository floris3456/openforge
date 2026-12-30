import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import type { Attention } from "@opencode/schema/attention"
import { createAppFixture } from "./fixture/app"
import { openedAddresses } from "./fixture/browser"
import { directory, json } from "./fixture/tui-client"

const session = {
  id: "ses_user_link",
  title: "User link",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const url =
  "https://example.com/some/really/long/path/segment/that/keeps/going/and/going/index.html?query=value&other=1"
const messages = [
  { type: "user", id: "msg_link_a", text: `Read ${url}. Then reply`, time: { created: 1 } },
] as SessionMessageInfo[]

const chat = (request: URL) => {
  if (request.pathname === "/api/session") return json({ data: [session], cursor: {} })
  if (request.pathname === `/api/session/${session.id}`) return json({ data: session })
  if (request.pathname === `/api/session/${session.id}/inbox`) return json({ data: [] })
  if (request.pathname !== `/api/session/${session.id}/message`) return
  return json({ data: messages, cursor: {} })
}

test("a wrapped URL in a user message opens in full from any row without the message dialog", async () => {
  using opened = openedAddresses()
  await using setup = await createAppFixture({
    width: 64,
    height: 30,
    config: { animations: false, session: { verbosity: "medium" }, tabs: { enabled: false } },
    args: { sessionID: session.id },
    fetch: async (request, init) => (await opened.fetch(request, init)) ?? chat(request),
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Then reply"))
  await setup.waitForVisualIdle({ quietFrames: 3 })
  const rows = setup.captureCharFrame().split("\n")
  const head = rows.findIndex((row) => row.includes("https://example"))
  const tail = rows.findIndex((row) => row.includes("other=1"))
  expect(tail).toBeGreaterThan(head)
  const headX = rows[head]!.indexOf("https://example")
  const tailX = rows[tail]!.indexOf("other=1")
  expect(setup.renderer.getLinkAt(headX, head)).toBe(url)
  expect(setup.renderer.getLinkAt(tailX, tail)).toBe(url)
  // Punctuation after the URL is plain text.
  expect(setup.renderer.getLinkAt(tailX + "other=1".length, tail)).toBeNull()

  await setup.mockMouse.click(tailX, tail)
  await setup.waitForVisualIdle({ quietFrames: 3 })
  expect(opened.urls).toEqual([url])
  expect(setup.captureCharFrame()).not.toContain("Message Actions")

  setup.renderer.clearSelection()
  await setup.mockMouse.click(rows[tail]!.indexOf("Then reply") + 2, tail)
  await setup.waitForFrame((frame) => frame.includes("Message Actions"))
  expect(opened.urls).toEqual([url])
})

test("a click on a link opens it where the person sits; while nothing there can, they are told and have the address", async () => {
  const display = { DISPLAY: process.env.DISPLAY, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY }
  delete process.env.DISPLAY
  delete process.env.WAYLAND_DISPLAY
  // Without a display only Linux tells that the person sits elsewhere.
  if (process.platform !== "linux") return
  try {
    for (const answer of [
      { type: "opened", computer: "desk" },
      { type: "unknown", computers: [], players: 0 },
    ] as Attention.Browser[]) {
      using opened = openedAddresses(answer)
      const copied: string[] = []
      await using setup = await createAppFixture({
        width: 110,
        height: 30,
        config: { animations: false, session: { verbosity: "medium" }, tabs: { enabled: false } },
        args: { sessionID: session.id },
        clipboard: {
          read: async () => undefined,
          text: async () => undefined,
          clear: async () => {},
          write: async (text) => void copied.push(text),
          dispose: async () => {},
        },
        fetch: async (request, init) => (await opened.fetch(request, init)) ?? chat(request),
      })
      await setup.ready
      await setup.waitForFrame((frame) => frame.includes("Then reply"))
      await setup.waitForVisualIdle({ quietFrames: 3 })
      const rows = setup.captureCharFrame().split("\n")
      const row = rows.findIndex((line) => line.includes("https://example"))
      await setup.mockMouse.click(rows[row]!.indexOf("https://example") + 2, row)
      if (answer.type === "opened") {
        await setup.waitFor(() => opened.urls.length > 0)
        await setup.waitForVisualIdle({ quietFrames: 3 })
        expect(copied).toEqual([])
      } else {
        await setup.waitForFrame((frame) => frame.includes("address is copied"))
        expect(copied).toEqual([url])
      }
      expect(opened.urls).toEqual([url])
    }
  } finally {
    for (const [name, value] of Object.entries(display)) if (value !== undefined) process.env[name] = value
  }
})
