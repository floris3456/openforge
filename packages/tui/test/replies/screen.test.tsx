/** @jsxImportSource @opentui/solid */
import { afterEach, expect, test } from "bun:test"
import type { PacerQuestion, PacerReply, SessionMessageInfo } from "@opencode/client"
import { RepliesKeys } from "../../src/replies/keys"
import { json } from "../fixture/tui-client"
import { until } from "../fixture/wait"
import { CHAT, NOW, OTHER, pacerFake, renderPacer, status, step } from "../pacer/fixture"

// The workspace's spec docs/specs/questions.md, "The Replies screen in the terminal": the open questions on top, answered
// where they stand, and beside them the chat's replies, decisions and memories.

const MINUTE = 60_000
const open: { app: { renderer: { destroy: () => void } } }[] = []
afterEach(() => open.splice(0).forEach((one) => one.app.renderer.destroy()))

const reply = (id: string, text: string, ago: number, finish = "stop") =>
  ({
    ...step(id, { created: NOW - ago * MINUTE - 500, completed: NOW - ago * MINUTE }),
    finish,
    content: [{ type: "text", text }],
  }) as unknown as SessionMessageInfo

const wood: PacerQuestion = {
  id: "q.wood",
  sessionID: OTHER as PacerQuestion["sessionID"],
  title: "Floors",
  at: NOW - 5 * MINUTE,
  line: "Which wood for the floor?",
  text: "Which wood for the floor?\n\n1. Oak\n2. Ash",
  messageID: "msg_wood",
}
const clip: PacerQuestion = {
  id: "q.clip",
  at: NOW - 120 * MINUTE,
  line: "Keep the longer clip, or cut it?",
  text: "Keep the longer clip, or cut it?",
  options: ["Keep it", "Cut it"],
  review: { task: "7rm9fa7ctm35", title: "Cheap clip previews", round: 1, item: 3 },
}
const doors: PacerQuestion = {
  id: "q.doors",
  sessionID: CHAT as PacerQuestion["sessionID"],
  title: "House",
  at: NOW - 180 * MINUTE,
  read: NOW - 100 * MINUTE,
  line: "Which doors?",
  text: "Which doors?",
  messageID: "msg_doors",
}

const said = (id: string, label: PacerReply["label"], text: string, more: Partial<PacerReply> = {}): PacerReply => ({
  ...{ id, label, text, sessionID: OTHER as PacerReply["sessionID"], title: "Floors", at: NOW - 200 * MINUTE },
  ...more,
})
/** What the project's main chats said, as CLIProxyPacer has it. */
const project = [
  said("1", "question", "Which wood for the floor?\n\n1. Oak\n2. Ash", {
    ...{ at: wood.at, messageID: "msg_wood", question: { id: "q.wood", state: "open" } },
  }),
  said("2", "question", "Which nails?", { messageID: "msg_nails", question: { id: "q.nails", state: "dismissed" } }),
  said("3", "question", "Which roof?\n\nSlate or tiles.", {
    title: undefined,
    question: { id: "q.roof", state: "answered" },
  }),
  said("4", "done", "The cellar is dry"),
]

