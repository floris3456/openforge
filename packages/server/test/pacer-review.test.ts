import { expect } from "bun:test"
import path from "node:path"
import { Flag } from "@opencode/core/flag"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import type { Pacer } from "@opencode/schema/pacer"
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
          if (!/\/review|\/tasks\/active$|^\/pacer\/v1\/files\//.test(url.pathname))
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
  reviewEarlier = false,
) {
  const endpoint = PacerEndpoint.resolve({ baseURL: `${origin}/v1`, apiKey: KEY }, undefined)
  const catalog = catalogOf(true, { personReview, reviewEarlier })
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

it.live("a write on a version that no longer stands is refused by that kind; his note on a task goes to the task", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-review-repo-")).path
    yield* Effect.promise(() => initRepo(repo))
    const stand = yield* cpp((seen) => {
      if (seen.path.endsWith("/note")) return Response.json({ heard: [], reached: false })
      const version = seen.path.endsWith("/items/1") ? 2 : null
      return Response.json(
        { error: { type: "conflict", message: "Nothing was saved." }, stands: { item: 1, version } },
        { status: 409 },
      )
    })
    const svc = yield* service(stand.origin, true)
    const base = `/api/experimental/pacer/chat/${yield* svc.session(repo)}/review/task/${TASK}`
    for (const [n, kind] of [
      [1, "review.newer"],
      [2, "review.left"],
    ] as const) {
      const refused = yield* svc.call("PUT", `${base}/items/${n}`, { verdict: "pass", version: 1 })
      expect(refused).toMatchObject({ status: 400, body: { message: "Nothing was saved.", kind } })
    }
    expect((yield* svc.call("POST", `${base}/note`, { note: "On the door" })).status).toBe(200)
    expect(stand.seen.at(-1)).toMatchObject({ method: "POST", body: { note: "On the door" } })
    expect(stand.seen.at(-1)!.path).toEndWith(`/tasks/${TASK}/review/note`)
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

it.live("a review says which items need him and why, and his end asks for those alone", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-review-repo-")).path
    yield* Effect.promise(() => initRepo(repo))
    const passed = { answer: "pass", by: { role: "reviewer" } }
    const item = (n: number, extra: { needs: string | null; judged?: object }) => ({
      n,
      kind: "picture",
      name: `${n}.png`,
      item: `it-${n}`,
      ...extra,
    })
    const items = [item(1, { needs: null, judged: passed }), item(2, { needs: "denied_before" }), item(3, { needs: null })]
    const round = (extra: object) => ({ round: 1, opened: 1_000, items, notes: [], ...extra })
    let answer: object = {
      in_two: true,
      task: { id: TASK, title: "Draw the counter", state: "review" },
      project: { id: "p", name: "QuettaForge" },
      rounds: [round({})],
      stream: { parts: [{ task: "s1", title: "Its step", round: 1, items }] },
    }
    const asked: unknown[] = []
    const stand = yield* cpp((seen) => {
      if (seen.method === "POST" && seen.path.endsWith("/review/verdict")) asked.push(seen.body)
      return Response.json(seen.method === "GET" ? answer : {})
    })
    const svc = yield* service(stand.origin, true)
    const chat = yield* svc.session(repo)
    const at = `/api/experimental/pacer/chat/${chat}/review/task/${TASK}`
    const read = Effect.map(svc.call("GET", at), ({ body }) => body.data as Pacer.Review)
    const two = yield* read
    expect(two.inTwo).toBe(true)
    expect(two.rounds[0]!.items.map((one) => one.needs)).toEqual([null, "denied_before", null])
    expect(two.waiting).toEqual([
      {
        task: "s1",
        title: "Its step",
        round: 1,
        items: [1, 2, 3],
        needs: [{ n: 2, item: "it-2", why: "denied_before" }],
        passed: [1],
      },
    ])
    // Its lead closed the round; while his list shows it, its items are his to answer in place.
    const closed = { verdict: "closed", closed: { why: "task" }, decided: 2_000 }
    answer = { ...answer, rounds: [round({ round: 0, ...closed, items: [item(1, {} as { needs: null })] }), round(closed)] }
    const [before, his] = (yield* read).rounds
    expect(before!.closed).toEqual({ why: "task" })
    expect(his).not.toHaveProperty("closed")
    answer = { ...answer, in_two: false }
    expect((yield* read).rounds[1]!.closed).toEqual({ why: "task" })
    yield* svc.call("POST", `${at}/verdict`, { verdict: "pass", needed: true })
    expect(asked).toEqual([{ verdict: "pass", needed: true }])
    // An older CPP says none of it.
    const plain = items.map(({ needs: _, ...one }) => one)
    answer = {
      ...answer,
      in_two: undefined,
      rounds: [round({ items: plain })],
      stream: { parts: [{ task: "s1", title: "Its step", round: 1, items: plain }] },
    }
    const old = yield* read
    expect(old).not.toHaveProperty("inTwo")
    expect(old.rounds[0]!.items[0]).not.toHaveProperty("needs")
    expect(old.waiting).toEqual([{ task: "s1", title: "Its step", round: 1, items: [1, 2, 3] }])
  }),
)

