import { expect } from "bun:test"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Effect, Layer, Stream } from "effect"
import { it } from "../../core/test/lib/effect"
import { initRepo } from "../../core/test/fixture/git"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { catalogOf } from "../../core/test/memory/fixture"
import { ServerFetch } from "../src/fetch"

// The project an `openforge cpp` call comes from (workspace spec docs/specs/cpp-inspect-cli.md, change of 2026-12-12,
// "the rights to other projects belong to the project"): CLIProxyPacer judges every call, reads included, by the rights
// of the project it comes from, so the service names that project on each inspection route with the project's headers:
// a chat's (its `session`), else a terminal's folder's (`directory`); a folder that is no project names none. Neither
// field goes further than the service.

interface Seen {
  readonly method: string
  readonly path: string
  readonly headers: Record<string, string>
  readonly body?: unknown
}

const KEY = ["asking", "test", "key", "0001"].join("-")
const BASE = "/api/experimental/pacer/inspect"

/** A stand-in CPP: its inspection paths answer `read`, every other path 404, and it keeps what reached it. */
const cpp = Effect.acquireRelease(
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
        seen.push({
          method: request.method,
          path: url.pathname + url.search,
          headers: Object.fromEntries(request.headers),
          ...(text ? { body: JSON.parse(text) } : {}),
        })
        return new Response("read", { headers: { "content-type": "text/plain; charset=utf-8" } })
      },
    })
    return { seen, origin: `http://127.0.0.1:${server.port}`, server }
  }),
  (served) => Effect.promise(() => served.server.stop(true)),
)

/** The service in process, CPP at `origin`. */
const service = Effect.fnUntraced(function* (origin: string) {
  const endpoint = PacerEndpoint.resolve({ baseURL: `${origin}/v1`, apiKey: KEY }, undefined)
  const catalog = catalogOf(true, { inspect: true, rules: true, posts: true })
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
      return { status: response.status, body: await response.text() }
    })
  /** A chat at `directory`; its ID. */
  const session = (directory: string) =>
    Effect.map(call("POST", "/api/session", { title: "Asking", location: { directory } }), (made) => {
      expect(made.status).toBe(200)
      return JSON.parse(made.body).data.id as string
    })
  return { call, session }
})

/**
 * The headers CPP reads the asking project from, as they reached it; the install's id, which every call carries
 * whatever asks (`installed` checks it), apart.
 */
const named = (one: Seen | undefined) =>
  Object.fromEntries(
    Object.entries(one?.headers ?? {}).filter(([name]) => name.startsWith("x-pacer-") && name !== "x-pacer-install"),
  )

/** Every call carries one install id, the same on each. */
const installed = (seen: ReadonlyArray<Seen>) => {
  const ids = new Set(seen.map((one) => one.headers["x-pacer-install"]))
  expect(ids.size).toBe(1)
  expect([...ids][0]).toBeTruthy()
}

const read = (from: Record<string, string>) =>
  `${BASE}/projects/theorysnap/tasks?${new URLSearchParams({ state: "all", format: "text", ...from })}`
const task = { title: "Rig the arm" }

it.live("a read and a write from a chat carry the chat's project, its id no further", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-asking-repo-")).path
    yield* Effect.promise(() => initRepo(repo))
    const stand = yield* cpp
    const svc = yield* service(stand.origin)
    const chat = yield* svc.session(repo)
    expect(yield* svc.call("GET", read({ session: chat }))).toEqual({ status: 200, body: "read" })
    expect(yield* svc.call("GET", `${BASE}/items?ids=t1&session=${chat}`)).toEqual({ status: 200, body: "read" })
    expect((yield* svc.call("POST", `${BASE}/projects/theorysnap/tasks`, { ...task, session: chat })).status).toBe(200)
    const project = named(stand.seen[0])["x-pacer-project"]
    expect(project).toBeTruthy()
    const asking = {
      "x-pacer-session": PacerSessionID.make(chat as never),
      "x-pacer-chat": chat,
      "x-pacer-agent": "build",
      "x-pacer-project": project,
      "x-pacer-project-vcs": "git",
    }
    expect(stand.seen.map((one) => [one.method, one.path, one.body])).toEqual([
      ["GET", "/pacer/v1/inspect/projects/theorysnap/tasks?state=all&format=text", undefined],
      ["GET", "/pacer/v1/inspect/items?ids=t1", undefined],
      ["POST", "/pacer/v1/inspect/projects/theorysnap/tasks", task],
    ])
    for (const one of stand.seen) expect(one.headers).toMatchObject({ authorization: `Bearer ${KEY}`, ...asking })
  }).pipe(Effect.scoped),
)