async function screen(
  input: {
    width?: number
    height?: number
    questions?: PacerQuestion[]
    refuse?: string
    /** How long a message is on its way, in ms. */
    slow?: number
    replies?: PacerReply[]
    names?: boolean
  } = {},
) {
  const items = input.questions ?? [wood, clip, doors]
  const fake = pacerFake()
  fake.status = status("on")
  fake.features = {
    ...fake.features,
    ...{ questions: true, review: true, replies: input.replies !== undefined, names: input.names === true },
  }
  fake.replies = input.replies ?? []
  fake.names = (text) => {
    const start = text.indexOf("7rm9fa7ctm35")
    return start < 0
      ? []
      : [{ start, end: start + 12, kind: "task", word: "Task", name: "Cheap clip previews", id: "7rm9fa7ctm35" }]
  }
  fake.questions = { open: items.length, unread: items.filter((one) => !one.read).length, items }
  fake.entries.decisions = {
    items: [
      {
        id: "d1",
        kind: "decision",
        headline: "Oak everywhere",
        text: "Every floor is oak.",
        basis: "Said in chat.",
        by: "Main (planner)",
        sessionID: OTHER as PacerReply["sessionID"],
        at: NOW - 60 * MINUTE,
      },
      { id: "r1", kind: "rule", headline: "No squeaks", text: "Screw every board.", at: NOW - 9_000 * MINUTE },
    ],
  }
  fake.entries.memories = {
    items: [{ id: "m1", kind: "memory", text: "The stairs have 14 steps.", at: NOW - 30 * MINUTE }],
  }
  fake.entries.search = {
    items: [
      { id: "d1", kind: "decision", headline: "Oak everywhere", text: "Every floor is oak.", at: NOW - 60 * MINUTE },
    ],
  }
  const prompts: any[] = []
  const app = await renderPacer({
    fake,
    width: input.width ?? 130,
    height: input.height ?? 40,
    sessions: {
      [CHAT]: {
        providerID: "cliproxypacer",
        messages: [
          reply("msg_doors", "[person: question] Which doors?", 180),
          reply("msg_done", "[person: done] The stairs are finished\nThe rail as well.", 60),
          reply("msg_call", "Looking first", 50, "tool-calls"),
          reply("msg_plain", "Went on with the hall.", 40),
        ],
      },
      [OTHER]: { providerID: "cliproxypacer" },
    },
    fetch: async (url, request) => {
      if (!url.pathname.endsWith("/prompt") || request.method !== "POST") return undefined
      prompts.push({ to: url.pathname.split("/").at(-2), ...((await request.json()) as object) })
      if (input.slow) await Bun.sleep(input.slow)
      return input.refuse
        ? json({ _tag: "InvalidRequestError", message: input.refuse }, { status: 400 })
        : json({ data: { id: "msg_new", type: "user" } })
    },
    content: () => <RepliesKeys />,
  })
  open.push(app)
  await until(() => fake.calls.some((call) => call.path === "features"), 5_000)
  app.dispatch("replies.open")
  const frame = () => app.app.captureCharFrame()
  const shows = async (text: string | RegExp) => {
    for (let tries = 0; tries < 100; tries++) {
      await app.app.renderOnce()
      if (typeof text === "string" ? frame().includes(text) : text.test(frame())) return
      await Bun.sleep(20)
    }
    throw new Error(`not shown: ${text}\n${frame()}`)
  }
  await shows("wait for you")
  await shows("Went on with the hall.")
  const marks = () =>
    fake.calls.filter((call) => call.method === "POST" && call.path.endsWith("/questions")).map((call) => call.body)
  return { ...app, fake, prompts, frame, shows, marks, keys: app.app.mockInput }
}

/** Whether `first` stands above `then` in the frame. */
const above = (frame: string, first: string, then: string) => {
  const row = (text: string) => frame.split("\n").findIndex((line) => line.includes(text))
  return row(first) !== -1 && row(first) < row(then)
}

test("the open questions stand over the chat's replies, each whole beside the list", async () => {
  const s = await screen()
  expect(s.frame()).toContain("3 questions wait for you")
  expect(above(s.frame(), "● Which wood for the floor?", "● Keep the longer clip, or cut it?")).toBe(true)
  // A review's says so; one he opened before is calmer; what stands between two tools is no reply.
  expect(s.frame()).toContain("Review  Cheap clip previews, item 3")
  expect(s.frame()).not.toContain("● Which doors?")
  expect(above(s.frame(), "Which doors?", "Went on with the hall.")).toBe(true)
  expect(s.frame()).not.toContain("Looking first")
  // The open one stands on top alone, not among the replies again.
  expect(s.frame().split("Which doors?")).toHaveLength(2)
  expect(s.frame()).toContain("1. Oak")
  // The one whose text shows is read, once.
  await until(() => s.marks().length === 1)
  expect(s.marks()).toEqual([{ ids: ["q.wood"], what: "read" }])
}, 20_000)

