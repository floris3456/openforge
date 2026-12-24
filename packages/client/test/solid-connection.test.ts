import { afterEach, expect, jest, test } from "bun:test"
import { createRoot } from "solid-js"
import { createClientConnection } from "../src/solid"
import { OpenCode, type OpenCodeClient, type OpenCodeEvent } from "../src/promise"
import { turn, until } from "./fixture/turn"

const connected = { id: "evt_connected", created: 1, type: "server.connected", data: {} }

// One fake server whose event streams stay open until the test writes to them or the client aborts.
function server() {
  const encoder = new TextEncoder()
  const streams: {
    headers: Headers
    write: (text: string) => void
    close: () => void
    error: (reason: Error) => void
    aborted: boolean
  }[] = []
  const api = OpenCode.make({
    baseUrl: "http://opencode.local",
    fetch: async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init)
      let controller!: ReadableStreamDefaultController<Uint8Array>
      const entry = {
        headers: request.headers,
        write: (text: string) => controller.enqueue(encoder.encode(text)),
        close: () => controller.close(),
        error: (reason: Error) => controller.error(reason),
        aborted: false,
      }
      const body = new ReadableStream<Uint8Array>({
        start(value) {
          controller = value
        },
        cancel() {
          entry.aborted = true
        },
      })
      request.signal.addEventListener("abort", () => {
        entry.aborted = true
        controller.error(request.signal.reason)
      })
      streams.push(entry)
      return new Response(body, { headers: { "content-type": "text/event-stream" } })
    },
  })
  return { api, streams }
}

function setup(
  input: ReturnType<typeof server>,
  idleTimeout: number,
  reconnect?: (signal: AbortSignal) => Promise<OpenCodeClient>,
) {
  const events: OpenCodeEvent[] = []
  return createRoot((dispose) => ({
    events,
    dispose,
    connection: createClientConnection(input.api, {
      idleTimeout,
      flushInterval: 0,
      reconnectDelay: 5,
      reconnect,
      onEvent: (event) => events.push(event),
    }),
  }))
}

afterEach(() => {
  jest.useRealTimers()
})

// Recorded right before the client waits its reconnect delay.
const disconnects = (ctx: ReturnType<typeof setup>) =>
  ctx.connection.internal.history().filter((item) => item.data.status === "disconnected").length

// Lets the client's stream reads, which are promise turns and no timers, catch up while timers are fake.
async function flushed(check: () => boolean) {
  for (const _ of Array.from({ length: 50 })) {
    if (check()) break
    await Promise.resolve()
  }
  for (const _ of Array.from({ length: 50 })) await Promise.resolve()
  expect(check()).toBe(true)
}

test("a stream that goes silent past the idle timeout is replaced", async () => {
  jest.useFakeTimers()
  const fake = server()
  const ctx = setup(fake, 60)
  try {
    await until(() => fake.streams.length === 1)
    fake.streams[0].write(`data: ${JSON.stringify(connected)}\n\n`)
    await until(() => ctx.connection.status() === "connected")

    jest.advanceTimersByTime(59)
    await turn()
    expect(fake.streams[0].aborted).toBe(false)
    jest.advanceTimersByTime(1)
    await until(() => disconnects(ctx) === 1)
    jest.advanceTimersByTime(5)
    await until(() => fake.streams.length === 2)
    expect(fake.streams[0].aborted).toBe(true)
    expect(ctx.connection.internal.history().map((item) => item.data)).toContainEqual({
      status: "disconnected",
      attempt: 1,
      error: "Event stream stalled",
    })

    fake.streams[1].write(`data: ${JSON.stringify({ ...connected, id: "evt_connected_2" })}\n\n`)
    await until(() => ctx.connection.status() === "connected")
    // Events reach onEvent on the next flush, a zero-delay timer.
    jest.advanceTimersByTime(0)
    expect(ctx.events).toHaveLength(2)
    expect(ctx.connection.error()).toBeUndefined()
  } finally {
    ctx.dispose()
  }
})

// The stall watchdog runs on fake timers that only the test moves, each heartbeat read before time moves on: on real
// timers a busy machine let 60 ms pass between two 20 ms heartbeats, the stream was replaced, and the next heartbeat
// wrote into its closed stream, an error that failed the tests after it.
test("keepalive comments hold a quiet stream open", async () => {
  jest.useFakeTimers()
  const fake = server()
  const ctx = setup(fake, 60)
  try {
    await flushed(() => fake.streams.length === 1)
    fake.streams[0].write(`data: ${JSON.stringify(connected)}\n\n`)
    await flushed(() => ctx.connection.status() === "connected")

    // 250ms of quiet stream, past the 60ms idle timeout, with a heartbeat every 50ms.
    for (let elapsed = 0; elapsed < 250; elapsed += 50) {
      jest.advanceTimersByTime(50)
      fake.streams[0].write(": heartbeat\n\n")
      await turn()
    }

    expect(fake.streams).toHaveLength(1)
    expect(fake.streams[0].aborted).toBe(false)
    expect(ctx.connection.status()).toBe("connected")
    expect(ctx.events).toHaveLength(1)

    jest.advanceTimersByTime(60)
    expect(fake.streams[0].aborted).toBe(true)
  } finally {
    ctx.dispose()
    jest.useRealTimers()
  }
})

