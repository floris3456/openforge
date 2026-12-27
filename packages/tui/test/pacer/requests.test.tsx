/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { heapStats } from "bun:jsc"
import type { PacerRequest, SessionMessageInfo } from "@opencode/client"
import { TextAttributes, TextRenderable, type Renderable } from "@opentui/core"
import { Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useRoute } from "../../src/context/route"
import { usePacerSession } from "../../src/pacer/jump"
import { Composer } from "../../src/routes/session/composer"
import { recordFrames, type RecordedFrame } from "../fixture/frames"
import { until } from "../fixture/wait"
import {
  CHAT,
  chat,
  miss,
  NOW,
  OTHER,
  pacerFake,
  promptChange,
  renderPacer,
  request,
  status,
  step,
  styleOf,
  SUBAGENT,
  Toolbar,
  webCall,
} from "./fixture"

// Section 7 of spec cliproxypacer-step-1 and its Proof and Benchmarks: the Requests tab, what changed, no flicker.
// The fake service answers the pacer routes in 300 ms, as a CPP across the internet does; the tab must not wait on
// it. Every frame the renderer draws is recorded and checked, not only the last.

const FAR = 300
/** A closed tab's list is read again at most this often. */
const CLOSED = 5_000
const KIND = /(\d\d:\d\d:\d\d) {2}(step|ping|title|compaction|explore|search)\b/

/** The times of the request rows a frame shows, top to bottom. */
function rowsOf(frame: string) {
  return frame.split("\n").flatMap((line) => line.match(KIND)?.[1] ?? [])
}

const time = (index: number) => {
  const date = new Date(NOW - index * 1000)
  return [date.getHours(), date.getMinutes(), date.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":")
}

/** The session route's part the tab needs: the composer under a transcript, the toolbar while it is closed. */
function Session(props: { sessionID: string; moves: string[] }) {
  const [composer, setComposer] = createStore({ open: false, tab: undefined as string | undefined })
  usePacerSession({
    sessionID: props.sessionID,
    ready: () => true,
    open: () => setComposer({ open: true, tab: "requests" }),
    jump: (messageID) => props.moves.push(`${props.sessionID} ${messageID}`),
    bottom: () => props.moves.push(`${props.sessionID} end`),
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
      <Show when={!composer.open}>
        <Toolbar sessionID={props.sessionID} />
      </Show>
    </box>
  )
}

async function requestsTab(
  input: {
    requests?: PacerRequest[]
    state?: Parameters<typeof status>[0]
    delay?: number
    providerID?: string
    messages?: SessionMessageInfo[]
    older?: SessionMessageInfo[]
    prompts?: Record<string, ReturnType<typeof promptChange>>
    width?: number
    height?: number
    /** CPP is far from the start, the first pages too. */
    far?: boolean
  } = {},
) {
  const fake = pacerFake({ delay: input.far ? FAR : 0 })
  Object.assign(fake.prompts, input.prompts)
  fake.status = status(input.state ?? "on")
  fake.chats[CHAT] = chat()
  fake.chats[SUBAGENT] = chat({ sessionID: SUBAGENT })
  fake.requests[CHAT] = input.requests ?? Array.from({ length: 20 }, (_, index) => request(index))
  const moves: string[] = []
  const setup = await renderPacer({
    fake,
    width: input.width ?? 120,
    height: input.height ?? 30,
    sessions: {
      [CHAT]: { providerID: input.providerID ?? "cliproxypacer", messages: input.messages, older: input.older },
      [SUBAGENT]: {
        providerID: "cliproxypacer",
        parentID: CHAT,
        messages: [step("msg_sub", { created: NOW - 5_000, proxyRequestID: "req_sub" })],
      },
      // A chat on another provider: it has no Requests tab.
      [OTHER]: { providerID: "anthropic" },
    },
    content: () => {
      const route = useRoute()
      return (
        <Show when={route.data.type === "session" ? route.data.sessionID : undefined} keyed>
          {(sessionID) => <Session sessionID={sessionID} moves={moves} />}
        </Show>
      )
    },
  })
  // The page of both filters is read when the chat is shown; only then is the far CPP slow.
  if ((input.state === undefined || input.state === "on") && (input.providerID === undefined || input.messages))
    await until(
      () => setup.pacer.page(CHAT, "all") !== undefined && setup.pacer.page(CHAT, "misses") !== undefined,
      5_000,
      "both first pages held",
    )
  fake.delay = input.delay ?? FAR
  return { ...setup, fake, moves }
}

type Setup = Awaited<ReturnType<typeof requestsTab>>

/** The toolbar's cache item: its countdown goes on as a test moves the clock. */
const WARM = /warm \d+:\d\d/

/** Opens the composer at the Requests tab with a click on the toolbar's cache item, as the spec's second way. */
async function clickCacheItem(setup: Setup) {
  const frame = await setup.frame((frame) => WARM.test(frame))
  const lines = frame.split("\n")
  const row = lines.findIndex((line) => WARM.test(line))
  await setup.app.mockMouse.click(lines[row]!.search(WARM) + 2, row)
}

/** Every frame drawn is one of the finished `states`, and none went unread. */
function finished(
  recorder: { readonly frames: readonly RecordedFrame[]; readonly missed: number },
  states: ((frame: string) => boolean)[],
) {
  expect(recorder.missed).toBe(0)
  expect(recorder.frames.length).toBeGreaterThan(0)
  const unfinished = recorder.frames.filter((frame) => !states.some((state) => state(frame.text)))
  expect(unfinished.map((frame) => frame.text)).toEqual([])
}

const closed = (frame: string) => WARM.test(frame) && rowsOf(frame).length === 0
const list = (rows: string[]) => (frame: string) => rowsOf(frame).join(" ") === rows.join(" ")
const range = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => time(from + index))

describe("opening the tab", () => {
  test("draws the held first page within 100 ms of the click, reading nothing, on every frame", async () => {
    await using setup = await requestsTab()
    using recorder = recordFrames(setup.app)
    const start = performance.now()
    await clickCacheItem(setup)
    const frame = await setup.frame((frame) => rowsOf(frame).length > 0)
    const drawn = recorder.frames.find((frame) => rowsOf(frame.text).length > 0)!
    console.log(
      `Requests tab: first page on screen ${(drawn.at - start).toFixed(1)} ms after the click (CPP at ${FAR} ms)`,
    )
    expect(drawn.at - start).toBeLessThan(100)
    expect(setup.fake.since(start)).toEqual([])
    expect(rowsOf(frame)).toEqual(range(0, 6))
    expect(frame).toContain("Requests")
    finished(recorder, [closed, list(range(0, 6))])
  })

  test("→ from the tab before it draws the held page within 100 ms of the key", async () => {
    await using setup = await requestsTab()
    // Down from the prompt opens the footer at Subagents; → → reaches Requests.
    setup.pacer.openRequests(CHAT)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => rowsOf(frame).length === 0)
    using recorder = recordFrames(setup.app)
    const start = performance.now()
    setup.app.mockInput.pressArrow("right")
    await setup.frame((frame) => rowsOf(frame).length > 0)
    const drawn = recorder.frames.find((frame) => rowsOf(frame.text).length > 0)!
    console.log(`Requests tab: first page on screen ${(drawn.at - start).toFixed(1)} ms after → (CPP at ${FAR} ms)`)
    expect(drawn.at - start).toBeLessThan(100)
    expect(setup.fake.since(start)).toEqual([])
  })

  test("the tab comes after Terminals' place, last", async () => {
    await using setup = await requestsTab()
    await clickCacheItem(setup)
    const frame = await setup.frame((frame) => rowsOf(frame).length > 0)
    expect(frame).toMatch(/Subagents +Shell +Requests/)
  })
})