test("he types, Enter sends it to the chat that asked, and the next question is up", async () => {
  const s = await screen()
  await s.keys.typeText("Oak, ")
  s.keys.pressEnter({ shift: true })
  await s.keys.typeText("please")
  await s.shows("please")
  s.keys.pressEnter()
  await s.shows("Sent to Floors.")
  expect(s.prompts).toEqual([
    {
      to: OTHER,
      text: "Oak, \nplease",
      sender: "person",
      metadata: { openforge_answers: { question: "q.wood", message: "msg_wood", line: "Which wood for the floor?" } },
    },
  ])
  await s.shows("2 questions wait for you")
  await s.shows("QUESTION IN A REVIEW")
  expect(s.frame()).not.toContain("Your answer to")
}, 20_000)

test("what he typed stays with its question, over other rows, a new question and closing the screen", async () => {
  const s = await screen()
  s.keys.pressArrow("down")
  s.keys.pressArrow("down")
  await s.shows("Your answer to House")
  await s.keys.typeText("Two of them")
  const lamp = { ...wood, id: "q.lamp", line: "Which lamp?", text: "Which lamp?", messageID: "msg_lamp", at: NOW }
  s.fake.questions = { open: 4, unread: 3, items: [lamp, wood, clip, doors] }
  s.events.emit({ id: "evt_q", type: "pacer.questions.updated", data: {} } as never)
  await s.shows("4 questions wait for you")
  await s.keys.typeText(", white")
  await s.shows("Two of them, white")
  s.keys.pressArrow("up")
  await s.shows("QUESTION IN A REVIEW")
  s.keys.pressEscape()
  await until(() => s.dialog.stack.length === 0)
  s.dispatch("replies.open")
  await s.shows("4 questions wait for you")
  for (let row = 0; row < 3; row++) s.keys.pressArrow("down")
  await s.shows("Two of them, white")
  // Not sent, it would come back in the next test.
  s.keys.pressEnter()
  await s.shows("Sent to House.")
}, 20_000)

test("what he types the moment a question comes up stays", async () => {
  const s = await screen()
  await s.shows("Type your answer")
  s.keys.pressArrow("down")
  s.keys.pressArrow("down")
  for (const letter of "Two") s.keys.pressKey(letter)
  await s.shows("Your answer to House")
  await s.shows(/│ │Two/)
  // Not kept, it would come back in the next test.
  for (let letter = 0; letter < 3; letter++) s.keys.pressBackspace()
  await s.shows("Type your answer")
}, 20_000)

/** Presses the keys of `text` in one go, with nothing between two of them: as when he types faster than the screen draws. */
const type = (s: Awaited<ReturnType<typeof screen>>, text: string) => {
  for (const letter of text) s.keys.pressKey(letter)
}
/** Two questions of chats, whose drafts no other test sees. */
const pair = (test: string) => [
  { ...wood, id: `${test}.wood`, messageID: `msg_${test}.wood` },
  { ...doors, id: `${test}.doors`, messageID: `msg_${test}.doors` },
]
const box = (text: string) => new RegExp(`│ │${text} *│`)
const EMPTY = box("Type your answer, Enter sends it")
/** What reaches the screen as the list of the questions changes. */
const arrive = (s: Awaited<ReturnType<typeof screen>>, items: PacerQuestion[]) => {
  s.fake.questions = { open: items.length, unread: 0, items }
  s.events.emit({ id: `evt_${items.length}`, type: "pacer.questions.updated", data: {} } as never)
}

test("what he types right after an arrow is all there, each word with its own question", async () => {
  const s = await screen({ questions: pair("arrow") })
  type(s, "Oak")
  s.keys.pressArrow("down")
  type(s, "Two")
  s.keys.pressArrow("up")
  type(s, " please")
  s.keys.pressArrow("down")
  type(s, " doors")
  await s.shows("Your answer to House")
  await s.shows(box("Two doors"))
  s.keys.pressArrow("up")
  await s.shows("Your answer to Floors")
  await s.shows(box("Oak please"))
}, 20_000)

test("what he types right before Enter is sent with the rest, and the next question's box is empty", async () => {
  const s = await screen({ questions: pair("enter") })
  type(s, "Oak")
  s.keys.pressEnter()
  type(s, "Two")
  await s.shows("Your answer to House")
  await s.shows(box("Two"))
  s.keys.pressEnter()
  await until(() => s.prompts.length === 2)
  expect(s.prompts.map((prompt) => prompt.text)).toEqual(["Oak", "Two"])
}, 20_000)

