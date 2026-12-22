import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { ClientApi } from "@opencode/protocol/client"
import { Effect } from "effect"
import { OpenApi } from "effect/http-api"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

// A folder that may be there but can't be opened is answered by every route that takes one as what it is: 503
// `LocationUnavailableError`, naming the folder and why. Until 0.0.157 each answered a bare 500, a machine's after 10
// seconds.

const options = {
  app: { version: "test-version" },
  database: { path: ":memory:" },
  models: { fetch: false },
  fs: { filewatcher: false },
} as const

/** Every route that reads a folder named in its query and needs nothing else. */
const routes = Object.entries(OpenApi.fromApi(ClientApi).paths).flatMap(([route, item]) => {
  const required = item.get?.parameters.filter((parameter) => parameter.required) ?? []
  const takesFolder = item.get?.parameters.some((parameter) => parameter.name.startsWith("location"))
  return takesFolder && required.length === 0 && !route.includes("{") ? [route] : []
})

const setup = Effect.gen(function* () {
  const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-unavailable-")))
  const config = path.join(tmp.path, "config")
  yield* Effect.promise(() => fs.mkdir(config))
  const handler = yield* ServerFetch.make({ ...options, config: { directory: config } })
  const call = (method: string, route: string, body?: unknown) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://opencode.local${route}`, {
          method,
          headers: { "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      )
      return { status: response.status, body: await response.json().catch(() => undefined) }
    })
  const reads = (directory: string) =>
    Effect.forEach(
      routes,
      (route) =>
        call("GET", `${route}?${new URLSearchParams({ "location[directory]": directory })}`).pipe(
          Effect.map((answer) => ({ route, ...answer })),
        ),
      { concurrency: "unbounded" },
    )
  return { root: tmp.path, call, reads }
})

describe("a folder that can't be opened", () => {
  it.live("on a machine that can't be reached: every route says which machine and why, without a long wait", () =>
    Effect.gen(function* () {
      const server = yield* setup
      const added = yield* server.call("POST", "/api/experimental/machine/command", {
        name: "devbox",
        command: `sh -c 'echo "Error response from daemon: container devbox is not running" >&2; exit 1'`,
      })
      expect(added.status).toBe(200)
      expect(routes).toContain("/api/location")
      expect(routes.length).toBeGreaterThan(10)

      const started = Date.now()
      const answers = yield* server.reads("devbox:/root/app")
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(answers).toEqual(
        routes.map((route) => ({
          route,
          status: 503,
          body: {
            _tag: "LocationUnavailableError",
            location: { directory: "devbox:/root/app" },
            message: "devbox can't be reached (its container devbox is stopped).",
            reason: "its container devbox is stopped",
            machine: "devbox",
          },
        })),
      )
    }),
  )

  // Root reads every folder.
  const live = process.getuid?.() === 0 ? it.live.skip : it.live
  live("on this computer, that openforge may not read: every route says so", () =>
    Effect.gen(function* () {
      const server = yield* setup
      const closed = path.join(server.root, "closed")
      const inner = path.join(closed, "inner")
      yield* Effect.promise(() => fs.mkdir(inner, { recursive: true }))
      yield* Effect.acquireRelease(
        Effect.promise(() => fs.chmod(closed, 0)),
        () => Effect.promise(() => fs.chmod(closed, 0o755)),
      )
      for (const directory of [closed, inner]) {
        expect(yield* server.reads(directory)).toEqual(
          routes.map((route) => ({
            route,
            status: 503,
            body: {
              _tag: "LocationUnavailableError",
              location: { directory },
              message: `${directory} can't be opened (openforge has no permission to read it).`,
              reason: "openforge has no permission to read it",
            },
          })),
        )
      }
    }),
  )
})
