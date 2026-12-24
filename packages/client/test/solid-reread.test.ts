import { expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { unwrap } from "solid-js/store"
import { createData, type CreateDataInput } from "../src/solid"
import { OpenCode, type OpenCodeEvent, type SessionMessageInfo } from "../src/promise"

// openforge (workspace task j0taphhk2bt3): a read of a chat's messages is older than the events that come while it runs,
// and those never come again. Laid over the screen as it was, it took back whatever they had said: a thought whose end
// was among them counted on through the whole compaction after it. The package's test script runs this file
// a second time on the build of Solid that the program uses: Bun takes the one for servers, which changes no object in
// place.

const sessionID = "ses_reread"
const model = { providerID: "demo", id: "model" }
const tokens = { input: 10, output: 4, reasoning: 0, cache: { read: 3, write: 0 } }

type Said = {
  [Type in OpenCodeEvent["type"]]: { type: Type; data: Extract<OpenCodeEvent, { type: Type }>["data"] }
}[Extract<OpenCodeEvent, { type: `session.${string}` }>["type"]]

/** Numbers the events as the service does: one that is only streamed gets no number. */
function numbered(said: readonly Said[]): OpenCodeEvent[] {
  let seq = 0
  return said.map((event, index) => {
    const id = `evt_${String(index).padStart(3, "0")}`
    const streamed =
      event.type.endsWith(".delta") || event.type === "session.step.thinking" || event.type === "session.tool.progress"
    return {
      ...event,
      id,
      created: 1_000 + index,
      ...(streamed ? {} : { durable: { aggregateID: sessionID, seq: seq++, version: 1 } }),
    } as OpenCodeEvent
  })
}
const seqOf = (event: OpenCodeEvent | undefined) =>
  event && "durable" in event && event.durable ? event.durable.seq : undefined

function screen(read?: () => Promise<{ data: readonly SessionMessageInfo[]; seq?: number }>) {
  const listeners = new Set<Parameters<CreateDataInput["event"]["listen"]>[0]>()
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async (input, init) => {
      const { pathname } = new URL((input instanceof Request ? input : new Request(input, init)).url)
      if (!read || !pathname.endsWith("/message")) throw new Error(`Unexpected request: ${pathname}`)
      const { data, seq } = await read()
      return Response.json({ data: data.toReversed(), cursor: {}, seq })
    },
  })
  return createRoot((dispose) => {
    const data = createData({
      api: () => api,
      directory: "/project",
      event: {
        on: () => () => {},
        listen(handler) {
          listeners.add(handler)
          return () => listeners.delete(handler)
        },
      },
    })
    return {
      data,
      messages: () => structuredClone(unwrap(data.session.message.list(sessionID))),
      emit: (events: readonly OpenCodeEvent[]) =>
        events.forEach((event) =>
          listeners.forEach((listener) => listener({ name: event.type, details: structuredClone(event) })),
        ),
      [Symbol.dispose]: dispose,
    }
  })
}

/** The messages after `events` as a screen has them that saw them all; `stored` as the service reads them back. */
function after(events: readonly OpenCodeEvent[], stored = false) {
  using it = screen()
  it.emit(stored ? events.filter((event) => seqOf(event) !== undefined) : events)
  if (!stored) return it.messages()
  const waits = new Set(it.data.session.input.list(sessionID))
  return it.messages().filter((message) => !waits.has(message.id))
}

/** The messages the service had stored after `events`, the text still being written with what was written of it by then. */
function written(events: readonly OpenCodeEvent[]) {
  const whole = new Map(after(events).map((message) => [message.id, message]))
  return after(events, true).map((message) => {
    const live = whole.get(message.id)
    if (message.type !== "assistant" || message.time.completed || live?.type !== "assistant") return message
    const at = message.content.findLastIndex((part) => part.type === "text")
    return { ...message, content: message.content.map((part, index) => (index === at ? live.content[at]! : part)) }
  })
}

