import { expect } from "bun:test"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerInspect } from "@opencode/core/pacer/inspect"
import { Session } from "@opencode/core/session"
import { PacerModels } from "@opencode/core/pacer/models"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Deferred, Effect, Layer, Stream } from "effect"
import { HttpServer } from "effect/http"
import { it } from "../../core/test/lib/effect"
import { ServerProcess } from "../src/process"

// The service's inspection routes (workspace spec docs/specs/cpp-inspect-cli.md, section 5) against a stand-in
// CLIProxyPacer that records what it gets: each route reaches CPP's inspection path with the key and only its own
// fields, CPP's answer comes back unchanged, the token of this start opens these routes and no other, the password
// opens them too, and the key's bytes are in no answer.

const KEY = "inspect-test-key-0001"
const PASSWORD = "inspect-test-password"

interface Seen {
  readonly path: string
  readonly authorization: string | null
}

/** A stand-in CPP: its inspection paths answer `answer`, every other path 404, and it keeps what reached it. */
const cpp = (answer: (url: URL) => Response) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const seen: Seen[] = []
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (request) => {
          const url = new URL(request.url)
          if (!url.pathname.startsWith("/pacer/v1/inspect/"))
            return Response.json({ error: { type: "not_found" } }, { status: 404 })
          seen.push({ path: url.pathname + url.search, authorization: request.headers.get("authorization") })
          return answer(url)
        },
      })
      return { seen, origin: `http://127.0.0.1:${server.port}`, server }
    }),
    (served) => Effect.promise(() => served.server.stop(true)),
  )

const catalog = (inspect: boolean): PacerModels.Catalog => ({
  at: 0,
  pacer: {
    compactTokens: ["auto"],
    webTools: false,
    memory: {
      version: 1,
      entryCharacters: 1100,
      queryCharacters: 2000,
      searchLimit: 20,
      embedding: null,
      tasks: true,
      plans: true,
      recalls: true,
      projects: true,
      prompt: true,
      summary: true,
      tools: true,
      goals: true,
      callTimes: false,
      later: true,
      reviewItems: false,
      itemRead: false,
      stepItems: false,
      reviewOwed: false,
      orderRulings: false,
      inspect,
      identities: false,
      badges: false,
      personReview: false,
      reviewRefs: false,
      personTaskNote: false,
      questions: false,
      projectReplies: false,
      names: false,
      news: false,
      newsHeld: false,
      newsSteps: false,
      rules: inspect,
      posts: inspect,
      datasets: inspect,
      handIn: inspect,
    },
  },
  models: [],
})

/** The service on a port of its own, CPP at `origin`, and the inspection service this start made. */
const service = Effect.fnUntraced(function* (origin: string | undefined, inspect = true) {
  const endpoint =
    origin === undefined ? undefined : PacerEndpoint.resolve({ baseURL: `${origin}/v1`, apiKey: KEY }, undefined)
  const made = yield* Deferred.make<PacerInspect.Interface>()
  let address = ""
  const server = yield* ServerProcess.start<never, never>(
    { hostname: "127.0.0.1", port: 0, password: PASSWORD, app: { version: "test" }, database: { path: ":memory:" } },
    undefined,
    undefined,
    undefined,
    [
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
              get: () => Effect.succeed(catalog(inspect)),
              changes: () => Stream.make(catalog(inspect)),
              refresh: () => Effect.void,
            }),
          ),
          deps: [],
        }),
      ),
      PacerInspect.node.replace(
        makeGlobalNode({
          service: PacerInspect.Service,
          layer: PacerInspect.layer({ url: () => address }).pipe(
            Layer.tap((context) => Deferred.succeed(made, Context.get(context, PacerInspect.Service))),
          ),
          deps: [PacerHttp.node, PacerEndpoint.node, PacerModels.node],
        }),
      ),
    ],
  )
  address = HttpServer.formatAddress(server.address)
  const env = (yield* Deferred.await(made)).command(Session.ID.make("ses_none")).env
  const call = (path: string, authorization?: string) =>
    Effect.promise(async () => {
      const response = await fetch(new URL(path, address), authorization ? { headers: { authorization } } : undefined)
      return {
        status: response.status,
        type: response.headers.get("content-type"),
        next: response.headers.get("x-pacer-next"),
        body: await response.text(),
      }
    })
  return { address, env, call, bearer: `Bearer ${env[PacerInspect.TOKEN_VARIABLE]}` }
})

const basic = `Basic ${btoa(`openforge:${PASSWORD}`)}`