it.live("his held reviews are listed, held and sent by the key alone; a refusal comes in CPP's words", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-review-repo-")).path
    yield* Effect.promise(() => initRepo(repo))
    const why = "A newer round came after you answered."
    const list = {
      on: true,
      count: 1,
      items: [
        {
          project: { id: "p", name: "QuettaForge", identity: "git:one" },
          task: { id: TASK, title: "Draw the counter" },
          round: 1,
          since: 1_000,
          items: 2,
          waiting: 0,
          kinds: { picture: 2, decision: 0, text: 0 },
          held: { at: 9_000, verdict: "deny", passed: 1, denied: 1, dismissed: 0, why },
        },
      ],
    }
    const sent = { sent: 2, chats: 1, left: [{ project: "git:one", task: TASK, title: "Draw the counter", round: 1, why }] }
    let refuse = false
    const stand = yield* cpp((seen) => {
      if (refuse) return Response.json({ error: { message: "this key may not hold" } }, { status: 403 })
      if (seen.path.endsWith("/send")) return Response.json(sent)
      if (seen.method === "PUT") return Response.json({ ...list, on: false, sent })
      return Response.json(seen.path.includes("/tasks/") ? REVIEW : list)
    })
    const svc = yield* service(stand.origin, true)
    const at = "/api/experimental/pacer/review/held"
    const left = [{ task: TASK, title: "Draw the counter", why }]
    expect((yield* svc.call("GET", at)).body).toMatchObject({
      data: {
        on: true,
        count: 1,
        items: [
          {
            task: { id: TASK, title: "Draw the counter" },
            project: { id: "git:one", name: "QuettaForge" },
            kinds: { picture: 2 },
            held: { verdict: "deny", passed: 1, denied: 1, dismissed: 0, why },
          },
        ],
      },
    })
    expect((yield* svc.call("PUT", at, { on: false })).body.data).toMatchObject({
      on: false,
      sent: { sent: 2, chats: 1, left },
    })
    expect((yield* svc.call("POST", `${at}/send`)).body).toEqual({ data: { sent: 2, chats: 1, left } })
    const task = `/api/experimental/pacer/chat/${yield* svc.session(repo)}/review/task/${TASK}`
    yield* svc.call("GET", `${task}?held=1`)
    yield* svc.call("POST", `${task}/undo`, { held: true })
    const calls = stand.seen.filter((seen) => seen.path.includes("/review")).map((seen) => [seen.method, seen.path, seen.body])
    expect(calls.filter(([, path]) => path === "/pacer/v1/reviews/held/send")).toEqual([
      ["POST", "/pacer/v1/reviews/held/send", {}],
    ])
    expect(calls.find(([method]) => method === "PUT")).toEqual(["PUT", "/pacer/v1/reviews/held", { on: false }])
    expect(calls.at(-2)![1]).toEndWith(`/tasks/${TASK}/review?held=1`)
    expect(calls.at(-1)![2]).toEqual({ held: true })
    refuse = true
    for (const [method, path, body] of [
      ["PUT", at, { on: true }],
      ["POST", `${at}/send`, undefined],
    ] as const)
      expect(yield* svc.call(method, path, body)).toMatchObject({
        status: 400,
        body: { message: "This key may not hold." },
      })
  }),
)