test("a question that arrives while he types leaves him at his, on a screen just opened too", async () => {
  const [mine, other] = pair("arrives")
  const s = await screen({ questions: [mine!, other!] })
  type(s, "Oak")
  arrive(s, [
    { ...wood, id: "arrives.lamp", line: "Which lamp?", messageID: "msg_arrives.lamp", at: NOW },
    mine!,
    other!,
  ])
  await s.shows("3 questions wait for you")
  type(s, " please")
  await s.shows(box("Oak please"))
  s.keys.pressArrow("up")
  await s.shows(EMPTY)
}, 20_000)

test("a question that stops waiting while he answers it stays until he leaves it", async () => {
  const [mine, other] = pair("closed")
  const s = await screen({ questions: [mine!, other!] })
  type(s, "Oak")
  await s.shows(box("Oak"))
  arrive(s, [other!])
  await until(() => s.fake.calls.filter((call) => call.method === "GET" && call.path.endsWith("/questions")).length > 1)
  await Bun.sleep(100)
  type(s, " please")
  await s.shows(box("Oak please"))
  s.keys.pressArrow("down")
  await s.shows("1 question waits for you")
  await s.shows(EMPTY)
  // Waiting again it has them, and holds him also before he types on.
  arrive(s, [mine!, other!])
  await s.shows("2 questions wait for you")
  s.keys.pressArrow("up")
  await s.shows(box("Oak please"))
  arrive(s, [other!])
  await Bun.sleep(100)
  type(s, ", now")
  await s.shows(box("Oak please, now"))
}, 20_000)

test("letters pressed in one go with Ctrl+D stay with the question he dismisses", async () => {
  const s = await screen({ questions: pair("dismissed") })
  type(s, "Oak")
  s.keys.pressKey("d", { ctrl: true })
  await s.shows("1 question waits for you")
  await s.shows(EMPTY)
  s.keys.pressKey("z", { ctrl: true })
  await s.shows("2 questions wait for you")
  await s.shows(box("Oak"))
}, 20_000)

test("an answer that is refused doesn't take him from the next one he already types", async () => {
  const s = await screen({ questions: pair("refused"), refuse: "The chat is archived." })
  type(s, "Ash")
  s.keys.pressEnter()
  type(s, "Two")
  await s.shows("Not sent:")
  type(s, " doors")
  await s.shows(box("Two doors"))
  s.keys.pressArrow("up")
  await s.shows(box("Ash"))
}, 20_000)

test("what he types as the screen opens and right before it closes is kept", async () => {
  const s = await screen({ questions: pair("opens") })
  s.keys.pressEscape()
  await until(() => s.dialog.stack.length === 0)
  s.dispatch("replies.open")
  type(s, "Oak")
  // In one go, as the terminal would read Esc and the next key as one.
  s.dialog.clear()
  await until(() => s.dialog.stack.length === 0)
  s.dispatch("replies.open")
  await s.shows(box("Oak"))
  type(s, " please")
  await s.shows(box("Oak please"))
}, 20_000)

test("what he types right after Ctrl+F goes to the search, and what follows it to the question again", async () => {
  const s = await screen({ questions: pair("search") })
  type(s, "Oak")
  s.keys.pressKey("f", { ctrl: true })
  type(s, "doors")
  await s.shows(/[1-9] found/)
  s.keys.pressEnter()
  type(s, "Two")
  await s.shows("Your answer to House")
  await s.shows(box("Two"))
  s.keys.pressKey("f", { ctrl: true })
  type(s, "x")
  await s.shows(/Memories +doorsx/)
  s.keys.pressEscape()
  await s.shows(box("Oak"))
  s.keys.pressArrow("down")
  await s.shows(box("Two"))
}, 20_000)

test("a search he leaves in the same go takes nothing from his answer and stays gone", async () => {
  const s = await screen({ questions: pair("left") })
  type(s, "Oak")
  s.keys.pressKey("f", { ctrl: true })
  type(s, "doors")
  s.keys.pressEscape()
  // The terminal's Esc waits for what may belong to it.
  await s.shows(/Memories +Search/)
  type(s, " please")
  await s.shows(box("Oak please"))
  expect(s.frame()).toMatch(/Memories +Search/)
}, 20_000)