describe("the list", () => {
  test("Ctrl+A switches to the misses and back at once, from the held pages, on every frame", async () => {
    const requests = Array.from({ length: 20 }, (_, index) => (index % 4 === 1 ? miss(index) : request(index)))
    await using setup = await requestsTab({ requests })
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    using recorder = recordFrames(setup.app)
    const start = performance.now()
    setup.app.mockInput.pressKey("a", { ctrl: true })
    const misses = [1, 5, 9, 13, 17].map(time)
    await setup.frame(list(misses))
    const drawn = recorder.frames.find((frame) => list(misses)(frame.text))!
    console.log(`Ctrl+A: misses on screen ${(drawn.at - start).toFixed(1)} ms after the key`)
    expect(drawn.at - start).toBeLessThan(100)
    setup.app.mockInput.pressKey("a", { ctrl: true })
    await setup.frame(list(range(0, 6)))
    // No page was read for either: the only reads are what changed, ahead, for the row under the cursor.
    expect(setup.fake.since(start).filter((call) => !call.path.startsWith("prompt/"))).toEqual([])
    finished(recorder, [list(range(0, 6)), list(misses)])
    expect(setup.app.captureCharFrame()).toContain("show misses")
  })

  test("scrolling to the end reads the next page; rows keep their place and height on every frame", async () => {
    await using setup = await requestsTab({ requests: Array.from({ length: 120 }, (_, index) => request(index)) })
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    using recorder = recordFrames(setup.app)
    for (let index = 0; index < 45; index++) setup.app.mockInput.pressArrow("down")
    await setup.frame((frame) => rowsOf(frame).at(-1) === time(45))
    // Where the selection rests, the request's own text is read as well, before or after the page.
    expect(setup.fake.calls.findLast((call) => call.path === `chat/${CHAT}/requests`)).toMatchObject({
      query: { filter: "all", cursor: "req_49" },
    })
    // The next page arrives while the list shows rows 40 to 45: nothing on screen moves.
    await until(() => setup.pacer.page(CHAT, "all")!.items.length === 100, 5_000, "the second page")
    for (let index = 0; index < 10; index++) setup.app.mockInput.pressArrow("down")
    await setup.frame((frame) => rowsOf(frame).at(-1) === time(55))
    // Every frame shows six consecutive rows.
    expect(recorder.missed).toBe(0)
    const windows = recorder.frames.map((frame) => rowsOf(frame.text))
    for (const rows of windows) {
      expect(rows).toHaveLength(6)
      const first = range(0, 120).indexOf(rows[0]!)
      expect(rows).toEqual(range(first, first + 6))
    }
  })

  test("a new request adds its row at the top without moving the selection, and the list read again keeps its rows", async () => {
    await using setup = await requestsTab({ delay: FAR })
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    setup.app.mockInput.pressArrow("down")
    setup.app.mockInput.pressArrow("down")
    await setup.frame(() => selectedTime(setup) === time(2))
    using recorder = recordFrames(setup.app)
    // A new request at CPP: the notice comes, the page is read again in 300 ms.
    setup.fake.requests[CHAT] = [request(-1), ...setup.fake.requests[CHAT]!]
    const start = performance.now()
    setup.emit({ type: "pacer.requests.updated", data: { sessionID: CHAT } })
    await setup.frame((frame) => rowsOf(frame)[0] === time(-1))
    const swapped = recorder.frames.find((frame) => rowsOf(frame.text)[0] === time(-1))!
    // The old rows stayed on screen through the read.
    expect(swapped.at - start).toBeGreaterThanOrEqual(FAR - 5)
    finished(recorder, [list(range(0, 6)), list(range(-1, 5))])
    // The selection holds its request on every frame.
    for (const frame of recorder.frames) expect(selected(frame)).toBe(time(2))
  })

  test("the columns hold while rows arrive; one with a longer value is cut until the tab opens again or the window resizes", async () => {
    await using setup = await requestsTab({ delay: 20, width: 100 })
    await clickCacheItem(setup)
    const before = await setup.frame((frame) => rowsOf(frame).length > 0)
    const header = (frame: string) => frame.split("\n").find((line) => /time +kind/.test(line))
    const line = (frame: string, at: string) => frame.split("\n").find((text) => text.includes(at))
    const longer = { model: "claude-sonnet-4-5-20250929", account: "claude-apikey-2" }
    {
      using recorder = recordFrames(setup.app)
      setup.fake.requests[CHAT] = [request(-1, longer), ...setup.fake.requests[CHAT]!]
      setup.emit({ type: "pacer.requests.updated", data: { sessionID: CHAT } })
      await setup.frame((frame) => rowsOf(frame)[0] === time(-1))
      await setup.settle()
      expect(recorder.missed).toBe(0)
      // On every frame the header and the rows held before stay where they were, cell for cell.
      for (const frame of recorder.frames) {
        expect(header(frame.text)).toBe(header(before)!)
        for (const at of range(0, 5)) expect(line(frame.text, at)).toBe(line(before, at)!)
      }
    }
    const cut = line(setup.app.captureCharFrame(), time(-1))!
    expect(cut).toContain("claude-sonnet-…")
    expect(cut).not.toContain(longer.account)
    // Opened again, the columns fit it.
    setup.app.mockInput.pressArrow("up")
    await setup.frame((frame) => rowsOf(frame).length === 0)
    await clickCacheItem(setup)
    const again = await setup.frame((frame) => rowsOf(frame).length > 0)
    expect(line(again, time(-1))).toContain(longer.model)
    expect(line(again, time(-1))).toContain(longer.account)
    expect(header(again)).not.toBe(header(before))
    // A narrower window sizes them again, to its width.
    setup.app.resize(80, 30)
    const narrow = await setup.frame((frame) => rowsOf(frame).length > 0 && !frame.includes(longer.model))
    expect(header(narrow)).toMatch(/time +kind +account +read\/write +verdict +cost/)
    expect(line(narrow, time(-1))).toContain(longer.account)
  })

  test("opened with no rows yet, the columns are sized to the first rows that arrive", async () => {
    await using setup = await requestsTab({ requests: [], delay: 20, width: 100 })
    await clickCacheItem(setup)
    await setup.frame((frame) => frame.includes("No requests yet"))
    setup.fake.requests[CHAT] = [request(0, { model: "claude-sonnet-4-5-20250929", account: "claude-apikey-2" })]
    setup.emit({ type: "pacer.requests.updated", data: { sessionID: CHAT } })
    const frame = await setup.frame((frame) => rowsOf(frame).length === 1)
    expect(frame).toContain("claude-sonnet-4-5-20250929  claude-apikey-2")
  })

  test("a call of CPP's web tools is a row of the chat, as search (spec cliproxypacer-step-2, section 4)", async () => {
    const search = request(0, {
      kind: "search",
      model: "web_search",
      provider: "exa",
      account: "exa-1",
      tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
      cost: 0.005 as PacerRequest["cost"],
      verdict: undefined,
    })
    await using setup = await requestsTab({
      requests: [search, ...Array.from({ length: 5 }, (_, index) => request(index + 1))],
      width: 100,
    })
    await clickCacheItem(setup)
    const frame = await setup.frame((frame) => rowsOf(frame).length === 6)
    const row = frame.split("\n").find((line) => line.includes(time(0)))!
    expect(row).toMatch(new RegExp(`${time(0)} {2}search +web_search +exa-1 +0/0 +\\$0\\.005`))
  })

  test("watched from the newest row, new requests come in under the cursor on the top line, past the six rows", async () => {
    // Found live: a cursor left on the newest row was pushed down by each new request until the view followed it
    // off the top, and the newest requests stopped showing.
    await using setup = await requestsTab({ delay: 20 })
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0 && selectedTime(setup) === time(0))
    {
      // Spans are read from the recorded frames only: reading them while the renderer draws one fails.
      using recorder = recordFrames(setup.app)
      for (const index of [-1, -2, -3, -4, -5, -6, -7]) {
        setup.fake.requests[CHAT] = [request(index), ...setup.fake.requests[CHAT]!]
        setup.emit({ type: "pacer.requests.updated", data: { sessionID: CHAT } })
        await setup.frame((frame) => rowsOf(frame)[0] === time(index))
      }
      await setup.settle()
      // On every frame the six rows are the newest and the selection is the top one.
      finished(
        recorder,
        [-1, -2, -3, -4, -5, -6, -7].map((index) => list(range(index, index + 6))),
      )
      for (const frame of recorder.frames) expect(selected(frame)).toBe(rowsOf(frame.text)[0])
    }
    expect(rowsOf(setup.app.captureCharFrame())).toEqual(range(-7, -1))
    await setup.frame(() => selectedTime(setup) === time(-7))
    // Moved off the newest row, the selection holds its request.
    setup.app.mockInput.pressArrow("down")
    await setup.frame(() => selectedTime(setup) === time(-6))
    setup.fake.requests[CHAT] = [request(-8), ...setup.fake.requests[CHAT]!]
    setup.emit({ type: "pacer.requests.updated", data: { sessionID: CHAT } })
    await setup.frame((frame) => rowsOf(frame)[0] === time(-8))
    await setup.settle()
    await setup.frame(() => selectedTime(setup) === time(-6))
    // Back on the newest row, what changed and Esc come back to that row, not to one that came meanwhile.
    setup.app.mockInput.pressArrow("up")
    setup.app.mockInput.pressArrow("up")
    await setup.frame(() => selectedTime(setup) === time(-8))
    setup.app.mockInput.pressEnter({ ctrl: true })
    await setup.frame((frame) => frame.includes("CLIProxyPacer has no record of this request"))
    setup.fake.requests[CHAT] = [request(-9), ...setup.fake.requests[CHAT]!]
    setup.emit({ type: "pacer.requests.updated", data: { sessionID: CHAT } })
    await until(() => setup.pacer.page(CHAT, "all")!.items[0]!.id === "req_-9", 5_000)
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => rowsOf(frame)[0] === time(-9))
    await setup.settle()
    await setup.frame(() => selectedTime(setup) === time(-8))
  })

  test("back from what changed on the newest row, new requests come in under the cursor again", async () => {
    // Found live (round 5): after Ctrl+Enter and Esc on the newest row, the next request pushed the cursor down, as
    // what changed holds the row it was opened on.
    await using setup = await requestsTab({ delay: 20 })
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0 && selectedTime(setup) === time(0))
    setup.app.mockInput.pressEnter({ ctrl: true })
    await setup.frame((frame) => frame.includes("CLIProxyPacer has no record of this request"))
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => rowsOf(frame).length > 0 && selectedTime(setup) === time(0))
    using recorder = recordFrames(setup.app)
    setup.fake.requests[CHAT] = [request(-1), ...setup.fake.requests[CHAT]!]
    setup.emit({ type: "pacer.requests.updated", data: { sessionID: CHAT } })
    await setup.frame((frame) => rowsOf(frame)[0] === time(-1))
    await setup.settle()
    finished(recorder, [list(range(0, 6)), list(range(-1, 5))])
    for (const frame of recorder.frames) expect(selected(frame)).toBe(rowsOf(frame.text)[0])
  })
})

