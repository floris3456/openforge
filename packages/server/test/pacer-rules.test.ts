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

// The service's routes of `openforge cpp rule` (workspace spec docs/specs/standing-rules.md, section 6) against a
// stand-in CLIProxyPacer that records what it gets: the list read as the other inspection routes are, a post, an edit
// and an end each sent once to CPP's rules routes with its body and the headers of the chat that asks (so that CPP names
// its project as the rule's origin), the chat's id going no further, CPP's answer passed on as it came, and a CPP
// from before the rules refused in its own error shape.

interface Seen {
  readonly method: string
  readonly path: string
  readonly headers: Record<string, string>
  readonly body?: unknown
}

const KEY = ["rules", "test", "key", "0001"].join("-")
const BASE = "/api/experimental/pacer/inspect/projects/theorysnap/rules"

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

/** The service in process, CPP at `origin` saying `rules` in its capabilities or not. */
const service = Effect.fnUntraced(function* (origin: string, rules: boolean) {
  const endpoint = PacerEndpoint.resolve({ baseURL: `${origin}/v1`, apiKey: KEY }, undefined)
  const catalog = catalogOf(true, { inspect: true, rules })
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
    Effect.map(call("POST", "/api/session", { title: "Rules", location: { directory } }), (made) => {
      expect(made.status).toBe(200)
      return JSON.parse(made.body).data.id as string
    })
  return { call, session }
})

it.live("sends each write once with its body and the asking chat's headers, the chat's id no further", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-rules-repo-")).path
    yield* Effect.promise(() => initRepo(repo))
    const stand = yield* cpp((seen) =>
      seen.method === "GET"
        ? new Response("Standing rules of theorysnap:\n- [r1] No big jobs", {
            headers: { "content-type": "text/plain; charset=utf-8" },
          })
        : new Response(`${seen.method} done`, {
            status: seen.method === "PATCH" ? 200 : 201,
            headers: { "content-type": "text/plain; charset=utf-8" },
          }),
    )
    const svc = yield* service(stand.origin, true)
    const chat = yield* svc.session(repo)
    const rule = { title: "No big jobs", text: "None over 30 GB.", for: "stager", note: 'the owner: "31 GB"' }
    const answers = [
      yield* svc.call("GET", `${BASE}?all=1&format=text&bogus=1`),
      yield* svc.call("POST", `${BASE}?format=text`, { ...rule, session: chat }),
      yield* svc.call("PATCH", `${BASE}/r%2F1?format=text`, { text: "None over 20 GB.", session: chat }),
      yield* svc.call("POST", `${BASE}/r1/end`, { note: "the box has room now", session: chat }),
    ]
    expect(answers).toEqual([
      { status: 200, type: "text/plain; charset=utf-8", body: "Standing rules of theorysnap:\n- [r1] No big jobs" },
      { status: 201, type: "text/plain; charset=utf-8", body: "POST done" },
      { status: 200, type: "text/plain; charset=utf-8", body: "PATCH done" },
      { status: 201, type: "text/plain; charset=utf-8", body: "POST done" },
    ])
    const [list, made, edited, ended] = stand.seen
    expect(list).toMatchObject({ method: "GET", path: "/pacer/v1/inspect/projects/theorysnap/rules?all=1&format=text" })
    expect(list?.headers["x-pacer-session"]).toBeUndefined()
    const project = made?.headers["x-pacer-project"]
    expect(project).toBeTruthy()
    const asking = {
      authorization: `Bearer ${KEY}`,
      "x-pacer-session": PacerSessionID.make(chat as never),
      "x-pacer-chat": chat,
      "x-pacer-agent": "build",
      "x-pacer-project": project,
      "x-pacer-project-vcs": "git",
    }
    expect(made).toMatchObject({
      method: "POST",
      path: "/pacer/v1/inspect/projects/theorysnap/rules?format=text",
      headers: asking,
      body: rule,
    })
    expect(edited).toMatchObject({
      method: "PATCH",
      path: "/pacer/v1/inspect/projects/theorysnap/rules/r%2F1?format=text",
      headers: asking,
      body: { text: "None over 20 GB." },
    })
    expect(ended).toMatchObject({
      method: "POST",
      path: "/pacer/v1/inspect/projects/theorysnap/rules/r1/end",
      headers: asking,
      body: { note: "the box has room now" },
    })
    for (const one of stand.seen) expect(JSON.stringify(one.body ?? {})).not.toContain("session")
    expect(answers.map((answer) => answer.body).join("")).not.toContain(KEY)
  }).pipe(Effect.scoped),
)

it.live("posts without a chat's headers when no chat or a chat in no project asks; CPP's refusal as it came", () =>
  Effect.gen(function* () {
    const plain = (yield* tmpdirScoped("opencode-rules-plain-")).path
    const refusal = {
      error: {
        type: "not_allowed",
        message:
          "This client key may not post rules to other projects: the owner turns on May post rules to other projects in its settings on CLIProxyPacer's Chats page.",
      },
    }
    const stand = yield* cpp(
      () => new Response(JSON.stringify(refusal), { status: 403, headers: { "content-type": "application/json" } }),
    )
    const svc = yield* service(stand.origin, true)
    const outside = yield* svc.session(plain)
    const rule = { title: "No big jobs", text: "None over 30 GB.", for: "every" }
    const answers = [yield* svc.call("POST", BASE, rule), yield* svc.call("POST", BASE, { ...rule, session: outside })]
    for (const answer of answers)
      expect(answer).toEqual({ status: 403, type: "application/json", body: JSON.stringify(refusal) })
    expect(stand.seen.map((one) => [one.method, one.headers["x-pacer-session"], one.body])).toEqual([
      ["POST", undefined, rule],
      ["POST", undefined, rule],
    ])
  }).pipe(Effect.scoped),
)

it.live("refuses the rules' routes in CPP's shape for a CPP from before them", () =>
  Effect.gen(function* () {
    const stand = yield* cpp(() => Response.json({ rules: [] }))
    const svc = yield* service(stand.origin, false)
    const body = JSON.stringify({ error: { type: "no_rules", message: PacerInspect.NO_RULES } })
    expect(yield* svc.call("GET", BASE)).toEqual({ status: 404, type: "application/json", body })
    expect(yield* svc.call("POST", BASE, { title: "No big jobs", text: "x", for: "every" })).toEqual({
      status: 404,
      type: "application/json",
      body,
    })
    expect(yield* svc.call("POST", `${BASE}/r1/end`, { note: "done" })).toEqual({
      status: 404,
      type: "application/json",
      body,
    })
    expect(stand.seen).toEqual([])
  }).pipe(Effect.scoped),
)
