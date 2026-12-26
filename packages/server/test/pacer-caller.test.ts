import { expect } from "bun:test"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerInspect } from "@opencode/core/pacer/inspect"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import { Session } from "@opencode/core/session"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Deferred, Effect, Layer, Stream } from "effect"
import { it } from "../../core/test/lib/effect"
import { initRepo } from "../../core/test/fixture/git"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { catalogOf } from "../../core/test/memory/fixture"
import { ServerFetch } from "../src/fetch"

// Which chat an `openforge cpp` call comes from (workspace spec docs/specs/admin-switch.md, "How a chat proves who it
// is"): the one whose command's token it carries, whatever it says of itself. A worker's shell once named its lead's
// chat and changed an owner-only setting with the lead's admin switch, and the owner's list named the lead (workspace
// task w92m44164wz5, 23 Dec 2026).

const KEY = ["caller", "test", "key", "0001"].join("-")
const BASE = "/api/experimental/pacer/inspect"

interface Seen {
  readonly method: string
  readonly path: string
  readonly headers: Record<string, string>
}

/** A stand-in CPP that answers all of its client API and keeps what reached it. */
const cpp = Effect.acquireRelease(
  Effect.sync(() => {
    const seen: Seen[] = []
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => {
        const url = new URL(request.url)
        if (!/^\/pacer\/v1\/(admin|guard|inspect|datasets|cloud)/.test(url.pathname))
          return Response.json({ error: { type: "not_found" } }, { status: 404 })
        seen.push({ method: request.method, path: url.pathname, headers: Object.fromEntries(request.headers) })
        return Response.json({ on: true })
      },
    })
    return { seen, origin: `http://127.0.0.1:${server.port}`, server }
  }),
  (served) => Effect.promise(() => served.server.stop(true)),
)

/** The service in process, CPP at `origin`, with a lead's chat and its worker's in a repository. */
const service = Effect.fnUntraced(function* (origin: string) {
  const repo = (yield* tmpdirScoped("opencode-caller-repo-")).path
  yield* Effect.promise(() => initRepo(repo))
  const endpoint = PacerEndpoint.resolve({ baseURL: `${origin}/v1`, apiKey: KEY }, undefined)
  const catalog = catalogOf(true, { inspect: true, rules: true, posts: true, datasets: true })
  const made = yield* Deferred.make<PacerInspect.Interface>()
  const handler = yield* ServerFetch.make(
    { app: { version: "test" }, database: { path: ":memory:" }, fs: { filewatcher: false }, models: { fetch: false } },
    {
      overrides: [
        PacerEndpoint.node.replace(
          makeGlobalNode({
            service: PacerEndpoint.Service,
            layer: Layer.succeed(
              PacerEndpoint.Service,
              PacerEndpoint.Service.of({ get: () => Effect.succeed(endpoint), changes: () => Stream.make(endpoint) }),
            ),
            deps: [],
          }),
        ),
        PacerModels.node.replace(
          makeGlobalNode({
            service: PacerModels.Service,
            layer: Layer.succeed(
              PacerModels.Service,
              PacerModels.Service.of({
                get: () => Effect.succeed(catalog),
                changes: () => Stream.make(catalog),
                refresh: () => Effect.void,
              }),
            ),
            deps: [],
          }),
        ),
        PacerInspect.node.replace(
          makeGlobalNode({
            service: PacerInspect.Service,
            layer: PacerInspect.layer({ url: () => "http://127.0.0.1:47321" }).pipe(
              Layer.tap((context) => Deferred.succeed(made, Context.get(context, PacerInspect.Service))),
            ),
            deps: [PacerHttp.node, PacerEndpoint.node, PacerModels.node],
          }),
        ),
      ],
    },
  )
  const call = (method: string, path: string, body?: unknown, token?: string) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://opencode.local${path}`, {
          method,
          headers: {
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      )
      const text = await response.text()
      return { status: response.status, type: text.startsWith("{") ? JSON.parse(text).error?.type : undefined, text }
    })
  const chat = (agent: string, parentID?: string) =>
    Effect.map(
      call("POST", "/api/session", { title: agent, agent, parentID, location: { directory: repo } }),
      (made) => {
        expect(made.status).toBe(200)
        return Session.ID.make(JSON.parse(made.text).data.id)
      },
    )
  const lead = yield* chat("build")
  const worker = yield* chat("general", lead)
  const inspect = yield* Deferred.await(made)
  /** A command of the chat: its token, and its end. */
  const command = (sessionID: Session.ID) => {
    const given = inspect.command(sessionID)
    return { token: given.env[PacerInspect.TOKEN_VARIABLE], ended: given.ended }
  }
  return { call, lead, worker, command }
})

const change = { why: "who calls", changes: { "access.add_to_jobs": true } }
const task = { title: "Rig the arm" }
const ask = { action: "start-one", what: "Start one", cost: "$1 an hour", words: "yes" }

