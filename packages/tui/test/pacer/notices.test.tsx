/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import type { PacerModels, PacerNotice, PacerRequest } from "@opencode/client"
import type { KeymapCommand } from "@opencode/plugin/tui/context"
import { ManualClock } from "@opentui/core/testing"
import { readFileSync } from "fs"
import { writeFile } from "fs/promises"
import path from "path"
import { createEffect, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { DialogConfig, settings } from "../../src/component/dialog-config"
import { Keymap } from "../../src/context/keymap"
import { useRoute } from "../../src/context/route"
import { usePacerSession } from "../../src/pacer/jump"
import { noticeSettings, PacerNotices, visibleNotices } from "../../src/pacer/notices"
import { Composer } from "../../src/routes/session/composer"
import { Toast } from "../../src/ui/toast"
import { until } from "../fixture/wait"
import {
  CHAT,
  chat,
  colorOf,
  miss,
  notice,
  NOW,
  OTHER,
  pacerFake,
  promptChange,
  renderPacer,
  request,
  status,
  SUBAGENT,
} from "./fixture"

// Written from spec cliproxypacer-cache-notices, sections 3 and 4: the cards in the corner of every TUI, their texts
// and stacking, opening one at its request in the Requests tab, dismissing them, and this TUI's six settings.

/** The session route's part a notice opens: the transcript's place and the composer with its Requests tab. */
function Session(props: { sessionID: string }) {
  const [composer, setComposer] = createStore({ open: false, tab: undefined as string | undefined })
  usePacerSession({
    sessionID: props.sessionID,
    ready: () => true,
    open: () => setComposer({ open: true, tab: "requests" }),
    jump: () => {},
    bottom: () => {},
  })
  return (
    <box flexDirection="column" width="100%" height="100%">
      <box flexGrow={1}>
        <text>transcript of {props.sessionID}</text>
      </box>
      <Composer
        sessionID={props.sessionID}
        open={composer.open}
        defaultTab={composer.tab}
        onClose={() => setComposer("open", false)}
      />
    </box>
  )
}

async function cards(
  input: {
    notices?: PacerNotice[]
    state?: Parameters<typeof status>[0]
    route?: string
    width?: number
    height?: number
    config?: Parameters<typeof renderPacer>[0]["config"]
    /** The chat's requests, newest first; request 3 is a miss by default, with what changed in it. */
    requests?: PacerRequest[]
    models?: PacerModels
  } = {},
) {
  const fake = pacerFake()
  fake.status = status(input.state ?? "on")
  fake.notices = input.notices ?? [notice(0)]
  fake.chats[CHAT] = chat()
  fake.requests[CHAT] =
    input.requests ?? Array.from({ length: 8 }, (_, index) => (index === 3 ? miss(3) : request(index)))
  fake.prompts.req_3 = promptChange(fake.requests[CHAT].find((item) => item.id === "req_3") ?? miss(3))
  fake.models = input.models ?? null
  let commands: readonly KeymapCommand[] = []
  function Commands() {
    const list = Keymap.useCommands()
    createEffect(() => (commands = list()))
    return null
  }
  const setup = await renderPacer({
    fake,
    width: input.width ?? 120,
    height: input.height ?? 40,
    route: input.route ?? CHAT,
    config: input.config,
    sessions: {
      [CHAT]: { providerID: "cliproxypacer" },
      [SUBAGENT]: { providerID: "cliproxypacer", parentID: CHAT },
      [OTHER]: { providerID: "cliproxypacer" },
    },
    content: () => {
      const route = useRoute()
      return (
        <box width="100%" height="100%">
          <Commands />
          <Show when={route.data.type === "session" ? route.data.sessionID : undefined} keyed>
            {(sessionID) => <Session sessionID={sessionID} />}
          </Show>
          <PacerNotices />
          <Toast />
        </box>
      )
    },
  })
  const palette = () =>
    commands.filter((command) => command.palette && command.group === "CLIProxyPacer").map((command) => command.title)
  return { ...setup, fake, palette }
}

type Setup = Awaited<ReturnType<typeof cards>>

const TITLE = "Cache miss · 152K tokens not reused"
const reads = (setup: Setup) => setup.fake.calls.filter((call) => call.path === "notices")
const dismissals = (setup: Setup) =>
  setup.fake.calls.filter((call) => call.method === "POST" && call.path.startsWith("notices/")).map((call) => call.path)
const count = (frame: string, text: string) => frame.split(text).length - 1

/** The colour of the card edge on the line that holds `text`. */
function edgeOf(setup: Setup, text: string) {
  const line = setup.app.captureSpans().lines.find((line) => line.spans.some((span) => span.text.includes(text)))
  return line?.spans.find((span) => span.text.includes("┃"))?.fg.toInts()
}

/** Clicks the first cell of `text` on screen, or `offset` cells into it. */
async function click(setup: Setup, text: string, offset = 0) {
  const lines = setup.app.captureCharFrame().split("\n")
  const row = lines.findIndex((line) => line.includes(text))
  if (row < 0) throw new Error(`"${text}" is not on screen:\n${lines.join("\n")}`)
  await setup.app.mockMouse.click(lines[row]!.indexOf(text) + offset, row)
}

/** The time of the request row drawn bold: the one under the cursor. */
function selectedRow(setup: Setup) {
  let spans: ReturnType<Setup["app"]["captureSpans"]>
  try {
    spans = setup.app.captureSpans()
  } catch (error) {
    // Read while the renderer draws.
    if (error instanceof Error && error.message.includes("OutputBusy")) return undefined
    throw error
  }
  return spans.lines
    .find((line) => line.spans.some((span) => /\d\d:\d\d:\d\d {2}step/.test(span.text) && span.attributes & 1))
    ?.spans.map((span) => span.text)
    .join("")
    .match(/(\d\d:\d\d:\d\d) {2}step/)?.[1]
}

const time = (index: number) => {
  const date = new Date(NOW - index * 1000)
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":")
}

