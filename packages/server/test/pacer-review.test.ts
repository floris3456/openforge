import { expect } from "bun:test"
import path from "node:path"
import { Flag } from "@opencode/core/flag"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Stream } from "effect"
import { it } from "../../core/test/lib/effect"
import { initRepo } from "../../core/test/fixture/git"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { catalogOf } from "../../core/test/memory/fixture"
import { ServerFetch } from "../src/fetch"

// The service's routes of the person's review (the workspace's spec docs/specs/review-in-openforge.md, sections 4 and 5)
// against a stand-in CLIProxyPacer that records what it gets: the feature the TUI follows, a task's review read and an
// answer written with the headers of the chat's own project, CPP's refusal in words, and a picture's copy.

interface Seen {
  readonly method: string
  readonly path: string
  readonly headers: Record<string, string>
  readonly body?: unknown
}

const KEY = ["review", "test", "key"].join("-")

/** A stand-in CPP: answers `answer`, and keeps what reached it. */
const cpp = (answer: (seen: Seen) => Response) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const seen: Seen[] = []
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
          const url = new URL(request.url)
          // The connection's own reads (state, capabilities, the stream) find nothing here.
          if (!url.pathname.includes("/review") && !url.pathname.startsWith("/pacer/v1/files/"))
            return Response.json({ error: { type: "not_found" } }, { status: 404 })
          const text = request.method === "PUT" || request.method === "POST" ? await request.text() : ""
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

/** The service in process, CPP at `origin` saying `person_review` in its capabilities or not. */
const service = Effect.fnUntraced(function* (
  origin: string,
  personReview: boolean,
  config?: { readonly directory?: string; readonly content?: string },
) {
  const endpoint = PacerEndpoint.resolve({ baseURL: `${origin}/v1`, apiKey: KEY }, undefined)
  const catalog = catalogOf(true, { personReview })
  const { handler, context } = yield* ServerFetch.makeWithContext(
    {
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
      ...(config ? { config } : {}),
    },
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
      const type = response.headers.get("content-type") ?? ""
      return {
        status: response.status,
        type,
        body: type.includes("json") ? await response.json() : new Uint8Array(await response.arrayBuffer()),
      }
    })
  /** A chat at `directory`; its ID. */
  const session = (directory: string) =>
    Effect.map(call("POST", "/api/session", { title: "Review", location: { directory } }), (made) => {
      expect(made.status).toBe(200)
      return made.body.data.id as string
    })
  return { call, session, locations: Context.get(context, LocationServiceMap.Service) }
})

const TASK = "m08pfywx4es4"
const REVIEW = {
  task: { id: TASK, title: "Draw the counter", short: "Draw the counter", state: "review", parent: null },
  project: { id: "p", name: "QuettaForge" },
  goal: null,
  rounds: [{ round: 1, opened: 1, by: null, items: [{ n: 1, kind: "picture", name: "a.png" }], notes: [] }],
  summary: null,
}

it.live("reads a task's review and writes the person's answer with the chat's project and headers", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-review-repo-")).path
    yield* Effect.promise(() => initRepo(repo))
    const stand = yield* cpp((seen) => {
      if (seen.path.startsWith("/pacer/v1/files/"))
        return new Response(new Uint8Array([7, 8, 9]), { headers: { "content-type": "image/png" } })
      if (seen.path.endsWith("/verdict"))
        return Response.json({ error: { message: "verdict: item 1 has no answer" } }, { status: 409 })
      return seen.method === "GET" ? Response.json(REVIEW) : Response.json({ item: 1, verdict: "pass" })
    })
    const svc = yield* service(stand.origin, true)
    expect((yield* svc.call("GET", "/api/experimental/pacer/features")).body).toEqual({
      data: {
        identities: false,
        badges: false,
        review: true,
        reviewLinks: true,
        questions: false,
        replies: false,
        names: false,
      },
    })
    const chat = yield* svc.session(repo)
    const read = yield* svc.call("GET", `/api/experimental/pacer/chat/${chat}/review/task/${TASK}`)
    expect(read.status).toBe(200)
    expect(read.body).toMatchObject({
      data: { task: { id: TASK, title: "Draw the counter" }, project: { name: "QuettaForge" } },
    })
    const marked = yield* svc.call("PUT", `/api/experimental/pacer/chat/${chat}/review/task/${TASK}/items/1`, {
      verdict: "pass",
    })
    expect(marked).toMatchObject({ status: 200, body: { data: {} } })
    const refused = yield* svc.call("POST", `/api/experimental/pacer/chat/${chat}/review/task/${TASK}/verdict`, {
      verdict: "pass",
    })
    expect(refused).toMatchObject({ status: 400, body: { message: "Verdict: item 1 has no answer." } })
    const file = yield* svc.call("GET", `/api/experimental/pacer/review/file/${"a".repeat(64)}?copy=2560`)
    expect(file).toMatchObject({ status: 200, type: "image/png", body: new Uint8Array([7, 8, 9]) })

    const reviewSeen = stand.seen.filter((seen) => seen.path.includes("/review"))
    const project = reviewSeen[0]!.headers["x-pacer-project"]!
    expect(project).toBeTruthy()
    expect(reviewSeen.map((seen) => [seen.method, seen.path, seen.body])).toEqual([
      ["GET", `/pacer/v1/memory/${encodeURIComponent(project)}/tasks/${TASK}/review`, undefined],
      ["PUT", `/pacer/v1/memory/${encodeURIComponent(project)}/tasks/${TASK}/review/items/1`, { verdict: "pass" }],
      ["POST", `/pacer/v1/memory/${encodeURIComponent(project)}/tasks/${TASK}/review/verdict`, { verdict: "pass" }],
    ])
    expect(reviewSeen.every((seen) => seen.headers["x-pacer-session"] === PacerSessionID.make(chat as never))).toBe(
      true,
    )
    expect(stand.seen.at(-1)?.path).toBe(`/pacer/v1/files/${"a".repeat(64)}?copy=2560`)
  }),
)

