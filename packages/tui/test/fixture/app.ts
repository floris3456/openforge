import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import path from "node:path"
import { Global } from "@opencode/util/global"
// Loaded with the test file: the whole app takes 20 s on a busy machine, which the file's first test paid of its 30.
import { run, type TuiInput } from "../../src/app"
import type { Config } from "../../src/config"
// The app itself loads its built-in plugins once it runs: up to 16 s of a first test there.
import "../../src/plugin/builtins"
import { tmpdir } from "./fixture"
import { createEventStream, createFetch, type FetchHandler } from "./tui-client"

export async function createAppFixture(
  input: {
    width?: number
    height?: number
    targetFps?: number
    maxFps?: number
    reconnectDelay?: number
    state?: string
    config?: Config.Info
    args?: TuiInput["args"]
    fetch?: FetchHandler
    updater?: TuiInput["updater"]
    resendLimit?: TuiInput["resendLimit"]
    closeLimit?: TuiInput["closeLimit"]
    log?: TuiInput["log"]
    // A renderer whose owner already set up its terminal, such as the simulation renderer.
    setup?: TestRendererSetup
    /** Custom themes in the global themes folder, by name, there before the app reads it. */
    themes?: Record<string, unknown>
    /** Runs on the global config folder before the app starts. */
    prepare?: (configDirectory: string) => Promise<void>
    clipboard?: TuiInput["clipboard"]
    /** What the server answers a WebSocket upgrade with, such as a docked terminal's connection. */
    websocket?: Bun.WebSocketHandler<undefined>
    /** The background service's lifecycle, given the fixture's endpoint: the app then manages its service. */
    service?: (endpoint: TuiInput["server"]["endpoint"]) => TuiInput["server"]["service"]
  } = {},
) {
  const root = await tmpdir()
  for (const [name, theme] of Object.entries(input.themes ?? {}))
    await Bun.write(path.join(root.path, "config", "themes", `${name}.json`), JSON.stringify(theme))
  await input.prepare?.(path.join(root.path, "config"))
  const setup =
    input.setup ??
    (await createTestRenderer({
      width: input.width ?? 100,
      height: input.height ?? 30,
      kittyKeyboard: true,
      targetFps: input.targetFps ?? 60,
      ...(input.maxFps === undefined ? {} : { maxFps: input.maxFps }),
    }))
  if (!input.setup) await setup.renderer.setupTerminal()
  setup.renderer.start()
  const ready = Promise.withResolvers<void>()
  const events = createEventStream()
  const calls = createFetch(input.fetch, events)
  // Updates apply to a copy, as a config file would, so preference writes persist for the rest of the test.
  // Notifications and sounds are on by default; a test that is not about them makes none. Tests were written for the
  // previous designs and theme, so they keep new designs off and use opencode-classic unless they choose otherwise.
  const base = input.config ?? { animations: false }
  let config: Config.Info = structuredClone({
    attention: { notifications: false, sound: false },
    ...base,
    experimental: { "new-designs": false, ...base.experimental },
    theme: { name: "opencode-classic", ...base.theme },
  })
  const websocket = input.websocket
  // Without `idleTimeout: 0` Bun drops a request a test holds longer than 10 s.
  const server = websocket
    ? Bun.serve({
        port: 0,
        idleTimeout: 0,
        fetch: (request, server) => (server.upgrade(request) ? undefined : calls.fetch(request)),
        websocket,
      })
    : Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => calls.fetch(request) })
  const endpoint = { url: server.url.toString() }
  const signal = new AbortController()
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint, service: input.service?.(endpoint) },
      config: {
        get: async () => config,
        update: async (mutate) => {
          const next = structuredClone(config)
          mutate(next)
          config = next
          return next
        },
      },
      packages: { prepare: async () => ({ directory: "" }) },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
      args: input.args ?? {},
      reconnectDelay: input.reconnectDelay,
      updater: input.updater,
      resendLimit: input.resendLimit,
      closeLimit: input.closeLimit,
      clipboard: input.clipboard,
      log: input.log ?? (() => {}),
    }).pipe(
      Effect.provide(
        Global.layerWith({
          home: path.join(root.path, "home"),
          data: path.join(root.path, "data"),
          cache: path.join(root.path, "cache"),
          config: path.join(root.path, "config"),
          state: input.state ?? path.join(root.path, "state"),
          bin: path.join(root.path, "cache", "bin"),
          log: path.join(root.path, "data", "log"),
          repos: path.join(root.path, "data", "repos"),
          tmp: path.join(root.path, "tmp"),
        }),
      ),
      Effect.provide(FileSystem.layerNoop({})),
    ),
    { signal: signal.signal },
  )
  const dispose = async () => {
    try {
      if (!setup.renderer.isDestroyed) setup.renderer.destroy()
      await task
    } finally {
      await server.stop()
      await root[Symbol.asyncDispose]()
    }
  }
  // Frame waits count passes, and the renderer already ticks. Before the app's first frame, run() is still fetching the
  // location and scanning plugins, which can outlast a whole wait on a loaded runner.
  await Promise.race([ready.promise, task]).catch(async (error) => {
    await dispose().catch(() => {})
    throw error
  })
  return {
    ...setup,
    events,
    config: () => config,
    /** The global config folder the app was given, which holds the themes folder. */
    configDirectory: path.join(root.path, "config"),
    ready: ready.promise,
    /** Ends the app and settles once its run is over: as the person's own exit does, or as a signal to the process does. */
    async close(by: "person" | "signal") {
      if (by === "person") {
        setup.renderer.destroy()
        await task
        return
      }
      signal.abort()
      await task.catch(() => undefined)
    },
    async [Symbol.asyncDispose]() {
      try {
        if (!setup.renderer.isDestroyed) setup.renderer.destroy()
        await (signal.signal.aborted ? task.catch(() => undefined) : task)
      } finally {
        // With its connections: a request a test still holds would keep it open.
        await server.stop(true)
        await root[Symbol.asyncDispose]()
      }
    },
  }
}