describe("what changed", () => {
  const requests = [request(0), miss(1), request(2), request(3)]

  test("Ctrl+Enter on a held miss shows it in place of the list within 100 ms; Esc goes back on the same row", async () => {
    await using setup = await requestsTab({ requests, prompts: { req_1: promptChange(miss(1)) } })
    // The miss in the held page was read ahead.
    await until(() => setup.pacer.held("req_1") !== undefined, 5_000, "what changed read ahead")
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    setup.app.mockInput.pressArrow("down")
    await setup.frame(() => selectedTime(setup) === time(1))
    using recorder = recordFrames(setup.app)
    const start = performance.now()
    setup.app.mockInput.pressEnter({ ctrl: true })
    const detail = await setup.frame((frame) => frame.includes("compared with req_prev"))
    const drawn = recorder.frames.find((frame) => frame.text.includes("compared with req_prev"))!
    console.log(`What changed: on screen ${(drawn.at - start).toFixed(1)} ms after Ctrl+Enter (CPP at ${FAR} ms)`)
    expect(drawn.at - start).toBeLessThan(100)
    expect(setup.fake.since(start)).toEqual([])
    expect(detail).toContain("Cache miss. The system prompt changed since the step before.")
    expect(detail).toContain("98.1K tokens written again · the miss cost $0.41")
    expect(detail).toContain("changed  system     messages[0].content[0]  12.3K chars  You are openforge")
    expect(detail).toContain("45 unchanged")
    expect(rowsOf(detail)).toEqual([])
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => rowsOf(frame).length > 0)
    expect(selectedTime(setup)).toBe(time(1))
    // The same key goes there and back too.
    setup.app.mockInput.pressEnter({ meta: true })
    await setup.frame((frame) => frame.includes("compared with req_prev"))
    setup.app.mockInput.pressEnter({ meta: true })
    await setup.frame((frame) => rowsOf(frame).length > 0)
    expect(selectedTime(setup)).toBe(time(1))
    const isDetail = (frame: string) => frame.includes("compared with req_prev") && frame.includes("45 unchanged")
    finished(recorder, [list(range(0, 4)), isDetail])
  })

  test("Ctrl+Enter on a row not held keeps the list until it is, then shows it in one frame", async () => {
    // Row 2, a hit, isn't read ahead before the cursor reaches it.
    await using setup = await requestsTab({
      requests,
      prompts: { req_2: promptChange(request(2), { comparedWith: undefined }) },
    })
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    using recorder = recordFrames(setup.app)
    setup.app.mockInput.pressArrow("down")
    setup.app.mockInput.pressArrow("down")
    const start = performance.now()
    setup.app.mockInput.pressEnter({ ctrl: true })
    await setup.frame((frame) => frame.includes("compared with no earlier request"))
    const drawn = recorder.frames.find((frame) => frame.text.includes("compared with no earlier request"))!
    expect(drawn.at - start).toBeGreaterThanOrEqual(FAR - 5)
    finished(recorder, [list(range(0, 4)), (frame) => frame.includes("compared with no earlier request")])
    expect(setup.fake.calls.filter((call) => call.path === "prompt/req_2")).toHaveLength(1)
  })

  test("opening the tab and Ctrl+Enter at once draws what changed for the newest row within 100 ms, CPP at 300 ms from the start", async () => {
    // Found live: the first Ctrl+Enter on the newest row, a hit, waited for its read: only misses were read ahead,
    // and the tab opens on the newest row.
    const many = [request(0), ...Array.from({ length: 9 }, (_, index) => miss(index + 1))]
    await using setup = await requestsTab({ requests: many, far: true, prompts: { req_0: promptChange(request(0)) } })
    // Read with the first pages, at once: not behind the misses read ahead, three at a time.
    await until(() => setup.pacer.held("req_0") !== undefined, FAR + 200, "the newest row read ahead")
    using recorder = recordFrames(setup.app)
    const start = performance.now()
    await clickCacheItem(setup)
    setup.app.mockInput.pressEnter({ ctrl: true })
    const detail = await setup.frame((frame) => frame.includes("compared with req_prev"))
    const drawn = recorder.frames.find((frame) => frame.text.includes("compared with req_prev"))!
    console.log(
      `What changed: on screen ${(drawn.at - start).toFixed(1)} ms after the click and Ctrl+Enter (CPP at ${FAR} ms)`,
    )
    expect(drawn.at - start).toBeLessThan(100)
    expect(setup.fake.since(start)).toEqual([])
    expect(detail).toContain("hit")
    expect(detail).toContain("45 unchanged")
    finished(recorder, [closed, list(range(0, 6)), (frame) => frame.includes("compared with req_prev")])
  })

  // The owner, 27 Dec 2026: "CPP is just generally very slow". Each open TUI read what changed for every new request of
  // the chat it showed, though nobody looked (task hezvctsznnse).
  test("nothing is read ahead in a terminal without the focus, however many requests come; focused again, what it lacks", async () => {
    await using setup = await requestsTab({ requests: [request(0), miss(1)], delay: 0 })
    const reads = () => setup.fake.calls.filter((call) => call.path.startsWith("prompt/")).map((call) => call.path)
    await until(() => reads().length === 2, 5_000, "the first page's read ahead")
    setup.app.renderer.emit("blur")
    setup.fake.calls.length = 0
    for (let n = 1; n <= 12; n++) {
      setup.fake.requests[CHAT] = [n % 3 ? request(-n) : miss(-n), ...setup.fake.requests[CHAT]!]
      setup.emit({ type: "pacer.requests.updated", data: { sessionID: CHAT } })
      setup.clock.advance(5_000)
      await until(() => setup.pacer.page(CHAT, "all")!.items[0]!.id === `req_${-n}`, 5_000, `request ${n}`)
    }
    await setup.settle()
    expect(reads()).toEqual([])
    setup.app.renderer.emit("focus")
    // The misses that came; the newest, where the tab opens, is one.
    const wanted = ["req_-12", "req_-3", "req_-6", "req_-9"].map((id) => `prompt/${id}`)
    await until(() => reads().length >= wanted.length, 5_000, "what changed read ahead")
    await setup.settle()
    expect(reads().toSorted()).toEqual(wanted.toSorted())
  })

  test("read ahead before CPP stored its prompt, the newest row isn't held as not kept: Ctrl+Enter reads it again", async () => {
    // CPP may store a prompt just after its request's row, and the newest row is read ahead as soon as it is listed.
    await using setup = await requestsTab({
      requests,
      delay: 0,
      prompts: { req_0: promptChange(request(0), { kept: "none", items: [] }) },
    })
    const reads = () => setup.fake.calls.filter((call) => call.path === "prompt/req_0")
    await until(() => reads().some((call) => call.done !== undefined), 5_000, "the newest row read ahead")
    await setup.settle()
    expect(setup.pacer.held("req_0")).toBeUndefined()
    setup.fake.prompts.req_0 = promptChange(request(0))
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    // The cursor coming back to it doesn't read it again: only asking does.
    setup.app.mockInput.pressArrow("down")
    setup.app.mockInput.pressArrow("up")
    await setup.settle()
    expect(reads()).toHaveLength(1)
    setup.app.mockInput.pressEnter({ ctrl: true })
    const frame = await setup.frame((frame) => frame.includes("compared with req_prev"))
    expect(frame).toContain("45 unchanged")
    expect(frame).not.toContain("prompt no longer kept")
    expect(reads()).toHaveLength(2)
  })

  test("Ctrl+Enter while the newest row is read ahead waits for that read, and shows its answer whatever it is", async () => {
    await using setup = await requestsTab({
      requests,
      far: true,
      prompts: { req_0: promptChange(request(0), { kept: "none", items: [] }) },
    })
    const reads = () => setup.fake.calls.filter((call) => call.path === "prompt/req_0")
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    expect(reads().map((call) => call.done)).toEqual([undefined])
    setup.app.mockInput.pressEnter({ ctrl: true })
    const frame = await setup.frame((frame) => frame.includes("prompt no longer kept"))
    expect(frame).toContain("compared with req_prev")
    expect(reads()).toHaveLength(1)
  })

  test("prompt no longer kept", async () => {
    await using setup = await requestsTab({
      requests,
      delay: 0,
      prompts: { req_1: promptChange(miss(1), { kept: "none", items: [] }) },
    })
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    setup.app.mockInput.pressArrow("down")
    setup.app.mockInput.pressEnter({ ctrl: true })
    const frame = await setup.frame((frame) => frame.includes("prompt no longer kept"))
    expect(frame).toContain("compared with req_prev")
  })

  test("the items scroll, and the footer grows to at most half the window", async () => {
    const items = Array.from({ length: 40 }, (_, index) => ({
      path: `messages[${index}]`,
      kind: "result",
      summary: `item ${index}`,
      chars: 10,
      change: "new" as const,
      error: false,
    }))
    await using setup = await requestsTab({
      requests,
      delay: 0,
      height: 30,
      prompts: { req_1: promptChange(miss(1), { items }) },
    })
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    setup.app.mockInput.pressArrow("down")
    setup.app.mockInput.pressEnter({ ctrl: true })
    const frame = await setup.frame((frame) => frame.includes("item 0"))
    // Half of 30 rows: the composer, its tab bar and hints included, takes at most 15.
    const composer = frame.split("\n").filter((line) => line.includes("┃"))
    expect(composer.length).toBeLessThanOrEqual(15)
    expect(frame).not.toContain("item 20")
    for (let index = 0; index < 40; index++) setup.app.mockInput.pressArrow("down")
    const end = await setup.frame((frame) => frame.includes("45 unchanged"))
    expect(end).toContain("item 39")
    expect(end).not.toContain("item 0 ")
  })
})