/** A screen that begins to read the chat after `begin` events and has the answer, the chat at `held`, after `end`. */
async function reread(
  events: readonly OpenCodeEvent[],
  at: {
    begin: number
    held: number
    end: number
    from?: number
    numbers?: boolean
    stored?: SessionMessageInfo[]
    known?: number
  },
) {
  const answer = Promise.withResolvers<{ data: readonly SessionMessageInfo[]; seq?: number }>()
  using it = screen(() => answer.promise)
  it.emit(events.slice(at.from ?? 0, at.begin))
  const reading = it.data.session.message.sync(sessionID)
  it.emit(events.slice(at.begin, at.end))
  const seq = events
    .slice(0, at.held)
    .map(seqOf)
    .findLast((seq) => seq !== undefined)
  answer.resolve({
    data: at.stored ?? after(events.slice(0, at.held), true),
    ...(at.numbers ? { seq: seq ?? -1 } : {}),
  })
  await reading
  const then = it.messages()
  const caughtUp = Math.max(at.end, at.known ?? at.held)
  it.emit(events.slice(at.end, caughtUp))
  const caught = it.messages()
  it.emit(events.slice(caughtUp))
  return { then, caught, caughtUp, last: it.messages() }
}

const step = (assistantMessageID: string) => ({ sessionID, assistantMessageID })
const begins = (id: string): Said => ({
  type: "session.step.started",
  data: { ...step(id), agent: "build", model, started: 900 },
})
const ends = (id: string): Said => ({
  type: "session.step.ended",
  data: { ...step(id), finish: "stop", cost: 0.01, tokens },
})

test("a thought that ended while the chat was being read doesn't count on through the compaction after it", async () => {
  const events = numbered([
    begins("msg_000a"),
    { type: "session.reasoning.started", data: { ...step("msg_000a"), ordinal: 0 } },
    { type: "session.reasoning.delta", data: { ...step("msg_000a"), ordinal: 0, delta: "Hm" } },
    { type: "session.reasoning.ended", data: { ...step("msg_000a"), ordinal: 0, text: "Hm." } },
    ends("msg_000a"),
    { type: "session.compaction.started", data: { sessionID, reason: "auto" } },
  ])
  const { then } = await reread(events, { begin: 3, held: 3, end: 6 })
  expect(then).toMatchObject([
    {
      type: "assistant",
      content: [{ type: "reasoning", text: "Hm.", time: { completed: 1_003 } }],
      time: { completed: 1_004 },
    },
    { type: "compaction", status: "running" },
  ])
})

const textsOf = (messages: readonly SessionMessageInfo[]) =>
  messages.flatMap((message) =>
    message.type === "assistant" ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])) : [],
  )

const words = (kind: "text" | "reasoning", id: string, ordinal: number, whole: string): Said[] => {
  const at = { ...step(id), ordinal }
  const middle = Math.floor(whole.length / 2)
  const from = (offset: number) => (kind === "text" ? { offset } : {})
  return [
    { type: `session.${kind}.started`, data: at },
    { type: `session.${kind}.delta`, data: { ...at, ...from(0), delta: whole.slice(0, middle) } },
    { type: `session.${kind}.delta`, data: { ...at, ...from(middle), delta: whole.slice(middle) } },
    { type: `session.${kind}.ended`, data: { ...at, text: whole } },
  ]
}
const calls = (messageID: string, id: string): Said[] => {
  const at = { ...step(messageID), id }
  return [
    { type: "session.tool.input.started", data: { ...at, name: "read" } },
    { type: "session.tool.input.delta", data: { ...at, delta: '{"path"' } },
    { type: "session.tool.input.delta", data: { ...at, delta: ':"a"}' } },
    { type: "session.tool.input.ended", data: { ...at, text: '{"path":"a"}' } },
    { type: "session.tool.called", data: { ...at, input: { path: "a" }, executed: false } },
    { type: "session.tool.progress", data: { ...at, metadata: { read: 1 } } },
  ]
}
const prompts = (inboxID: string, text: string): Said[] => [
  {
    type: "session.inbox.enqueued",
    data: { sessionID, inboxID, item: { type: "user", delivery: "queue", payload: { text } } },
  },
  { type: "session.inbox.delivered", data: { sessionID, inboxID } },
]
const writes = (by: "cliproxypacer" | "openforge", phases?: { thinking: number; writing?: number }): Said => ({
  type: "session.compaction.writing",
  data: { sessionID, model, writer: { by }, ...phases },
})
const summary = (text: string): Said => ({ type: "session.compaction.delta", data: { sessionID, text } })
const shell = {
  id: "sh_1",
  command: "pwd",
  cwd: "/project",
  shell: "bash",
  file: "/tmp/out",
  metadata: {},
  time: { started: 1 },
}