test("what he types while a new question comes into view goes to the one he sees", async () => {
  const [mine, other] = pair("reads")
  const s = await screen({ questions: [mine!, other!] })
  await until(() => s.marks().length > 0)
  await s.shows("Your answer to Floors")
  arrive(s, [{ ...wood, id: "reads.lamp", line: "Which lamp?", messageID: "msg_reads.lamp", at: NOW }, mine!, other!])
  await s.shows("3 questions wait for you")
  type(s, "Oak")
  await s.shows(box("Oak"))
  s.keys.pressArrow("up")
  await s.shows(EMPTY)
}, 20_000)

test("an answer that is refused comes back with his words", async () => {
  const s = await screen({ refuse: "The chat is archived." })
  await s.keys.typeText("Ash")
  s.keys.pressEnter()
  await s.shows("Not sent:")
  await s.shows("3 questions wait for you")
  await s.shows(/│ │Ash/)
  // Past the end of his words → goes on to the next part, and they wait for him.
  s.keys.pressArrow("left")
  s.keys.pressArrow("right")
  await s.shows(/│ │Ash/)
  s.keys.pressArrow("right")
  await s.shows("Oak everywhere")
  s.keys.pressArrow("left")
  await s.shows(/│ │Ash/)
  for (let letter = 0; letter < 3; letter++) s.keys.pressBackspace()
  await s.shows("Type your answer")
}, 20_000)

test("a question of a review opens its review", async () => {
  const s = await screen()
  s.keys.pressArrow("down")
  await s.shows("2. Cut it")
  s.keys.pressEnter()
  await until(() => s.fake.calls.some((call) => call.path.endsWith("/review/task/7rm9fa7ctm35")))
}, 20_000)

test("Ctrl+D dismisses a question and Ctrl+Z brings it back", async () => {
  const s = await screen()
  s.keys.pressKey("d", { ctrl: true })
  await s.shows("2 questions wait for you")
  await s.shows("Dismissed. Ctrl+Z brings it back.")
  s.keys.pressKey("z", { ctrl: true })
  await s.shows("3 questions wait for you")
  await s.shows("Your answer to Floors")
  expect(s.marks().filter((mark) => (mark as { what: string }).what !== "read")).toEqual([
    { ids: ["q.wood"], what: "dismissed" },
    { ids: ["q.wood"], what: "open" },
  ])
}, 20_000)

test("after the last one in the list the cursor goes to a question that still waits, not to the replies", async () => {
  const s = await screen()
  s.keys.pressArrow("down")
  s.keys.pressArrow("down")
  await s.shows("Your answer to House")
  s.keys.pressKey("d", { ctrl: true })
  await s.shows("2 questions wait for you")
  await s.shows("QUESTION IN A REVIEW")
}, 20_000)

test("opened again it shows the questions at once, before they are read anew", async () => {
  const s = await screen()
  await s.keys.typeText("Oak")
  s.keys.pressEnter()
  await s.shows("Sent to Floors.")
  s.keys.pressEscape()
  await until(() => s.dialog.stack.length === 0)
  s.fake.delay = 60_000
  s.dispatch("replies.open")
  // Without the one he has just answered.
  await s.shows("2 questions wait for you")
}, 20_000)

test("Tab shows one label alone, and Enter goes to a reply in its chat", async () => {
  const s = await screen()
  for (let label = 0; label < 4; label++) s.keys.pressTab()
  await s.shows(/Done +The stairs are finished(?![^]*Went on with the hall)/)
  // The questions stay on top, and the cursor is on the first of that label.
  expect(s.frame()).toContain("3 questions wait for you")
  await s.shows("DONE")
  s.keys.pressEnter()
  await until(() => s.dialog.stack.length === 0)
  expect(s.route.data).toMatchObject({ type: "session", sessionID: CHAT, messageID: "msg_done" })
}, 20_000)