describe("the cards (section 3)", () => {
  test("a miss with a red edge, a partial reuse with a yellow one: what was lost, the age and ×, the chat, the cause", async () => {
    await using setup = await cards({
      notices: [
        notice(0),
        notice(1, {
          verdict: "partial",
          tokens: 18_000,
          sessionID: SUBAGENT,
          rootID: CHAT,
          title: "Write the docs",
          agent: "docs",
          model: "claude-haiku-4-5",
          // A sentence of the 60 cells a card has room for.
          cause: "It went to another account, which had no cache of this chat.",
        }),
      ],
    })
    const frame = await setup.frame((frame) => frame.includes(TITLE))
    const line = (text: string) => frame.split("\n").find((line) => line.includes(text))!
    expect(line(TITLE)).toMatch(/Cache miss · 152K tokens not reused +just now × +┃/)
    expect(frame).toContain("Fix the flaky test · build · claude-opus-4-5")
    expect(frame).toContain("The system prompt changed since the step before.")
    expect(line("Partial cache reuse")).toMatch(/Partial cache reuse · 18K tokens not reused +just now × +┃/)
    expect(frame).toContain("Write the docs · docs · claude-haiku-4-5")
    expect(frame).toContain("┃ It went to another account, which had no cache of this chat. ┃")
    // Newest first.
    expect(frame.indexOf(TITLE)).toBeLessThan(frame.indexOf("Partial cache reuse"))
    expect(edgeOf(setup, TITLE)).toEqual(setup.theme.text.feedback.error.base.toInts())
    expect(edgeOf(setup, "Partial cache reuse")).toEqual(setup.theme.text.feedback.warning.base.toInts())
    // In the top-right corner, 64 columns wide at most: from its left edge to its right one, two columns from the right.
    const row = line(TITLE)
    expect(row.lastIndexOf("┃")).toBe(120 - 3)
    expect(row.lastIndexOf("┃") - row.indexOf("┃") + 1).toBe(64)
    expect(frame.split("\n").findIndex((line) => line.includes(TITLE))).toBe(1)
  })

  test("a row CPP gave no count shows none", async () => {
    await using setup = await cards({ notices: [notice(0, { tokens: undefined })] })
    const frame = await setup.frame((frame) => frame.includes("Fix the flaky test"))
    expect(frame).toMatch(/┃ Cache miss +just now × +┃/)
    expect(frame).not.toContain("tokens not reused")
  })

  test("at most 4 cards, then +N more cache notices", async () => {
    await using setup = await cards({ notices: Array.from({ length: 6 }, (_, index) => notice(index)) })
    const frame = await setup.frame((frame) => frame.includes("more cache notices"))
    expect(count(frame, TITLE)).toBe(4)
    expect(frame).toContain("+2 more cache notices")
  })

  test("over a chat's text, the cards and the line under them read whole", async () => {
    // Found in the frames of tui-1: the line's spaces let the transcript through ("+2tmoreacache…").
    const fake = pacerFake()
    fake.status = status("on")
    fake.notices = Array.from({ length: 6 }, (_, index) => notice(index))
    await using setup = await renderPacer({
      fake,
      width: 120,
      height: 40,
      content: () => (
        <box width="100%" height="100%">
          <text>{"Text of the chat beneath. ".repeat(160)}</text>
          <PacerNotices />
        </box>
      ),
    })
    const frame = await setup.frame((frame) => frame.includes("Fix the flaky test"))
    expect(frame).toContain("+2 more cache notices")
    expect(frame).toContain("┃ Cache miss · 152K tokens not reused              just now ×  ┃")
    expect(frame).toContain("┃ Fix the flaky test · build · claude-opus-4-5                 ┃")
  })

  test("a short terminal shows fewer cards", async () => {
    for (const [height, shown] of [
      [16, 2],
      [10, 1],
    ] as const) {
      await using setup = await cards({
        height,
        notices: Array.from({ length: 6 }, (_, index) => notice(index)),
      })
      const frame = await setup.frame((frame) => frame.includes("more cache notices"))
      expect(count(frame, TITLE)).toBe(shown)
      expect(frame).toContain(`+${6 - shown} more cache notices`)
    }
  })

  test("a narrow terminal narrows the card and cuts its lines", async () => {
    await using setup = await cards({
      width: 40,
      notices: [notice(0, { title: "Fix the flaky test in the session list once and for all" })],
    })
    const frame = await setup.frame((frame) => frame.includes("Cache miss"))
    const row = frame.split("\n").find((line) => line.includes("Cache miss"))!
    expect(row.lastIndexOf("┃") - row.indexOf("┃") + 1).toBe(34)
    // Each line is cut at its end; the age and × keep their place.
    expect(row).toContain("┃ Cache miss · 152K… just now ×  ┃")
    expect(frame).toContain("┃ Fix the flaky test in the ses… ┃")
  })

  test("a new notice comes on top; one dismissed in another TUI goes", async () => {
    await using setup = await cards()
    await setup.frame((frame) => frame.includes(TITLE))
    setup.emit({
      type: "pacer.notice.added",
      data: { notice: notice(-1, { verdict: "partial", tokens: 2_000, title: "Newer chat" }) },
    })
    const frame = await setup.frame((frame) => frame.includes("Newer chat"))
    expect(frame.indexOf("Partial cache reuse · 2K tokens not reused")).toBeLessThan(frame.indexOf(TITLE))
    setup.emit({ type: "pacer.notice.dismissed", data: { requestID: "req_-1" } })
    await setup.frame((frame) => !frame.includes("Newer chat") && frame.includes(TITLE))
  })

  test("the ages count while cards show, and a notice past its lifetime goes; nothing ticks while none show", async () => {
    const clock = new ManualClock()
    clock.setTime(NOW)
    const fake = pacerFake()
    fake.status = status("on")
    const setup = await renderPacer({ fake, clock, content: () => <PacerNotices /> })
    await using _ = setup
    await setup.settle()
    expect(setup.pacer.ticking()).toBe(false)
    setup.emit({ type: "pacer.notice.added", data: { notice: notice(0) } })
    await setup.frame((frame) => frame.includes("just now"))
    expect(setup.pacer.ticking()).toBe(true)
    clock.advance(3 * 60_000)
    await setup.frame((frame) => frame.includes("3 min ago"))
    // The lifetime is 15 minutes by default: at 15 the card goes, and with it the clock.
    clock.advance(12 * 60_000 - 1_000)
    await setup.frame((frame) => frame.includes("14 min ago"))
    expect(setup.pacer.ticking()).toBe(true)
    clock.advance(1_000)
    await setup.frame((frame) => !frame.includes("Cache miss"))
    expect(setup.pacer.ticking()).toBe(false)
    // A notice arriving past its lifetime shows no card and starts no clock.
    setup.emit({ type: "pacer.notice.added", data: { notice: notice(1, { at: NOW - 60_000 }) } })
    await until(() => setup.pacer.notices().length === 2, 5_000, "the late notice held")
    await Bun.sleep(20)
    expect(setup.app.captureCharFrame()).not.toContain("Cache miss")
    expect(setup.pacer.ticking()).toBe(false)
  })
})