it.live("a terminal's call carries its folder's project, without a chat", () =>
  Effect.gen(function* () {
    const repo = (yield* tmpdirScoped("opencode-asking-folder-")).path
    yield* Effect.promise(() => initRepo(repo))
    const stand = yield* cpp
    const svc = yield* service(stand.origin)
    // The project a chat in that folder names, to compare with.
    yield* svc.call("GET", read({ session: yield* svc.session(repo) }))
    const chats = named(stand.seen[0])
    expect(yield* svc.call("GET", read({ directory: repo }))).toEqual({ status: 200, body: "read" })
    expect((yield* svc.call("POST", `${BASE}/projects/theorysnap/tasks`, { ...task, directory: repo })).status).toBe(
      200,
    )
    const project = Object.fromEntries(Object.entries(chats).filter(([name]) => name.startsWith("x-pacer-project")))
    expect(project["x-pacer-project"]).toBeTruthy()
    expect(stand.seen.slice(1).map((one) => [one.method, one.path, one.body, named(one)])).toEqual([
      ["GET", "/pacer/v1/inspect/projects/theorysnap/tasks?state=all&format=text", undefined, project],
      ["POST", "/pacer/v1/inspect/projects/theorysnap/tasks", task, project],
    ])
    installed(stand.seen)
  }).pipe(Effect.scoped),
)

it.live("a call from a folder that is no project, or none, carries no project", () =>
  Effect.gen(function* () {
    const plain = (yield* tmpdirScoped("opencode-asking-plain-")).path
    const stand = yield* cpp
    const svc = yield* service(stand.origin)
    const outside = yield* svc.session(plain)
    const froms: Record<string, string>[] = [{ directory: plain }, { session: outside }, {}]
    for (const from of froms) {
      expect(yield* svc.call("GET", read(from))).toEqual({ status: 200, body: "read" })
      expect((yield* svc.call("POST", `${BASE}/projects/theorysnap/tasks`, { ...task, ...from })).status).toBe(200)
    }
    expect(stand.seen).toHaveLength(6)
    installed(stand.seen)
    for (const one of stand.seen) {
      expect(named(one)).toEqual({})
      expect(one.path).not.toContain("directory")
      expect(JSON.stringify(one.body ?? {})).not.toContain("directory")
    }
  }).pipe(Effect.scoped),
)

// TheorySnap's box, 18 Dec 2026: a shell its worker didn't start named its folder by its bare path (`/root/...`), which
// the service can't open; sent without a project, the call got the client key's rights for work outside any project,
// wider than its own project's. A folder the service can't open is refused, naming it, and nothing reaches CPP: one
// missing, one unreadable, one on a machine the service doesn't have or can't reach, one no full path.
it.live("a call from a folder the service can't open is refused, naming it, and never reaches CPP", () =>
  Effect.gen(function* () {
    const root = (yield* tmpdirScoped("opencode-asking-closed-")).path
    yield* Effect.promise(() => Bun.$`mkdir -p ${root}/closed/theorysnap && chmod 000 ${root}/closed`.quiet())
    yield* Effect.addFinalizer(() => Effect.promise(() => Bun.$`chmod 755 ${root}/closed`.quiet()))
    const stand = yield* cpp
    const svc = yield* service(stand.origin)
    const folders = [`${root}/gone`, `${root}/closed/theorysnap`, "devbox:/root/theorysnap/theorysnap", "theorysnap"]
    for (const directory of folders) {
      for (const answer of [
        yield* svc.call("GET", read({ directory })),
        yield* svc.call("GET", `${BASE}/projects?${new URLSearchParams({ directory })}`),
        yield* svc.call("POST", `${BASE}/projects/theorysnap/tasks`, { ...task, directory }),
      ]) {
        expect(answer.status).toBe(403)
        const said = JSON.parse(answer.body).error
        expect(said.type).toBe("unknown_folder")
        expect(said.message).toContain(`can't open ${directory}`)
      }
    }
    expect(stand.seen).toEqual([])
  }).pipe(Effect.scoped),
)