test("a forced resync replaces the stream immediately and only while connected", async () => {
  const fake = server()
  const ctx = setup(fake, 10_000)
  try {
    ctx.connection.internal.resync("too early")
    await until(() => fake.streams.length === 1)
    expect(fake.streams[0].aborted).toBe(false)
    fake.streams[0].write(`data: ${JSON.stringify(connected)}\n\n`)
    await until(() => ctx.connection.status() === "connected")

    // Fake timers never move here, so the new stream can't come from the reconnect delay.
    jest.useFakeTimers()
    ctx.connection.internal.resync("Network connection restored")
    await until(() => fake.streams.length === 2)
    expect(fake.streams[0].aborted).toBe(true)
    expect(ctx.connection.internal.history().map((item) => item.data)).toContainEqual({
      status: "disconnected",
      attempt: 1,
      error: "Network connection restored",
    })
    fake.streams[1].write(`data: ${JSON.stringify(connected)}\n\n`)
    await until(() => ctx.connection.status() === "connected")
  } finally {
    ctx.dispose()
  }
})

test.each([
  ["closes", (stream: ReturnType<typeof server>["streams"][number]) => stream.close(), "Event stream disconnected"],
  [
    "fails",
    (stream: ReturnType<typeof server>["streams"][number]) => stream.error(new Error("contract failure")),
    "Transport: contract failure",
  ],
])("a stream the server %s reconnects and reports the disconnect", async (_name, end, message) => {
  const fake = server()
  const ctx = setup(fake, 10_000)
  try {
    await until(() => fake.streams.length === 1)
    fake.streams[0].write(`data: ${JSON.stringify(connected)}\n\n`)
    await until(() => ctx.connection.status() === "connected")

    jest.useFakeTimers()
    end(fake.streams[0])
    await until(() => disconnects(ctx) === 1)
    expect(ctx.connection.status()).toBe("reconnecting")
    expect(ctx.connection.error()).toBe(message)
    jest.advanceTimersByTime(5)
    await until(() => fake.streams.length === 2)
  } finally {
    ctx.dispose()
  }
})

test("why no service could be found or started is kept while the client tries again, until it finds one", async () => {
  const fake = server()
  const answers: Array<(value: OpenCodeClient | Error) => void> = []
  const ctx = setup(fake, 10_000, () =>
    new Promise<OpenCodeClient | Error>((resolve) => answers.push(resolve)).then((answer) => {
      if (answer instanceof Error) throw answer
      return answer
    }),
  )
  try {
    await until(() => fake.streams.length === 1)
    fake.streams[0].close()
    await until(() => answers.length === 1)
    expect(ctx.connection.failure()).toBeUndefined()
    answers[0](new Error("the service can't start"))
    await until(() => ctx.connection.failure() !== undefined)
    expect(ctx.connection.failure()).toBe("the service can't start")

    // The next attempt is under way: its stream fails, then it asks for a service again.
    await until(() => fake.streams.length === 2)
    expect(ctx.connection.failure()).toBe("the service can't start")
    fake.streams[1].close()
    await until(() => answers.length === 2)
    expect(ctx.connection.failure()).toBe("the service can't start")

    answers[1](fake.api)
    await until(() => ctx.connection.failure() === undefined)
  } finally {
    ctx.dispose()
  }
})

test("a reconnect does not ask the volatile event stream to replay", async () => {
  const fake = server()
  const ctx = setup(fake, 10_000)
  try {
    await until(() => fake.streams.length === 1)
    fake.streams[0].write(`data: ${JSON.stringify(connected)}\n\n`)
    fake.streams[0].write(`id: timeline-event-7\ndata: ${JSON.stringify({ ...connected, id: "evt_2" })}\n\n`)
    await until(() => ctx.events.length === 2)

    jest.useFakeTimers()
    fake.streams[0].error(new Error("retry with event id"))
    await until(() => disconnects(ctx) === 1)
    jest.advanceTimersByTime(5)
    await until(() => fake.streams.length === 2)
    expect(fake.streams[1].headers.get("last-event-id")).toBeNull()
  } finally {
    ctx.dispose()
  }
})