// Spec cliproxypacer-cache-notices, section 3: a cache notice opens its chat's Requests tab on its request, showing
// what changed, from outside the tab.
describe("a request asked for from outside the tab", () => {
  const requests = [request(0), request(1), request(2), miss(3), request(4), request(5), request(6), request(7)]

  test("the closed composer opens at the tab, on the request's row, with what changed within 100 ms", async () => {
    await using setup = await requestsTab({ requests, prompts: { req_3: promptChange(miss(3)) } })
    await until(() => setup.pacer.held("req_3") !== undefined, 5_000, "what changed read ahead")
    await setup.frame(closed)
    using recorder = recordFrames(setup.app)
    const start = performance.now()
    setup.pacer.showRequest({ sessionID: CHAT, requestID: "req_3" })
    const detail = await setup.frame((frame) => frame.includes("compared with req_prev"))
    const drawn = recorder.frames.find((frame) => frame.text.includes("compared with req_prev"))!
    console.log(`A request asked for: what changed on screen ${(drawn.at - start).toFixed(1)} ms after`)
    expect(drawn.at - start).toBeLessThan(100)
    expect(detail).toContain("Cache miss. The system prompt changed since the step before.")
    expect(setup.fake.since(start)).toEqual([])
    expect(setup.pacer.reveal()).toBeUndefined()
    // Back, the cursor is on its row, not on the newest.
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => rowsOf(frame).length > 0)
    expect(selectedTime(setup)).toBe(time(3))
    finished(recorder, [closed, (frame) => frame.includes("compared with req_prev"), list(range(0, 6))])
  })

  test("the composer open at another tab comes to Requests; what changed not held is read", async () => {
    await using setup = await requestsTab({ requests, delay: 0, prompts: { req_6: promptChange(request(6)) } })
    setup.pacer.openRequests(CHAT)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    // ← to Subagents; the composer's own choice of tab stays Requests.
    setup.app.mockInput.pressArrow("left")
    await setup.frame((frame) => rowsOf(frame).length === 0 && !frame.includes("warm 23:41"))
    setup.pacer.showRequest({ sessionID: CHAT, requestID: "req_6" })
    await setup.frame((frame) => frame.includes("compared with req_prev") && frame.includes("hit"))
    setup.app.mockInput.pressEscape()
    await setup.frame(() => selectedTime(setup) === time(6))
  })

  test("a request of a chat not shown waits for it; one whose chat is left before its tab showed is dropped", async () => {
    await using setup = await requestsTab({ requests, delay: 0, prompts: { req_3: promptChange(miss(3)) } })
    await setup.frame(closed)
    setup.fake.prompts.req_sub = promptChange(miss(9, { id: "req_sub", sessionID: SUBAGENT }))
    setup.pacer.showRequest({ sessionID: SUBAGENT, requestID: "req_sub" })
    await Bun.sleep(30)
    expect(rowsOf(setup.app.captureCharFrame())).toEqual([])
    expect(setup.pacer.reveal()).toEqual({ sessionID: SUBAGENT, requestID: "req_sub" })
    // Shown, its tab opens on it.
    setup.route.navigate({ type: "session", sessionID: SUBAGENT })
    await setup.frame(
      (frame) => frame.includes("transcript of ses_subagent") && frame.includes("compared with req_prev"),
    )
    // Asked for in the chat shown while its tab can't show there (the chat isn't on CPP), then left: dropped.
    setup.route.navigate({ type: "session", sessionID: CHAT })
    await setup.frame((frame) => frame.includes("transcript of ses_chat"))
    setup.pacer.showRequest({ sessionID: OTHER, requestID: "req_other" })
    setup.route.navigate({ type: "session", sessionID: OTHER })
    await setup.frame((frame) => frame.includes("transcript of ses_other"))
    setup.route.navigate({ type: "session", sessionID: CHAT })
    await setup.frame((frame) => frame.includes("transcript of ses_chat"))
    expect(setup.pacer.reveal()).toBeUndefined()
  })
})

