/** @jsxImportSource @opentui/solid */
import type { PacerSettings } from "@opencode/client"
import { expect, test } from "bun:test"
import { CommandPaletteDialog } from "../../src/component/command-palette"
import { DialogConfig } from "../../src/component/dialog-config"
import { useDialog } from "../../src/ui/dialog"
import { Toast } from "../../src/ui/toast"
import { pacerFake, renderPacer, status } from "./fixture"

// Section 2 of spec cliproxypacer-cold-ask, its first bullet: Settings › CLIProxyPacer has two rows, CLIProxyPacer's
// settings for all your chats, read from it when Settings opens, flipped with Enter, and shown only while a
// CLIProxyPacer is set up and answering. A failed write toasts the error.

async function settings(
  input: { state?: Parameters<typeof status>[0]; newDesigns?: boolean; values?: PacerSettings } = {},
) {
  const fake = pacerFake()
  fake.status = status(input.state ?? "on")
  fake.settings = input.values ?? { compactColdFirst: true, compactBeforeCold: false }
  let dialog!: ReturnType<typeof useDialog>
  function Dialog() {
    dialog = useDialog()
    return null
  }
  // openforge: since v2.5.1 Settings has a section more, for the shortcut hints under the prompt.
  // Tall enough for every row of Settings at once.
  const setup = await renderPacer({
    fake,
    width: 100,
    height: 190,
    newDesigns: input.newDesigns,
    content: () => (
      <>
        <Dialog />
        <Toast />
      </>
    ),
  })
  const reads = () => fake.calls.filter((call) => call.path === "settings" && call.method === "GET").length
  const writes = () =>
    fake.calls.filter((call) => call.path === "settings" && call.method === "PATCH").map((call) => call.body)
  return {
    ...setup,
    fake,
    reads,
    writes,
    open: (current?: string) => dialog.replace(() => <DialogConfig current={current} />),
    palette: () => dialog.replace(() => <CommandPaletteDialog />),
    close: () => dialog.clear(),
  }
}

/** A row and its value; the new designs draw the selected row's value as `‹ on ›`. */
const row = (title: string, value: string) => new RegExp(`${title} +(‹ )?${value}\\b`)

test("Settings › CLIProxyPacer: both rows, with what CLIProxyPacer has for your chats, read each time Settings opens", async () => {
  await using setup = await settings()
  await setup.settle()
  expect(setup.reads()).toBe(0)
  setup.open()
  const first = await setup.frame((frame) => frame.includes("Compact cold chats first"))
  expect(first).toMatch(/^\s*CLIProxyPacer\s*$/m)
  expect(first).toMatch(row("Compact cold chats first", "on"))
  expect(first).toMatch(row("Compact before cold", "off"))
  expect(setup.reads()).toBe(1)
  setup.close()
  await setup.frame((frame) => !frame.includes("Compact cold chats first"))
  // Changed on CLIProxyPacer meanwhile, as from its dashboard: the next opening reads it again and shows it.
  setup.fake.settings = { compactColdFirst: false, compactBeforeCold: true }
  setup.open()
  const second = await setup.frame((frame) => frame.includes("Compact cold chats first"))
  expect(second).toMatch(row("Compact cold chats first", "off"))
  expect(second).toMatch(row("Compact before cold", "on"))
  expect(setup.reads()).toBe(2)
  expect(setup.writes()).toEqual([])
})

test("Enter flips a row on CLIProxyPacer, and the row shows its answer", async () => {
  await using setup = await settings()
  setup.open("cliproxypacer.compact_cold_first")
  await setup.frame((frame) => row("Compact cold chats first", "on").test(frame))
  setup.app.mockInput.pressEnter()
  await setup.frame((frame) => row("Compact cold chats first", "off").test(frame))
  expect(setup.writes()).toEqual([{ compactColdFirst: false }])
  setup.app.mockInput.pressArrow("down")
  setup.app.mockInput.pressEnter()
  await setup.frame((frame) => row("Compact before cold", "on").test(frame))
  expect(setup.writes()).toEqual([{ compactColdFirst: false }, { compactBeforeCold: true }])
  expect(setup.fake.settings).toEqual({ compactColdFirst: false, compactBeforeCold: true })
  expect(setup.app.captureCharFrame()).toMatch(row("Compact cold chats first", "off"))
})

