import { fullGC, heapStats } from "bun:jsc"
import { Database } from "bun:sqlite"
import { expect } from "bun:test"
import path from "node:path"
import { PublicSessionTransfer } from "@opencode/protocol/groups/session"
import { Effect, Schema } from "effect"
import { HttpServer } from "effect/http"
import { EventLoop } from "../../ai/src/openforge"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { waitUntil } from "../../core/test/lib/eventually"
import { ServerFetch } from "../src/fetch"
import { ServerProcess } from "../src/process"

// An export of the planner's chat, 51,495 messages, held the owner's service for 5 s: all its messages in one read, and the
// whole answer written in one go (workspace task yznrr8cybvac).

const codec = Schema.fromJsonString(Schema.Struct({ data: Schema.toCodecJson(PublicSessionTransfer) }))

/** What a service in a folder of its own is started with. */
const place = Effect.fnUntraced(function* () {
  const directory = yield* tmpdirScoped("session-export-")
  const file = path.join(directory.path, "opencode.db")
  const options = {
    database: { path: file },
    config: { directory: directory.path, claude: false },
    fs: { filewatcher: false },
    models: { fetch: false },
  }
  return { directory: directory.path, file, options }
})

/** A service with a long chat ({@link fill}), asked in this process. */
const service = Effect.fnUntraced(function* (count: number) {
  const { directory, file, options } = yield* place()
  const handler = yield* ServerFetch.make(options)
  const ask = (url: string, body?: unknown) =>
    Effect.promise(() =>
      handler(
        new Request(new URL(url, "http://opencode.local"), {
          ...(body === undefined
            ? {}
            : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
        }),
      ),
    )
  const made = yield* ask("/api/session", { location: { directory } })
  const id: string = (yield* Effect.promise(() => made.json())).data.id
  fill(file, id, count)
  return { ask, id }
})

/** Gives a chat `count` replies, each a text of 3,000 characters in a part of its own. */
const fill = (file: string, id: string, count: number) => {
  const db = new Database(file)
  db.exec("pragma busy_timeout = 5000")
  const seq = (db.query("select seq from event_sequence where aggregate_id = ?").get(id) as { seq: number }).seq
  const message = db.prepare(
    "insert into session_message (id, session_id, type, seq, time_created, time_updated, data) values (?, ?, 'assistant', ?, 1, 1, ?)",
  )
  const part = db.prepare(
    "insert into session_part (message_id, session_id, ordinal, type, time_created, time_updated, data) values (?, ?, 0, 'text', 1, 1, ?)",
  )
  const data = JSON.stringify({
    agent: "build",
    model: { id: "model", providerID: "provider" },
    time: { created: 1, completed: 2 },
    finish: "stop",
    cost: 0,
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
  })
  db.transaction(() => {
    for (let index = 1; index <= count; index++) {
      const messageID = `msg_long_${String(index).padStart(6, "0")}`
      message.run(messageID, id, seq + index, data)
      part.run(messageID, id, JSON.stringify({ type: "text", text: `${index} — ${"words ".repeat(500)}` }))
    }
    db.query("update event_sequence set seq = ? where aggregate_id = ?").run(seq + count, id)
  })()
  db.close()
}

/**
 * The most processor time this thread used between two turns of the event loop while `work` ran, in milliseconds: how
 * long others wait for it, without what other programs on the machine take and what earlier tests left to collect.
 */
const longest = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    fullGC()
    const state = { last: process.threadCpuUsage(), most: 0 }
    const timer = setInterval(() => {
      const used = process.threadCpuUsage(state.last)
      state.last = process.threadCpuUsage()
      state.most = Math.max(state.most, (used.user + used.system) / 1000)
    }, 1)
    const value = yield* work.pipe(Effect.ensuring(Effect.sync(() => clearInterval(timer))))
    return { value, most: state.most }
  })