// Task 2gxea2qs4gy6: a TUI showing TheorySnap's Planner read the chat's whole first page at each new request, 11 times
// a minute, and what changed in each of the page's 50 misses again every 20 minutes. The held page stays current with
// fewer reads, and the promise above holds: opening the tab reads nothing.
describe("reads that keep the held page current", () => {
  // Ten seconds apart: the rows of the newest one's last minute are read again with the new ones.
  const spaced = (count: number) =>
    Array.from({ length: count }, (_, index) => request(index, { at: NOW - index * 10_000 }))
  const lists = (setup: Setup, start: number) =>
    setup.fake.since(start).filter((call) => call.path === `chat/${CHAT}/requests`)
  const ids = (setup: Setup) => setup.pacer.page(CHAT, "all")!.items.map((item) => item.id)

  test("a new request with the tab closed reads only the rows CPP stored since the held page's last minute", async () => {
    await using setup = await requestsTab({ requests: spaced(30), delay: 0 })
    const start = performance.now()
    setup.fake.requests[CHAT] = [request(-1, { at: NOW + 10_000 }), ...setup.fake.requests[CHAT]!]
    setup.emit({ type: "pacer.requests.updated", data: { sessionID: CHAT } })
    await until(() => ids(setup)[0] === "req_-1", 5_000, "the new row")
    await setup.settle()
    // The newest held row was 0; 6 is the newest a minute older than it.
    expect(lists(setup, start).map((call) => call.query)).toEqual([{ filter: "all", after: "req_6", limit: "500" }])
    expect(ids(setup)).toEqual(Array.from({ length: 31 }, (_, index) => `req_${index - 1}`))
    // Opening the tab reads no list: the new row is held.
    const opened = performance.now()
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    expect(setup.fake.since(opened).filter((call) => !call.path.startsWith("prompt/"))).toEqual([])
  })

  test("a service that doesn't take `after` answers the first page, which replaces the held one's newest rows", async () => {
    await using setup = await requestsTab({ requests: spaced(30), delay: 0 })
    setup.fake.after = false
    setup.fake.requests[CHAT] = [request(-1, { at: NOW + 10_000 }), ...setup.fake.requests[CHAT]!]
    setup.emit({ type: "pacer.requests.updated", data: { sessionID: CHAT } })
    await until(() => ids(setup)[0] === "req_-1", 5_000, "the new row")
    expect(ids(setup)).toEqual(Array.from({ length: 31 }, (_, index) => `req_${index - 1}`))
  })

  test("what changed in a miss the held pages list is read once, however many answers come after it", async () => {
    await using setup = await requestsTab({
      requests: [request(0), miss(1), request(2)],
      delay: 0,
      prompts: { req_1: promptChange(miss(1)) },
    })
    await until(() => setup.pacer.held("req_1") !== undefined, 5_000, "what changed read ahead")
    // As a busy chat's newest rows are read ahead, one after another: more than the answers held.
    await Promise.all(Array.from({ length: 201 }, (_, index) => setup.pacer.prompt(`req_other${index}`)))
    // A new miss: the misses' page is read again, and what changed in each miss it lists that isn't held.
    setup.fake.requests[CHAT] = [miss(-1), ...setup.fake.requests[CHAT]!]
    setup.emit({ type: "pacer.requests.updated", data: { sessionID: CHAT } })
    await until(() => setup.pacer.page(CHAT, "misses")?.items[0]?.id === "req_-1", 5_000, "the misses read again")
    await until(() => setup.fake.calls.some((call) => call.path === "prompt/req_-1"), 5_000, "the new miss read ahead")
    await setup.settle()
    expect(setup.fake.calls.filter((call) => call.path === "prompt/req_1")).toHaveLength(1)
    expect(setup.pacer.held("req_1")).toBeDefined()
  })

  test("with more misses listed than answers held, an answer just read stays held", async () => {
    // Found on the copy: past 200 misses listed, every other answer was dropped as soon as it was read, and the newest
    // row's was read again at each update.
    const misses = Array.from({ length: 250 }, (_, index) => miss(index))
    await using setup = await requestsTab({ requests: misses, delay: 0 })
    for (const held of [100, 150, 200, 250]) {
      setup.pacer.more(CHAT, "misses")
      await until(() => setup.pacer.page(CHAT, "misses")!.items.length === held, 5_000, `${held} misses held`)
    }
    await until(() => misses.every((item) => setup.pacer.held(item.id) !== undefined), 5_000, "every miss explained")
    await setup.pacer.prompt("req_newest")
    expect(setup.pacer.held("req_newest")).toBeDefined()
  })
})

describe("a held list while the tab is closed", () => {
  // Task cgqpgvt6vs8f: every row a shown chat ever received stayed held, about 1 KB each, some 30 MB after a day and a
  // half on TheorySnap's Planner. Ten seconds apart, so each read after the held page's last minute merges its rows.
  const ids = (setup: Setup) => setup.pacer.page(CHAT, "all")!.items.map((item) => item.id)
  const at = (n: number) => NOW + n * 10_000
  /** `count` new requests after the `from`th, newest first, every second one a miss; read once the newest is held. */
  const arrive = async (setup: Setup, from: number, count: number) => {
    const fresh = Array.from({ length: count }, (_, index) => {
      const n = from + count - index
      return n % 2 ? miss(-n, { at: at(n) }) : request(-n, { at: at(n) })
    })
    setup.fake.requests[CHAT] = [...fresh, ...setup.fake.requests[CHAT]!]
    setup.emit({ type: "pacer.requests.updated", data: { sessionID: CHAT } })
    setup.clock.advance(CLOSED)
    await until(() => ids(setup)[0] === fresh[0]!.id, 5_000, `row ${fresh[0]!.id} held`)
  }
  const spaced = (count: number) =>
    Array.from({ length: count }, (_, index) => request(index, { at: NOW - index * 10_000 }))
  /** The answers held of every request CPP listed. */
  const answers = (setup: Setup) =>
    setup.fake.requests[CHAT]!.filter((item) => setup.pacer.held(item.id) !== undefined).length

  test("2,000 requests arriving hold at most 250 rows and 700 answers of what changed", async () => {
    await using setup = await requestsTab({ requests: spaced(30), delay: 0 })
    const most = { rows: 0, misses: 0 }
    for (let from = 0; from < 2_000; from += 20) {
      await arrive(setup, from, 20)
      most.rows = Math.max(most.rows, setup.pacer.page(CHAT, "all")!.items.length)
      most.misses = Math.max(most.misses, setup.pacer.page(CHAT, "misses")?.items.length ?? 0)
    }
    await setup.settle()
    console.log(`2,000 requests: at most ${most.rows} rows and ${most.misses} misses held, ${answers(setup)} answers`)
    expect(most.rows).toBeLessThanOrEqual(250)
    expect(most.misses).toBeLessThanOrEqual(250)
    // Past the 200 answers held besides, only those of the misses a held page lists stay.
    const listed = new Set(
      [...setup.pacer.page(CHAT, "all")!.items, ...setup.pacer.page(CHAT, "misses")!.items].flatMap((item) =>
        item.miss ? [item.id] : [],
      ),
    )
    expect(answers(setup)).toBeLessThanOrEqual(200 + listed.size)
    expect(answers(setup)).toBeLessThanOrEqual(700)
  })

  test("opened after them, the tab shows the newest rows, reads nothing, and what changed shows within 100 ms", async () => {
    await using setup = await requestsTab({ requests: spaced(30), delay: 0 })
    for (let from = 0; from < 600; from += 20) await arrive(setup, from, 20)
    setup.fake.prompts["req_-620"] = promptChange(request(-620, { at: at(620) }))
    await arrive(setup, 600, 20)
    await until(() => setup.pacer.held("req_-620") !== undefined, 5_000, "the newest row's answer read ahead")
    await setup.settle()
    expect(setup.pacer.page(CHAT, "all")!.items.length).toBeLessThanOrEqual(250)
    setup.fake.delay = FAR
    const opened = performance.now()
    await clickCacheItem(setup)
    const newest = Array.from({ length: 6 }, (_, index) => time(-10 * (620 - index)))
    await setup.frame(list(newest))
    using recorder = recordFrames(setup.app)
    const start = performance.now()
    setup.app.mockInput.pressEnter({ ctrl: true })
    await setup.frame((frame) => frame.includes("compared with req_prev"))
    const drawn = recorder.frames.find((frame) => frame.text.includes("compared with req_prev"))!
    expect(drawn.at - start).toBeLessThan(100)
    expect(setup.fake.since(opened)).toEqual([])
    // Down the list, the rows go on where the held ones end, as CPP lists them.
    setup.app.mockInput.pressEscape()
    await setup.frame(list(newest))
    setup.fake.delay = 0
    const held = setup.pacer.page(CHAT, "all")!.items.length
    for (let index = 0; index < held; index++) setup.app.mockInput.pressArrow("down")
    await until(() => setup.pacer.page(CHAT, "all")!.items.length > held, 5_000, "the next page")
    expect(ids(setup)).toEqual(setup.fake.requests[CHAT]!.slice(0, ids(setup).length).map((item) => item.id))
  })

  test("what changed in a request, once let go, leaves nothing behind", async () => {
    // Every key ever set in a Solid store keeps a signal after it is deleted: two functions for each answer read.
    await using setup = await requestsTab({ delay: 0 })
    // Past the 200 answers held, each one read lets the oldest go.
    for (let index = 0; index < 300; index++) await setup.pacer.prompt(`req_warm${index}`)
    const functions = () => {
      Bun.gc(true)
      return heapStats().objectTypeCounts.Function ?? 0
    }
    const before = functions()
    for (let index = 0; index < 2_000; index++) await setup.pacer.prompt(`req_other${index}`)
    setup.fake.calls.length = 0
    expect(functions() - before).toBeLessThan(200)
  })

  test("the list stays whole while the tab is open, and is held to its bound again once it closes", async () => {
    await using setup = await requestsTab({ requests: spaced(400), delay: 0 })
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    for (const length of [100, 150, 200, 250, 300]) {
      setup.pacer.more(CHAT, "all")
      await until(() => setup.pacer.page(CHAT, "all")!.items.length === length, 5_000, `${length} rows`)
    }
    for (let from = 0; from < 100; from += 20) await arrive(setup, from, 20)
    expect(setup.pacer.page(CHAT, "all")!.items.length).toBe(400)
    setup.app.mockInput.pressEscape()
    await setup.frame(closed)
    await arrive(setup, 100, 20)
    expect(setup.pacer.page(CHAT, "all")!.items.length).toBeLessThanOrEqual(250)
    expect(ids(setup)).toEqual(setup.fake.requests[CHAT]!.slice(0, ids(setup).length).map((item) => item.id))
  })
})