test("a write keeps the selection where the keys moved it, not at the row Settings opened at", async () => {
  await using setup = await settings()
  setup.open("cliproxypacer.compact_cold_first")
  await setup.frame((frame) => row("Compact cold chats first", "on").test(frame))
  setup.app.mockInput.pressArrow("down")
  setup.app.mockInput.pressEnter()
  await setup.frame((frame) => row("Compact before cold", "on").test(frame))
  // From Compact before cold, the row above is Compact cold chats first.
  setup.app.mockInput.pressArrow("up")
  setup.app.mockInput.pressEnter()
  await setup.frame(() => setup.writes().length === 2)
  expect(setup.writes()).toEqual([{ compactBeforeCold: true }, { compactColdFirst: false }])
})

test("under the new designs too: opened at a row, Enter flips it, and the row says what it does", async () => {
  await using setup = await settings({ newDesigns: true })
  setup.open("cliproxypacer.compact_before_cold")
  // The selected row's description, under the list.
  await setup.frame((frame) => frame.includes("For all chats: whether an idle chat compacts on its"))
  expect(setup.app.captureCharFrame()).toMatch(/┃ +Compact before cold +‹ off ›/)
  setup.app.mockInput.pressEnter()
  await setup.frame(() => setup.writes().length === 1)
  expect(setup.writes()).toEqual([{ compactBeforeCold: true }])
  await setup.frame((frame) => row("Compact before cold", "on").test(frame))
})

test("one CLIProxyPacer heading over Needs attention's two rows, the cache notices' seven, the usage resets' one and these two, all shown only while it answers", async () => {
  await using setup = await settings()
  setup.open()
  const lines = (await setup.frame((frame) => frame.includes("Compact cold chats first")))
    .split("\n")
    .map((line) => line.trim())
  expect(lines.filter((line) => line === "CLIProxyPacer")).toHaveLength(1)
  const heading = lines.indexOf("CLIProxyPacer")
  // The heading's rows, up to the blank line before the next heading, by title.
  expect(lines.slice(heading + 1, lines.indexOf("", heading)).map((line) => line.replace(/\s{2,}.*$/, ""))).toEqual([
    "Needs attention: notification",
    "Needs attention: sound",
    "Cache notices",
    "Cache notices from",
    "Cache notice lifetime",
    "Cache notice minimum",
    "Cache notices for",
    "Opened cache notice disappears",
    "Usage reset ends soon",
    "Muted models",
    "Compact cold chats first",
    "Compact before cold",
  ])

  // The cache notices' rows are this TUI's own, but tune only what CLIProxyPacer sends: they go with it.
  await using away = await settings({ state: "unreachable" })
  away.open()
  const frame = await away.frame((frame) => frame.includes("Developer tools"))
  expect(frame).not.toContain("Cache notice")
  expect(frame).not.toContain("CLIProxyPacer")
})

test("no rows without a CLIProxyPacer that answers: none set up, a plain proxy, unreachable, or its settings refused", async () => {
  for (const state of ["unset", "no-pacer", "unreachable"] as const) {
    await using setup = await settings({ state })
    setup.open()
    const frame = await setup.frame((frame) => frame.includes("Developer tools"))
    expect(frame).not.toContain("CLIProxyPacer")
    expect(frame).not.toContain("Compact")
    expect(setup.reads()).toBe(0)
  }
  await using setup = await settings()
  setup.fake.unavailable = true
  setup.open()
  // This TUI's own rows under its heading (Needs attention, the cache notices) fill the screen past Developer tools.
  await setup.frame((frame) => frame.includes("Cache notice lifetime"))
  await setup.settle()
  expect(setup.reads()).toBe(1)
  expect(setup.app.captureCharFrame()).not.toContain("Compact")
})

