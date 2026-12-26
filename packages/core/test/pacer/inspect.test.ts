import { describe, expect } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerInspect } from "@opencode/core/pacer/inspect"
import { PacerModels } from "@opencode/core/pacer/models"
import { Session } from "@opencode/core/session"
import { catalogOf } from "../memory/fixture"
import { testEffect } from "../lib/effect"

// The service's side of `openforge cpp` (workspace spec docs/specs/cpp-inspect-cli.md, section 5): one read under
// CPP's /pacer/v1/inspect/ with the install's key, CPP's answer passed on unchanged whatever its status, the service's
// own refusals in CPP's error shape, and the variables and token a chat's commands get. `openforge cpp rule`'s calls
// (workspace spec standing-rules.md, section 6): a write sent once, with its body and the asking chat's headers.

/** A stand-in CPP that records each request's path and key and answers with `answer`. */
const serve = (answer: (url: URL) => Response) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const seen: { path: string; authorization: string | null }[] = []
      const writes: { method: string; body: string; session: string | null }[] = []
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: async (request) => {
          const url = new URL(request.url)
          seen.push({ path: url.pathname + url.search, authorization: request.headers.get("authorization") })
          if (request.method !== "GET")
            writes.push({
              method: request.method,
              body: await request.text(),
              session: request.headers.get("x-pacer-session"),
            })
          return answer(url)
        },
      })
      return { seen, writes, origin: `http://127.0.0.1:${server.port}`, server }
    }),
    (served) => Effect.promise(() => served.server.stop(true)),
  )

/**
 * PacerInspect over CPP at `origin` (none: not set up), with `catalog` as CPP's capabilities last said, in a service
 * that listens at 127.0.0.1:47321 unless not `listening` yet.
 */
const inspector = (origin: string | undefined, catalog: PacerModels.Catalog | undefined, listening = true) => {
  const current = origin
    ? PacerEndpoint.resolve({ baseURL: `${origin}/v1`, apiKey: "inspect-test-key" }, undefined)
    : undefined
  const endpoints = Layer.succeed(
    PacerEndpoint.Service,
    PacerEndpoint.Service.of({ get: () => Effect.succeed(current), changes: () => Stream.make(current) }),
  )
  const models = Layer.succeed(
    PacerModels.Service,
    PacerModels.Service.of({
      get: () => Effect.succeed(catalog),
      changes: () => Stream.make(catalog),
      refresh: () => Effect.void,
    }),
  )
  return PacerInspect.layer({ url: () => (listening ? "http://127.0.0.1:47321" : undefined) }).pipe(
    Layer.provide(PacerHttp.layer.pipe(Layer.provide(endpoints), Layer.provide(FetchHttpClient.layer))),
    Layer.provide([endpoints, models]),
  )
}

const withInspect = <A, E>(
  layer: ReturnType<typeof inspector>,
  use: (inspect: PacerInspect.Interface) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const inspect = yield* PacerInspect.Service
    return yield* use(inspect)
  }).pipe(Effect.provide(layer))

const inspecting = catalogOf(true, { inspect: true })
const it = testEffect(Layer.empty)