const chats = {
  "a step that thinks, writes and calls": [
    ...prompts("msg_000a", "Look"),
    begins("msg_002a"),
    { type: "session.step.thinking", data: { ...step("msg_002a"), since: 950 } },
    { type: "session.step.first-token", data: step("msg_002a") },
    ...words("reasoning", "msg_002a", 0, "One thought."),
    ...words("text", "msg_002a", 0, "First words."),
    ...words("reasoning", "msg_002a", 1, "Another."),
    ...calls("msg_002a", "call_1"),
    { type: "session.text.started", data: { ...step("msg_002a"), ordinal: 1 } },
    { type: "session.text.ended", data: { ...step("msg_002a"), ordinal: 1, text: "More." } },
    {
      type: "session.tool.success",
      data: { ...step("msg_002a"), id: "call_1", content: [{ type: "text", text: "Found" }], executed: false },
    },
    ...calls("msg_002a", "call_2").filter((event) => !/delta|progress/.test(event.type)),
    {
      type: "session.tool.failed",
      data: { ...step("msg_002a"), id: "call_2", error: { type: "unknown", message: "Gone" }, executed: false },
    },
    { type: "session.step.streamed", data: step("msg_002a") },
    { type: "session.step.thinking", data: step("msg_002a") },
    ends("msg_002a"),
  ],
  "a compaction between two steps": [
    begins("msg_000a"),
    ...words("reasoning", "msg_000a", 0, "Hm."),
    ends("msg_000a"),
    { type: "session.compaction.started", data: { sessionID, reason: "auto" } },
    writes("cliproxypacer"),
    writes("cliproxypacer", { thinking: 1_101 }),
    writes("cliproxypacer", { thinking: 1_101, writing: 1_105 }),
    summary("Half a "),
    summary("summary"),
    writes("openforge"),
    writes("openforge", { thinking: 1_201, writing: 1_209 }),
    summary("A whole "),
    summary("one"),
    { type: "session.compaction.ended", data: { sessionID, reason: "auto", text: "A whole one", model } },
    begins("msg_040a"),
    ...words("text", "msg_040a", 0, "Going on."),
    ends("msg_040a"),
    { type: "session.execution.succeeded", data: { sessionID } },
  ],
  "two compactions in a row": [
    { type: "session.compaction.started", data: { sessionID, reason: "auto" } },
    writes("cliproxypacer", { thinking: 1_101 }),
    summary("The first"),
    { type: "session.compaction.ended", data: { sessionID, reason: "auto", text: "The first", model } },
    { type: "session.compaction.started", data: { sessionID, reason: "manual" } },
    writes("openforge"),
    writes("openforge", { thinking: 1_201, writing: 1_209 }),
    summary("The "),
    summary("second"),
    { type: "session.compaction.ended", data: { sessionID, reason: "manual", text: "The second", model } },
  ],
  "tries that fail": [
    ...prompts("msg_000a", "Look"),
    begins("msg_002a"),
    {
      type: "session.retry.scheduled",
      data: { ...step("msg_002a"), attempt: 1, at: 2_000, error: { type: "unknown", message: "Busy" } },
    },
    begins("msg_002a"),
    ...words("text", "msg_002a", 0, "Cut"),
    { type: "session.step.failed", data: { ...step("msg_002a"), error: { type: "unknown", message: "Down" } } },
    { type: "session.compaction.started", data: { sessionID, reason: "manual" } },
    summary("Half"),
    {
      type: "session.compaction.failed",
      data: { sessionID, reason: "manual", error: { type: "unknown", message: "Down" } },
    },
    { type: "session.execution.failed", data: { sessionID, error: { type: "unknown", message: "Down" } } },
    { type: "session.synthetic", data: { sessionID, text: "A note" } },
    { type: "session.shell.started", data: { sessionID, shell: { ...shell, status: "running" } } },
    {
      type: "session.shell.ended",
      data: {
        sessionID,
        shell: { ...shell, status: "exited", exit: 0 },
        output: { output: "/project", cursor: 8, size: 8, truncated: false },
      },
    },
    { type: "session.execution.interrupted", data: { sessionID, reason: "user" } },
  ],
  "a prompt taken back": [
    ...prompts("msg_000a", "Look"),
    begins("msg_002a"),
    ...words("text", "msg_002a", 0, "Yes."),
    ends("msg_002a"),
    { type: "session.execution.succeeded", data: { sessionID } },
    ...prompts("msg_009a", "No, that"),
    begins("msg_011a"),
    ...words("text", "msg_011a", 0, "Fine."),
    ends("msg_011a"),
    { type: "session.execution.succeeded", data: { sessionID } },
    { type: "session.revert.committed", data: { sessionID, to: "msg_009a" } },
    ...prompts("msg_020a", "Go on"),
    begins("msg_022a"),
    ...words("reasoning", "msg_022a", 0, "So."),
    ends("msg_022a"),
  ],
} satisfies Record<string, Said[]>

