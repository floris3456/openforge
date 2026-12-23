import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test"
import type { OpenCodeEvent, SessionMessageAssistant, SessionMessageInfo } from "@opencode/client"
import { createAppFixture } from "./fixture/app"
import { directory, json } from "./fixture/tui-client"

// The owner's words, 23 Dec 2026: a thought shows the moment it begins, with a time that counts up in tenths of a second
// until one minute, then in seconds. Claude's opens long before its first words; a route whose thinking comes after the
// fact shows nothing at all meanwhile, so its row begins as the request goes.

const CHAT = "ses_thinking"
const NOW = Date.UTC(2026, 11, 23, 12)
const model = { providerID: "proxy", id: "thinker" }
beforeEach(() => setSystemTime(NOW))
afterEach(() => setSystemTime())

const step = (id: string, time: SessionMessageAssistant["time"], rest: Partial<SessionMessageAssistant> = {}) =>
  ({ type: "assistant", id, agent: "build", model, content: [], time, ...rest }) satisfies SessionMessageAssistant
const prompt = { type: "user", id: "msg_u1", text: "How many sheep?", time: { created: NOW - 60_000 } } as const

async function chat(input: {
  messages?: SessionMessageInfo[]
  active?: { thinking?: { assistantMessageID: string; since: number } } | false
  thinking?: "show" | "hide"
  verbosity?: "low"
}) {
  const session = {
    id: CHAT,
    projectID: "project",
    title: "Sheep",
    agent: "build",
    model,
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0, busy: NOW - 60_000 },
  }
  const setup = await createAppFixture({
    width: 100,
    height: 30,
    args: { sessionID: CHAT },
    config: { animations: false, session: { thinking: input.thinking, verbosity: input.verbosity } },
    fetch: (url) => {
      if (url.pathname === "/api/session/active")
        return json({ data: input.active === false ? {} : { [CHAT]: { type: "running", ...input.active } } })
      if (url.pathname === `/api/session/${CHAT}`) return json({ data: session })
      if (url.pathname === `/api/session/${CHAT}/message`)
        return json({ data: (input.messages ?? [prompt]).toReversed(), cursor: {} })
      if (url.pathname === `/api/session/${CHAT}/inbox` || url.pathname === `/api/session/${CHAT}/permission`)
        return json({ data: [] })
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("How many sheep?"))
  let seq = 0
  const emit = (type: string, data: object, durable = true) =>
    setup.events.emit({
      id: `evt_${++seq}`,
      created: Date.now(),
      type,
      ...(durable ? { durable: { aggregateID: CHAT, seq, version: 1 } } : {}),
      location: { directory },
      data: { sessionID: CHAT, assistantMessageID: "msg_a1", ...data },
    } as unknown as OpenCodeEvent)
  return {
    setup,
    emit,
    started: (thinking?: number) =>
      emit("session.step.started", { agent: "build", model, started: Date.now(), thinking }),
    ended: (reasoning: number, finish = "tool-calls") =>
      emit("session.step.ended", {
        finish,
        cost: 0,
        tokens: { input: 1, output: 1, reasoning, cache: { read: 0, write: 0 } },
      }),
    /** The line with the thought once `ms` have passed since `NOW`. */
    async at(ms: number, shows: string) {
      setSystemTime(NOW + ms)
      setup.renderer.requestRender()
      const frame = await setup.waitForFrame((frame) => frame.includes(shows))
      return frame.split("\n").filter((line) => /Think|Thought/.test(line)).length
    },
    [Symbol.asyncDispose]: () => setup[Symbol.asyncDispose](),
  }
}

for (const thinking of ["hide", "show"] as const) {
  test(`a thought shows with its time from the moment it opens, before any words (${thinking})`, async () => {
    await using app = await chat({ thinking })
    app.started()
    app.emit("session.reasoning.started", { ordinal: 0, since: NOW })
    expect(await app.at(0, "Thinking · 0.0s")).toBe(1)
    expect(await app.at(4_300, "Thinking · 4.3s")).toBe(1)
    app.emit("session.reasoning.delta", { ordinal: 0, delta: "**Counting**\n\nNine" }, false)
    expect(await app.at(59_900, thinking === "hide" ? "Thinking: Counting · 59.9s" : "Thinking · 59.9s")).toBe(1)
    expect(await app.at(61_700, " · 1m 1s")).toBe(1)
    setSystemTime(NOW + 62_340)
    app.emit("session.reasoning.ended", { ordinal: 0, text: "**Counting**\n\nNine." })
    await app.setup.waitForFrame((frame) => /Thought.*1m 2s/.test(frame) && !frame.includes("Thinking"))
  })
}

test("a step that thinks before it has a message shows it as its request goes, and corrects its start at the end", async () => {
  await using app = await chat({})
  app.emit("session.step.thinking", { since: NOW }, false)
  expect(await app.at(3_100, "Thinking · 3.1s")).toBe(1)
  // Its request waited 600 ms at the proxy, which is no thinking; the running time never goes back for it.
  app.started(NOW + 600)
  expect(await app.at(4_000, "Thinking · 4.0s")).toBe(1)
  app.emit("session.step.first-token", {})
  app.emit("session.reasoning.started", { ordinal: 0, since: NOW + 600 })
  expect(await app.at(8_000, "Thinking · 8.0s")).toBe(1)
  app.emit("session.reasoning.ended", { ordinal: 0, text: "**Counting**\n\nNine.", since: NOW + 600 })
  await app.setup.waitForFrame((frame) => frame.includes("Thought: Counting · 7.4s") && !frame.includes("Thinking"))
  // The step's next thought has a time of its own.
  app.emit("session.reasoning.started", { ordinal: 1, since: NOW + 8_000 })
  expect(await app.at(9_100, "Thinking: Counting · 1.1s")).toBe(1)
})

test("with little detail, a running thought's time never goes back either", async () => {
  await using app = await chat({ verbosity: "low" })
  app.emit("session.step.thinking", { since: NOW }, false)
  expect(await app.at(4_000, "· 4.0s")).toBe(1)
  app.started()
  app.emit("session.reasoning.started", { ordinal: 0, since: NOW + 4_000 })
  expect(await app.at(4_200, "· 4.2s")).toBe(1)
})

test("thinking that never says a word keeps its row when the step's tokens count it, and has none when they don't", async () => {
  await using app = await chat({})
  for (const [id, reasoning] of [
    ["msg_a1", 700],
    ["msg_a2", 0],
  ] as const) {
    setSystemTime(NOW)
    app.emit("session.step.thinking", { assistantMessageID: id, since: NOW }, false)
    await app.setup.waitForFrame((frame) => frame.includes("Thinking"))
    setSystemTime(NOW + 5_200)
    app.emit("session.step.started", { assistantMessageID: id, agent: "build", model, started: NOW, thinking: NOW })
    app.emit("session.step.first-token", { assistantMessageID: id })
    app.emit("session.text.started", { assistantMessageID: id, ordinal: 0 })
    app.emit("session.text.ended", { assistantMessageID: id, ordinal: 0, text: `Answer of ${id}` })
    await app.setup.waitForFrame((frame) => frame.includes(`Answer of ${id}`) && !frame.includes("Thinking"))
    app.emit("session.step.ended", {
      assistantMessageID: id,
      finish: "tool-calls",
      cost: 0,
      tokens: { input: 1, output: 1, reasoning, cache: { read: 0, write: 0 } },
    })
  }
  await app.setup.waitForVisualIdle({ quietFrames: 3 })
  expect(app.setup.captureCharFrame().match(/Thought · 5\.2s/g)).toHaveLength(1)
})

const running = { thinking: { assistantMessageID: "msg_a1", since: NOW - 12_300 } }
const cases: [string, Parameters<typeof chat>[0], string][] = [
  ["before the step has a message", { active: running }, "Thinking · 12.3s"],
  [
    "before it has words",
    { messages: [prompt, step("msg_a1", { created: NOW - 13_000, thinking: NOW - 12_300 })] },
    "Thinking · 12.3s",
  ],
  [
    "once its block is open",
    {
      messages: [
        prompt,
        step(
          "msg_a1",
          { created: NOW - 13_000 },
          { content: [{ type: "reasoning", text: "", time: { created: NOW - 12_300 } }] },
        ),
      ],
    },
    "Thinking · 12.3s",
  ],
  [
    "with little detail",
    {
      verbosity: "low",
      messages: [
        prompt,
        step(
          "msg_a1",
          { created: NOW - 13_000 },
          { content: [{ type: "reasoning", text: "", time: { created: NOW - 12_300 } }] },
        ),
      ],
    },
    "Thinking… · 12.3s",
  ],
  [
    "after it, without a word of it",
    {
      active: false,
      messages: [
        prompt,
        step(
          "msg_a1",
          { created: NOW - 13_000, thinking: NOW - 12_300, firstToken: NOW - 2_000, completed: NOW - 1_000 },
          {
            content: [{ type: "text", text: "Nine." }],
            finish: "stop",
            tokens: { input: 1, output: 1, reasoning: 900, cache: { read: 0, write: 0 } },
          },
        ),
      ],
    },
    "Thought · 10.3s",
  ],
]
for (const [when, input, shows] of cases)
  test(`a screen opened in the middle of the thinking shows the same row and time: ${when}`, async () => {
    await using app = await chat(input)
    expect(await app.at(0, shows)).toBe(1)
  })

test("a retry, a stopped step and one that a dead service left show no thought that goes on for ever", async () => {
  await using app = await chat({})
  const gone = () => app.setup.waitForFrame((frame) => !/Thinking|Thought/.test(frame))
  // A stop before anything of the step was there.
  app.emit("session.step.thinking", { since: NOW }, false)
  await app.at(1_000, "Thinking · 1.0s")
  app.emit("session.step.thinking", {}, false)
  await gone()
  // An error before its first output, tried again: the wait shows no thought, the next request a new one.
  app.emit("session.step.thinking", { since: NOW + 1_000 }, false)
  await app.at(2_000, "Thinking · 1.0s")
  app.started(NOW + 1_000)
  app.emit("session.retry.scheduled", {
    attempt: 1,
    at: NOW + 60_000,
    error: { type: "provider.unavailable", message: "Overloaded" },
  })
  await gone()
  app.emit("session.step.thinking", { since: NOW + 2_000 }, false)
  expect(await app.at(2_500, "Thinking · 0.5s")).toBe(1)
  // A stop in the middle of the thinking.
  app.started(NOW + 2_000)
  app.emit("session.step.failed", { error: { type: "aborted", message: "Step interrupted" } })
  await gone()
})

test("a step that a stopped service left in the middle of a thought has no row, and none that counts", async () => {
  const left = (text: string) =>
    step(
      "msg_a1",
      { created: NOW - 90_000 },
      { content: [{ type: "reasoning", text, time: { created: NOW - 90_000 } }] },
    )
  for (const active of [false, {}] as const) {
    await using silent = await chat({ active, messages: [prompt, left("")] })
    await silent.setup.waitForVisualIdle({ quietFrames: 3 })
    expect(silent.setup.captureCharFrame()).not.toMatch(/Think|Thought/)
    await using words = await chat({ active, messages: [prompt, left("**Counting**\n\nNi")] })
    await words.setup.waitForFrame((frame) => /Thought: Counting *$/m.test(frame) && !frame.includes("Thinking"))
  }
})