test("the arrows show the decisions with the standing rules, and the memories", async () => {
  const s = await screen()
  s.keys.pressArrow("right")
  await s.shows("Oak everywhere")
  expect(above(s.frame(), "Oak everywhere", "No squeaks")).toBe(true)
  expect(s.frame()).toContain("Main (planner)")
  expect(s.frame()).toContain("Said in chat.")
  expect(s.frame()).not.toContain("wait for you")
  s.keys.pressArrow("right")
  await s.shows("The stairs have 14 steps.")
}, 20_000)

test("the search shows its keys, not what was said of the question before", async () => {
  const s = await screen()
  s.keys.pressKey("d", { ctrl: true })
  await s.shows("Dismissed. Ctrl+Z brings it back.")
  s.keys.pressKey("f", { ctrl: true })
  await s.shows("leave the search")
}, 20_000)

test("Ctrl+F searches the questions, the replies, the decisions and the memories at once", async () => {
  const s = await screen()
  s.keys.pressKey("f", { ctrl: true })
  await s.shows("Search all three")
  await s.keys.typeText("oak")
  await s.shows("2 found")
  expect(s.frame()).toMatch(/Question +Floors/)
  expect(s.frame()).toMatch(/Decision +Every floor is oak/)
  s.keys.pressEscape()
  await s.shows("3 questions wait for you")
}, 20_000)

test("under Question stand the project's, each with what became of it, and Ctrl+Z brings a dismissed one back", async () => {
  const s = await screen({ replies: project })
  for (let label = 0; label < 2; label++) s.keys.pressTab()
  await s.shows(/Question +Which nails\?/)
  expect(s.frame()).toMatch(/Dismissed +Floors/)
  // One whose title CLIProxyPacer doesn't know has the one openforge knows.
  expect(s.frame()).toMatch(new RegExp(`Answered +${OTHER}`))
  // The open one stands on top alone.
  expect(s.frame()).not.toMatch(/Question +Which wood/)
  expect(s.frame()).toContain("3 questions wait for you")
  expect(s.frame()).toContain("bring back")
  const nails = { ...wood, id: "q.nails", line: "Which nails?", text: "Which nails?", messageID: "msg_nails", at: 1 }
  s.fake.questions = { open: 4, unread: 3, items: [wood, clip, doors, nails] }
  s.keys.pressKey("z", { ctrl: true })
  await s.shows("4 questions wait for you")
  await s.shows("Your answer to Floors")
  await s.shows("Back among the open questions.")
  expect(s.marks()).toContainEqual({ ids: ["q.nails"], what: "open" })
  expect(s.frame()).not.toMatch(/Dismissed +Floors/)
}, 20_000)

test("under Question, while every one of them waits, it says that none is answered or dismissed", async () => {
  const s = await screen({ replies: [project[0]!] })
  for (let label = 0; label < 2; label++) s.keys.pressTab()
  await s.shows("None answered or dismissed yet")
  s.keys.pressTab()
  await s.shows("No replies with Look")
}, 20_000)

test("a label shows the replies of all the project's main chats, a page at a time", async () => {
  const many = Array.from({ length: 80 }, (_, index) => said(`${index}`, "done", `Room ${index} is painted`))
  const s = await screen({ replies: many })
  for (let label = 0; label < 4; label++) s.keys.pressTab()
  await s.shows(/Done +Room 0 is painted/)
  for (let row = 0; row < 52; row++) s.keys.pressArrow("down")
  await s.shows(/Done +Room 49 is painted/)
  await until(() => s.fake.calls.some((call) => call.query.cursor === "50"))
  await Bun.sleep(50)
  for (let row = 0; row < 11; row++) s.keys.pressArrow("down")
  await s.shows(/Done +Room 60 is painted/)
}, 20_000)

test("the search finds replies no page here has, once each, and opens one in its chat", async () => {
  const doubled = said("5", undefined, "Went on with the hall.", { sessionID: CHAT as never, title: "House" })
  const s = await screen({ replies: [...project, doubled] })
  s.fake.finds = (one) => ["4", "5"].includes(one.id)
  s.keys.pressKey("f", { ctrl: true })
  await s.shows("Search all three")
  await s.keys.typeText("hall")
  await s.shows("The cellar is dry")
  await s.shows("Oak everywhere")
  expect(s.frame().split("Went on with the hall.")).toHaveLength(3)
  expect(s.frame()).toContain("3 found")
  s.keys.pressArrow("down")
  await s.shows("open its chat")
  s.keys.pressEnter()
  await until(() => s.route.data.type === "session" && s.route.data.sessionID === OTHER)
}, 20_000)