it.live("a worker's command that names its lead's chat is refused, and nothing reaches CLIProxyPacer", () =>
  Effect.gen(function* () {
    const stand = yield* cpp
    const svc = yield* service(stand.origin)
    const { token } = svc.command(svc.worker)
    const named = { session: svc.lead }
    for (const answer of [
      yield* svc.call("PATCH", `${BASE}/admin/settings`, { ...change, ...named }, token),
      yield* svc.call("GET", `${BASE}/admin?session=${svc.lead}`, undefined, token),
      yield* svc.call("POST", `${BASE}/guard/ask`, { ...ask, ...named }, token),
      yield* svc.call("POST", `${BASE}/projects/theorysnap/tasks`, { ...task, ...named }, token),
      yield* svc.call("GET", `${BASE}/projects?session=${svc.lead}`, undefined, token),
      yield* svc.call("GET", `${BASE}/datasets?session=${svc.lead}`, undefined, token),
      yield* svc.call("GET", `${BASE}/cloud/sessions?session=${svc.lead}`, undefined, token),
    ])
      expect([answer.status, answer.type]).toEqual([403, "another_chat"])
    expect(stand.seen).toEqual([])
  }).pipe(Effect.scoped),
)

it.live("a command's calls go as its own chat, in the role the chat has now, whether or not it names itself", () =>
  Effect.gen(function* () {
    const stand = yield* cpp
    const svc = yield* service(stand.origin)
    const { token } = svc.command(svc.lead)
    const last = () => {
      const { headers } = stand.seen.at(-1)!
      return [headers["x-pacer-session"], headers["x-pacer-agent"]]
    }
    const lead = PacerSessionID.make(svc.lead)
    expect((yield* svc.call("PATCH", `${BASE}/admin/settings`, { ...change, session: svc.lead }, token)).status).toBe(
      200,
    )
    expect(last()).toEqual([lead, "build"])
    expect((yield* svc.call("GET", `${BASE}/admin?directory=/elsewhere`, undefined, token)).status).toBe(200)
    expect(last()).toEqual([lead, "build"])
    expect((yield* svc.call("POST", `${BASE}/guard/ask`, { ...ask, session: svc.lead }, token)).status).toBe(200)
    expect([last(), stand.seen.at(-1)!.path]).toEqual([[lead, "build"], "/pacer/v1/guard/ask"])
    // The same command, the chat's role changed meanwhile: what the role held, the chat no longer has.
    expect((yield* svc.call("POST", `/api/session/${svc.lead}/agent`, { agent: "general" })).status).toBeLessThan(300)
    expect((yield* svc.call("GET", `${BASE}/admin`, undefined, token)).status).toBe(200)
    expect(last()).toEqual([lead, "general"])
  }).pipe(Effect.scoped),
)

it.live("once its command has ended, a token opens all but the admin switch and the guard", () =>
  Effect.gen(function* () {
    const stand = yield* cpp
    const svc = yield* service(stand.origin)
    const { token, ended } = svc.command(svc.lead)
    ended()
    for (const refused of [
      yield* svc.call("PATCH", `${BASE}/admin/settings`, change, token),
      yield* svc.call("POST", `${BASE}/guard/ask`, ask, token),
    ])
      expect([refused.status, refused.type]).toEqual([403, "command_ended"])
    expect(stand.seen).toEqual([])
    expect((yield* svc.call("POST", `${BASE}/projects/theorysnap/tasks`, task, token)).status).toBe(200)
    expect(stand.seen.map((one) => one.headers["x-pacer-session"])).toEqual([PacerSessionID.make(svc.lead)])
  }).pipe(Effect.scoped),
)

it.live("without a command's token everything but the admin switch and the guard works as before", () =>
  Effect.gen(function* () {
    const stand = yield* cpp
    const svc = yield* service(stand.origin)
    for (const answer of [
      yield* svc.call("PATCH", `${BASE}/admin/settings`, { ...change, session: svc.lead }),
      yield* svc.call("GET", `${BASE}/admin?session=${svc.lead}`),
      yield* svc.call("GET", `${BASE}/admin`),
      yield* svc.call("POST", `${BASE}/guard/ask`, { ...ask, session: svc.lead }),
      yield* svc.call("GET", `${BASE}/guard`),
    ])
      expect([answer.status, answer.type]).toEqual([403, "no_chat"])
    expect(stand.seen).toEqual([])
    expect((yield* svc.call("GET", `${BASE}/projects?session=${svc.lead}`)).status).toBe(200)
    expect((yield* svc.call("POST", `${BASE}/projects/theorysnap/tasks`, { ...task, session: svc.lead })).status).toBe(
      200,
    )
    expect(stand.seen.map((one) => one.headers["x-pacer-session"])).toEqual(
      Array(2).fill(PacerSessionID.make(svc.lead)),
    )
  }).pipe(Effect.scoped),
)