it.live("relays each route to CPP's inspection path with the key and its own fields, the answer unchanged", () =>
  Effect.gen(function* () {
    const stand = yield* cpp((url) =>
      url.pathname.endsWith("/review")
        ? new Response(JSON.stringify({ error: { type: "project_forbidden", message: "closed" } }), {
            status: 403,
            headers: { "content-type": "application/json" },
          })
        : new Response(`read ${url.pathname}`, {
            headers: { "content-type": "text/plain; charset=utf-8", "x-pacer-next": "ab12.3f" },
          }),
    )
    const svc = yield* service(stand.origin)
    expect(svc.env).toEqual({
      [PacerInspect.URL_VARIABLE]: svc.address,
      [PacerInspect.TOKEN_VARIABLE]: expect.stringMatching(/^ofcpp_ses_none_0_[\w-]{43}$/),
    })
    const routes = [
      ["projects?all=1&cursor=c1&format=text&bogus=1", "/pacer/v1/inspect/projects?all=1&cursor=c1&format=text"],
      [
        "projects/my%20site/tasks?state=done&query=log+rotation&limit=5&cursor=c2&format=text&ids=x",
        "/pacer/v1/inspect/projects/my%20site/tasks?state=done&query=log+rotation&limit=5&cursor=c2&format=text",
      ],
      ["projects/theorysnap/goals?all=1", "/pacer/v1/inspect/projects/theorysnap/goals?all=1"],
      [
        "projects/theorysnap/recall?q=disk&scope=role%3Abuild&kind=verified%2Cwords&limit=3",
        "/pacer/v1/inspect/projects/theorysnap/recall?q=disk&scope=role%3Abuild&kind=verified%2Cwords&limit=3",
      ],
      [
        "projects/theorysnap/entries?role=build&task=t1&kind=words&state=all&limit=9",
        "/pacer/v1/inspect/projects/theorysnap/entries?role=build&task=t1&kind=words&state=all&limit=9",
      ],
      ["items?ids=a1,b2", "/pacer/v1/inspect/items?ids=a1%2Cb2"],
      ["tasks/t%2F1/review?format=text", "/pacer/v1/inspect/tasks/t%2F1/review?format=text"],
    ] as const
    for (const [path, reached] of routes) {
      const answer = yield* svc.call(`/api/experimental/pacer/inspect/${path}`, svc.bearer)
      if (path.startsWith("tasks/")) {
        expect(answer).toEqual({
          status: 403,
          type: "application/json",
          next: null,
          body: JSON.stringify({ error: { type: "project_forbidden", message: "closed" } }),
        })
      } else {
        expect(answer).toEqual({
          status: 200,
          type: "text/plain; charset=utf-8",
          next: "ab12.3f",
          body: `read ${new URL(reached, "http://x").pathname}`,
        })
      }
      expect(answer.body).not.toContain(KEY)
    }
    expect(stand.seen).toEqual(routes.map(([, path]) => ({ path, authorization: `Bearer ${KEY}` })))
  }),
)

// The workspace spec's change of 2026-12-07: the verdict ledger and the verdict feed, each with its own fields alone,
// the feed's head passed on beside the answer.
it.live("relays the verdict ledger and the verdict feed with their own fields, and the feed's head", () =>
  Effect.gen(function* () {
    const stand = yield* cpp((url) =>
      url.pathname.endsWith("/feed")
        ? new Response('{"id":41}\n{"id":42}\n', {
            headers: { "content-type": "application/x-ndjson", "x-feed-head": "18066" },
          })
        : new Response("Project theorysnap (p1):\n905 subjects by key: 301 passed.", {
            headers: { "content-type": "text/plain; charset=utf-8" },
          }),
    )
    const svc = yield* service(stand.origin)
    const base = "/api/experimental/pacer/inspect/projects/theorysnap"
    // Every field the ledger's route takes, in its order.
    const fields = new URLSearchParams([
      ["goal", "g1"],
      ["key", "card-"],
      ["tags", "bare,1350"],
      ["state", "passed"],
      ["since", "2026-12-01"],
      ["until", "2026-12-07"],
      ["list", "1"],
      ["format", "text"],
    ]).toString()
    const ledger = yield* svc.call(`${base}/verdicts?${fields}&cursor=c1&bogus=1`, svc.bearer)
    const feed = yield* svc.call(`${base}/feed?since=40&limit=2&format=text&state=open`, svc.bearer)
    const head = yield* Effect.promise(() =>
      fetch(new URL(`${base}/feed`, svc.address), { headers: { authorization: svc.bearer } }).then((response) =>
        response.headers.get("x-feed-head"),
      ),
    )
    expect(ledger).toEqual({
      status: 200,
      type: "text/plain; charset=utf-8",
      next: null,
      body: "Project theorysnap (p1):\n905 subjects by key: 301 passed.",
    })
    expect(feed).toEqual({ status: 200, type: "application/x-ndjson", next: null, body: '{"id":41}\n{"id":42}\n' })
    expect(head).toBe("18066")
    expect(stand.seen).toEqual(
      [
        `/pacer/v1/inspect/projects/theorysnap/verdicts?${fields}`,
        "/pacer/v1/inspect/projects/theorysnap/feed?since=40&limit=2",
        "/pacer/v1/inspect/projects/theorysnap/feed",
      ].map((path) => ({ path, authorization: `Bearer ${KEY}` })),
    )
  }),
)

