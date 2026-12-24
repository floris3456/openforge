import fs from "node:fs/promises"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { Database } from "bun:sqlite"
import { afterAll, beforeAll, expect } from "bun:test"
import { VideoGeneration } from "@opencode/core/video-generation"
import { Effect, type Scope } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { serveRoutes } from "./fixture/routes"

// The store thread is off by default: this test counts its round trips, so it turns it on. A step's reads are reused
// for half a second (StepReads): on a busy machine a slower turn read again what a quick one reused (88.3 round trips a
// tool turn against 88, 20 Dec 2026 on the 5090), so the count takes them as reusable for a minute.
// The tests' comparison of a kept history with a full read (`core/test/isolation.ts`) is off: a service doesn't make it,
// and its reads would count.
const switched = {
  before: process.env.OPENFORGE_STORE_THREAD,
  age: process.env.OPENFORGE_STEP_READS_MAX_AGE_MS,
  check: process.env.OPENFORGE_KEPT_HISTORY_CHECK,
}
beforeAll(() => {
  process.env.OPENFORGE_STORE_THREAD = "1"
  process.env.OPENFORGE_STEP_READS_MAX_AGE_MS = "60000"
  process.env.OPENFORGE_KEPT_HISTORY_CHECK = "0"
})
afterAll(() => {
  if (switched.before === undefined) delete process.env.OPENFORGE_STORE_THREAD
  else process.env.OPENFORGE_STORE_THREAD = switched.before
  if (switched.age === undefined) delete process.env.OPENFORGE_STEP_READS_MAX_AGE_MS
  else process.env.OPENFORGE_STEP_READS_MAX_AGE_MS = switched.age
  if (switched.check === undefined) delete process.env.OPENFORGE_KEPT_HISTORY_CHECK
  else process.env.OPENFORGE_KEPT_HISTORY_CHECK = switched.check
})

// openforge (task 30sr9bzsn6xm): how many SQLite statements a chat's turn makes. Each one is a round trip to the
// store, so this fails when a change adds to a turn's statements; lower TURN_STATEMENTS when one takes some away.
// On the store thread a step answers its repeated reads once, while nothing they read from was written since
// (`StepReads`, the lead's ruling of 20 Dec 2026 that replaced the "exact reads only" of 18 Dec): a write clears it at
// once, and nothing carries from one step to the next.
const TURN_STATEMENTS = 103
// On CLIProxyPacer's route, whose steps read more: a statement added there alone passed unnoticed in 0.0.161 (task
// 7vj4w2mryg37). When this fails, a change added a statement to every turn on that route: take what it reads from what
// the step has loaded already, or join it to a read the step makes. Raise the number only when neither works, with the
// reason here, once the load check's cpp mode passes against the release before.
// 114 until upstream's v2.6.7: a prompt now also rings its chat's doorbell (`SessionDoorbell`), one update in the
// prompt's own transaction, so that a crash before the turn starts still wakes the chat. The nine other statements that
// came with it are gone. 115 until a turn's end stopped reading the whole history to see that no summary is due (task
// hwhy5dzpn3xr).
const PACER_TURN_STATEMENTS = 106
// On the store thread (a store file), the statements sent to it, each one hop and back: a transaction's BEGIN goes with
// its first statement, and a step's repeated reads go once, so it takes fewer than TURN_STATEMENTS.
// Once a chat's turns are alike: what they read goes along with their events, from the third one on (`ReadAhead`), and
// events that come together go together. The owner's bound for it (his ruling of 20 Dec 2026), with nothing to spare:
// the prompt's two reads, its event, the start, the prompt's delivery with the step's history, the step's start, its
// first token with the text's start, the text's end with the reply's, the step's end, the turn's end. Never raise it.
const TURN_ROUND_TRIPS = 10
// A turn that calls a tool and then answers: two steps. 16 while the call it counted was refused: a file that is read
// takes one more.
const TOOL_TURN_ROUND_TRIPS = 17

