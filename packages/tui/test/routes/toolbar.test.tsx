import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"
import type { PacerQuestions, PacerReviewWaiting, SessionMessageInfo, ShellInfo } from "@opencode/client"
import { createAppFixture } from "../fixture/app"
import { waitForHighlightedFrame } from "../fixture/frame"
import { directory, json } from "../fixture/tui-client"
import { CHAT, chat, NOW, pacerFake, sessionInfo, status } from "../pacer/fixture"

// The workspace's spec docs/specs/toolbar.md in the whole TUI: ↓ opens on Subagents whatever runs, then Replies, Shell,
// Terminals and Review; one height from opening to closing, the message box's; and the sidebar's two lines.

beforeEach(() => setSystemTime(NOW))
afterEach(() => setSystemTime())

const MINUTE = 60_000
const user = (id: string, at: number) =>
  ({ type: "user", id, text: `Asked in ${id}`, time: { created: at } }) as unknown as SessionMessageInfo
const reply = (id: string, at: number, text: string) =>
  ({
    type: "assistant",
    id,
    agent: "build",
    model: { providerID: "cliproxypacer", id: "claude-opus-4-5" },
    time: { created: at - 1_000, completed: at },
    finish: "stop",
    tokens: { input: 10, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
    content: [{ type: "text", text }],
  }) as unknown as SessionMessageInfo

const LONG = "A line of the reply.\n\n".repeat(40)
const transcript = [
  user("msg_u1", NOW - 300 * MINUTE),
  reply("msg_a1", NOW - 290 * MINUTE, `[person: question] Which size?\n\n${LONG}`),
  user("msg_u2", NOW - 200 * MINUTE),
  reply(
    "msg_a2",
    NOW - 180 * MINUTE,
    `[person: done] The first part is finished${", and so on".repeat(20)}\n\n${LONG}`,
  ),
  reply("msg_a3", NOW - 60 * MINUTE, `[person: question] Which colour?\n\n${LONG}`),
  reply("msg_a4", NOW - 30 * MINUTE, `No label on this one\n\n${LONG}`),
  reply("msg_a5", NOW - 5 * MINUTE, `[person: question] Which name?\n\n${LONG}`),
  reply("msg_a6", NOW - 2 * MINUTE, `Went on meanwhile\n\n${LONG}Last line of all`),
]

const shells = Array.from(
  { length: 9 },
  (_, index) =>
    ({
      id: `sh_${index}`,
      status: "running",
      command: `sleep ${index}`,
      cwd: directory,
      shell: "/bin/sh",
      file: `/tmp/sh_${index}`,
      metadata: { sessionID: CHAT },
      time: { started: NOW },
    }) as unknown as ShellInfo,
)

async function app(
  input: {
    height?: number
    waiting?: PacerReviewWaiting["items"]
    /** What CLIProxyPacer keeps: the project's questions, and the reviews in it. */
    kept?: { questions: PacerQuestions | null; reviews: PacerReviewWaiting["items"] }
  } = {},
) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.chats[CHAT] = chat()
  fake.features = { ...fake.features, review: true }
  fake.review.waiting[CHAT] = input.waiting ?? [
    { task: { id: "t1", title: "Road signs" }, since: NOW - 26 * 60 * MINUTE, items: 1, waiting: 1 },
    { task: { id: "t2", title: "Front cap" }, since: NOW - 120 * MINUTE, items: 2, waiting: 2 },
  ]
  if (input.kept) {
    fake.features = { ...fake.features, questions: true }
    fake.questions = input.kept.questions
    fake.review.waiting[CHAT] = input.kept.reviews
  }
  const setup = await createAppFixture({
    width: 160,
    height: input.height ?? 48,
    args: { sessionID: CHAT },
    fetch: async (url, request) => {
      const pacer = await fake.handle(url, request)
      if (pacer) return pacer
      if (url.pathname === "/api/experimental/flag")
        return json({ location: { directory }, data: { replies_to_person: true } })
      if (url.pathname === "/api/shell" && request.method === "GET")
        return json({ location: { directory }, data: shells })
      if (url.pathname === `/api/session/${CHAT}`) return json({ data: sessionInfo(CHAT, "cliproxypacer") })
      if (url.pathname === `/api/session/${CHAT}/message`) return json({ data: transcript.toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${CHAT}/inbox` || url.pathname === `/api/session/${CHAT}/permission`)
        return json({ data: [] })
    },
  })
  await setup.ready
  await waitForHighlightedFrame(
    setup,
    (frame) => frame.includes("Last line of all") && frame.includes("9 shells") && /Review +\d+ open/.test(frame),
  )
  return { ...setup, fake, [Symbol.asyncDispose]: () => setup[Symbol.asyncDispose]() }
}
type App = Awaited<ReturnType<typeof app>>

const rowsOf = (frame: string) => frame.split("\n")
/** Where the transcript ends and what stands under it begins. */
const last = (frame: string) => rowsOf(frame).findIndex((row) => row.includes("Last line of all"))
const bar = (frame: string) => rowsOf(frame).findIndex((row) => /Subagents {2}/.test(row) && row.includes("esc"))
/** The tab drawn bold. */
const active = (setup: App) =>
  setup
    .captureSpans()
    .lines[bar(setup.captureCharFrame())]?.spans.filter((span) => span.attributes & 1)
    .map((span) => span.text.trim())
    .find((text) => TABS.includes(text))
const TABS = ["Subagents", "Replies", "Shell", "Terminals", "Review"]

async function eachTab(setup: App, look: (frame: string, tab: string) => void) {
  for (const tab of TABS) {
    await setup.waitForFrame(() => active(setup) === tab)
    await setup.waitForVisualIdle()
    look(setup.captureCharFrame(), tab)
    setup.mockInput.pressArrow("right")
  }
  await setup.waitForFrame(() => active(setup) === "Subagents")
}

test("↓ opens on Subagents though shells run, then Replies, Shell, Terminals and Review", async () => {
  await using setup = await app()
  setup.mockInput.pressArrow("down")
  const frame = await setup.waitForFrame((frame) => bar(frame) > 0)
  expect(rowsOf(frame)[bar(frame)]).toContain(TABS.join("  "))
  expect(active(setup)).toBe("Subagents")
  await eachTab(setup, () => {})
})

test("over an empty message box it opens with room for five rows, and stays so on every tab", async () => {
  await using setup = await app()
  const closed = last(setup.captureCharFrame())
  setup.mockInput.pressArrow("down")
  await setup.waitForFrame((frame) => bar(frame) > 0)
  const at = bar(setup.captureCharFrame())
  const opened = last(setup.captureCharFrame())
  await eachTab(setup, (frame, tab) => {
    expect(last(frame), tab).toBe(opened)
    expect(bar(frame), tab).toBe(at)
    if (tab === "Shell") expect(frame.match(/sleep \d/g)).toHaveLength(5)
  })
  setup.mockInput.pressArrow("up")
  await setup.waitForFrame((frame) => bar(frame) < 0)
  expect(last(setup.captureCharFrame())).toBe(closed)
})

test("over a longer message it opens as high as that, and a longer list scrolls within it", async () => {
  await using setup = await app()
  for (const line of ["one", "two", "three", "four"]) {
    await setup.mockInput.typeText(line)
    setup.mockInput.pressKey("j", { ctrl: true })
  }
  await setup.mockInput.typeText("five")
  await setup.waitForFrame((frame) => frame.includes("five"))
  await setup.waitForVisualIdle({ quietFrames: 3 })
  const closed = last(setup.captureCharFrame())
  // The box's text ends here, so ↓ goes on to the toolbar.
  setup.mockInput.pressArrow("down")
  await setup.waitForFrame((frame) => bar(frame) > 0)
  await eachTab(setup, (frame, tab) => {
    expect(last(frame), tab).toBe(closed)
    if (tab === "Shell") expect(frame.match(/sleep \d/g)).toHaveLength(7)
  })
  setup.mockInput.pressArrow("right")
  setup.mockInput.pressArrow("right")
  await setup.waitForFrame((frame) => frame.includes("sleep 0"))
  for (let press = 0; press < 8; press++) setup.mockInput.pressArrow("down")
  const scrolled = await setup.waitForFrame((frame) => frame.includes("sleep 8"))
  expect(last(scrolled)).toBe(closed)
})

test("Replies lists those with a label, the newest first; Enter opens the one under the cursor", async () => {
  await using setup = await app()
  setup.mockInput.pressArrow("down")
  await setup.waitForFrame((frame) => bar(frame) > 0)
  setup.mockInput.pressArrow("right")
  const frame = await setup.waitForFrame((frame) => frame.includes("Which name?"))
  const under = rowsOf(frame).slice(bar(frame) + 1)
  expect(under[0]).toMatch(/Question +Which name\? +5m/)
  expect(under[1]).toMatch(/Question +Which colour\? +1h/)
  // Cut at its end, its age whole.
  expect(under[2]).toMatch(/Done +The first part is finished(, and so on)+[^…]*… 3h /)
  setup.mockInput.pressArrow("down")
  setup.mockInput.pressEnter()
  // The Replies screen, on that reply, and from there its place in the chat.
  await waitForHighlightedFrame(setup, (frame) => frame.includes("This chat") && /│ Which colour\?/.test(frame))
  setup.mockInput.pressEnter()
  const moved = await waitForHighlightedFrame(
    setup,
    (frame) => bar(frame) < 0 && frame.includes("Which colour?") && !frame.includes("Last line of all"),
  )
  // At the top of the chat, whole.
  expect(rowsOf(moved).findIndex((row) => row.includes("Which colour?"))).toBeLessThan(6)
})

test("the sidebar says how many reviews and questions are open and when the last came in", async () => {
  await using setup = await app()
  const frame = setup.captureCharFrame()
  const row = (name: string) => rowsOf(frame).findIndex((line) => new RegExp(`${name} +\\d+ open`).test(line))
  expect(rowsOf(frame)[row("Review")]).toMatch(/Review +2 open · 2h/)
  // Two since he last wrote; the one before that he has answered.
  expect(rowsOf(frame)[row("Questions")]).toMatch(/Questions +2 open · 5m/)
  expect(row("Questions")).toBe(row("Review") + 1)
  // The reviews themselves are the toolbar's.
  expect(frame).not.toContain("Front cap")

  await setup.mockMouse.click(rowsOf(frame)[row("Questions")]!.indexOf("Questions") + 1, row("Questions"))
  await waitForHighlightedFrame(setup, (frame) => frame.includes("Which name?") && !frame.includes("Last line of all"))
  await setup.mockMouse.click(rowsOf(frame)[row("Review")]!.indexOf("Review") + 1, row("Review"))
  // The newest one, with the other after it.
  await until(setup, "chat/ses_chat/review/task/t2")
})

const review = (id: string, title: string, minutes: number) => ({
  task: { id, title },
  since: NOW - minutes * MINUTE,
  items: 1,
  waiting: 1,
})
/** CLIProxyPacer says which questions wait changed. */
const told = (setup: App) =>
  setup.events.emit({ id: "evt_q", created: NOW, type: "pacer.questions.updated", data: {} } as unknown as Parameters<
    typeof setup.events.emit
  >[0])
const line = (frame: string, name: string) =>
  rowsOf(frame).find((row) => new RegExp(`${name} +(\\d+ open|couldn't)`).test(row))
const click = (setup: App, name: string) => {
  const rows = rowsOf(setup.captureCharFrame())
  const at = rows.indexOf(line(setup.captureCharFrame(), name)!)
  return setup.mockMouse.click(rows[at]!.lastIndexOf(name) + 1, at)
}

test("where CLIProxyPacer keeps the questions both lines count the project's main chats, and a click opens the last", async () => {
  await using setup = await app({
    kept: {
      questions: {
        open: 4,
        unread: 4,
        newest: NOW - 12 * MINUTE,
        items: [
          {
            id: "q1",
            at: NOW - 12 * MINUTE,
            sessionID: "ses_lead",
            line: "Keep it?",
            text: "Keep it?",
            review: { task: "t9", title: "Kerb stones", item: 3 },
          },
        ],
      },
      reviews: [review("t1", "Road signs", 1_560), review("t2", "Front cap", 120), review("t7", "Kerb stones", 60)],
    },
  })
  const frame = await waitForHighlightedFrame(setup, (frame) => /Questions +4 open/.test(frame))
  expect(line(frame, "Questions")).toMatch(/Questions +4 open · 12m/)
  expect(line(frame, "Review")).toMatch(/Review +3 open · 1h/)
  await click(setup, "Questions")
  await until(setup, "chat/ses_chat/review/task/t9")

  // Answered meanwhile, as in the app: CLIProxyPacer says so, and the line follows.
  setup.fake.questions = {
    open: 1,
    unread: 1,
    newest: NOW - 60 * MINUTE,
    items: [
      {
        id: "q2",
        at: NOW - 60 * MINUTE,
        sessionID: CHAT,
        line: "Which colour?",
        text: "Which colour?",
        messageID: "msg_a3",
      },
    ],
  }
  setup.mockInput.pressEscape()
  told(setup)
  await waitForHighlightedFrame(setup, (frame) => /Questions +1 open · 1h/.test(frame))
  await click(setup, "Questions")
  // The Replies screen, on that question, to answer it there.
  await waitForHighlightedFrame(
    setup,
    (frame) => frame.includes("1 question waits for you") && frame.includes("Your answer to"),
  )
  setup.mockInput.pressEscape()
  await waitForHighlightedFrame(setup, (frame) => !frame.includes("waits for you"))

  // Not to be read now: the last count stays, with its time.
  setup.fake.questions = null
  told(setup)
  await waitForHighlightedFrame(setup, (frame) => /Questions +1 open · 1h · as of \d\d:\d\d/.test(frame))
})

test("the Review tab lists the reviews its line counts, and a click on the line opens the newest", async () => {
  await using setup = await app({
    kept: { questions: null, reviews: [review("t1", "Road signs", 1_560), review("t7", "Kerb stones", 60)] },
  })
  await waitForHighlightedFrame(setup, (frame) => /Questions +couldn't be read/.test(frame))
  setup.mockInput.pressArrow("down")
  await setup.waitForFrame((frame) => bar(frame) > 0)
  setup.mockInput.pressArrow("left")
  const listed = await setup.waitForFrame((frame) => frame.includes("Road signs"))
  expect(line(listed, "Review")).toMatch(/Review +2 open · 1h/)
  expect(listed).toMatch(/Kerb stones +1 · 1h/)
  setup.mockInput.pressEscape()
  await setup.waitForFrame((frame) => bar(frame) < 0)
  await click(setup, "Review")
  await until(setup, "chat/ses_chat/review/task/t7")
})

test("in two parts the sidebar counts what needs him, and a click opens the newest of that", async () => {
  await using setup = await app({
    kept: {
      questions: null,
      reviews: [
        { ...review("t1", "Road signs", 1_560), part: "waiting" },
        { ...review("t7", "Kerb stones", 60), part: "passed", needs: [] },
      ],
    },
  })
  await waitForHighlightedFrame(setup, (frame) => /Review +2 open · 1h/.test(frame))
  setup.fake.review.inTwo = true
  // The switch shows at once, not with the list's next read.
  setup.events.emit({ id: "evt_two", created: NOW, type: "pacer.reviews.updated", data: {} } as never)
  await waitForHighlightedFrame(setup, (frame) => /Review +1 open · 26h/.test(frame))
  await click(setup, "Review")
  await until(setup, "chat/ses_chat/review/task/t1")
})

test("with none open the lines stay, and a click does nothing", async () => {
  await using setup = await createEmpty()
  const frame = await waitForHighlightedFrame(setup, (frame) => /Review +0 open/.test(frame))
  expect(frame).toMatch(/Questions +0 open/)
  const row = rowsOf(frame).findIndex((line) => /Questions +0 open/.test(line))
  await setup.mockMouse.click(rowsOf(frame)[row]!.indexOf("Questions") + 1, row)
  await setup.waitForVisualIdle()
  expect(setup.captureCharFrame()).toContain("Nothing asked")
})

async function until(setup: App, path: string) {
  await setup.waitForFrame(() => setup.fake.calls.some((call) => call.path === path))
}

async function createEmpty() {
  const fake = pacerFake()
  fake.status = status("on")
  fake.chats[CHAT] = chat()
  fake.features = { ...fake.features, review: true }
  const setup = await createAppFixture({
    width: 160,
    height: 40,
    args: { sessionID: CHAT },
    fetch: async (url, request) => {
      const pacer = await fake.handle(url, request)
      if (pacer) return pacer
      if (url.pathname === "/api/experimental/flag")
        return json({ location: { directory }, data: { replies_to_person: true } })
      if (url.pathname === `/api/session/${CHAT}`) return json({ data: sessionInfo(CHAT, "cliproxypacer") })
      if (url.pathname === `/api/session/${CHAT}/message`)
        return json({ data: [reply("msg_a1", NOW - MINUTE, "Nothing asked")], cursor: {} })
      if (url.pathname === `/api/session/${CHAT}/inbox` || url.pathname === `/api/session/${CHAT}/permission`)
        return json({ data: [] })
    },
  })
  await setup.ready
  return setup
}