it.live("the token of this start opens the inspection routes alone; the password opens them too", () =>
  Effect.gen(function* () {
    const stand = yield* cpp(() => Response.json({ projects: [], next: null }))
    const svc = yield* service(stand.origin)
    const route = "/api/experimental/pacer/inspect/projects"
    expect((yield* svc.call(route, svc.bearer)).status).toBe(200)
    expect((yield* svc.call(route, basic)).status).toBe(200)
    expect((yield* svc.call(route)).status).toBe(401)
    expect((yield* svc.call(route, `Bearer ${"A".repeat(43)}`)).status).toBe(401)
    for (const other of [
      "/api/experimental/pacer/status",
      "/api/info",
      "/openapi.json",
      "/api/experimental/pacer/settings",
    ])
      expect((yield* svc.call(other, svc.bearer)).status).toBe(401)
    expect(stand.seen).toHaveLength(2)
    // A new start of the service makes a new token and refuses the old one.
    const again = yield* service(stand.origin)
    expect(again.bearer).not.toBe(svc.bearer)
    expect((yield* again.call(route, svc.bearer)).status).toBe(401)
    expect((yield* again.call(route, again.bearer)).status).toBe(200)
  }),
)

// `openforge cpp rule` (workspace spec standing-rules.md, section 6): the token opens the rules' writes too, which are
// inspection routes, and nothing else.
it.live("the token of this start opens the rules' writes, sent to CPP's rules route with the key", () =>
  Effect.gen(function* () {
    const stand = yield* cpp(() => Response.json({ text: "Rule r1 is made." }, { status: 201 }))
    const svc = yield* service(stand.origin)
    const post = (authorization?: string) =>
      Effect.promise(() =>
        fetch(new URL("/api/experimental/pacer/inspect/projects/theorysnap/rules", svc.address), {
          method: "POST",
          headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
          body: JSON.stringify({ title: "No big jobs", text: "None over 30 GB.", for: "stager" }),
        }).then((response) => response.status),
      )
    expect(yield* post(svc.bearer)).toBe(201)
    expect(yield* post()).toBe(401)
    expect(yield* post(`Bearer ${"A".repeat(43)}`)).toBe(401)
    expect(stand.seen).toEqual([
      { path: "/pacer/v1/inspect/projects/theorysnap/rules", authorization: `Bearer ${KEY}` },
    ])
  }),
)

it.live("answers its own refusals in CPP's shape: no CPP set up, CPP away, a CPP without inspection", () =>
  Effect.gen(function* () {
    const route = "/api/experimental/pacer/inspect/projects/theorysnap/tasks"
    const none = yield* service(undefined)
    expect(yield* none.call(route, none.bearer)).toMatchObject({
      status: 503,
      body: JSON.stringify({ error: { type: "not_set_up", message: PacerInspect.NO_CPP } }),
    })
    // A port nothing listens on.
    const stand = yield* cpp(() => Response.json({}))
    const away = stand.origin
    yield* Effect.promise(() => stand.server.stop(true))
    const gone = yield* service(away)
    const answer = yield* gone.call(route, gone.bearer)
    expect(answer.status).toBe(502)
    expect(JSON.parse(answer.body).error.message).toStartWith(`CLIProxyPacer can't be reached at ${away} now: `)
    expect(answer.body).not.toContain(KEY)
    const older = yield* cpp(() => Response.json({}))
    const old = yield* service(older.origin, false)
    expect(yield* old.call(route, old.bearer)).toMatchObject({
      status: 404,
      body: JSON.stringify({ error: { type: "no_inspection", message: PacerInspect.NO_INSPECTION } }),
    })
    expect(older.seen).toEqual([])
  }),
)