// Task 1wp5t5zfsv93: in a busy tree no held row was a minute old, so each new request read the whole first page, and a
// held list cut to its bound was one again: 34 a minute on the owner's service, each through all the tree's requests.
describe("a busy tree's list", () => {
  const CLOCK = 10 * 60
  const ids = (setup: Setup) => setup.pacer.page(CHAT, "all")!.items.map((item) => item.id)
  const lists = (setup: Setup) => setup.fake.calls.filter((call) => call.path === `chat/${CHAT}/requests`)
  const whole = (setup: Setup, filter: string) =>
    lists(setup).filter((call) => call.query.filter === filter && !call.query.after && !call.query.cursor).length
  /** How long the `n`th request takes: seconds, at times a minute and a half, at times seven minutes. */
  const takes = (n: number) => (n % 97 === 0 ? 420 : n % 11 === 0 ? 90 : 2 + ((n * 7) % 19))

  /** One request ends each second, listed by when it began; CPP refines its verdict three seconds later. */
  async function busy(input: { open?: boolean; older?: number } = {}) {
    const older = Array.from({ length: input.older ?? 1_000 }, (_, index) =>
      request(index, { id: `old_${index}`, at: NOW - 500 - index * 1_000 }),
    )
    const setup = await requestsTab({ requests: older, delay: 0 })
    older.forEach((item, index) => (setup.fake.stored[item.id] = older.length - index))
    if (input.open) {
      await clickCacheItem(setup)
      await setup.frame((frame) => rowsOf(frame).length > 0)
    }
    const refined = (n: number) => (n % 9 === 0 ? "partial" : "hit")
    let ended = 0
    const seconds = async (count: number) => {
      for (let one = 0; one < count; one++) {
        setup.clock.advance(1_000)
        const n = ++ended
        const at = setup.clock.now() - takes(n) * 1_000 - (n % 500)
        const row = request(0, { id: `new_${n}`, at, verdict: undefined })
        setup.fake.stored[row.id] = older.length + n
        setup.fake.requests[CHAT] = [...setup.fake.requests[CHAT]!, row]
          .map((item) =>
            item.id === `new_${n - 3}`
              ? { ...item, verdict: refined(n - 3), miss: refined(n - 3) === "partial" }
              : item,
          )
          .toSorted((a, b) => b.at - a.at)
        setup.emit({ type: "pacer.requests.updated", data: { sessionID: CHAT } })
        await setup.settle()
      }
    }
    /** The held list is CPP's from its newest row down, without a gap or a double. */
    const wrong = (filter: "all" | "misses" = "all") => {
      const held = setup.pacer.page(CHAT, filter)!.items
      const listed = setup.fake.requests[CHAT]!.filter((item) => filter === "all" || item.miss)
      return held
        .flatMap((item, index) => (item.id === listed[index]?.id ? [] : [`${filter} ${index}: ${item.id}`]))
        .slice(0, 1)
    }
    const same = () => expect(wrong()).toEqual([])
    return Object.assign(setup, { seconds, wrong, same, ended: () => ended, refined })
  }
  /** Waits until no read is under way and none follows. */
  const read = async (setup: Setup) => {
    for (let calls = -1; calls !== setup.fake.calls.length; ) {
      calls = setup.fake.calls.length
      await setup.settle()
      await setup.settle()
    }
  }
  /** Ends the wait of a closed tab's list, so that it holds what came. */
  const caughtUp = async (setup: Setup) => {
    setup.clock.advance(CLOSED)
    await read(setup)
  }
  const count = (setup: Setup, what: string) => {
    const reads = lists(setup)
    const without = reads.filter((call) => !call.query.after && !call.query.cursor).length
    console.log(`${what}: ${reads.length} reads of the list in ten minutes, ${without} of them whole`)
  }

  test("ten minutes with the tab closed ask for the whole list once, and read it at most every five seconds", async () => {
    await using setup = await busy()
    const wrong: string[] = []
    const rows: number[] = []
    for (let minute = 0; minute < CLOCK / 60; minute++) {
      await setup.seconds(60)
      await caughtUp(setup)
      wrong.push(...setup.wrong(), ...setup.wrong("misses"))
      rows.push(ids(setup).length)
    }
    count(setup, "closed")
    expect(wrong).toEqual([])
    expect(Math.max(...rows)).toBeLessThanOrEqual(270)
    expect(whole(setup, "all")).toBe(1)
    // Its first page held no miss, so the first one there was asked for the whole list of them again.
    expect(whole(setup, "misses")).toBeLessThanOrEqual(2)
    expect(lists(setup).filter((call) => call.query.filter === "all").length).toBeLessThanOrEqual(1 + CLOCK / 5 + 10)
  }, 60_000)

  test("ten minutes with the tab open ask for the whole list once, and each request shows as it comes", async () => {
    await using setup = await busy({ open: true })
    const wrong: string[] = []
    for (let minute = 0; minute < CLOCK / 60; minute++) {
      await setup.seconds(60)
      await read(setup)
      wrong.push(...setup.wrong())
      if (!ids(setup).includes(`new_${setup.ended()}`)) wrong.push(`new_${setup.ended()} isn't there`)
    }
    count(setup, "open")
    expect(wrong).toEqual([])
    expect(whole(setup, "all")).toBe(1)
    expect(whole(setup, "misses")).toBeLessThanOrEqual(2)
  }, 60_000)

  for (const open of [true, false])
    test(`a verdict CPP refined after listing its request is held, with the tab ${open ? "open" : "closed"}`, async () => {
      await using setup = await busy({ open })
      for (let step = 0; step < 4; step++) {
        await setup.seconds(35)
        await (open ? read(setup) : caughtUp(setup))
        const wrong = setup.pacer.page(CHAT, "all")!.items.flatMap((item) => {
          const n = Number(item.id.match(/^new_(\d+)$/)?.[1] ?? Infinity)
          return n <= setup.ended() - 5 && item.verdict !== setup.refined(n) ? [item.id] : []
        })
        expect(wrong).toEqual([])
      }
    }, 60_000)

  test("opening the tab shows what is held at once, reads what came since in one read, and goes on down without a gap", async () => {
    await using setup = await busy()
    await setup.seconds(303)
    await caughtUp(setup)
    // One that is read, then two within the five seconds after it.
    await setup.seconds(3)
    const held = ids(setup).length
    expect(ids(setup)).not.toContain(`new_${setup.ended()}`)
    setup.fake.delay = 60
    const opened = performance.now()
    await clickCacheItem(setup)
    expect(rowsOf(await setup.frame((frame) => rowsOf(frame).length > 0))).toHaveLength(6)
    await until(() => ids(setup).includes(`new_${setup.ended()}`), 5_000, "the newest request")
    const reads = setup.fake
      .since(opened)
      .filter((call) => call.path === `chat/${CHAT}/requests` && call.query.filter === "all")
    expect(reads).toHaveLength(1)
    expect(reads[0]!.query.after).toBeDefined()
    setup.fake.delay = 0
    await read(setup)
    setup.same()
    for (const more of [50, 100, 150]) {
      const before = ids(setup).length
      setup.pacer.more(CHAT, "all")
      await until(() => ids(setup).length > before, 5_000, `${more} rows more`)
      await setup.seconds(2)
      await read(setup)
      setup.same()
    }
    expect(ids(setup).length).toBeGreaterThan(held + 100)
    expect(new Set(ids(setup)).size).toBe(ids(setup).length)
  }, 60_000)

  test("a list cut to its bound keeps its newest rows, and one read says where the older ones go on", async () => {
    await using setup = await busy()
    let cut = 0
    for (let step = 0; step < 60; step++) {
      const before = ids(setup)
      await setup.seconds(5)
      await caughtUp(setup)
      if (ids(setup).length >= before.length) continue
      cut++
      expect(ids(setup).length).toBeGreaterThanOrEqual(100)
      setup.same()
    }
    expect(cut).toBeGreaterThan(0)
    await clickCacheItem(setup)
    await read(setup)
    const held = ids(setup).length
    setup.pacer.more(CHAT, "all")
    await until(() => ids(setup).length > held, 5_000, "the next page")
    setup.same()
    expect(whole(setup, "all")).toBe(1)
  }, 60_000)

  test("back after more new requests than a page, the rows between aren't left out", async () => {
    await using setup = await busy()
    setup.emit({ type: "pacer.status", data: { status: status("unreachable", { asOf: NOW }) } })
    const fresh = Array.from({ length: 80 }, (_, index) =>
      request(-1 - index, { at: NOW + (index + 1) * 100 }),
    ).toReversed()
    setup.fake.requests[CHAT] = [...fresh, ...setup.fake.requests[CHAT]!]
    setup.emit({ type: "pacer.status", data: { status: status("on", { since: NOW + 60_000 }) } })
    await until(() => ids(setup)[0] === "req_-80", 5_000, "the new rows")
    setup.same()
  })
})

