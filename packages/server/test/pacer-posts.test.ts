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

// The service's routes of `openforge cpp task` and `goal` (workspace spec docs/specs/cpp-inspect-cli.md, change of
// 2026-12-12) against a stand-in CLIProxyPacer that records what it gets: a filing, an edit, a note, a drop, a goal made
// and a goal edited, each sent once to CPP's route with its body (steps and ids as lists, a cleared category as null) and
// the headers of the chat that asks (so that CPP names its project as the author's), the chat's id going no further,
// CPP's answer passed on as it came, and a CPP from before them refused in its own error shape.

interface Seen {
  readonly method: string
  readonly path: string
  readonly headers: Record<string, string>
  readonly body?: unknown
}

const KEY = ["posts", "test", "key", "0001"].join("-")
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
          if (!url.pathname.startsWith("/pacer/v1/inspect/"))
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

/** The service in process, CPP at `origin` saying `posts` in its capabilities or not. */
const service = Effect.fnUntraced(function* (origin: string, posts: boolean) {
  const endpoint = PacerEndpoint.resolve({ baseURL: `${origin}/v1`, apiKey: KEY }, undefined)
  const catalog = catalogOf(true, { inspect: true, rules: true, posts })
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
    Effect.map(call("POST", "/api/session", { title: "Posts", location: { directory } }), (made) => {
      expect(made.status).toBe(200)
      return JSON.parse(made.body).data.id as string
    })
  return { call, session }
})

/** Each write of the commands: its method, the service's path and CPP's, and the body sent without the chat. */
const WRITES: ReadonlyArray<{ readonly method: string; readonly path: string; readonly body: object }> = [
  {
    method: "POST",
    path: "projects/theorysnap/tasks?format=text",
    body: {
      title: "Rig the arm",
      description: "The arm rig.",
      goal: "g1",
      after: ["t1", "t2"],
      subtasks: [{ title: "Model it", description: "The mesh first." }, { title: "Rig it" }],
    },
  },
  { method: "PATCH", path: "tasks/t%2F3?format=text", body: { category: null, after: [], note: "asked" } },
  { method: "POST", path: "tasks/t3/note?format=text", body: { note: "The mesh is in r2." } },
  { method: "POST", path: "tasks/t5/drop", body: { note: "Filed twice." } },
  {
    method: "POST",
    path: "projects/theorysnap/goals?format=text",
    body: { title: "Arms ship", category: "Release", description: "Both.", left: "117 of 3985" },
  },
  { method: "PATCH", path: "goals/g2?format=text", body: { title: "Arms and legs" } },
  { method: "PATCH", path: "goals/g3?format=text", body: { left: "116" } },
]

it.live("sends each write once with its body and the asking chat's headers, the chat's id no further", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-posts-repo-")).path
    yield* Effect.promise(() => initRepo(repo))
    const stand = yield* cpp(
      (seen) =>
        new Response(`${seen.method} ${seen.path.split("?")[0]} done`, {
          status: seen.method === "PATCH" ? 200 : 201,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
    )
    const svc = yield* service(stand.origin, true)
    const chat = yield* svc.session(repo)
    const answers = yield* Effect.forEach(WRITES, (one) =>
      svc.call(one.method, `${BASE}/${one.path}`, { ...one.body, session: chat }),
    )
    expect(answers).toEqual(
      WRITES.map((one) => ({
        status: one.method === "PATCH" ? 200 : 201,
        type: "text/plain; charset=utf-8",
        body: `${one.method} /pacer/v1/inspect/${one.path.split("?")[0]} done`,
      })),
    )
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
    expect(stand.seen.length).toBe(WRITES.length)
    stand.seen.forEach((one, index) =>
      expect(one).toMatchObject({
        method: WRITES[index]!.method,
        path: `/pacer/v1/inspect/${WRITES[index]!.path}`,
        headers: asking,
        body: WRITES[index]!.body,
      }),
    )
    for (const one of stand.seen) expect(JSON.stringify(one.body ?? {})).not.toContain("session")
    expect(answers.map((answer) => answer.body).join("")).not.toContain(KEY)
  }).pipe(Effect.scoped),
)

it.live("posts without a chat's headers when no chat or a chat in no project asks; CPP's refusal as it came", () =>
  Effect.gen(function* () {
    const plain = (yield* tmpdirScoped("opencode-posts-plain-")).path
    const refusal = {
      error: {
        type: "not_allowed",
        message:
          "QuettaForge may not post into other projects: the owner turns on Posts into other projects in QuettaForge's settings on the Projects page.",
      },
    }
    const stand = yield* cpp(
      () => new Response(JSON.stringify(refusal), { status: 403, headers: { "content-type": "application/json" } }),
    )
    const svc = yield* service(stand.origin, true)
    const outside = yield* svc.session(plain)
    const task = { title: "Rig the arm" }
    const answers = [
      yield* svc.call("POST", `${BASE}/projects/theorysnap/tasks`, task),
      yield* svc.call("POST", `${BASE}/projects/theorysnap/tasks`, { ...task, session: outside }),
    ]
    for (const answer of answers)
      expect(answer).toEqual({ status: 403, type: "application/json", body: JSON.stringify(refusal) })
    expect(stand.seen.map((one) => [one.method, one.headers["x-pacer-session"], one.body])).toEqual([
      ["POST", undefined, task],
      ["POST", undefined, task],
    ])
  }).pipe(Effect.scoped),
)

it.live("refuses the posts' routes in CPP's shape for a CPP from before them", () =>
  Effect.gen(function* () {
    const stand = yield* cpp(() => Response.json({ task: "t1" }))
    const svc = yield* service(stand.origin, false)
    const body = JSON.stringify({ error: { type: "no_posts", message: PacerInspect.NO_POSTS } })
    const answers = yield* Effect.forEach(WRITES, (one) => svc.call(one.method, `${BASE}/${one.path}`, one.body))
    expect(answers).toEqual(WRITES.map(() => ({ status: 404, type: "application/json", body })))
    expect(stand.seen).toEqual([])
  }).pipe(Effect.scoped),
)
