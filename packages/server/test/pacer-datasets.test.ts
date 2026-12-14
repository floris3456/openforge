import { expect } from "bun:test"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerInspect } from "@opencode/core/pacer/inspect"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Effect, Layer, Stream } from "effect"
import { it } from "../../core/test/lib/effect"
import { initRepo } from "../../core/test/fixture/git"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { catalogOf } from "../../core/test/memory/fixture"
import { ServerFetch } from "../src/fetch"

// The service's routes of `openforge cpp dataset` (workspace spec docs/specs/cpp-cli.md, the Jobs family) against a
// stand-in CLIProxyPacer that records what it gets: the reads go to CPP's `/pacer/v1/datasets…` with the fields given
// and the asking chat's headers; an item added is sent as the item itself, an import as `{items}`, each once, the chat's
// id going no further; CPP's answer, JSON lines too, passed on as it came; a CPP from before them refused in its own
// error shape.

interface Seen {
  readonly method: string
  readonly path: string
  readonly headers: Record<string, string>
  readonly body?: unknown
}

const KEY = ["datasets", "test", "key", "0001"].join("-")
const BASE = "/api/experimental/pacer/inspect"

/** A stand-in CPP: its inspection paths answer `answer`, every other path 404, and it keeps what reached it. */
const cpp = (answer: (seen: Seen) => Response) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const seen: Seen[] = []
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
          const url = new URL(request.url)
          if (!url.pathname.startsWith("/pacer/v1/datasets"))
            return Response.json({ error: { type: "not_found" } }, { status: 404 })
          const text = request.method === "GET" ? "" : await request.text()
          const one = {
            method: request.method,
            path: url.pathname + url.search,
            headers: Object.fromEntries(request.headers),
            ...(text ? { body: JSON.parse(text) } : {}),
          }
          seen.push(one)
          return answer(one)
        },
      })
      return { seen, origin: `http://127.0.0.1:${server.port}`, server }
    }),
    (served) => Effect.promise(() => served.server.stop(true)),
  )

/** The service in process, CPP at `origin` saying `datasets` in its capabilities or not. */
const service = Effect.fnUntraced(function* (origin: string, datasets: boolean) {
  const endpoint = PacerEndpoint.resolve({ baseURL: `${origin}/v1`, apiKey: KEY }, undefined)
  const catalog = catalogOf(true, { inspect: true, rules: true, posts: true, datasets })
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
      ],
    },
  )
  const call = (method: string, path: string, body?: unknown) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://opencode.local${path}`, {
          method,
          ...(body === undefined
            ? {}
            : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        }),
      )
      return { status: response.status, type: response.headers.get("content-type"), body: await response.text() }
    })
  /** A chat at `directory`; its ID. */
  const session = (directory: string) =>
    Effect.map(call("POST", "/api/session", { title: "Datasets", location: { directory } }), (made) => {
      expect(made.status).toBe(200)
      return JSON.parse(made.body).data.id as string
    })
  return { call, session }
})

const item = { key: "round:t1#2", label: { items: [{ id: "t1#2#1", verdict: "deny" }] }, tags: ["cards"] }

it.live("reads and writes CPP's datasets once each, with the asking chat's headers, the chat's id no further", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-datasets-repo-")).path
    yield* Effect.promise(() => initRepo(repo))
    const stand = yield* cpp((seen) =>
      seen.path.includes("/export")
        ? new Response('{"n":1}\n{"n":2}\n', { headers: { "content-type": "application/x-ndjson" } })
        : new Response(`${seen.method} ${seen.path.split("?")[0]} done`, {
            status: seen.method === "POST" ? 201 : 200,
            headers: { "content-type": "text/plain; charset=utf-8", "x-pacer-next": "4" },
          }),
    )
    const svc = yield* service(stand.origin, true)
    const chat = yield* svc.session(repo)
    const q = `session=${chat}`
    const answers = [
      yield* svc.call("GET", `${BASE}/datasets?format=text&${q}`),
      yield* svc.call(
        "GET",
        `${BASE}/datasets/re%2Fview?limit=2&before=9&part=learn&label=deny&tag=cards&format=text&${q}`,
      ),
      yield* svc.call("GET", `${BASE}/datasets/review/export?part=prove&version=5&${q}`),
      yield* svc.call("POST", `${BASE}/datasets/review/items?format=text`, { item, session: chat }),
      yield* svc.call("POST", `${BASE}/datasets/review/import`, {
        items: [item, { ...item, key: "k2" }],
        session: chat,
      }),
    ]
    expect(answers.map((answer) => [answer.status, answer.type])).toEqual([
      [200, "text/plain; charset=utf-8"],
      [200, "text/plain; charset=utf-8"],
      [200, "application/x-ndjson"],
      [201, "text/plain; charset=utf-8"],
      [201, "text/plain; charset=utf-8"],
    ])
    expect(answers[2]!.body).toBe('{"n":1}\n{"n":2}\n')
    const project = stand.seen[0]?.headers["x-pacer-project"]
    expect(project).toBeTruthy()
    const asking = {
      authorization: `Bearer ${KEY}`,
      "x-pacer-session": PacerSessionID.make(chat as never),
      "x-pacer-chat": chat,
      "x-pacer-agent": "build",
      "x-pacer-project": project,
      "x-pacer-project-vcs": "git",
    }
    expect(stand.seen.map((one) => [one.method, one.path, one.body])).toEqual([
      ["GET", "/pacer/v1/datasets?format=text", undefined],
      ["GET", "/pacer/v1/datasets/re%2Fview?limit=2&before=9&part=learn&label=deny&tag=cards&format=text", undefined],
      ["GET", "/pacer/v1/datasets/review/export?part=prove&version=5", undefined],
      ["POST", "/pacer/v1/datasets/review/items?format=text", item],
      ["POST", "/pacer/v1/datasets/review/import", { items: [item, { ...item, key: "k2" }] }],
    ])
    for (const one of stand.seen) expect(one.headers).toMatchObject(asking)
    expect(answers.map((answer) => answer.body).join("")).not.toContain(KEY)
  }).pipe(Effect.scoped),
)

it.live("refuses the datasets' routes in CPP's shape for a CPP from before them", () =>
  Effect.gen(function* () {
    const stand = yield* cpp(() => Response.json({ datasets: [] }))
    const svc = yield* service(stand.origin, false)
    const body = JSON.stringify({ error: { type: "no_datasets", message: PacerInspect.NO_DATASETS } })
    const answers = [
      yield* svc.call("GET", `${BASE}/datasets`),
      yield* svc.call("POST", `${BASE}/datasets/review/items`, { item }),
    ]
    expect(answers).toEqual(answers.map(() => ({ status: 404, type: "application/json", body })))
    expect(stand.seen).toEqual([])
  }).pipe(Effect.scoped),
)