describe("CPP going away and coming back", () => {
  test("the same rows, greyed, as of 14:02; back, the rows read again replace them in one frame", async () => {
    await using setup = await requestsTab()
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    using recorder = recordFrames(setup.app)
    setup.emit({ type: "pacer.status", data: { status: status("unreachable", { asOf: NOW }) } })
    const greyed = await setup.frame((frame) => frame.includes("CLIProxyPacer unreachable · as of 14:02"))
    expect(rowsOf(greyed)).toEqual(range(0, 6))
    expect(styleOf(setup.app, time(3))).toEqual({ fg: setup.theme.text.faint.toInts(), dim: true })
    // Back: a new request came meanwhile; the page is read again in 300 ms, and swapped in one frame.
    setup.fake.requests[CHAT] = [request(-1), ...setup.fake.requests[CHAT]!]
    setup.emit({ type: "pacer.status", data: { status: status("on", { since: NOW + 60_000 }) } })
    await setup.frame((frame) => rowsOf(frame)[0] === time(-1))
    expect(setup.app.captureCharFrame()).not.toContain("CPP unreachable")
    expect(styleOf(setup.app, time(3))).toEqual({ fg: setup.theme.text.base.toInts(), dim: false })
    const notice = (frame: string) => frame.includes("CLIProxyPacer unreachable · as of 14:02")
    finished(recorder, [
      (frame) => list(range(0, 6))(frame) && !notice(frame),
      (frame) => list(range(0, 6))(frame) && notice(frame),
      (frame) => list(range(-1, 5))(frame) && !notice(frame),
    ])
    // Greyed rows are never drawn without the notice, nor the notice over current rows.
    for (const frame of recorder.frames) {
      const grey = frame.lines.some((line) =>
        line.spans.some(
          (span) =>
            span.text.includes(time(3)) &&
            span.fg.equals(setup.theme.text.faint) &&
            (span.attributes & TextAttributes.DIM) !== 0,
        ),
      )
      expect(grey).toBe(notice(frame.text))
    }
  })
})

// Spec row-help: `?` over a full-screen list opens the selected row's help as a popup; Esc returns to the same row.
describe("a row's help", () => {
  test("? opens the selected request's help as a popup over the screen; Esc and ? return to the same row", async () => {
    await using setup = await requestsTab({ requests: [request(0), miss(1), request(2)] })
    await clickCacheItem(setup)
    const list = await setup.frame((frame) => rowsOf(frame).length > 0)
    expect(list).toMatch(/help \?/)
    setup.app.mockInput.pressArrow("down")
    await setup.frame(() => selectedTime(setup) === time(1))
    for (const back of ["escape", "?"] as const) {
      setup.app.mockInput.pressKey("?")
      const help = await setup.frame((frame) => frame.includes("Each row is one request"))
      expect(help).toContain(`${time(1)} · step`)
      expect(help).toContain("back esc/?")
      if (back === "escape") setup.app.mockInput.pressEscape()
      else setup.app.mockInput.pressKey("?")
      await setup.frame((frame) => !frame.includes("Each row is one request") && rowsOf(frame).length > 0)
      expect(selectedTime(setup)).toBe(time(1))
    }
  })
})

describe("empty and hidden", () => {
  test("No requests yet, and No cache misses yet", async () => {
    await using setup = await requestsTab({ requests: [] })
    await clickCacheItem(setup)
    await setup.frame((frame) => frame.includes("No requests yet"))
    setup.app.mockInput.pressKey("a", { ctrl: true })
    await setup.frame((frame) => frame.includes("No cache misses yet"))
  })

  test("this proxy has no pacer", async () => {
    await using setup = await requestsTab({ state: "no-pacer" })
    setup.pacer.openRequests(CHAT)
    await setup.frame((frame) => frame.includes("This proxy has no pacer, so it keeps no request records"))
  })

  test("unreachable with nothing held", async () => {
    await using setup = await requestsTab({ state: "unreachable" })
    setup.pacer.openRequests(CHAT)
    const frame = await setup.frame((frame) => frame.includes("CLIProxyPacer unreachable · as of 14:02"))
    expect(rowsOf(frame)).toEqual([])
  })

  test("hidden when no CPP is set up or the chat never used it; nothing read, ticked or drawn", async () => {
    for (const input of [{ state: "unset" as const }, { providerID: "anthropic" }]) {
      await using setup = await requestsTab(input)
      await setup.settle()
      setup.app.mockInput.pressKey("x", { ctrl: true })
      setup.pacer.openRequests(CHAT)
      await setup.app.renderOnce()
      expect(setup.app.captureCharFrame()).not.toContain("Requests")
      expect(setup.app.captureCharFrame()).not.toContain("warm")
      // The accounts, the providers serving each model (spec cliproxypacer-usage-meters), the cache notices (spec
      // cliproxypacer-cache-notices) and what CPP offers the TUI's commands (`/identity`) are the service's, not the
      // chat's: they are read once CPP is set up, whatever chat shows.
      expect(
        setup.fake.calls.filter((call) => !["status", "accounts", "models", "notices", "features"].includes(call.path)),
      ).toEqual([])
      if (input.state === "unset") expect(setup.fake.calls.map((call) => call.path)).toEqual(["status"])
      expect(setup.pacer.ticking()).toBe(false)
      expect(setup.clock.pendingTimerCount).toBe(0)
    }
  })

  test("a chat that used CPP on an earlier step shows the tab, not the cache item: its model is another's", async () => {
    await using setup = await requestsTab({
      providerID: "anthropic",
      messages: [step("msg_1", { created: NOW - 9_000, proxyRequestID: "req_9", providerID: "cliproxypacer" })],
    })
    await until(() => setup.pacer.page(CHAT, "all") !== undefined, 5_000, "the chat's page")
    await setup.settle()
    expect(setup.app.captureCharFrame()).not.toContain("warm")
    setup.pacer.openRequests(CHAT)
    await setup.frame((frame) => rowsOf(frame).length > 0)
  })
})

describe("Enter moves the chat to where the request ended", () => {
  const messages = [
    step("msg_1", { created: NOW - 50_000, completed: NOW - 45_000, proxyRequestID: "req_50" }),
    step("msg_2", { created: NOW - 12_000, completed: NOW - 11_000, proxyRequestID: "req_12" }),
    step("msg_3", { created: NOW - 2_000, completed: NOW - 1_000, proxyRequestID: "req_2" }),
  ]

  test("its step's message, a ping's reply before it, an unnamed request's next step, a subagent's chat", async () => {
    const requests = [
      request(2),
      request(8, { kind: "ping" }),
      request(11, { id: "req_retried", failed: true, status: 502, verdict: undefined }),
      request(12),
      request(20, { id: "req_sub", subagent: true, sessionID: SUBAGENT, agent: "explore" }),
    ]
    await using setup = await requestsTab({ requests, messages })
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    const press = async (moves: number) => {
      setup.app.mockInput.pressEnter()
      await until(() => setup.moves.length === moves, 5_000, `move ${moves}`)
    }
    await press(1)
    setup.app.mockInput.pressArrow("down")
    await press(2)
    setup.app.mockInput.pressArrow("down")
    await press(3)
    setup.app.mockInput.pressArrow("down")
    await press(4)
    expect(setup.moves).toEqual([`${CHAT} msg_3`, `${CHAT} msg_2`, `${CHAT} msg_3`, `${CHAT} msg_2`])
    // A subagent's request opens the subagent's chat, at its step.
    setup.app.mockInput.pressArrow("down")
    await press(5)
    expect(setup.route.data).toMatchObject({ type: "session", sessionID: SUBAGENT })
    expect(setup.moves.at(-1)).toBe(`${SUBAGENT} msg_sub`)
  })

  test("a request older than the messages held loads the history back to it", async () => {
    await using setup = await requestsTab({
      requests: [request(50)],
      messages: [step("msg_3", { created: NOW - 2_000, proxyRequestID: "req_2" })],
      older: [step("msg_1", { created: NOW - 50_000, proxyRequestID: "req_50" })],
      delay: 0,
    })
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length > 0)
    setup.app.mockInput.pressEnter()
    await until(() => setup.moves.length === 1, 5_000, "the move")
    expect(setup.moves).toEqual([`${CHAT} msg_1`])
  })
})