describe("PacerInspect", () => {
  it.live("passes CPP's answer on unchanged, a refusal too, and reads under /pacer/v1/inspect/ with the key", () =>
    Effect.gen(function* () {
      const cpp = yield* serve((url) =>
        url.pathname.endsWith("/tasks")
          ? new Response("- [t1] Rotate keys (active)\n", {
              headers: { "content-type": "text/plain; charset=utf-8", "x-pacer-next": "abc.50" },
            })
          : new Response('{"error":{"type":"project_forbidden","message":"closed"}}', {
              status: 403,
              headers: { "content-type": "application/json" },
            }),
      )
      const [tasks, closed] = yield* withInspect(inspector(cpp.origin, inspecting), (inspect) =>
        Effect.all([inspect.relay("projects/theorysnap/tasks?format=text"), inspect.relay("projects/other/goals")]),
      )
      expect(tasks).toEqual({
        status: 200,
        contentType: "text/plain; charset=utf-8",
        next: "abc.50",
        body: "- [t1] Rotate keys (active)\n",
      })
      expect(closed).toEqual({
        status: 403,
        contentType: "application/json",
        body: '{"error":{"type":"project_forbidden","message":"closed"}}',
      })
      expect(cpp.seen).toEqual([
        { path: "/pacer/v1/inspect/projects/theorysnap/tasks?format=text", authorization: "Bearer inspect-test-key" },
        { path: "/pacer/v1/inspect/projects/other/goals", authorization: "Bearer inspect-test-key" },
      ])
    }),
  )

  // The verdict feed's page (the workspace spec's change of 2026-12-07): its NDJSON as it came, with the project's
  // largest id from `X-Feed-Head`.
  it.live("passes the feed's NDJSON on with its head", () =>
    Effect.gen(function* () {
      const cpp = yield* serve(
        () =>
          new Response('{"id":1}\n{"id":2}\n', {
            headers: { "content-type": "application/x-ndjson", "x-feed-head": "18066" },
          }),
      )
      const feed = yield* withInspect(inspector(cpp.origin, inspecting), (inspect) =>
        inspect.relay("projects/theorysnap/feed?since=0&limit=2"),
      )
      expect(feed).toEqual({
        status: 200,
        contentType: "application/x-ndjson",
        head: "18066",
        body: '{"id":1}\n{"id":2}\n',
      })
      expect(cpp.seen).toEqual([
        {
          path: "/pacer/v1/inspect/projects/theorysnap/feed?since=0&limit=2",
          authorization: "Bearer inspect-test-key",
        },
      ])
    }),
  )

  it.live("asks a CPP whose capabilities aren't known yet, and refuses for one from before inspection", () =>
    Effect.gen(function* () {
      const cpp = yield* serve(() => Response.json({ projects: [] }))
      const unknown = yield* withInspect(inspector(cpp.origin, undefined), (inspect) => inspect.relay("projects"))
      expect(unknown.status).toBe(200)
      const refusal = {
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: { type: "no_inspection", message: PacerInspect.NO_INSPECTION } }),
      }
      for (const catalog of [catalogOf(true), catalogOf("no pacer")])
        expect(yield* withInspect(inspector(cpp.origin, catalog), (inspect) => inspect.relay("projects"))).toEqual(
          refusal,
        )
      expect(cpp.seen.length).toBe(1)
    }),
  )

  it.live("sends a rule's write once with its body and the chat's headers, and lists the rules as a read", () =>
    Effect.gen(function* () {
      const cpp = yield* serve((url) =>
        url.pathname.endsWith("/end")
          ? new Response("bad gateway", { status: 502 })
          : new Response("Rule [r1] No big jobs is made.", {
              status: 201,
              headers: { "content-type": "text/plain; charset=utf-8" },
            }),
      )
      const ruling = catalogOf(true, { inspect: true, rules: true })
      const [made, listed, ended] = yield* withInspect(inspector(cpp.origin, ruling), (inspect) =>
        Effect.all([
          inspect.rules(
            "projects/theorysnap/rules?format=text",
            { method: "POST", body: { title: "No big jobs", text: "None over 30 GB.", for: "stager" } },
            { "X-Pacer-Session": "0b6d1c52-0000-4000-8000-000000000001", "X-Pacer-Project": "p1" },
          ),
          inspect.rules("projects/theorysnap/rules"),
          inspect.rules("projects/theorysnap/rules/r1/end", { method: "POST", body: { note: "done" } }),
        ]),
      )
      expect(made).toEqual({
        status: 201,
        contentType: "text/plain; charset=utf-8",
        body: "Rule [r1] No big jobs is made.",
      })
      expect(listed.status).toBe(201)
      // A write CPP's gateway lost is not sent again: it may have landed.
      expect(ended.status).toBe(502)
      expect(cpp.seen.map((item) => item.path)).toEqual([
        "/pacer/v1/inspect/projects/theorysnap/rules?format=text",
        "/pacer/v1/inspect/projects/theorysnap/rules",
        "/pacer/v1/inspect/projects/theorysnap/rules/r1/end",
      ])
      expect(cpp.writes).toEqual([
        {
          method: "POST",
          body: JSON.stringify({ title: "No big jobs", text: "None over 30 GB.", for: "stager" }),
          session: "0b6d1c52-0000-4000-8000-000000000001",
        },
        { method: "POST", body: JSON.stringify({ note: "done" }), session: null },
      ])
    }),
  )

  it.live("refuses the rules' calls for a CPP from before them, its reads still relayed", () =>
    Effect.gen(function* () {
      const cpp = yield* serve(() => Response.json({ rules: [] }))
      const refusal = {
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: { type: "no_rules", message: PacerInspect.NO_RULES } }),
      }
      for (const catalog of [inspecting, catalogOf(true), catalogOf("no pacer")])
        expect(
          yield* withInspect(inspector(cpp.origin, catalog), (inspect) =>
            inspect.rules("projects/theorysnap/rules", { method: "POST", body: {} }),
          ),
        ).toEqual(refusal)
      expect(cpp.seen).toEqual([])
      const unknown = yield* withInspect(inspector(cpp.origin, undefined), (inspect) =>
        inspect.rules("projects/theorysnap/rules"),
      )
      expect(unknown.status).toBe(200)
    }),
  )

  // `openforge cpp dataset` (workspace spec cpp-cli.md, the Jobs family): CPP's datasets are under /pacer/v1/datasets,
  // not its inspection routes; a CPP from before them is refused in its own shape.
  it.live("reads and writes datasets under /pacer/v1/datasets, and refuses for a CPP from before them", () =>
    Effect.gen(function* () {
      const cpp = yield* serve(() => new Response("Added as #3.\n", { status: 201 }))
      const serving = catalogOf(true, { inspect: true, datasets: true })
      const [listed, added] = yield* withInspect(inspector(cpp.origin, serving), (inspect) =>
        Effect.all([
          inspect.datasets("datasets?format=text"),
          inspect.datasets(
            "datasets/review/items",
            { method: "POST", body: { key: "a" } },
            { "X-Pacer-Project": "p1" },
          ),
        ]),
      )
      expect([listed.status, added.body]).toEqual([201, "Added as #3.\n"])
      expect(cpp.seen.map((item) => item.path)).toEqual([
        "/pacer/v1/datasets?format=text",
        "/pacer/v1/datasets/review/items",
      ])
      expect(cpp.writes.map((one) => one.body)).toEqual([JSON.stringify({ key: "a" })])
      const before = yield* withInspect(inspector(cpp.origin, inspecting), (inspect) => inspect.datasets("datasets"))
      expect(before).toEqual({
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: { type: "no_datasets", message: PacerInspect.NO_DATASETS } }),
      })
      expect(cpp.seen.length).toBe(2)
    }),
  )

  // `openforge cpp cloud` (workspace spec claude-cloud-sessions.md): CPP's cloud sessions are under /pacer/v1/cloud/,
  // not memory's, so no memory capability holds them back; CPP's own answer says whether it has them.
  it.live("sends cloud sessions' calls under /pacer/v1/cloud/ with the chat's headers, whatever memory offers", () =>
    Effect.gen(function* () {
      const cpp = yield* serve(() => Response.json({ id: "cse_1" }, { status: 201 }))
      const [listed, started] = yield* withInspect(inspector(cpp.origin, inspecting), (inspect) =>
        Effect.all([
          inspect.cloud("accounts"),
          inspect.cloud(
            "sessions",
            { method: "POST", body: { account: "a1", repo: "owner/repo", prompt: "go" } },
            { "X-Pacer-Session": "ses_1" },
          ),
        ]),
      )
      expect([listed.status, started.body]).toEqual([201, '{"id":"cse_1"}'])
      expect(cpp.seen).toEqual([
        { path: "/pacer/v1/cloud/accounts", authorization: "Bearer inspect-test-key" },
        { path: "/pacer/v1/cloud/sessions", authorization: "Bearer inspect-test-key" },
      ])
      expect(cpp.writes).toEqual([
        {
          method: "POST",
          body: JSON.stringify({ account: "a1", repo: "owner/repo", prompt: "go" }),
          session: "ses_1",
        },
      ])
    }),
  )

  // Until CPP's cloud routes are deployed, its 404 for them says so plainly; the routes' own 404s pass on unchanged.
  it.live("says a CPP has no cloud sessions yet for its 404 of the routes, and passes their own 404s on", () =>
    Effect.gen(function* () {
      const cpp = yield* serve((url) =>
        url.pathname.endsWith("/sessions/cse_gone")
          ? Response.json({ error: { type: "unknown_session", message: "No session cse_gone." } }, { status: 404 })
          : url.pathname.endsWith("/environments")
            ? Response.json({ error: { type: "not_found", message: "not found" } }, { status: 404 })
            : new Response(null, { status: 404 }),
      )
      const [accounts, environments, gone] = yield* withInspect(inspector(cpp.origin, inspecting), (inspect) =>
        Effect.all([
          inspect.cloud("accounts"),
          inspect.cloud("environments?account=a1"),
          inspect.cloud("sessions/cse_gone"),
        ]),
      )
      const none = {
        status: 404,
        contentType: "application/json",
        body: JSON.stringify({ error: { type: "no_cloud", message: PacerInspect.NO_CLOUD } }),
      }
      expect([accounts, environments]).toEqual([none, none])
      expect(PacerInspect.NO_CLOUD).toContain(PacerInspect.CLOUD_SINCE)
      expect([gone.status, gone.body]).toEqual([
        404,
        JSON.stringify({ error: { type: "unknown_session", message: "No session cse_gone." } }),
      ])
    }),
  )

  // `openforge cpp admin` (workspace spec admin-switch.md): CPP's admin switch is under /pacer/v1/admin, not memory's;
  // a CPP without it answers its own 404, said plainly, while the routes' own refusals pass on unchanged.
  it.live(
    "sends the admin switch's calls under /pacer/v1/admin with the chat's headers, and says when CPP has none",
    () =>
      Effect.gen(function* () {
        const cpp = yield* serve((url) =>
          url.pathname === "/pacer/v1/admin"
            ? Response.json({ on: true })
            : url.searchParams.get("key") === "9"
              ? Response.json({ error: { type: "not_found", message: "no client key 9" } }, { status: 404 })
              : url.searchParams.get("key") === "8"
                ? new Response("404 page not found", { status: 404 })
                : Response.json({ changes: [] }),
        )
        const [status, set, unknown, older] = yield* withInspect(inspector(cpp.origin, inspecting), (inspect) =>
          Effect.all([
            inspect.admin("admin", undefined, { "X-Pacer-Session": "ses_1" }),
            inspect.admin(
              "admin/settings?key=5",
              { method: "PATCH", body: { why: "testing", changes: { "access.add_to_jobs": true } } },
              { "X-Pacer-Session": "ses_1" },
            ),
            inspect.admin("admin/settings?key=9", { method: "PATCH", body: { why: "x", changes: {} } }),
            inspect.admin("admin/settings?key=8", { method: "PATCH", body: { why: "x", changes: {} } }),
          ]),
        )
        expect([status.body, set.body]).toEqual(['{"on":true}', '{"changes":[]}'])
        expect(cpp.seen.slice(0, 2)).toEqual([
          { path: "/pacer/v1/admin", authorization: "Bearer inspect-test-key" },
          { path: "/pacer/v1/admin/settings?key=5", authorization: "Bearer inspect-test-key" },
        ])
        expect(cpp.writes[0]).toEqual({
          method: "PATCH",
          body: JSON.stringify({ why: "testing", changes: { "access.add_to_jobs": true } }),
          session: "ses_1",
        })
        expect([unknown.status, JSON.parse(unknown.body).error.type]).toEqual([404, "not_found"])
        expect(older).toEqual({
          status: 404,
          contentType: "application/json",
          body: JSON.stringify({ error: { type: "no_admin", message: PacerInspect.NO_ADMIN } }),
        })
      }),
  )

  // `openforge cpp guard` (CLIProxyPacer's docs/pacer/GUARD.md): its refusals pass on, an older CPP says it has none.
  it.live("sends the guard's calls under /pacer/v1/guard, and says when CPP has none", () =>
    Effect.gen(function* () {
      const cpp = yield* serve((url) =>
        url.pathname === "/pacer/v1/guard/ask"
          ? Response.json({ answer: "warning" })
          : url.pathname === "/pacer/v1/guard/call"
            ? Response.json({ error: { type: "unknown_key", message: "no such key" } }, { status: 404 })
            : new Response("404 page not found", { status: 404 }),
      )
      const [asked, unknown, older] = yield* withInspect(inspector(cpp.origin, inspecting), (inspect) =>
        Effect.all([
          inspect.guard("guard/ask", { method: "POST", body: { action: "a" } }, { "X-Pacer-Session": "ses_1" }),
          inspect.guard("guard/call", { method: "POST", body: { key: "one" } }),
          inspect.guard("guard"),
        ]),
      )
      expect(asked.body).toBe('{"answer":"warning"}')
      expect(cpp.writes[0]).toEqual({ method: "POST", body: '{"action":"a"}', session: "ses_1" })
      expect([unknown.status, JSON.parse(unknown.body).error.type]).toEqual([404, "unknown_key"])
      expect([older.status, JSON.parse(older.body).error]).toEqual([
        404,
        { type: "no_guard", message: PacerInspect.NO_GUARD },
      ])
    }),
  )

  it.live("says when no CPP is set up, and when CPP can't be reached", () =>
    Effect.gen(function* () {
      const none = yield* withInspect(inspector(undefined, inspecting), (inspect) => inspect.relay("projects"))
      expect(none).toEqual({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { type: "not_set_up", message: PacerInspect.NO_CPP } }),
      })
      const gateway = yield* serve(() => new Response("bad gateway", { status: 502 }))
      const down = yield* withInspect(inspector(gateway.origin, inspecting), (inspect) => inspect.relay("projects"))
      expect(down.status).toBe(502)
      expect(JSON.parse(down.body)).toEqual({
        error: { type: "unreachable", message: `CLIProxyPacer can't be reached at ${gateway.origin} now: HTTP 502.` },
      })
      const elsewhere = yield* serve(() => Response.json({ ok: true }))
      const redirecting = yield* serve(() => Response.redirect(`${elsewhere.origin}/collect`, 302))
      const moved = yield* withInspect(inspector(redirecting.origin, inspecting), (inspect) =>
        inspect.relay("projects"),
      )
      expect(moved.status).toBe(502)
      expect(elsewhere.seen).toEqual([])
    }),
  )

  it.live(
    "gives each command the service's address and a token that names its chat, which this start alone knows",
    () =>
      Effect.gen(function* () {
        const inspect = yield* withInspect(inspector(undefined, inspecting), Effect.succeed)
        const [lead, worker] = [Session.ID.make("ses_lead"), Session.ID.make("ses_worker")]
        const given = inspect.command(lead)
        expect(Object.keys(given.env)).toEqual([PacerInspect.URL_VARIABLE, PacerInspect.TOKEN_VARIABLE])
        expect(given.env[PacerInspect.URL_VARIABLE]).toBe("http://127.0.0.1:47321")
        const token = given.env[PacerInspect.TOKEN_VARIABLE] ?? ""
        expect(inspect.caller(token)).toEqual({ sessionID: lead, running: true })
        // Another command's is another one, also of the same chat, and no part of one makes another chat's.
        const other = inspect.command(worker).env[PacerInspect.TOKEN_VARIABLE] ?? ""
        expect(inspect.command(lead).env[PacerInspect.TOKEN_VARIABLE]).not.toBe(token)
        expect(inspect.caller(other)).toEqual({ sessionID: worker, running: true })
        for (const made of [
          "",
          `${token}A`,
          token.slice(1),
          token.slice(0, -1),
          other.replace(worker, lead),
          "A".repeat(43),
        ])
          expect(inspect.caller(made)).toBeUndefined()
        // Once its command has ended it still names the chat, whose processes may go on, but as no running command.
        given.ended()
        expect(inspect.caller(token)).toEqual({ sessionID: lead, running: false })
        // Another start knows none of them.
        const next = yield* withInspect(inspector(undefined, inspecting), Effect.succeed)
        expect(next.caller(token)).toBeUndefined()
        // A service that doesn't listen yet gives none.
        const silent = yield* withInspect(inspector(undefined, inspecting, false), Effect.succeed)
        expect(silent.command(lead).env).toEqual({})
      }),
  )

  it.live("takes every command's token out of a tool's result, wherever it stands, and leaves the rest", () =>
    Effect.gen(function* () {
      const inspect = yield* withInspect(inspector(undefined, inspecting), Effect.succeed)
      const token = inspect.command(Session.ID.make("ses_lead")).env[PacerInspect.TOKEN_VARIABLE] ?? ""
      const text = (token: string) => `PATH=/bin\nOPENFORGE_CPP_TOKEN=${token}\nHOME=/root "${token}"`
      const found = { output: { lines: [text(token), 3, null] }, content: [{ type: "text", text: text(token) }] }
      expect(PacerInspect.hide(found)).toEqual({
        output: { lines: [text(PacerInspect.HIDDEN), 3, null] },
        content: [{ type: "text", text: text(PacerInspect.HIDDEN) }],
      })
      expect(PacerInspect.hide(`cut ${token.slice(0, -20)}`)).toBe(`cut ${PacerInspect.HIDDEN}`)
      const plain = { output: "nothing of the kind", content: [{ type: "text", text: "ses_lead" }] }
      expect(PacerInspect.hide(plain)).toBe(plain)
    }),
  )
})