/** A model that streams a few words and stops, as an OpenAI-compatible server does. */
const fakeModel = Effect.acquireRelease(
  Effect.sync(() =>
    Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        // What CLIProxyPacer is asked besides the model.
        if (!new URL(request.url).pathname.endsWith("/chat/completions")) return new Response(null, { status: 404 })
        const sent = (await request.json()) as { messages: Array<{ role: string; content?: unknown }> }
        const last = sent.messages.at(-1)
        const chunk = (delta: object, finish: string | null = null) =>
          `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "chat", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
        const usage = `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "chat", choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } })}\n\n`
        if (last?.role === "user" && JSON.stringify(last.content).includes("use the tool"))
          return new Response(
            [
              chunk({
                role: "assistant",
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: "read", arguments: JSON.stringify({ path: "notes.txt" }) },
                  },
                ],
              }),
              chunk({}, "tool_calls"),
              usage,
              "data: [DONE]\n\n",
            ].join(""),
            { headers: { "content-type": "text/event-stream" } },
          )
        if (last?.role === "tool") expect(JSON.stringify(last.content)).toContain("a note")
        const body = [chunk({ role: "assistant", content: "" })]
        for (let i = 0; i < 5; i++) body.push(chunk({ content: `word${i} ` }))
        body.push(chunk({}, "stop"), usage, "data: [DONE]\n\n")
        return new Response(body.join(""), { headers: { "content-type": "text/event-stream" } })
      },
    }),
  ),
  (server) => Effect.promise(() => server.stop(true)),
)

/** Counts the statements the store runs: every one is prepared, or found prepared, through `Database#query`. */
const counting = Effect.acquireRelease(
  Effect.sync(() => {
    const original = Database.prototype.query
    const count = { statements: 0 }
    Database.prototype.query = function (this: Database, text: string) {
      count.statements++
      return original.call(this, text)
    } as typeof original
    return { count, original }
  }),
  ({ original }) => Effect.sync(() => void (Database.prototype.query = original)),
)

/** Counts what is sent to a store thread: a statement, an array that starts with its SQL, or an event sent whole. */
const roundTrips = Effect.acquireRelease(
  Effect.sync(() => {
    const original = Worker.prototype.postMessage
    const count = { statements: 0 }
    Worker.prototype.postMessage = function (this: Worker, message: unknown, ...rest: never[]) {
      if (Array.isArray(message) ? typeof message[0] === "string" : typeof message === "object" && message !== null)
        count.statements++
      return original.call(this, message, ...rest)
    } as typeof original
    return { count, original }
  }),
  ({ original }) => Effect.sync(() => void (Worker.prototype.postMessage = original)),
)