describe("open and dismiss (section 3)", () => {
  test("a click opens the notice: its chat, the Requests tab on its request with what changed, the notice dismissed", async () => {
    await using setup = await cards({ route: OTHER, notices: [notice(3), notice(5)] })
    await setup.frame((frame) => frame.includes("transcript of ses_other") && frame.includes(TITLE))
    await click(setup, TITLE)
    const frame = await setup.frame((frame) => frame.includes("compared with req_prev"))
    expect(setup.route.data).toEqual({ type: "session", sessionID: CHAT })
    expect(frame).toContain("transcript of ses_chat")
    expect(frame).toContain("Cache miss. The system prompt changed since the step before.")
    expect(frame).toContain("98.1K tokens written again · the miss cost $0.41")
    await until(() => dismissals(setup).length === 1, 5_000, "the dismissal")
    expect(dismissals(setup)).toEqual(["notices/req_3/dismiss"])
    // The other notice stays.
    expect(count(frame, TITLE)).toBe(1)
    // Back from what changed, the cursor is on the request's row.
    setup.app.mockInput.pressEscape()
    await setup.frame(() => selectedRow(setup) === time(3))
  })

  test("<leader>o opens the newest notice", async () => {
    await using setup = await cards({ route: OTHER, notices: [notice(3), notice(5)] })
    await setup.frame((frame) => frame.includes(TITLE))
    setup.app.mockInput.pressKey("x", { ctrl: true })
    setup.app.mockInput.pressKey("o")
    await setup.frame((frame) => frame.includes("compared with req_prev"))
    expect(setup.route.data).toEqual({ type: "session", sessionID: CHAT })
    await until(() => dismissals(setup).length === 1, 5_000, "the dismissal")
    expect(dismissals(setup)).toEqual(["notices/req_3/dismiss"])
  })

  test("a subagent's notice opens the subagent's chat, the one that sent the request", async () => {
    await using setup = await cards({ notices: [notice(3, { sessionID: SUBAGENT, rootID: CHAT })] })
    setup.fake.chats[SUBAGENT] = chat({ sessionID: SUBAGENT })
    setup.fake.requests[SUBAGENT] = [miss(3, { sessionID: SUBAGENT })]
    await setup.frame((frame) => frame.includes(TITLE))
    await click(setup, TITLE)
    await setup.frame(
      (frame) => frame.includes("transcript of ses_subagent") && frame.includes("compared with req_prev"),
    )
    expect(setup.route.data).toEqual({ type: "session", sessionID: SUBAGENT })
  })

  test("the composer open on another tab comes to Requests", async () => {
    await using setup = await cards({ notices: [notice(3)] })
    await setup.frame((frame) => frame.includes(TITLE))
    setup.pacer.openRequests(CHAT)
    await setup.frame((frame) => frame.includes("read/write"))
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => !frame.includes("read/write"))
    await click(setup, TITLE)
    await setup.frame((frame) => frame.includes("compared with req_prev"))
  })

  test("× dismisses it in every TUI", async () => {
    await using setup = await cards({ notices: [notice(3), notice(5)] })
    await setup.frame((frame) => count(frame, TITLE) === 2)
    await click(setup, "×")
    await setup.frame((frame) => count(frame, TITLE) === 1)
    expect(dismissals(setup)).toEqual(["notices/req_3/dismiss"])
    // Nothing opened.
    expect(setup.app.captureCharFrame()).not.toContain("read/write")
    expect(setup.pacer.reveal()).toBeUndefined()
  })

  test("the palette's Dismiss cache notices dismisses all of them, and shows only while cards do", async () => {
    await using setup = await cards({ notices: Array.from({ length: 6 }, (_, index) => notice(index)) })
    await setup.frame((frame) => frame.includes(TITLE))
    expect(setup.palette()).toContain("Dismiss cache notices")
    setup.dispatch("pacer.notices.dismiss")
    await setup.frame((frame) => !frame.includes("Cache miss"))
    await until(() => dismissals(setup).length === 6, 5_000, "six dismissals")
    expect(dismissals(setup).toSorted()).toEqual(
      Array.from({ length: 6 }, (_, index) => `notices/req_${index}/dismiss`).toSorted(),
    )
    await until(() => !setup.palette().includes("Dismiss cache notices"), 5_000, "no palette entry")
  })

  test("behind a dialog the cards wait: <leader>o opens nothing, a click closes the dialog", async () => {
    await using setup = await cards({ route: OTHER, notices: [notice(3)] })
    await setup.frame((frame) => frame.includes(TITLE))
    setup.dialog.replace(() => <text>A dialog over the screen</text>)
    await setup.frame((frame) => frame.includes("A dialog over the screen"))
    setup.app.mockInput.pressKey("x", { ctrl: true })
    setup.app.mockInput.pressKey("o")
    await click(setup, TITLE)
    await setup.frame((frame) => !frame.includes("A dialog over the screen"))
    await Bun.sleep(30)
    expect(setup.route.data).toEqual({ type: "session", sessionID: OTHER })
    expect(dismissals(setup)).toEqual([])
    expect(setup.app.captureCharFrame()).toContain(TITLE)
    // With the dialog gone the key opens it.
    setup.app.mockInput.pressKey("x", { ctrl: true })
    setup.app.mockInput.pressKey("o")
    await setup.frame((frame) => frame.includes("compared with req_prev"))
  })
})