// Spec cliproxypacer-step-2, section 4 and the decision of 2026-11-07: CPP records a call of its web tools without a
// request ID, so each goes by its row; it sent no prompt. The rows are shaped by the service's own code from CPP's.
describe("a web tool call's row", () => {
  const NO_PROMPT = "A web tool call sends no prompt, so there is nothing to compare"

  test("every call is its own row, on the first page and the next, and the list read again keeps them all", async () => {
    const calls = new Set([1, 2, 4, 50, 51, 53])
    const requests = Array.from({ length: 56 }, (_, index) =>
      calls.has(index) ? webCall(index, 1_000 - index) : request(index),
    )
    await using setup = await requestsTab({ requests, delay: 0 })
    const ids = () => setup.pacer.page(CHAT, "all")!.items.map((item) => item.id)
    await clickCacheItem(setup)
    const first = await setup.frame((frame) => rowsOf(frame).length === 6)
    expect(rowsOf(first)).toEqual(range(0, 6))
    expect(first.split("\n").filter((line) => / {2}search +web_search +exa-1 /.test(line))).toHaveLength(3)
    // Down near the end: the next page is read, and each call on it is added too.
    for (let index = 0; index < 45; index++) setup.app.mockInput.pressArrow("down")
    await until(() => setup.pacer.page(CHAT, "all")!.cursor === undefined, 5_000, "the next page")
    expect(ids()).toEqual(requests.map((item) => item.id))
    expect(new Set(ids()).size).toBe(56)
    for (let index = 0; index < 10; index++) setup.app.mockInput.pressArrow("down")
    const end = await setup.frame((frame) => rowsOf(frame).at(-1) === time(55))
    expect(rowsOf(end)).toEqual(range(50, 56))
    // A new request: the first page is read again, and the rows held beyond it stay, every call among them.
    setup.fake.requests[CHAT] = [request(-1), ...requests]
    setup.emit({ type: "pacer.requests.updated", data: { sessionID: CHAT } })
    await until(() => ids()[0] === "req_-1", 5_000, "the list read again")
    expect(ids()).toEqual(["req_-1", ...requests.map((item) => item.id)])
  })

  test("the cursor on a call selects that call alone, on every frame", async () => {
    const requests = [webCall(0, 300), webCall(1, 299), webCall(2, 298), request(3), request(4)]
    await using setup = await requestsTab({ requests, delay: 0 })
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length === 5 && selectedTime(setup) === time(0))
    using recorder = recordFrames(setup.app)
    const keys = [
      ["down", 1],
      ["down", 2],
      ["down", 3],
      ["up", 2],
      ["up", 1],
      ["up", 0],
    ] as const
    for (const [key, index] of keys) {
      setup.app.mockInput.pressArrow(key)
      await setup.frame(() => selectedTime(setup) === time(index))
    }
    expect(recorder.missed).toBe(0)
    expect(recorder.frames.length).toBeGreaterThan(0)
    for (const frame of recorder.frames) expect(selectedLines(frame)).toHaveLength(1)
  })

  test("nothing is read for a call, ahead or on Ctrl+Enter or Alt+Enter, which says it sends no prompt", async () => {
    // The newest row, a call, is where the tab opens: a step's would be read with the first page.
    const requests = [webCall(0, 300), webCall(1, 299), request(2), miss(3)]
    await using setup = await requestsTab({ requests, delay: 0, prompts: { req_3: promptChange(miss(3)) } })
    // The miss is read ahead, as any.
    await until(() => setup.pacer.held("req_3") !== undefined, 5_000, "the miss read ahead")
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length === 4)
    setup.app.mockInput.pressArrow("down")
    await setup.frame(() => selectedTime(setup) === time(1))
    await setup.settle()
    using recorder = recordFrames(setup.app)
    const start = performance.now()
    setup.app.mockInput.pressEnter({ ctrl: true })
    const detail = await setup.frame((frame) => frame.includes(NO_PROMPT))
    const drawn = recorder.frames.find((frame) => frame.text.includes(NO_PROMPT))!
    expect(drawn.at - start).toBeLessThan(100)
    // In what changed's place and look: the list gone, the line muted, Esc to go back.
    expect(rowsOf(detail)).toEqual([])
    expect(styleOf(setup.app, NO_PROMPT)).toEqual({ fg: setup.theme.text.muted.toInts(), dim: false })
    expect(detail).toMatch(/back +esc/)
    setup.app.mockInput.pressEscape()
    await setup.frame((frame) => rowsOf(frame).length === 4)
    expect(selectedTime(setup)).toBe(time(1))
    // Alt+Enter on the newest, there and back.
    setup.app.mockInput.pressArrow("up")
    await setup.frame(() => selectedTime(setup) === time(0))
    setup.app.mockInput.pressEnter({ meta: true })
    await setup.frame((frame) => frame.includes(NO_PROMPT))
    setup.app.mockInput.pressEnter({ meta: true })
    await setup.frame((frame) => rowsOf(frame).length === 4)
    await setup.settle()
    // The one read of what changed is the miss's.
    expect(setup.fake.calls.filter((call) => call.path.startsWith("prompt/")).map((call) => call.path)).toEqual([
      "prompt/req_3",
    ])
    finished(recorder, [list(range(0, 4)), (frame) => frame.includes(NO_PROMPT) && rowsOf(frame).length === 0])
  })

  test("Enter on a call moves the chat to its first step that started after it, as for any request no message names", async () => {
    const messages = [
      step("msg_1", { created: NOW - 50_000, completed: NOW - 45_000, proxyRequestID: "req_50" }),
      step("msg_2", { created: NOW - 12_000, completed: NOW - 11_000, proxyRequestID: "req_12" }),
      step("msg_3", { created: NOW - 2_000, completed: NOW - 1_000, proxyRequestID: "req_2" }),
    ]
    const requests = [request(2), webCall(3, 203), webCall(13, 193), request(50)]
    await using setup = await requestsTab({ requests, messages, delay: 0 })
    await clickCacheItem(setup)
    await setup.frame((frame) => rowsOf(frame).length === 4)
    for (const [index, moves] of [
      [1, 1],
      [2, 2],
    ] as const) {
      setup.app.mockInput.pressArrow("down")
      await setup.frame(() => selectedTime(setup) === time(index === 1 ? 3 : 13))
      setup.app.mockInput.pressEnter()
      await until(() => setup.moves.length === moves, 5_000, `move ${moves}`)
    }
    expect(setup.moves).toEqual([`${CHAT} msg_3`, `${CHAT} msg_2`])
  })
})

test("500 rows scroll with six rows mounted", async () => {
  const requests = Array.from({ length: 500 }, (_, index) => request(index))
  await using setup = await requestsTab({ requests, delay: 0 })
  setup.fake.delay = 0
  await clickCacheItem(setup)
  await setup.frame((frame) => rowsOf(frame).length > 0)
  const start = performance.now()
  let steps = 0
  while (setup.pacer.page(CHAT, "all")!.items.length < 500 || selectedTime(setup) !== time(499)) {
    setup.app.mockInput.pressArrow("down")
    await setup.app.renderOnce()
    steps++
    if (steps > 600) throw new Error(`stuck at ${selectedTime(setup)}`)
  }
  const perStep = (performance.now() - start) / steps
  console.log(`500 rows: ${steps} steps down, ${perStep.toFixed(2)} ms per step with its frame`)
  expect(rowsOf(setup.app.captureCharFrame())).toEqual(range(494, 500))
  expect(mountedRows(setup.app.renderer.root)).toBe(6)
})

function selected(frame: RecordedFrame) {
  return frame.lines
    .find((line) => line.spans.some((span) => KIND.test(span.text) && span.attributes & 1))
    ?.spans.map((span) => span.text)
    .join("")
    .match(KIND)?.[1]
}

/**
 * The time of the row drawn selected (bold) now; undefined while the renderer writes a frame, when its spans can't be
 * read (OpenTUI's `OutputBusy`), so wait on it with `setup.frame`.
 */
function selectedTime(setup: Setup) {
  let spans: ReturnType<Setup["app"]["captureSpans"]>
  try {
    spans = setup.app.captureSpans()
  } catch (error) {
    if (error instanceof Error && error.message.includes("OutputBusy")) return undefined
    throw error
  }
  return spans.lines
    .find((line) => line.spans.some((span) => KIND.test(span.text) && span.attributes & 1))
    ?.spans.map((span) => span.text)
    .join("")
    .match(KIND)?.[1]
}

/** The lines a frame draws selected (bold). */
function selectedLines(frame: RecordedFrame) {
  return frame.lines.filter((line) => line.spans.some((span) => KIND.test(span.text) && span.attributes & 1))
}

function mountedRows(node: Renderable): number {
  const own = node instanceof TextRenderable && KIND.test(node.plainText) ? 1 : 0
  return own + node.getChildren().reduce((sum, child) => sum + mountedRows(child), 0)
}
