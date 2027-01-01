import { expect } from "bun:test"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerInspect } from "@opencode/core/pacer/inspect"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import { Session } from "@opencode/core/session"
import { COMMAND_TOKEN_HEADER } from "@opencode/protocol/groups/pacer"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Deferred, Effect, Layer, Stream } from "effect"
import { it } from "../../core/test/lib/effect"
import { initRepo } from "../../core/test/fixture/git"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { catalogOf } from "../../core/test/memory/fixture"
import { ServerFetch } from "../src/fetch"

// Whose answer a write of the person's review is (workspace task xwz38hts48hs): one that a chat's command makes
// (`openforge api`) names that chat to CLIProxyPacer, beside the chat the review is open in; one from a screen names none.

const KEY = ["command", "test", "key", "0001"].join("-")
const TASK = "m08pfywx4es4"
const ELSEWHERE = "k17qhzvx5dt2"

interface Seen {
  readonly method: string
  readonly path: string
  readonly headers: Record<string, string>
}

/** A stand-in CPP that takes every write of a review and keeps what reached it; {@link ELSEWHERE} is another project's. */
const cpp = Effect.acquireRelease(
  Effect.sync(() => {
    const seen: Seen[] = []
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        const { pathname } = new URL(request.url)
        if (pathname.endsWith("/tasks/known")) return Response.json({ tasks: [] })
        if (pathname.endsWith("/review/refs")) {
          const { refs } = (await request.json()) as { refs: { task: string }[] }
          const project = { id: "p2", name: "Other", identity: "git:two" }
          return Response.json({
            refs: refs.map(({ task }) =>
              task === ELSEWHERE
                ? { task: { id: task, title: "Elsewhere", state: "review", parent: null }, project }
                : null,
            ),
          })
        }
        if (request.method === "GET" || !/\/review\/|\/reviews\/held/.test(pathname))
          return Response.json({ error: { type: "not_found" } }, { status: 404 })
        seen.push({ method: request.method, path: pathname, headers: Object.fromEntries(request.headers) })
        if (pathname.endsWith("/held/send")) return Response.json({ sent: 0, chats: 0, left: [] })
        return Response.json(pathname.endsWith("/held") ? { on: true, count: 0, items: [] } : {})
      },
    })
    return { seen, origin: `http://127.0.0.1:${server.port}`, server }
  }),
  (served) => Effect.promise(() => served.server.stop(true)),
)

/** The service in process, CPP at `origin`, with the chat the review is open in and another, whose command answers. */
const service = Effect.fnUntraced(function* (origin: string) {
  const repo = (yield* tmpdirScoped("opencode-command-chat-repo-")).path
  yield* Effect.promise(() => initRepo(repo))
  const endpoint = PacerEndpoint.resolve({ baseURL: `${origin}/v1`, apiKey: KEY }, undefined)
  const catalog = catalogOf(true, { personReview: true, reviewRefs: true })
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
            ...(token === undefined ? {} : { [COMMAND_TOKEN_HEADER]: token }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      )
      return { status: response.status, text: await response.text() }
    })
  const chat = (agent: string) =>
    Effect.map(call("POST", "/api/session", { title: agent, agent, location: { directory: repo } }), (made) => {
      expect(made.status).toBe(200)
      return Session.ID.make(JSON.parse(made.text).data.id)
    })
  const open = yield* chat("build")
  const answering = yield* chat("general")
  const command = (yield* Deferred.await(made)).command(answering)
  return { call, open, answering, token: command.env[PacerInspect.TOKEN_VARIABLE], ended: command.ended }
})

const note = { item: 1, pane: "item", text: "Wider." }

/** The writes of a review, each with what it sends, by the name of its handler. */
const writes = (open: Session.ID, task: string) => {
  const at = `/api/experimental/pacer/chat/${open}/review/task/${task}`
  const held = "/api/experimental/pacer/review/held"
  return [
    ["mark", "PUT", `${at}/items/1`, { verdict: "pass" }],
    ["note", "PUT", `${at}/notes/n1`, note],
    ["unnote", "DELETE", `${at}/notes/n1`, undefined],
    ["comment", "PUT", `${at}/comment`, { text: "Good." }],
    ["taskNote", "POST", `${at}/note`, { note: "On the door" }],
    ["verdict", "POST", `${at}/verdict`, { verdict: "pass" }],
    ["undo", "POST", `${at}/undo`, {}],
    ["hold", "PUT", held, { on: true }],
    ["sendHeld", "POST", `${held}/send`, undefined],
  ] as const
}

/** Makes every write with `token`; what of each names a chat to CPP. */
const answered = Effect.fnUntraced(function* (
  stand: Effect.Success<typeof cpp>,
  svc: Effect.Success<ReturnType<typeof service>>,
  task: string,
  token?: string,
) {
  const named: (string | undefined)[][] = []
  for (const [name, method, path, body] of writes(svc.open, task)) {
    const answer = yield* svc.call(method, path, body, token)
    expect([name, answer.status]).toEqual([name, 200])
    const [seen, ...more] = stand.seen.splice(0)
    expect(more).toEqual([])
    expect(JSON.stringify(seen)).not.toContain(PacerInspect.PREFIX_OF_TOKENS)
    const { headers } = seen!
    named.push([name, headers["x-pacer-session"], headers["x-pacer-chat"], headers["x-pacer-command-chat"]])
  }
  return named
})

/** What names a chat on every write: the one the review is open in on those of its project, and `command`. */
const naming = (open: Session.ID, own: boolean, command?: Session.ID): (string | undefined)[][] =>
  writes(open, TASK).map(([name]) => {
    const viewed = own && name !== "hold" && name !== "sendHeld"
    return [name, viewed ? PacerSessionID.make(open) : undefined, viewed ? open : undefined, command]
  })

it.live("every write of a review that a chat's command makes names that chat, beside the one it is open in", () =>
  Effect.gen(function* () {
    const stand = yield* cpp
    const svc = yield* service(stand.origin)
    expect(yield* answered(stand, svc, TASK, svc.token)).toEqual(naming(svc.open, true, svc.answering))
    expect(yield* answered(stand, svc, ELSEWHERE, svc.token)).toEqual(naming(svc.open, false, svc.answering))
    // What the command left running is still that chat's.
    svc.ended()
    expect(yield* answered(stand, svc, TASK, svc.token)).toEqual(naming(svc.open, true, svc.answering))
  }).pipe(Effect.scoped),
)

it.live("a write from a screen, or with a token nobody knows, goes without one and is not refused", () =>
  Effect.gen(function* () {
    const stand = yield* cpp
    const svc = yield* service(stand.origin)
    const unknown = `${svc.token!.slice(0, -4)}${svc.token!.endsWith("AAAA") ? "BBBB" : "AAAA"}`
    for (const token of [undefined, "", "no token", unknown]) {
      expect(yield* answered(stand, svc, TASK, token)).toEqual(naming(svc.open, true))
      expect(yield* answered(stand, svc, ELSEWHERE, token)).toEqual(naming(svc.open, false))
    }
  }).pipe(Effect.scoped),
)
