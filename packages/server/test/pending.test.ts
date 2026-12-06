import { expect } from "bun:test"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

// Task 2gxea2qs4gy6: a tree of chats spread over many worktrees reads what waits on the person in one request, not
// one per location.
it.live("one read lists the pending permission requests and forms of every location the service holds", () =>
  Effect.gen(function* () {
    const handler = yield* ServerFetch.make({
      app: { version: "test" },
      database: { path: ":memory:" },
      fs: { filewatcher: false },
      models: { fetch: false },
    })
    const request = (path: string, body?: unknown) =>
      Effect.promise(async () => {
        const response = await handler(
          new Request(`http://opencode.local${path}`, {
            method: body === undefined ? "GET" : "POST",
            headers: { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
          }),
        )
        return { status: response.status, body: (await response.json()) as { data: unknown } }
      })
    // The default agent allows every action; these chats ask for this one.
    const create = (directory: string) =>
      request("/api/session", {
        location: { directory },
        permissions: [{ action: "pending-test", resource: "*", effect: "ask" }],
      }).pipe(Effect.map((response) => (response.body.data as { id: string }).id))

    expect(yield* request("/api/experimental/permission/request")).toEqual({ status: 200, body: { data: [] } })
    expect(yield* request("/api/experimental/form")).toEqual({ status: 200, body: { data: [] } })

    const asked = yield* Effect.forEach([0, 1, 2], (index) =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        const sessionID = yield* create(directory.path)
        const permission = yield* request(`/api/session/${sessionID}/permission`, {
          action: "pending-test",
          resources: [`worker ${index}`],
        })
        expect(permission.body.data).toMatchObject({ effect: "ask" })
        const form = yield* request(`/api/session/${sessionID}/form`, {
          title: `Pick one ${index}`,
          fields: [{ key: "answer", type: "string" }],
        })
        expect(form.status).toBe(200)
        return { sessionID, permission: (permission.body.data as { id: string }).id, form: form.body.data }
      }),
    )
    // A chat with nothing pending, in a location of its own, adds nothing.
    const idle = yield* tmpdirScoped()
    yield* create(idle.path)

    const permissions = yield* request("/api/experimental/permission/request")
    expect(permissions.status).toBe(200)
    expect(
      (permissions.body.data as { id: string; sessionID: string }[])
        .map((item) => `${item.sessionID} ${item.id}`)
        .toSorted(),
    ).toEqual(asked.map((item) => `${item.sessionID} ${item.permission}`).toSorted())
    const forms = yield* request("/api/experimental/form")
    expect(forms.status).toBe(200)
    expect(
      (forms.body.data as unknown[]).toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ).toEqual(asked.map((item) => item.form).toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))))
  }).pipe(Effect.scoped),
)