/** The statements a turn makes, after the first, counted as `counter` counts them, with the store at `store`. */
const perTurn = (
  store: (tmp: string) => string,
  counter: Effect.Effect<{ readonly count: { readonly statements: number } }, never, Scope.Scope>,
  prompt = (n: number) => `turn ${n}`,
  provider = "fake",
  /** Turns of the counted kind before the count. */
  alike = 0,
) =>
  Effect.gen(function* () {
    const model = yield* fakeModel
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("turn-statements-")))
    yield* Effect.promise(() =>
      fs.writeFile(
        path.join(tmp.path, "opencode.json"),
        JSON.stringify({
          providers: {
            [provider]: {
              package: "aisdk:@ai-sdk/openai-compatible",
              settings: { apiKey: "fake", baseURL: `http://127.0.0.1:${model.port}/v1` },
              models: { chat: {} },
            },
          },
        }),
      ),
    )
    const server = yield* serveRoutes(
      {
        database: { path: store(tmp.path) },
        config: { directory: tmp.path },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      // It looks for running videos every 5 seconds, whatever the chats do: on a busy machine that fell into a turn.
      [VideoGeneration.node.replace(VideoGeneration.unsupportedLayer)],
    )
    yield* server.pluginsLoaded(tmp.path)
    yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "notes.txt"), "a note\n".repeat(500)))
    const post = (route: string, body: unknown) =>
      Effect.promise(async () => {
        const response = await server.fetch(`http://opencode.local${route}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
        expect(response.status).toBe(200)
        return (await response.json()) as { data: { id: string } }
      })
    // The turns end on the event feed, as a client sees them end.
    const ended = new Map<string, () => void>()
    const feed = yield* Effect.promise(() => server.fetch("http://opencode.local/api/event"))
    const reader = feed.body!.getReader()
    const decoder = new TextDecoder()
    const read = (async () => {
      let buffer = ""
      while (true) {
        const { value, done } = await reader.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const data = buffer
            .slice(0, end)
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n")
          buffer = buffer.slice(end + 2)
          if (!data) continue
          const event = JSON.parse(data) as { type?: string; data?: { sessionID?: string } }
          if (event.type?.startsWith("session.execution.") && event.type !== "session.execution.started")
            ended.get(event.data?.sessionID ?? "")?.()
        }
      }
    })()
    yield* Effect.addFinalizer(() => Effect.promise(() => reader.cancel().then(() => read.catch(() => {}))))

    const session = yield* post("/api/session", {
      title: "turns",
      location: { directory: tmp.path },
      model: { id: "chat", providerID: provider },
    })
    const turn = (text: string) =>
      Effect.promise(async () => {
        const done = new Promise<void>((resolve) => ended.set(session.data.id, resolve))
        await Effect.runPromise(post(`/api/session/${session.data.id}/prompt`, { text }))
        await done
      })
    // A turn's last statements can come after its end is told: the count starts and stops once the chat has settled.
    const settled = Effect.promise(async () => {
      const response = await server.fetch(`http://opencode.local/api/experimental/session/${session.data.id}/wait`, {
        method: "POST",
      })
      expect(response.ok).toBe(true)
    })
    // The first turn starts what a chat starts once; the next ones are counted.
    yield* turn("first")
    for (let n = 0; n < alike; n++) yield* turn(prompt(-1 - n))
    yield* settled
    const { count } = yield* counter
    const turns = 3
    const before = count.statements
    for (let n = 0; n < turns; n++) yield* turn(prompt(n))
    yield* settled
    const after = count.statements
    // What asking whether it has settled takes itself.
    yield* settled
    return (after - (count.statements - after) - before) / turns
  }).pipe(Effect.scoped)

it.live(
  "a chat's turn runs no more SQLite statements than it did",
  () =>
    Effect.gen(function* () {
      const statements = yield* perTurn(() => ":memory:", counting)
      console.log(`statements per turn: ${statements}`)
      expect(statements).toBeLessThanOrEqual(TURN_STATEMENTS)
    }),
  60_000,
)

it.live(
  "a chat's turn through CLIProxyPacer runs no more SQLite statements than it did",
  () =>
    Effect.gen(function* () {
      const statements = yield* perTurn(() => ":memory:", counting, undefined, "cliproxypacer")
      console.log(`statements per turn through CLIProxyPacer: ${statements}`)
      expect(statements).toBeLessThanOrEqual(PACER_TURN_STATEMENTS)
    }),
  60_000,
)

it.live(
  "a chat's turn sends no more statements to the store thread than it did",
  () =>
    Effect.gen(function* () {
      const sent = yield* perTurn((tmp) => path.join(tmp, "store.db"), roundTrips, undefined, undefined, 4)
      console.log(`round trips per turn: ${sent}`)
      expect(sent).toBeGreaterThan(0)
      expect(sent).toBeLessThanOrEqual(TURN_ROUND_TRIPS)
    }),
  60_000,
)

it.live(
  "a chat's tool turn sends no more statements to the store thread than it did",
  () =>
    Effect.gen(function* () {
      const sent = yield* perTurn(
        (tmp) => path.join(tmp, "store.db"),
        roundTrips,
        (n) => `use the tool, ${n}`,
        undefined,
        4,
      )
      console.log(`round trips per tool turn: ${sent}`)
      expect(sent).toBeGreaterThan(0)
      expect(sent).toBeLessThanOrEqual(TOOL_TURN_ROUND_TRIPS)
    }),
  60_000,
)