test("a row names a task as the texts do", async () => {
  const s = await screen({
    names: true,
    questions: [{ ...wood, line: "May 7rm9fa7ctm35 go?", text: "May 7rm9fa7ctm35 go?" }, clip],
  })
  await s.shows(/● May Task:.Cheap clip previews go\?/)
}, 20_000)

test("in a narrow window the text stands under the list, and with many questions the replies keep their place", async () => {
  const many = Array.from({ length: 59 }, (_, index) => ({
    ...wood,
    id: `q.${index}`,
    line: `Question number ${index}?`,
    text: `Question number ${index}?`,
    at: NOW - index * MINUTE,
  }))
  const s = await screen({ width: 80, height: 30, questions: many })
  expect(s.frame()).toContain("59 questions wait for you")
  expect(above(s.frame(), "Question number 0?", "Went on with the hall.")).toBe(true)
  expect(above(s.frame(), "Went on with the hall.", "Your answer to Floors")).toBe(true)
  for (let row = 0; row < 10; row++) s.keys.pressArrow("down")
  await s.shows("Question number 10?")
  expect(s.frame()).toContain("Went on with the hall.")
}, 20_000)

/** To the chat's newest reply, under the three questions. */
const toReplies = (s: Awaited<ReturnType<typeof screen>>, rows = 3) => {
  for (let row = 0; row < rows; row++) s.keys.pressArrow("down")
}

test("under a plain reply he writes to its chat, about that reply, and is still on it afterwards", async () => {
  const s = await screen()
  toReplies(s, 4)
  await s.shows("The rail as well.")
  await s.shows(`Your message to ${CHAT}`)
  await s.shows("Write about this reply, Enter sends it")
  type(s, "Which rail?")
  s.keys.pressEnter()
  await s.shows("Sent to")
  await until(() => s.prompts.length === 1)
  expect(s.prompts).toEqual([
    {
      to: CHAT,
      text: "Which rail?",
      sender: "person",
      metadata: { openforge_about: { message: "msg_done", line: "The stairs are finished" } },
    },
  ])
  // No question is touched by it.
  await s.shows("3 questions wait for you")
  expect(s.marks().filter((mark) => (mark as { what: string }).what !== "read")).toEqual([])
  await s.shows("Write about this reply")
  expect(s.frame()).toContain("The rail as well.")
  // Without words Enter goes to it, as before.
  s.keys.pressEnter()
  await until(() => s.route.data.type === "session" && s.route.data.messageID === "msg_done")
}, 20_000)

test("under another chat's reply, and a question that is closed, he writes to that chat", async () => {
  const s = await screen({ replies: project })
  for (let label = 0; label < 2; label++) s.keys.pressTab()
  await s.shows(/Dismissed +Floors/)
  await s.shows("Your message to Floors")
  type(s, "Brass ones")
  s.keys.pressEnter()
  await until(() => s.prompts.length === 1)
  s.keys.pressTab()
  s.keys.pressTab()
  await s.shows(/Done +The cellar is dry/)
  // One whose message isn't known names its line alone.
  type(s, "Paint it")
  s.keys.pressEnter()
  await until(() => s.prompts.length === 2)
  expect(s.prompts.map(({ to, metadata }) => ({ to, metadata }))).toEqual([
    { to: OTHER, metadata: { openforge_about: { message: "msg_nails", line: "Which nails?" } } },
    { to: OTHER, metadata: { openforge_about: { line: "The cellar is dry" } } },
  ])
}, 20_000)