it.live(
  "an export of a very long chat lets others through, and is what the API's own encoder writes",
  () =>
    Effect.gen(function* () {
      const count = 50_000
      const app = yield* service(count)
      const read = yield* longest(
        Effect.gen(function* () {
          const response = yield* app.ask(`/api/experimental/session/${app.id}/export`)
          return { response, text: yield* Effect.promise(() => response.text()) }
        }),
      )
      console.log(`longest stretch of an export of ${count} messages: ${read.most.toFixed(0)} ms`)
      const { response, text } = read.value
      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toStartWith("application/json")
      const decoded = yield* Schema.decodeUnknownEffect(codec)(text)
      expect(decoded.data.messages).toHaveLength(count)
      expect(decoded.data.messages.at(-1)).toMatchObject({ id: "msg_long_050000", content: [{ type: "text" }] })
      expect((yield* Schema.encodeEffect(codec)(decoded)) === text).toBe(true)
      expect(read.most).toBeLessThan(75)
    }),
  120_000,
)

it.live("a chat without messages and one that isn't there are answered as before", () =>
  Effect.gen(function* () {
    const app = yield* service(0)
    const empty = yield* app.ask(`/api/experimental/session/${app.id}/export`)
    const text = yield* Effect.promise(() => empty.text())
    expect(text).toEndWith(`,"messages":[]}}`)
    expect(yield* Schema.encodeEffect(codec)(yield* Schema.decodeUnknownEffect(codec)(text))).toBe(text)
    const missing = yield* app.ask("/api/experimental/session/ses_missing/export")
    expect(missing.status).toBe(404)
    expect(yield* Effect.promise(() => missing.json())).toMatchObject({ _tag: "SessionNotFoundError" })
  }),
)

it.live(
  "a client that goes away ends its export: the reading stops, and what was read is let go",
  () =>
    Effect.gen(function* () {
      const count = 12_000
      const { directory, file, options } = yield* place()
      const server = yield* ServerProcess.start<never, never>({
        ...options,
        hostname: "127.0.0.1",
        port: 0,
        password: "secret",
      })
      const headers = { authorization: `Basic ${btoa("opencode:secret")}`, "content-type": "application/json" }
      const ask = (url: string, init?: RequestInit) =>
        fetch(new URL(url, HttpServer.formatAddress(server.address)), { ...init, headers })
      const made = yield* Effect.promise(() =>
        ask("/api/session", { method: "POST", body: JSON.stringify({ location: { directory } }) }),
      )
      const id: string = (yield* Effect.promise(() => made.json())).data.id
      fill(file, id, count)
      const url = `/api/experimental/session/${id}/export`
      /** The buffers alive: each message read is one. */
      const buffers = () => {
        fullGC()
        return heapStats().objectTypeCounts.Uint8Array ?? 0
      }
      const quiet = Effect.gen(function* () {
        yield* Effect.sleep(300)
        const calls = EventLoop.counts.calls
        yield* Effect.sleep(300)
        return EventLoop.counts.calls - calls
      })
      const before = buffers()
      // On a busy machine this comes some seconds after the client has left; what never goes fails the wait.
      const letGo = waitUntil(Effect.sync(() => buffers() - before < count / 100))

      const reading = new AbortController()
      const began = EventLoop.counts.calls
      const gone = ask(url, { signal: reading.signal }).then(
        () => "answered",
        () => "gone",
      )
      while (EventLoop.counts.calls < began + count / 4) yield* Effect.sleep(1)
      expect(buffers() - before).toBeGreaterThan(count / 10)
      reading.abort()
      expect(yield* Effect.promise(() => gone)).toBe("gone")
      expect(yield* quiet).toBeLessThan(10)
      expect(EventLoop.counts.calls - began).toBeLessThan(count)
      yield* letGo

      const sending = new AbortController()
      const response = yield* Effect.promise(() => ask(url, { signal: sending.signal }))
      const body = response.body!.getReader()
      expect((yield* Effect.promise(() => body.read())).done).toBe(false)
      expect(buffers() - before).toBeGreaterThan(count / 2)
      sending.abort()
      yield* Effect.promise(() => body.closed.catch(() => undefined))
      expect(yield* quiet).toBeLessThan(10)
      yield* letGo
    }),
  120_000,
)