// Every length of a read takes minutes: `TEST_REREAD=all`.
const all = process.env.TEST_REREAD === "all"
/** How many events a read lasts at most here, beside the ones that last to the chat's end. */
const LASTS = all ? Infinity : 5
/** How many events an answer is ahead at most. */
const AHEAD = all ? Infinity : 2

// Wherever the read falls, the screen ends as one that never read. As soon as the answer is there it shows what that one
// shows by then, or, when the answer is ahead of the events, as soon as they have caught up with it.
test.each(
  Object.entries(chats).flatMap(([name, said]) => [
    { name, said, read: "at once" as const },
    { name: `${name}, its steps read after the rest`, said, read: "in pieces" as const },
    { name: `${name}, from a service that gives no number`, said, read: "without a number" as const },
    { name: `${name}, with what is written of a text so far`, said, read: "at once" as const, live: true },
    {
      name: `${name}, with what is written of a text so far, its steps read after the rest`,
      said,
      read: "in pieces" as const,
      live: true,
    },
  ]),
)(
  "no event is lost or applied twice wherever a read falls: $name",
  async ({ said, read, live: soFar = false }: { said: readonly Said[]; read: string; live?: boolean }) => {
    const events = numbered(said)
    const points = Array.from({ length: events.length + 1 }, (_, point) => point)
    // The names of a value's fields come in any order.
    const print = (value: unknown) =>
      JSON.stringify(value, (_, field) =>
        field && typeof field === "object" && !Array.isArray(field)
          ? Object.fromEntries(Object.entries(field).toSorted(([a], [b]) => a.localeCompare(b)))
          : field,
      )
    const live = points.map((point) => print(after(events.slice(0, point))))
    const stored = points.map((point) =>
      soFar ? written(events.slice(0, point)) : after(events.slice(0, point), true),
    )
    const texts = points.map((point) => print(textsOf(after(events.slice(0, point)))))
    const waits = (point: number) => events[point - 1]?.type === "session.inbox.enqueued"
    const wrong: string[] = []
    const check = async (at: Parameters<typeof reread>[1], ahead: boolean) => {
      const { then, caught, caughtUp, last } = await reread(events, at)
      const where = `begin ${at.begin}, held ${at.held}, end ${at.end}, from ${at.from}, after ${events[at.end - 1]?.type}`
      if (at.from === 0 && !ahead && print(then) !== live[at.end])
        wrong.push(`${where}, once read:\n${print(then)}\n${live[at.end]}`)
      if (at.from === 0 && print(caught) !== live[caughtUp])
        wrong.push(`${where}, caught up:\n${print(caught)}\n${live[caughtUp]}`)
      // Who opens the chat now has all that is written so far, too.
      if (soFar && !ahead && print(textsOf(then)) !== texts[at.end])
        wrong.push(`${where}, the texts once read:\n${print(textsOf(then))}\n${texts[at.end]}`)
      if (soFar && print(textsOf(caught)) !== texts[caughtUp])
        wrong.push(`${where}, the texts caught up:\n${print(textsOf(caught))}\n${texts[caughtUp]}`)
      if (print(last) !== live.at(-1)) wrong.push(`${where}, in the end:\n${print(last)}\n${live.at(-1)}`)
    }
    for (const begin of points)
      for (const end of points.slice(begin)) {
        if (end > begin + LASTS && end < events.length) continue
        const reach = points.slice(begin, end + AHEAD + 1)
        if (read === "in pieces") {
          for (const later of reach) {
            const steps = new Map(stored[later]!.map((message) => [message.id, message]))
            const pieces = stored[begin]!.flatMap((message) =>
              message.type === "assistant" ? (steps.get(message.id) ?? []) : [message],
            )
            await check({ begin, held: begin, end, from: 0, numbers: true, stored: pieces, known: later }, later > end)
          }
          continue
        }
        const numbers = read === "at once"
        // A client that opens the chat now has none of it, but reads what waits in the inbox.
        for (const held of numbers ? reach : points.slice(begin, end + 1))
          for (const from of waits(begin) || held !== end ? [0] : [0, begin])
            await check({ begin, held, end, from, numbers, stored: stored[held]! }, held > end)
      }
    if (wrong.length > 0) throw new Error(`${wrong.length} wrong, the first:\n${wrong[0]}`)
  },
  all ? 600_000 : 30_000,
)