test("the rows go while CLIProxyPacer can't be reached, and come back read again", async () => {
  await using setup = await settings()
  setup.open()
  await setup.frame((frame) => row("Compact cold chats first", "on").test(frame))
  setup.emit({ type: "pacer.status", data: { status: status("unreachable") } })
  await setup.frame((frame) => frame.includes("Developer tools") && !frame.includes("Compact"))
  setup.fake.settings = { compactColdFirst: false, compactBeforeCold: false }
  setup.emit({ type: "pacer.status", data: { status: status("on") } })
  await setup.frame((frame) => row("Compact cold chats first", "off").test(frame))
  expect(setup.reads()).toBe(2)
})

test("a failed write toasts the error, and the row keeps its value", async () => {
  await using setup = await settings()
  setup.open("cliproxypacer.compact_cold_first")
  await setup.frame((frame) => row("Compact cold chats first", "on").test(frame))
  setup.fake.unavailable = true
  setup.app.mockInput.pressEnter()
  await setup.frame((frame) => frame.includes("CLIProxyPacer can't answer: it is not on"))
  expect(setup.writes()).toEqual([{ compactColdFirst: false }])
  expect(setup.app.captureCharFrame()).toMatch(row("Compact cold chats first", "on"))
})

test("the command palette finds the rows only while CLIProxyPacer answers", async () => {
  for (const [state, shown] of [
    ["on", true],
    ["unset", false],
  ] as const) {
    await using setup = await settings({ state })
    setup.palette()
    await setup.frame((frame) => frame.includes("Commands"))
    // The filter takes the keys once it has the focus.
    await Bun.sleep(50)
    await setup.app.mockInput.typeText("Compact before")
    await setup.frame((frame) => frame.includes("Compact before"))
    await Bun.sleep(30)
    await setup.app.renderOnce()
    expect(setup.app.captureCharFrame().includes("Settings · CLIProxyPacer")).toBe(shown)
  }
})

// Section 2 of spec cliproxypacer-server-summaries: two more rows, Summaries written by and Keep my messages in
// summaries, read, shown and written as the two above; each hidden while the service's answer lacks it.

const summaries: PacerSettings = {
  compactColdFirst: false,
  compactBeforeCold: false,
  summaryWriter: "cliproxypacer",
  keepUserMessages: false,
}

test("Summaries written by and Keep my messages in summaries, after the other two, with what CLIProxyPacer has", async () => {
  await using setup = await settings({ values: summaries })
  setup.open()
  const frame = await setup.frame((frame) => frame.includes("Summaries written by"))
  expect(frame).toMatch(row("Summaries written by", "CLIProxyPacer"))
  expect(frame).toMatch(row("Keep my messages in summaries", "off"))
  // The category's header, then all its rows in order, up to the blank line before the next header: the cache notices'
  // six (notices.test.tsx), then CLIProxyPacer's own four.
  const lines = frame.split("\n").map((line) => line.trim())
  const header = lines.indexOf("CLIProxyPacer")
  expect(header).toBeGreaterThan(0)
  expect(lines.slice(header + 1, lines.indexOf("", header)).map((line) => line.replace(/ {2,}.*$/, ""))).toEqual([
    "Needs attention: notification",
    "Needs attention: sound",
    "Cache notices",
    "Cache notices from",
    "Cache notice lifetime",
    "Cache notice minimum",
    "Cache notices for",
    "Opened cache notice disappears",
    "Usage reset ends soon",
    "Muted models",
    "Compact cold chats first",
    "Compact before cold",
    "Summaries written by",
    "Keep my messages in summaries",
  ])
})

test("Enter switches who writes the summaries and whether they keep your messages, on CLIProxyPacer", async () => {
  await using setup = await settings({ values: summaries })
  setup.open("cliproxypacer.summary_writer")
  await setup.frame((frame) => row("Summaries written by", "CLIProxyPacer").test(frame))
  setup.app.mockInput.pressEnter()
  await setup.frame((frame) => row("Summaries written by", "openforge").test(frame))
  expect(setup.writes()).toEqual([{ summaryWriter: "openforge" }])
  setup.app.mockInput.pressArrow("down")
  setup.app.mockInput.pressEnter()
  await setup.frame((frame) => row("Keep my messages in summaries", "on").test(frame))
  setup.app.mockInput.pressArrow("up")
  setup.app.mockInput.pressEnter()
  await setup.frame((frame) => row("Summaries written by", "CLIProxyPacer").test(frame))
  expect(setup.writes()).toEqual([
    { summaryWriter: "openforge" },
    { keepUserMessages: true },
    { summaryWriter: "cliproxypacer" },
  ])
  expect(setup.fake.settings).toEqual({ ...summaries, keepUserMessages: true })
})

