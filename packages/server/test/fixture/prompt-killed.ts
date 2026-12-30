import path from "node:path"
import { writeSync } from "node:fs"
import { Database } from "bun:sqlite"
import { Bus } from "@opencode/core/bus"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { VideoGeneration } from "@opencode/core/video-generation"
import { Context, Effect, Fiber, Layer } from "effect"
import { OwnThread } from "@opencode/core/database/own-thread"
import { serveRoutes } from "./routes"

// A service on the store of `directory` that ends itself at one point of a prompt's way to the model, or, without a
// point, the one that follows it (prompt-killed.test.ts). It tells what it did on its output, a line each.
export const points = ["arrived", "held", "started", "delivering", "waited", "delivered"] as const
export type Point = (typeof points)[number]

const [directory, point] = process.argv.slice(2) as [string, Point | undefined]
const say = (line: string) => writeSync(1, `${line}\n`)

const armed = { now: false }
const killAt = (at: Point) =>
  Effect.sync(() => {
    if (armed.now && at === point) process.kill(process.pid, "SIGKILL")
  })
const isDelivery = (definition: { readonly type: string }) => definition.type === SessionEvent.InboxDelivered.type

/** The bus, with the points between its calls. */
const killing = (bus: Bus.Interface): Bus.Interface => ({
  ...bus,
  hold: (definition, data, options) =>
    (definition.type === SessionEvent.InboxEnqueued.type ? killAt("arrived") : Effect.void).pipe(
      Effect.andThen(bus.hold(definition, data, options)),
      Effect.tap((held) => (held ? killAt(options?.joining ? "started" : "held") : Effect.void)),
    ),
  publish: (definition, data, options) =>
    isDelivery(definition)
      ? killAt("delivering").pipe(
          // Longer than an event is held: the prompt and the start are stored without the delivery by then.
          Effect.andThen(armed.now && point === "waited" ? Effect.promise(() => Bun.sleep(1_000)) : Effect.void),
          Effect.andThen(killAt("waited")),
          Effect.andThen(bus.publish(definition, data, options)),
          Effect.tap(() => killAt("delivered")),
        )
      : bus.publish(definition, data, options),
})

if (import.meta.main) OwnThread.start.on = OwnThread.usual.on = process.env.TEST_OWN_THREAD === "1"
if (import.meta.main)
  await Effect.runPromise(
    Effect.gen(function* () {
      const server = yield* serveRoutes(
        {
          database: { path: path.join(directory, "store.db") },
          config: { directory },
          fs: { filewatcher: false },
          models: { fetch: false },
        },
        [
          VideoGeneration.node.replace(VideoGeneration.unsupportedLayer),
          Bus.node.replace(
            Bus.node.mapLayer((bus) =>
              Layer.effect(Bus.Service, Effect.map(Bus.Service, killing)).pipe(Layer.provide(bus)),
            ),
          ),
        ],
      )
      yield* server.pluginsLoaded(directory)
      const resumed = yield* Context.get(server.context, SessionRestart.Service).resumeSuspendedSessions.pipe(
        Effect.provideContext(server.context),
        Effect.forkScoped,
      )
      const post = (route: string, body?: unknown) =>
        Effect.promise(async () => {
          const response = await server.fetch(`http://opencode.local/api${route}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            ...(body ? { body: JSON.stringify(body) } : {}),
          })
          if (!response.ok) throw new Error(`${route}: ${response.status} ${await response.text()}`)
          return response.status === 204 ? undefined : ((await response.json()) as { data: { id: string } })
        })
      const sessionID = "ses_prompt_killed"
      const prompt = post(`/session/${sessionID}/prompt`, { id: "msg_killed", text: "the prompt" })
      const wait = post(`/experimental/session/${sessionID}/wait`)
      if (point) {
        yield* post("/session", {
          id: sessionID,
          title: "killed",
          location: { directory },
          model: { id: "chat", providerID: "fake" },
        })
        yield* post(`/session/${sessionID}/prompt`, { text: "a turn before" })
        yield* wait
        armed.now = true
      }
      // Its client sends it again as long as it got no answer.
      yield* prompt
      say("answered")
      // `wait` is over at once for a chat whose turn the restart hasn't taken up yet, so the stored reply is waited for.
      const store = new Database(path.join(directory, "store.db"), { readonly: true })
      const replied = store.query(
        "select 1 from session_message reply join session_message prompt on prompt.session_id = reply.session_id and prompt.seq < reply.seq where prompt.id = 'msg_killed' and reply.type = 'assistant' and json_extract(reply.data, '$.finish') is not null",
      )
      const limit = Date.now() + 60_000
      while (!replied.get()) {
        if (Date.now() > limit) return say("lost")
        yield* Effect.promise(() => Bun.sleep(50))
      }
      store.close()
      // What the restart still does could ask once more.
      yield* Fiber.join(resumed)
      yield* wait
      say("ended")
    }).pipe(Effect.scoped),
  ).then(() => process.exit(0))
