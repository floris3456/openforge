import { expect } from "bun:test"
import path from "node:path"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Exit, Layer, Scope } from "effect"
import { HttpServer } from "effect/http"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"
import { ServerProcess } from "../src/process"

// A request that waits for its folder's plugins as the service stops: it ends, never as if it had been done, and may be
// sent again to the next service (`client/src/resend.ts`).

/** A folder whose plugins never get ready. */
const unready: LayerNode.Replacements = [
  PluginSupervisor.node.replace(
    makeLocationNode({
      name: "test/stop-while-waiting-unready",
      layer: Layer.effectDiscard(Plugin.Service.use((plugins) => plugins.hold())),
      deps: [Plugin.node],
    }),
  ),
]

const message = "msg_stopwhilewaiting00000001"
type Send = (method: string, route: string, body?: unknown) => Promise<Response>

/** The requests of a window that wait for the folder's plugins, and how each ends. */
const waiting = (send: Send, folder: string, session: string) => {
  const there = `location[directory]=${encodeURIComponent(folder)}`
  const requests = [
    send("POST", `/api/session/${session}/prompt`, { id: message, text: "water the roses", resume: false }),
    send("POST", `/api/integration/anthropic/connect/key?${there}`, { key: "made-up-key" }),
    send("GET", `/api/integration?${there}`),
  ]
  const ended: (number | "dropped" | undefined)[] = requests.map(() => undefined)
  const all = Promise.all(
    requests.map((request, at) =>
      request.then(
        (response) => (ended[at] = response.status),
        () => (ended[at] = "dropped"),
      ),
    ),
  )
  return { ended, all: Effect.promise(() => all).pipe(Effect.timeout("10 seconds")) }
}

const create = (send: Send, folder: string) =>
  Effect.promise(async () => {
    const created = await send("POST", "/api/session", { title: "roses", location: { directory: folder } })
    expect(created.status).toBe(200)
    return (await created.json()).data.id as string
  })

const options = (tmp: string) => ({
  database: { path: path.join(tmp, "openforge.db") },
  config: { directory: path.join(tmp, "global") },
  fs: { filewatcher: false },
  models: { fetch: false },
})

it.live("the service drops them as it stops, and the next one takes the message sent again, once", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-stop-waiting-")))
    const start = Effect.fnUntraced(function* (overrides?: LayerNode.Replacements) {
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const server = yield* ServerProcess.start<never, never>(
        { ...options(tmp.path), hostname: "127.0.0.1", port: 0, password: "secret" },
        undefined,
        undefined,
        undefined,
        overrides,
      ).pipe(Scope.provide(scope))
      const send: Send = (method, route, body) =>
        fetch(new URL(route, HttpServer.formatAddress(server.address)), {
          method,
          headers: { authorization: `Basic ${btoa("opencode:secret")}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      return { send, stop: Scope.close(scope, Exit.void) }
    })

    const first = yield* start(unready)
    const session = yield* create(first.send, tmp.path)
    const requests = waiting(first.send, tmp.path, session)
    yield* Effect.sleep("500 millis")
    expect(requests.ended).toEqual([undefined, undefined, undefined])
    yield* first.stop.pipe(Effect.timeout("10 seconds"))
    yield* requests.all
    expect(requests.ended).toEqual(["dropped", "dropped", "dropped"])

    const second = yield* start()
    const inbox = () =>
      Effect.promise(async () => (await (await second.send("GET", `/api/session/${session}/inbox`)).json()).data)
    expect(yield* inbox()).toEqual([])
    const again = () =>
      second.send("POST", `/api/session/${session}/prompt`, { id: message, text: "water the roses", resume: false })
    expect((yield* Effect.promise(again)).status).toBe(200)
    expect((yield* Effect.promise(again)).status).toBe(200)
    expect(yield* inbox()).toHaveLength(1)
  }),
)

it.live("a host that serves them in its own process gets 503 as it closes", () =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-stop-waiting-")))
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const { handler } = yield* ServerFetch.makeWithContext(options(tmp.path), { overrides: unready }).pipe(
      Scope.provide(scope),
    )
    const send: Send = (method, route, body) =>
      handler(
        new Request(new URL(route, "http://opencode.local"), {
          method,
          headers: { "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      )
    const requests = waiting(send, tmp.path, yield* create(send, tmp.path))
    yield* Effect.sleep("500 millis")
    expect(requests.ended).toEqual([undefined, undefined, undefined])
    yield* Scope.close(scope, Exit.void).pipe(Effect.timeout("10 seconds"))
    yield* requests.all
    expect(requests.ended).toEqual([503, 503, 503])
  }),
)