test("a read that fails keeps nothing, and the next one still loses no event", async () => {
  const events = numbered(chats["a compaction between two steps"])
  const answers = [Promise.withResolvers<never>(), Promise.withResolvers<{ data: readonly SessionMessageInfo[] }>()]
  using it = screen(() => answers.shift()!.promise)
  const [failing, working] = answers
  it.emit(events.slice(0, 3))
  const first = it.data.session.message.sync(sessionID)
  it.emit(events.slice(3, 5))
  failing!.reject(new Error("Gone"))
  await expect(first).rejects.toThrow()
  it.emit(events.slice(5, 7))
  const second = it.data.session.message.sync(sessionID)
  it.emit(events.slice(7, 9))
  working!.resolve({ data: after(events.slice(0, 7), true) } as never)
  await second
  expect(it.messages()).toEqual(after(events.slice(0, 9)))
})

test("a piece written while a chat is read that was open before shows once, though it says the same as the one before", async () => {
  const at = { ...step("msg_000a"), ordinal: 0 }
  const piece = (offset: number): Said => ({ type: "session.text.delta", data: { ...at, offset, delta: "ha " } })
  const events = numbered([
    begins("msg_000a"),
    { type: "session.text.started", data: at },
    ...[0, 3, 6, 9].map(piece),
    { type: "session.text.ended", data: { ...at, text: "ha ha ha ha " } },
  ])
  // The read holds the first `held` events, wherever in the pieces that is.
  for (const held of [2, 3, 4, 5, 6]) {
    const { then, caught } = await reread(events, {
      begin: 2,
      held,
      end: 5,
      numbers: true,
      stored: written(events.slice(0, held)),
    })
    expect(textsOf(then)).toEqual([held === 6 ? "ha ha ha ha " : "ha ha ha "])
    expect(textsOf(caught)).toEqual([held === 6 ? "ha ha ha ha " : "ha ha ha "])
  }
})

test("after a lost connection, a text goes on from what the read holds of it", async () => {
  const at = { ...step("msg_000a"), ordinal: 0 }
  const events = numbered([
    begins("msg_000a"),
    { type: "session.text.started", data: at },
    { type: "session.text.delta", data: { ...at, offset: 0, delta: "One " } },
    { type: "session.text.delta", data: { ...at, offset: 4, delta: "two " } },
    { type: "session.text.delta", data: { ...at, offset: 8, delta: "three" } },
  ])
  using it = screen(async () => ({ data: written(events.slice(0, 4)), seq: 1 }))
  it.emit(events.slice(0, 3))
  it.emit([{ id: "evt_connected", created: 2_000, type: "server.connected", data: {} } as OpenCodeEvent])
  // The second piece never came; until the read is there, the third has nothing to go on from.
  it.emit(events.slice(4))
  expect(textsOf(it.messages())).toEqual(["One "])
  await it.data.session.message.sync(sessionID)
  it.emit(
    numbered([begins("msg_x"), { type: "session.text.delta", data: { ...at, offset: 8, delta: "three" } }]).slice(1),
  )
  expect(textsOf(it.messages())).toEqual(["One two three"])
})