describe("settings (section 4)", () => {
  test("six rows under CLIProxyPacer, with OpenCodePlus's choices and defaults, then Muted models", () => {
    // The cold ask's rows share the heading (settings.test.tsx).
    const notices = settings.filter((setting) => setting.path[0] === "cliproxypacer" && setting.path[1] === "notices")
    expect(notices.every((setting) => setting.category === "CLIProxyPacer")).toBe(true)
    // The seventh, a list, opens its own picker (below).
    expect(notices.map((setting) => setting.title).at(-1)).toBe("Muted models")
    const rows = notices.slice(0, -1)
    const shown = (setting: (typeof rows)[number], value: unknown) =>
      setting.labels?.[setting.values!.indexOf(value)] ?? String(value)
    expect(
      rows.map((setting) => ({
        title: setting.title,
        path: setting.path.join("."),
        choices: setting.values!.map((value) => shown(setting, value)),
        default: shown(setting, setting.default),
      })),
    ).toEqual([
      {
        title: "Cache notices",
        path: "cliproxypacer.notices.enabled",
        choices: ["off", "on"],
        default: "on",
      },
      {
        title: "Cache notices from",
        path: "cliproxypacer.notices.from",
        choices: ["all chats", "this chat and its subagents"],
        default: "all chats",
      },
      {
        title: "Cache notice lifetime",
        path: "cliproxypacer.notices.lifetime",
        choices: ["15 minutes", "30 minutes", "60 minutes", "120 minutes"],
        default: "15 minutes",
      },
      {
        title: "Cache notice minimum",
        path: "cliproxypacer.notices.minimum",
        choices: ["any loss", "1K tokens", "10K tokens", "50K tokens", "100K tokens"],
        default: "any loss",
      },
      {
        title: "Cache notices for",
        path: "cliproxypacer.notices.kinds",
        choices: ["misses and partial reuse", "misses only"],
        default: "misses and partial reuse",
      },
      {
        title: "Opened cache notice disappears",
        path: "cliproxypacer.notices.dismiss",
        choices: ["in every TUI", "only in this TUI"],
        default: "in every TUI",
      },
    ])
    // The cards use the defaults the rows show.
    const defaults = noticeSettings(undefined)
    const used: unknown[] = rows.map((setting) => defaults[setting.path.at(-1) as keyof typeof defaults])
    expect(used).toEqual(rows.map((setting) => setting.default))
  })

  const all = noticeSettings(undefined)
  const visible = (
    notices: PacerNotice[],
    change: Partial<typeof all> = {},
    input: { now?: number; root?: string; dismissed?: Record<string, number> } = {},
  ) =>
    visibleNotices(notices, { ...all, ...change }, { now: NOW, dismissed: {}, ...input }).map(
      (notice) => notice.requestID,
    )

  test("Cache notices off: no card", () => {
    expect(visible([notice(0)], { enabled: false })).toEqual([])
  })

  test("Cache notices from this chat: the shown chat's and its subagents', by their top chat", () => {
    const notices = [
      notice(0),
      notice(1, { sessionID: SUBAGENT, rootID: CHAT }),
      notice(2, { sessionID: OTHER, rootID: OTHER }),
    ]
    expect(visible(notices)).toEqual(["req_0", "req_1", "req_2"])
    expect(visible(notices, { from: "chat" }, { root: CHAT })).toEqual(["req_0", "req_1"])
    expect(visible(notices, { from: "chat" }, { root: OTHER })).toEqual(["req_2"])
    // No chat shown: none.
    expect(visible(notices, { from: "chat" })).toEqual([])
  })

  test("Cache notice lifetime: a notice shows that many minutes after its request", () => {
    const notices = [notice(0, { at: NOW - 14 * 60_000 }), notice(1, { at: NOW - 20 * 60_000 })]
    expect(visible(notices)).toEqual(["req_0"])
    expect(visible(notices, { lifetime: 30 })).toEqual(["req_0", "req_1"])
    // At 15 minutes a 15-minute notice is gone: the last age it shows is 14 min ago.
    expect(visible(notices, { lifetime: 15 }, { now: NOW + 59_999 })).toEqual(["req_0"])
    expect(visible(notices, { lifetime: 15 }, { now: NOW + 60_000 })).toEqual([])
  })

  test("Cache notice minimum: fewer tokens not reused show none; a row without its count counts as any loss", () => {
    const notices = [notice(0, { tokens: 152_340 }), notice(1, { tokens: 9_999 }), notice(2, { tokens: undefined })]
    expect(visible(notices)).toEqual(["req_0", "req_1", "req_2"])
    expect(visible(notices, { minimum: 1_000 })).toEqual(["req_0", "req_1"])
    expect(visible(notices, { minimum: 10_000 })).toEqual(["req_0"])
    expect(visible(notices, { minimum: 100_000 })).toEqual(["req_0"])
  })

  test("Cache notices for misses only: no partial reuse", () => {
    const notices = [notice(0), notice(1, { verdict: "partial" })]
    expect(visible(notices)).toEqual(["req_0", "req_1"])
    expect(visible(notices, { kinds: "misses" })).toEqual(["req_0"])
  })

  test("a notice dismissed in this TUI alone shows no more in it", () => {
    expect(visible([notice(0), notice(1)], {}, { dismissed: { req_0: NOW } })).toEqual(["req_1"])
  })

  test("Cache notices off: nothing is read and no card shows; on again, they are read", async () => {
    await using setup = await cards({ config: { cliproxypacer: { notices: { enabled: false } } } })
    await setup.settle()
    expect(reads(setup)).toEqual([])
    expect(setup.app.captureCharFrame()).not.toContain("Cache miss")
    await setup.configure((draft) => (draft.cliproxypacer = { notices: { enabled: true } }))
    await setup.frame((frame) => frame.includes(TITLE))
    expect(reads(setup)).toHaveLength(1)
    // A notice that comes while they are off is not held.
    await setup.configure((draft) => (draft.cliproxypacer = { notices: { enabled: false } }))
    await setup.frame((frame) => !frame.includes("Cache miss"))
    setup.emit({ type: "pacer.notice.added", data: { notice: notice(-1) } })
    await Bun.sleep(30)
    expect(setup.pacer.notices()).toEqual([])
  })

  test("Cache notices from this chat follow the chat shown", async () => {
    await using setup = await cards({
      config: { cliproxypacer: { notices: { from: "chat" } } },
      notices: [notice(0, { sessionID: OTHER, rootID: OTHER, title: "The other chat" }), notice(1)],
    })
    await setup.frame((frame) => frame.includes("Fix the flaky test"))
    expect(setup.app.captureCharFrame()).not.toContain("The other chat")
    // In the subagent's chat, its top chat's notices still show.
    setup.route.navigate({ type: "session", sessionID: SUBAGENT })
    await setup.frame((frame) => frame.includes("transcript of ses_subagent") && frame.includes("Fix the flaky test"))
    setup.route.navigate({ type: "session", sessionID: OTHER })
    await setup.frame((frame) => frame.includes("The other chat") && !frame.includes("Fix the flaky test"))
  })

  test("a setting changed applies at once to the cards on screen", async () => {
    await using setup = await cards({
      notices: [notice(0), notice(1, { verdict: "partial", tokens: 18_000, title: "Partly reused" })],
    })
    await setup.frame((frame) => frame.includes("Partly reused"))
    await setup.configure((draft) => (draft.cliproxypacer = { notices: { kinds: "misses" } }))
    await setup.frame((frame) => !frame.includes("Partly reused") && frame.includes(TITLE))
    await setup.configure((draft) => (draft.cliproxypacer = { notices: { minimum: 10_000 } }))
    await setup.frame((frame) => frame.includes(TITLE) && frame.includes("Partly reused"))
    await setup.configure((draft) => (draft.cliproxypacer = { notices: { minimum: 50_000 } }))
    await setup.frame((frame) => frame.includes(TITLE) && !frame.includes("Partly reused"))
    await setup.configure((draft) => (draft.cliproxypacer = { notices: { lifetime: 30, enabled: false } }))
    await setup.frame((frame) => !frame.includes("Cache miss") && !frame.includes("Partial cache reuse"))
  })

  test("the Settings dialog shows the rows under CLIProxyPacer and writes this TUI's config; the cards follow", async () => {
    await using setup = await cards({
      height: 60,
      notices: [notice(0), notice(1, { verdict: "partial", tokens: 18_000, title: "Partly reused" })],
    })
    await setup.frame((frame) => frame.includes("Partly reused"))
    setup.dialog.replace(() => <DialogConfig current="cliproxypacer.notices.kinds" />)
    const frame = await setup.frame((frame) => frame.includes("Opened cache notice disappears"))
    const row = (title: string) => frame.split("\n").find((line) => line.includes(title))!
    expect(frame).toContain("CLIProxyPacer")
    expect(row("Cache notices  ")).toMatch(/Cache notices +on/)
    expect(row("Cache notices from")).toMatch(/Cache notices from +all chats/)
    expect(row("Cache notice lifetime")).toMatch(/Cache notice lifetime +15 minutes/)
    expect(row("Cache notice minimum")).toMatch(/Cache notice minimum +any loss/)
    expect(row("Cache notices for")).toMatch(/Cache notices for +misses and partial reuse/)
    expect(row("Opened cache notice disappears")).toMatch(/Opened cache notice disappears +in every TUI/)
    // → on the row it opened at: misses only, written to this TUI's config, and the partial reuse's card goes.
    await until(() => setup.app.renderer.currentFocusedRenderable !== null, 2_000, "the dialog's focus")
    setup.app.mockInput.pressArrow("right")
    // The row being changed shows its value between ‹ ›, as upstream 2.4's settings rows do.
    await setup.frame((frame) => /Cache notices for +(‹ )?misses only/.test(frame))
    expect(setup.config().cliproxypacer).toEqual({ notices: { kinds: "misses" } })
    setup.dialog.clear()
    await setup.frame((frame) => frame.includes("Cache miss · 152K") && !frame.includes("Partly reused"))
  })

  test("Opened cache notice disappears only in this TUI: none sent, kept in this TUI's storage for a day", async () => {
    const config = { cliproxypacer: { notices: { dismiss: "this-tui" as const } } }
    await using setup = await cards({ config, route: OTHER, notices: [notice(3), notice(5)] })
    await using other = await cards({ notices: [notice(3), notice(5)] })
    setup.fake.prompts.req_5 = promptChange(request(5))
    await setup.frame((frame) => count(frame, TITLE) === 2)
    await other.frame((frame) => count(frame, TITLE) === 2)
    const file = path.join(setup.state, "test", "tui", "pacer-notices.json")
    // A dismissal older than a day is dropped at the next one; a younger one is kept.
    await writeFile(
      file,
      JSON.stringify({ dismissed: { req_old: Date.now() - 25 * 3_600_000, req_young: Date.now() - 23 * 3_600_000 } }),
    )
    await click(setup, "×")
    await setup.frame((frame) => count(frame, TITLE) === 1)
    // Opened, the other one goes too.
    await click(setup, TITLE)
    await setup.frame((frame) => frame.includes("compared with req_prev") && !frame.includes("Cache miss"))
    const kept = () => Object.keys(JSON.parse(readFileSync(file, "utf8")).dismissed).toSorted()
    await until(() => kept().length === 3, 5_000, "both kept")
    expect(kept()).toEqual(["req_3", "req_5", "req_young"])
    expect(dismissals(setup)).toEqual([])
    // The service still holds both, and the other TUI shows both.
    expect(setup.pacer.notices().map((notice) => notice.requestID)).toEqual(["req_3", "req_5"])
    expect(count(other.app.captureCharFrame(), TITLE)).toBe(2)
  })
})

