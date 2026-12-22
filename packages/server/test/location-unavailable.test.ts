import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { ClientApi } from "@opencode/protocol/client"
import { Effect } from "effect"
import { OpenApi } from "effect/http-api"
import { MachineCommand } from "@opencode/core/machine/command"
import * as TestMachine from "../../core/test/fixture/test-machine"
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

const setup = Effect.fnUntraced(function* (worker?: string) {
  const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-unavailable-")))
  const config = path.join(tmp.path, "config")
  yield* Effect.promise(() => fs.mkdir(config))
  const handler = yield* ServerFetch.make(
    { ...options, config: { directory: config } },
    worker
      ? {
          overrides: [
            MachineCommand.node.replace(
              MachineCommand.configured({ worker: { file: worker, version: "test-1" }, downWait: "1 second" }),
            ),
          ],
        }
      : undefined,
  )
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
      const server = yield* setup()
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

  // The service keeps an open folder through its machine's absence, so a route may find the machine gone under it.
  it.live(
    "whose machine goes after it was opened: a route that then reads it says so",
    () =>
      Effect.gen(function* () {
        const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-machine-gone-")))
        const [home, app, sockets, up] = ["home", "app", "sockets", "up"].map((name) => path.join(tmp.path, name))
        const worker = yield* Effect.promise(async () => {
          await fs.mkdir(home!)
          await fs.mkdir(app!)
          await fs.writeFile(path.join(app!, "a.txt"), "a")
          await fs.writeFile(up!, "")
          return TestMachine.workerScript(tmp.path)
        })
        const server = yield* setup(worker)
        // A stand-in on this computer, reached while `up` is there; its link ends when `up` goes.
        const reach = path.join(tmp.path, "reach")
        yield* Effect.promise(() =>
          fs.writeFile(
            reach,
            [
              "#!/bin/sh",
              `[ -e ${up} ] || { echo "ssh: connect to host box port 22: Connection refused" >&2; exit 255; }`,
              `export HOME=${home} OPENFORGE_WORKER_DIR=${sockets}`,
              'exec "$@"',
            ].join("\n"),
            { mode: 0o755 },
          ),
        )
        yield* Effect.addFinalizer(() => TestMachine.stopDaemons(sockets!))
        yield* server.call("POST", "/api/experimental/machine/command", { name: "devbox", command: reach })
        const files = `/api/fs/list?${new URLSearchParams({ "location[directory]": `devbox:${app}` })}`
        const open = yield* server.call("GET", files)
        expect({ status: open.status, data: open.body.data }).toEqual({
          status: 200,
          data: [{ path: "a.txt", type: "file" }],
        })

        yield* Effect.promise(() => fs.rm(up!))
        yield* TestMachine.stopDaemons(sockets!)
        const answers = yield* Effect.forEach(Array.from({ length: 3 }), () => server.call("GET", files))
        expect(answers.at(-1)).toEqual({
          status: 503,
          body: {
            _tag: "LocationUnavailableError",
            location: { directory: `devbox:${app}` },
            message: "devbox can't be reached (ssh: box refused the connection on port 22).",
            reason: "ssh: box refused the connection on port 22",
            machine: "devbox",
          },
        })
        expect(answers.map((answer) => answer.status)).not.toContain(500)
      }),
    60_000,
  )

  // Root reads every folder.
  const live = process.getuid?.() === 0 ? it.live.skip : it.live
  live("on this computer, that openforge may not read: every route says so", () =>
    Effect.gen(function* () {
      const server = yield* setup()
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