it.live("an item's earlier versions are read by its task, round and number, with the chat's headers", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-review-repo-")).path
    yield* Effect.promise(() => initRepo(repo))
    const was = { ...REVIEW.rounds[0]!, verdict: "deny", decided: 2, items: [{ n: 1, kind: "picture", name: "a.png", verdict: "deny" }] }
    const stand = yield* cpp(() =>
      Response.json({
        task: TASK,
        round: 2,
        items: [{ n: 4, versions: [{ task: TASK, title: "Draw the counter", own: true, round: was }], likely: false }],
      }),
    )
    const svc = yield* service(stand.origin, true, undefined, true)
    const chat = yield* svc.session(repo)
    const at = `/api/experimental/pacer/chat/${chat}/review/task/${TASK}/rounds/2/items`
    expect(yield* svc.call("GET", `${at}/4/earlier`)).toMatchObject({
      status: 200,
      body: {
        data: {
          likely: false,
          versions: [{ task: TASK, own: true, round: { round: 1, verdict: "deny", items: [{ verdict: "deny" }] } }],
        },
      },
    })
    const seen = stand.seen.at(-1)!
    expect(seen.path).toEndWith(`/tasks/${TASK}/review/earlier?round=2&item=4`)
    expect(seen.headers["x-pacer-session"]).toBe(PacerSessionID.make(chat as never))
    // No such number, and nothing asked for it.
    const before = stand.seen.length
    expect((yield* svc.call("GET", `${at}/0/earlier`)).status).toBe(400)
    expect(stand.seen).toHaveLength(before)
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

it.live("a chat's active tasks come with their numbers, and none from a CLIProxyPacer that answers 404", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-review-repo-")).path
    yield* Effect.promise(() => initRepo(repo))
    let status = 200
    const number = { counts: "cards left", from: 299, now: 120, good: 20, reached: false, by: { person: "P" }, at: 1 }
    const stand = yield* cpp(() =>
      status === 200
        ? Response.json({
            items: [
              { id: "t1", title: "Cards", state: "active", changed: 5, steps_done: 1, steps_total: 4, number },
              {
                ...{ id: "t2", title: "Lamps", state: "active", changed: 4, steps_done: 0, steps_total: 1 },
                ...{ step: { id: "s1", title: "Draw them" }, number: { shows: "the street", reached: false } },
                meter: { times: 14.2, choose: false },
              },
              { id: "t3", title: "Names", state: "active", changed: 3, steps_done: 0, steps_total: 0 },
            ],
          })
        : Response.json({ error: { type: "not_found", message: "no such task" } }, { status }),
    )
    const svc = yield* service(stand.origin, true)
    const chat = yield* svc.session(repo)
    const active = svc.call("GET", `/api/experimental/pacer/chat/${chat}/tasks/active`)
    expect(yield* active).toMatchObject({
      status: 200,
      body: {
        data: {
          items: [
            {
              ...{ id: "t1", title: "Cards", steps: { done: 1, total: 4 } },
              number: { counts: "cards left", from: 299, now: 120, good: 20, reached: false },
            },
            {
              ...{ id: "t2", title: "Lamps", steps: { done: 0, total: 1 }, step: { id: "s1", title: "Draw them" } },
              ...{ shows: "the street", meter: { times: 14.2 } },
            },
            { id: "t3", title: "Names", steps: { done: 0, total: 0 } },
          ],
        },
      },
    })
    const seen = stand.seen.at(-1)!
    expect(seen.path).toEndWith("/tasks/active")
    expect(seen.headers["x-pacer-session"]).toBe(PacerSessionID.make(chat as never))
    status = 404
    expect(yield* active).toMatchObject({ status: 200, body: { data: { items: [] } } })
    status = 503
    expect((yield* active).status).toBe(503)
  }),
)