// Muted models (section 4; the owner, 2026-11-21: "we need a setting to exclude specific models from providers from
// giving cache misses"): a provider's model whose losses the provider caused show no card.
describe("muted models (section 4)", () => {
  const FLASH = { provider: "commandcode", model: "deepseek-v4.1-flash" }
  const PROVIDER_LOSS = "Nothing sent changed; the provider didn't reuse its cache."
  const PROMPT_CHANGED = "The system prompt changed since the step before."
  /** A notice of Command Code's DeepSeek V4.1 Flash whose loss the provider caused, unless `extra` says otherwise. */
  const flash = (index: number, extra: Partial<PacerNotice> = {}) =>
    notice(index, { ...FLASH, title: `Flash chat ${index}`, causeCode: "provider", cause: PROVIDER_LOSS, ...extra })
  /** Request `index` of the chat on that model, a miss the provider caused. */
  const flashMiss = (index: number) => miss(index, { ...FLASH, cause: "provider", changedPart: undefined })
  const MODELS: PacerModels = {
    items: [
      { id: "deepseek-v4.1-flash", providers: ["commandcode", "opencode-go"] },
      { id: "claude-opus-4-5", providers: ["claude"] },
    ],
  }
  const visible = (notices: PacerNotice[], muted: { provider: string; model: string }[]) =>
    visibleNotices(notices, { ...noticeSettings(undefined), muted }, { now: NOW, dismissed: {} }).map(
      (notice) => notice.requestID,
    )
  const muted = (setup: Setup) => setup.config().cliproxypacer?.notices?.muted

  test("a muted model hides the losses its provider caused, and only those; other models and providers still show", () => {
    expect(noticeSettings(undefined).muted).toEqual([])
    const notices = [
      flash(0),
      flash(1, { causeCode: "unknown", cause: "CLIProxyPacer couldn't tell why: one prompt wasn't kept." }),
      flash(2, { causeCode: undefined, cause: "CLIProxyPacer didn't say why." }),
      // What openforge, CLIProxyPacer or the chat caused.
      flash(3, { causeCode: "prefix-changed", cause: PROMPT_CHANGED }),
      flash(4, { causeCode: "server-layout" }),
      flash(5, { causeCode: "summary-request" }),
      flash(6, { causeCode: "account-changed" }),
      flash(7, { causeCode: "model-changed" }),
      flash(8, { causeCode: "lifetime-changed" }),
      // The same model through another provider, and another model of the same provider.
      flash(9, { provider: "opencode-go" }),
      flash(10, { model: "deepseek-v4.1-pro" }),
      // CLIProxyPacer's names in another case are the same.
      flash(11, { provider: "CommandCode", model: "DeepSeek-V4.1-Flash" }),
    ]
    const all = notices.map((notice) => notice.requestID)
    expect(visible(notices, [])).toEqual(all)
    expect(visible(notices, [FLASH])).toEqual(["req_3", "req_4", "req_5", "req_6", "req_7", "req_8", "req_9", "req_10"])
    // Another muted model leaves this one's cards.
    expect(visible(notices, [{ provider: "commandcode", model: "deepseek-v4.1-pro" }])).toEqual(
      all.filter((id) => id !== "req_10"),
    )
    // A notice without a provider, from a service before notices named it, is never muted.
    const unnamed = { ...flash(0), provider: undefined } as unknown as PacerNotice
    expect(visible([unnamed], [FLASH])).toEqual(["req_0"])
  })

  test("on screen: a muted model's provider loss shows no card; its changed prompt and another provider's loss do", async () => {
    await using setup = await cards({
      config: { cliproxypacer: { notices: { muted: [FLASH] } } },
      notices: [
        flash(0, { title: "Lost by the provider" }),
        flash(1, { title: "Changed by openforge", causeCode: "prefix-changed", cause: PROMPT_CHANGED }),
        flash(2, { title: "Through OpenCode Go", provider: "opencode-go" }),
      ],
    })
    const frame = await setup.frame(
      (frame) => frame.includes("Changed by openforge") && frame.includes("Through OpenCode Go"),
    )
    expect(frame).not.toContain("Lost by the provider")
    expect(count(frame, "Cache miss")).toBe(2)
  })

  test("in the Requests tab the mute key mutes the model of the request a card opened at; again, it unmutes it", async () => {
    await using setup = await cards({
      route: OTHER,
      requests: Array.from({ length: 8 }, (_, index) => (index === 3 ? flashMiss(3) : request(index))),
      notices: [
        flash(3, { title: "Lost by the provider" }),
        flash(5, { title: "Lost again" }),
        flash(6, { title: "Changed by openforge", causeCode: "prefix-changed", cause: PROMPT_CHANGED }),
      ],
    })
    await setup.frame((frame) => frame.includes("Lost again"))
    await click(setup, "Lost by the provider")
    // On the card's request, what changed shows, and the key with it.
    await setup.frame((frame) => frame.includes(`Cache miss. ${PROVIDER_LOSS}`) && frame.includes("mute model m"))
    setup.app.mockInput.pressKey("m")
    await setup.frame((frame) => frame.includes("unmute model m") && frame.includes("Muted Command Code"))
    // The toast's text, wrapped on its two lines.
    expect(setup.app.captureCharFrame()).toContain("Muted Command Code deepseek-v4.1-flash: a cache")
    expect(setup.app.captureCharFrame()).toContain("miss the provider caused shows no card")
    expect(muted(setup)).toEqual([FLASH])
    // The toast lies over the cards until it is clicked away.
    await click(setup, "Muted Command Code")
    const frame = await setup.frame((frame) => !frame.includes("Muted Command Code") && frame.includes("Cache miss"))
    expect(frame).not.toContain("Lost again")
    expect(frame).toContain("Changed by openforge")
    // The tab still lists the request, with its cause; the key there unmutes it, and the card is back.
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => frame.includes("provider's fault") && selectedRow(setup) === time(3))
    setup.app.mockInput.pressKey("m")
    await setup.frame((frame) => frame.includes("Unmuted Command Code deepseek-v4.1-flash: its cache"))
    expect(muted(setup)).toEqual([])
    await click(setup, "Unmuted Command Code")
    await setup.frame((frame) => frame.includes("Lost again") && frame.includes("mute model m"))
    expect(setup.app.captureCharFrame()).not.toContain("unmute model")
  })

  test("the key shows in the tab's hints on a request with a provider, and mutes the row under the cursor", async () => {
    await using setup = await cards({
      notices: [],
      requests: [flashMiss(0), request(1)],
    })
    setup.pacer.openRequests(CHAT)
    await setup.frame((frame) => frame.includes("read/write"))
    const hints = await setup.frame((frame) => frame.includes("help ?"))
    expect(hints).toContain("go to enter  what changed ctrl+enter  show misses ctrl+a  mute model m  help ?")
    setup.app.mockInput.pressKey("m")
    await until(() => muted(setup)?.length === 1, 5_000, "muted")
    expect(muted(setup)).toEqual([FLASH])
    // The next row is another model's.
    setup.app.mockInput.pressArrow("down")
    await setup.frame(() => selectedRow(setup) === time(1))
    setup.app.mockInput.pressKey("m")
    await until(() => muted(setup)?.length === 2, 5_000, "both muted")
    expect(muted(setup)).toEqual([FLASH, { provider: "claude", model: "claude-opus-4-5" }])
  })

  test("Settings › CLIProxyPacer › Muted models lists the muted ones to unmute, and the models CLIProxyPacer serves to mute", async () => {
    await using setup = await cards({
      height: 60,
      config: { cliproxypacer: { notices: { muted: [FLASH] } } },
      models: MODELS,
      notices: [flash(0, { title: "Lost by the provider" })],
    })
    await until(() => setup.pacer.models() !== undefined, 5_000, "the models read")
    setup.dialog.replace(() => <DialogConfig current="cliproxypacer.notices.muted" />)
    await setup.frame((frame) => /Muted models +Command Code deepseek-v4\.1-flash/.test(frame))
    await until(() => setup.app.renderer.currentFocusedRenderable !== null, 2_000, "the dialog's focus")
    setup.app.mockInput.pressEnter()
    const list = await setup.frame((frame) => frame.includes("OpenCode Go") && frame.includes("unmute enter"))
    // The muted one first; then each model CLIProxyPacer serves, under its provider, the muted one marked.
    const lines = list.split("\n").map((line) => line.replace(/[┃│]/g, "").trim())
    const rows = lines.slice(lines.findIndex((line) => line === "Muted"))
    expect(rows.slice(0, 10)).toEqual([
      "Muted",
      expect.stringMatching(/^Command Code deepseek-v4\.1-flash +muted$/),
      "",
      "Claude",
      "claude-opus-4-5",
      "",
      "Command Code",
      expect.stringMatching(/^deepseek-v4\.1-flash +muted$/),
      "",
      "OpenCode Go",
    ])
    // Enter on the muted one unmutes it: it leaves Muted, and its card shows once Settings closes.
    setup.app.mockInput.pressEnter()
    await until(() => muted(setup)?.length === 0, 5_000, "unmuted")
    await setup.frame((frame) => !/^ *Muted *$/m.test(frame) && !/ muted *$/m.test(frame))
    // Enter on a model CLIProxyPacer serves mutes it.
    await setup.frame((frame) => frame.includes("mute enter"))
    setup.app.mockInput.pressEnter()
    await until(() => muted(setup)?.length === 1, 5_000, "muted")
    expect(muted(setup)).toEqual([{ provider: "claude", model: "claude-opus-4-5" }])
    // Esc goes back to Settings, at the row, which names it.
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => /Muted models +Claude claude-opus-4-5/.test(frame))
    setup.dialog.clear()
    await setup.frame((frame) => frame.includes("Lost by the provider"))
  })

  test("the Settings row says none, the one muted, or how many; Enter opens it, ←/→ leave it as it is", async () => {
    await using setup = await cards({ height: 60, notices: [] })
    setup.dialog.replace(() => <DialogConfig current="cliproxypacer.notices.muted" />)
    await setup.frame((frame) => /Muted models +none/.test(frame) && frame.includes("open enter"))
    await until(() => setup.app.renderer.currentFocusedRenderable !== null, 2_000, "the dialog's focus")
    setup.app.mockInput.pressArrow("right")
    setup.app.mockInput.pressArrow("left")
    await Bun.sleep(30)
    expect(setup.config().cliproxypacer).toBeUndefined()
    // The row above steps through its values.
    setup.app.mockInput.pressArrow("up")
    await setup.frame((frame) => frame.includes("change ←/→") && !frame.includes("open enter"))
    await setup.configure(
      (draft) =>
        (draft.cliproxypacer = { notices: { muted: [FLASH, { provider: "claude", model: "claude-opus-4-5" }] } }),
    )
    await setup.frame((frame) => /Muted models +2 models/.test(frame))
  })
})

describe("without CLIProxyPacer", () => {
  test("nothing is read and nothing shows", async () => {
    await using setup = await cards({ state: "unset" })
    await setup.settle()
    expect(reads(setup)).toEqual([])
    setup.emit({ type: "pacer.notice.added", data: { notice: notice(0) } })
    await Bun.sleep(30)
    expect(setup.app.captureCharFrame()).not.toContain("Cache miss")
    expect(setup.palette()).toEqual([])
  })

  test("the notices go when CLIProxyPacer is no longer set up", async () => {
    await using setup = await cards()
    await setup.frame((frame) => frame.includes(TITLE))
    setup.emit({ type: "pacer.status", data: { status: status("unset") } })
    await setup.frame((frame) => !frame.includes("Cache miss"))
    expect(colorOf(setup.app, TITLE)).toBeUndefined()
  })
})