test("under a decision he writes to the chat it was made in; a rule without a chat and a memory have no field", async () => {
  const s = await screen()
  s.keys.pressArrow("right")
  await s.shows("Oak everywhere")
  await s.shows("Write about this decision, Enter sends it")
  type(s, "Not in the bath")
  s.keys.pressEnter()
  await until(() => s.prompts.length === 1)
  expect(s.prompts[0]).toMatchObject({
    to: OTHER,
    metadata: { openforge_about: { line: "Oak everywhere", what: "decision" } },
  })
  s.keys.pressArrow("down")
  await s.shows("Screw every board.")
  expect(s.frame()).not.toContain("Write about")
  s.keys.pressArrow("right")
  await s.shows("The stairs have 14 steps.")
  expect(s.frame()).not.toContain("Write about")
}, 20_000)

test("what he typed under a reply stays with it, and one refused comes back", async () => {
  const s = await screen({ refuse: "The chat is archived." })
  toReplies(s)
  await s.shows("Your message to")
  type(s, "Hall")
  s.keys.pressArrow("down")
  type(s, "Rail")
  s.keys.pressArrow("up")
  await s.shows(box("Hall"))
  s.keys.pressEscape()
  await until(() => s.dialog.stack.length === 0)
  s.dispatch("replies.open")
  await s.shows("3 questions wait for you")
  // It stands among the replies still, not on top with the questions.
  expect(above(s.frame(), "Which doors?", "Went on with the hall.")).toBe(true)
  toReplies(s, 4)
  await s.shows(box("Rail"))
  s.keys.pressEnter()
  await s.shows("Not sent:")
  await s.shows(box("Rail"))
  for (let letter = 0; letter < 4; letter++) s.keys.pressBackspace()
  s.keys.pressArrow("up")
  await s.shows(box("Hall"))
  for (let letter = 0; letter < 4; letter++) s.keys.pressBackspace()
  await s.shows("Write about this reply")
}, 20_000)

test("a refusal after he closed the screen is told, and his words wait under that reply", async () => {
  const s = await screen({ refuse: "The chat is archived.", slow: 200 })
  toReplies(s)
  await s.shows("Your message to")
  type(s, "Hall")
  s.keys.pressEnter()
  s.keys.pressEscape()
  await until(() => s.dialog.stack.length === 0)
  await s.shows("Not sent:")
  s.dispatch("replies.open")
  await s.shows("3 questions wait for you")
  toReplies(s)
  await s.shows(box("Hall"))
  for (let letter = 0; letter < 4; letter++) s.keys.pressBackspace()
  await s.shows("Write about this reply")
}, 20_000)

test("the line of a reply is its first with words, without Markdown's signs", async () => {
  const s = await screen({
    replies: [said("9", "done", "## **[The hall](https://a.b/c)** is *done*, `oak` and 2*3 all\n\nMore.")],
  })
  for (let label = 0; label < 4; label++) s.keys.pressTab()
  await s.shows("Your message to Floors")
  type(s, "Good")
  s.keys.pressEnter()
  await until(() => s.prompts.length === 1)
  expect(s.prompts[0].metadata.openforge_about.line).toBe("The hall is done, oak and 2*3 all")
}, 20_000)

test("from the search Tab goes to the field under what it found", async () => {
  const s = await screen()
  s.keys.pressKey("f", { ctrl: true })
  await s.shows("Search all three")
  await s.keys.typeText("hall")
  await s.shows("Your message to")
  s.keys.pressTab()
  await s.shows("Write about this reply")
  type(s, "Wide?")
  await s.shows(box("Wide\\?"))
  s.keys.pressEnter()
  await until(() => s.prompts.length === 1)
  expect(s.prompts[0].metadata.openforge_about.message).toBe("msg_plain")
}, 20_000)

test("a question that arrives while he writes under a reply leaves him at it", async () => {
  const s = await screen()
  toReplies(s)
  await s.shows("Your message to")
  type(s, "Hall")
  arrive(s, [{ ...wood, id: "at.lamp", line: "Which lamp?", messageID: "msg_at.lamp", at: NOW }, wood, clip, doors])
  await s.shows("4 questions wait for you")
  type(s, " too")
  await s.shows(box("Hall too"))
  s.keys.pressEnter()
  await until(() => s.prompts.length === 1)
  expect(s.prompts[0].metadata.openforge_about.message).toBe("msg_plain")
}, 20_000)