test("each of the two is hidden while the service's answer lacks it; the others show", async () => {
  const asks = { compactColdFirst: false, compactBeforeCold: false }
  for (const [values, writer, keep] of [
    [{ ...asks, keepUserMessages: false }, false, true],
    [{ ...asks, summaryWriter: "cliproxypacer" }, true, false],
    [asks, false, false],
  ] as const) {
    await using setup = await settings({ values })
    setup.open()
    const frame = await setup.frame((frame) => frame.includes("Compact before cold"))
    await setup.settle()
    expect(frame).toMatch(row("Compact cold chats first", "off"))
    expect(frame.includes("Summaries written by")).toBe(writer)
    expect(frame.includes("Keep my messages in summaries")).toBe(keep)
  }
})

test("a failed write of who writes the summaries toasts the error, and the row keeps its value", async () => {
  await using setup = await settings({ values: summaries })
  setup.open("cliproxypacer.summary_writer")
  await setup.frame((frame) => row("Summaries written by", "CLIProxyPacer").test(frame))
  setup.fake.unavailable = true
  setup.app.mockInput.pressEnter()
  await setup.frame((frame) => frame.includes("CLIProxyPacer can't answer: it is not on"))
  expect(setup.writes()).toEqual([{ summaryWriter: "openforge" }])
  expect(setup.app.captureCharFrame()).toMatch(row("Summaries written by", "CLIProxyPacer"))
})

test("the command palette lists a CLIProxyPacer row only when Settings would show it, and opens Settings at it", async () => {
  // Found in the pilotty run of cpp-next (tui-1): the palette listed "Summaries written by" while the service's answer
  // lacked it, and Enter opened Settings at its top.
  const search = async (
    setup: Awaited<ReturnType<typeof settings>>,
    text: string,
    until: (frame: string) => boolean,
  ) => {
    setup.palette()
    await setup.frame((frame) => frame.includes("Commands"))
    // The filter takes the keys once it has the focus.
    await Bun.sleep(50)
    await setup.app.mockInput.typeText(text)
    await setup.frame(until)
    await setup.settle()
    await setup.app.renderOnce()
    return setup.app.captureCharFrame()
  }
  const listed = (frame: string, title: string) =>
    frame.split("\n").some((line) => line.includes(title) && line.includes("Settings · CLIProxyPacer"))
  {
    // On, the answer without the summaries' two: the cold ask's rows (listed once it answered), not those two.
    await using setup = await settings({ values: { compactColdFirst: false, compactBeforeCold: false } })
    const frame = await search(setup, "summary", (frame) => listed(frame, "Compact before cold"))
    expect(listed(frame, "Compact cold chats first")).toBe(true)
    expect(listed(frame, "Summaries written by")).toBe(false)
    expect(listed(frame, "Keep my messages in summaries")).toBe(false)
  }
  {
    // Not set up: none of Settings › CLIProxyPacer, the cache notices' rows included.
    await using setup = await settings({ state: "unset" })
    const frame = await search(setup, "cache notice", (frame) => frame.includes("cache notice"))
    expect(listed(frame, "Cache notice")).toBe(false)
    expect(frame).not.toContain("Settings · CLIProxyPacer")
  }
  {
    // On, with the summaries' two in the answer: listed, and Enter opens Settings at the row.
    await using setup = await settings({ values: summaries })
    const frame = await search(setup, "Summaries written", (frame) => listed(frame, "Summaries written by"))
    expect(listed(frame, "Summaries written by")).toBe(true)
    setup.app.mockInput.pressEnter()
    const opened = await setup.frame((frame) => row("Summaries written by", "CLIProxyPacer").test(frame))
    expect(opened).toMatch(/● Summaries written by/)
  }
})