it.live("links from references to reviews are on until the service's flag takes them away", () =>
  Effect.gen(function* () {
    const stand = yield* cpp(() => Response.json(REVIEW))
    for (const [overrides, reviewLinks] of [
      [undefined, true],
      ["all", true],
      ["-review_links", false],
    ] as const) {
      const svc = yield* service(stand.origin, true).pipe(Effect.provideService(Flag.Overrides, overrides))
      expect((yield* svc.call("GET", "/api/experimental/pacer/features")).body).toEqual({
        data: {
          identities: false,
          badges: false,
          review: true,
          reviewLinks,
          questions: false,
          replies: false,
          names: false,
        },
      })
    }
  }),
)

it.live("reading pacer features reads review_links from global config without booting a Location", () =>
  Effect.gen(function* () {
    const stand = yield* cpp(() => Response.json(REVIEW))
    const configDir = (yield* tmpdirScoped("opencode-pacer-features-config-")).path
    const emptyDir = (yield* tmpdirScoped("opencode-pacer-features-empty-")).path
    yield* Effect.promise(() =>
      Bun.write(path.join(configDir, "opencode.json"), JSON.stringify({ experimental: { review_links: false } })),
    )
    for (const [directory, expected] of [
      [emptyDir, true],
      [configDir, false],
    ] as const) {
      const svc = yield* service(stand.origin, true, { directory }).pipe(
        Effect.provideService(Flag.Overrides, undefined),
      )
      expect((yield* svc.call("GET", "/api/experimental/pacer/features")).body).toEqual({
        data: {
          identities: false,
          badges: false,
          review: true,
          reviewLinks: expected,
          questions: false,
          replies: false,
          names: false,
        },
      })
      expect(yield* svc.locations.keys).toEqual([])
    }
  }),
)

it.live("a review that waits from another main chat comes with that chat's name", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-review-repo-")).path
    yield* Effect.promise(() => initRepo(repo))
    const chats: string[] = []
    const entry = { task: { id: TASK, title: "Draw the counter" }, round: 1, since: 1_000, items: 1, waiting: 1 }
    const stand = yield* cpp(() =>
      Response.json({ items: chats.map((chat) => ({ ...entry, by: { person: "floris", role: "build", chat } })) }),
    )
    const svc = yield* service(stand.origin, true)
    chats.push(yield* svc.session(repo), yield* svc.session(repo), "ses_gone")
    const read = yield* svc.call("GET", `/api/experimental/pacer/chat/${chats[0]}/review/waiting`)
    expect(read.status).toBe(200)
    expect(read.body.data.items.map((item: { chat?: unknown }) => item.chat)).toEqual([
      undefined,
      { sessionID: chats[1], title: "Review" },
      undefined,
    ])
  }),
)

it.live("the list says whether he sees it in two parts, each entry's part and why it needs him", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-review-repo-")).path
    yield* Effect.promise(() => initRepo(repo))
    const entry = { task: { id: TASK, title: "Draw the counter" }, round: 1, since: 1_000, items: 3, waiting: 3 }
    const needs = [
      { why: "denied_before", items: 1 },
      { why: "his_own", items: 2 },
    ]
    let answer: object = {
      in_two: true,
      items: [
        { ...entry, part: "waiting", needs },
        { ...entry, part: "passed", needs: [] },
        { ...entry, part: null },
      ],
    }
    const stand = yield* cpp(() => Response.json(answer))
    const svc = yield* service(stand.origin, true)
    const chat = yield* svc.session(repo)
    const read = Effect.map(
      svc.call("GET", `/api/experimental/pacer/chat/${chat}/review/waiting`),
      ({ body }) => body.data as { inTwo?: boolean; items: { part?: string; needs?: unknown }[] },
    )
    const two = yield* read
    expect(two.inTwo).toBe(true)
    expect(two.items.map(({ part, needs }) => ({ part, needs }))).toEqual([
      { part: "waiting", needs },
      { part: "passed", needs: [] },
      { part: undefined, needs: undefined },
    ])
    answer = { items: [entry] }
    const one = yield* read
    expect(one).not.toHaveProperty("inTwo")
    expect(one.items[0]).not.toHaveProperty("part")
  }),
)

it.live("without person_review in CPP's capabilities the review routes ask CPP nothing", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-review-repo-")).path
    yield* Effect.promise(() => initRepo(repo))
    const stand = yield* cpp(() => Response.json(REVIEW))
    const svc = yield* service(stand.origin, false)
    const chat = yield* svc.session(repo)
    const read = yield* svc.call("GET", `/api/experimental/pacer/chat/${chat}/review/task/${TASK}`)
    expect(read.status).toBe(503)
    const known = yield* svc.call("POST", `/api/experimental/pacer/chat/${chat}/review/known`, { ids: [TASK] })
    expect(known).toMatchObject({ status: 200, body: { data: { items: [] } } })
    const refs = yield* svc.call("POST", `/api/experimental/pacer/chat/${chat}/review/refs`, { ids: [TASK] })
    expect(refs).toMatchObject({ status: 200, body: { data: { items: [] } } })
    expect(stand.seen).toEqual([])
  }),
)
