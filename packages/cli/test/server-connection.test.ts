import { NodeFileSystem, NodeServices } from "@effect/platform-node"
import { Global } from "@opencode/util/global"
import { OPENCODE_VERSION } from "../src/version"
import { expect, test } from "bun:test"
import { Console, Deferred, Effect, FileSystem, Option, Scope } from "effect"
import { Command } from "effect/cli"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Product } from "@opencode/schema/product"
import { databasePath } from "../src/database-path"
import { Commands, PrintLogs, Server, Standalone } from "../src/commands/commands"
import { Spec } from "../src/framework/spec"
import { ServerConnection } from "../src/services/server-connection"
import { ServiceConfig } from "../src/services/service-config"
import { Updater } from "../src/upgrade/updater"
import { isolatedEnv } from "./fixture/environment"

test("resolution groups Effect-native lifecycle operations only for the managed service", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-server-resolution-"))
  const id = "server-resolution-test"
  const server = Bun.serve({
    port: 0,
    fetch() {
      return Response.json({
        version: OPENCODE_VERSION,
        pid: process.pid,
        urls: [],
      })
    },
  })
  const registration = path.join(root, "state", ServiceConfig.filename())
  const layer = Global.layerWith({ config: path.join(root, "config"), state: path.join(root, "state") })
  const runPromise = <A, E>(effect: Effect.Effect<A, E, Global.Service | FileSystem.FileSystem | Scope.Scope>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(NodeFileSystem.layer), Effect.scoped))

  try {
    await fs.mkdir(path.dirname(registration), { recursive: true })
    await fs.writeFile(
      registration,
      JSON.stringify({
        id,
        version: OPENCODE_VERSION,
        url: server.url.toString(),
        pid: process.pid,
      }),
    )
    const resolved = await runPromise(ServerConnection.resolve())

    expect(resolved.endpoint.url).toBe(server.url.toString())
    expect(resolved.service).toBeDefined()
    if (!resolved.service) throw new Error("Expected managed service capabilities")
    expect(Effect.isEffect(resolved.service.reconnect())).toBe(true)
    expect(Effect.isEffect(resolved.service.restart())).toBe(true)
    expect(await runPromise(resolved.service.reconnect())).toEqual(resolved.endpoint)

    const existing = await runPromise(ServerConnection.resolve({ autostart: false }))
    expect(existing.endpoint.url).toBe(server.url.toString())
    expect(existing.service).toBeDefined()

    const explicit = await runPromise(ServerConnection.resolve({ server: server.url.toString() }))
    expect(explicit.endpoint.url).toBe(server.url.toString())
    expect(explicit.service).toBeUndefined()
  } finally {
    await server.stop(true)
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("a reconnect while a release switch runs takes the service the switch starts once it is registered", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-server-switch-"))
  const info = () => Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [] })
  // The service before the switch, and the one the switch starts.
  const before = Bun.serve({ port: 0, fetch: info })
  const after = Bun.serve({ port: 0, fetch: info })
  const registration = path.join(root, "state", ServiceConfig.filename())
  const register = (server: typeof before) =>
    fs.writeFile(
      registration,
      JSON.stringify({
        id: "server-switch-test",
        version: OPENCODE_VERSION,
        url: server.url.toString(),
        pid: process.pid,
      }),
    )
  const layer = Global.layerWith({ config: path.join(root, "config"), state: path.join(root, "state") })
  // A switch another process runs: it is under way until `done`; `asked` once a reconnect waits for it.
  const done = Effect.runSync(Deferred.make<void>())
  const asked = Promise.withResolvers<"asked">()
  const updater = {
    current: () => Effect.succeed(undefined),
    startup: () => Effect.void,
    policy: () => Effect.succeed("notify" as const),
    unavailable: () => Effect.succeed(undefined),
    newer: () => Effect.succeed(undefined),
    turn: () => Effect.succeed(false),
    upgrade: () => Effect.die(new Error("no upgrade in this test")),
    switched: () => Effect.sync(() => asked.resolve("asked")).pipe(Effect.andThen(Deferred.await(done))),
    // The switch starts after this client connected.
    switching: () => Effect.succeed(false),
    switchedTo: () => Effect.succeed(undefined),
  } satisfies Updater.Interface
  const runPromise = <A, E>(
    effect: Effect.Effect<A, E, Global.Service | FileSystem.FileSystem | Scope.Scope | Updater.Service>,
  ) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provideService(Updater.Service, updater),
        Effect.provide(layer),
        Effect.provide(NodeFileSystem.layer),
        Effect.scoped,
      ),
    )
  try {
    await fs.mkdir(path.dirname(registration), { recursive: true })
    await register(before)
    const resolved = await runPromise(ServerConnection.resolve())
    if (!resolved.service) throw new Error("Expected managed service capabilities")
    // The switch stopped the service before it; the reconnect asks for the switch, then the new service registers.
    await fs.rm(registration)
    const reconnecting = runPromise(resolved.service.reconnect())
    expect(await Promise.race([asked.promise, reconnecting.then(() => "reconnected")])).toBe("asked")
    await register(after)
    expect((await reconnecting).url).toBe(after.url.toString())
  } finally {
    Effect.runSync(Deferred.succeed(done, undefined))
    await before.stop(true)
    await after.stop(true)
    await fs.rm(root, { recursive: true, force: true })
  }
}, 10_000)

test("a client of a release that was left starts no service, and says how to go on", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-server-left-"))
  const server = Bun.serve({
    port: 0,
    fetch: () => Response.json({ version: "99.0.0", pid: process.pid, urls: [] }),
  })
  const directories = {
    data: path.join(root, "data"),
    config: path.join(root, "config"),
    state: path.join(root, "state"),
  }
  const registration = path.join(directories.state, ServiceConfig.filename())
  const register = () =>
    fs.writeFile(
      registration,
      JSON.stringify({ id: "server-left-test", version: "99.0.0", url: server.url.toString(), pid: process.pid }),
    )
  const runPromise = <A, E>(effect: Effect.Effect<A, E, Global.Service | FileSystem.FileSystem | Scope.Scope>) =>
    Effect.runPromise(
      effect.pipe(Effect.provide(Global.layerWith(directories)), Effect.provide(NodeFileSystem.layer), Effect.scoped),
    )
  try {
    await fs.mkdir(directories.state, { recursive: true })
    await register()
    const resolved = await runPromise(ServerConnection.resolve())
    if (!resolved.service) throw new Error("Expected managed service capabilities")

    // A switch to 99.0.0 that could not put the database back: no service runs.
    await fs.rm(registration)
    const folder = path.join(directories.data, "releases", OPENCODE_VERSION)
    const copy = path.join(folder, path.basename(databasePath(directories.data)))
    await fs.mkdir(folder, { recursive: true })
    await fs.symlink("releases/99.0.0", path.join(directories.data, "current"))
    await fs.writeFile(`${copy}.partial`, "")
    const steps = `${path.join(folder, Product.binary)} upgrade ${OPENCODE_VERSION} --restore-database`
    const starts: string[] = []
    const failure = (effect: Effect.Effect<unknown, Error, Global.Service | FileSystem.FileSystem | Scope.Scope>) =>
      runPromise(Effect.flip(effect)).then((error) => error.message)
    for (const effect of [
      resolved.service.reconnect(),
      resolved.service.restart(),
      ServerConnection.resolve({ onStart: (reason) => starts.push(reason) }),
      ServerConnection.resolve({ mismatch: "replace", onStart: (reason) => starts.push(reason) }),
    ])
      expect((await failure(effect)).split("\n")).toContain(steps)
    expect(starts).toEqual([])
    // A refused start leaves the service's log, where every process that was started writes.
    expect(await fs.readdir(directories.state)).toEqual([])

    // The same with the copy whole and in its place, which the new release's bad mark tells from a switch that went well.
    await fs.rename(`${copy}.partial`, copy)
    await fs.writeFile(
      path.join(directories.data, "upgrade.json"),
      JSON.stringify({ bad: { "99.0.0": { reason: "the disk is full", log: "", at: "2026-01-01T00:00:00Z" } } }),
    )
    expect(await failure(resolved.service.reconnect())).toContain("the disk is full")

    // Once a service runs, whichever its release, the client takes it.
    await register()
    expect((await runPromise(resolved.service.reconnect())).url).toBe(server.url.toString())
  } finally {
    await server.stop(true)
    await fs.rm(root, { recursive: true, force: true })
  }
}, 30_000)

test("service options only require a matching version when requested", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-service-options-"))
  const layer = Global.layerWith({ config: path.join(root, "config"), state: path.join(root, "state") })
  const runPromise = <A, E>(effect: Effect.Effect<A, E, Global.Service | FileSystem.FileSystem | Scope.Scope>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer), Effect.provide(NodeFileSystem.layer), Effect.scoped))

  try {
    expect((await runPromise(ServiceConfig.options())).version).toBeUndefined()
    expect((await runPromise(ServiceConfig.options({ checkVersion: true }))).version).toBe(OPENCODE_VERSION)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test("global --server and --standalone flags parse in any position for server-connecting commands and reject on local-only commands", async () => {
  const captured: Array<{
    readonly path: string
    readonly server: string | undefined
    readonly standalone: boolean
  }> = []

  function bindTree(
    node: Spec.Any,
    prefix: ReadonlyArray<string> = [],
  ): Command.Command<string, unknown, unknown, unknown, never> {
    const currentPath = [...prefix, node.name].join(" ")
    const withHandler = node.spec.pipe(
      Command.withHandler((input: Record<string, unknown>) =>
        Effect.gen(function* () {
          const serverFlag = yield* Effect.serviceOption(Server).pipe(Effect.map(Option.flatten))
          const standaloneFlag = yield* Effect.serviceOption(Standalone)
          const inputServer = Option.isOption(input.server)
            ? Option.getOrUndefined(input.server as Option.Option<string>)
            : undefined
          const inputStandalone = typeof input.standalone === "boolean" ? input.standalone : undefined
          captured.push({
            path: currentPath,
            server: inputServer ?? Option.getOrUndefined(serverFlag),
            standalone: inputStandalone ?? Option.getOrElse(standaloneFlag, () => false),
          })
        }),
      ),
    ) as Command.Command<string, unknown, unknown, unknown, never>
    const children = Object.values(node.commands)
    if (children.length === 0) return withHandler
    return withHandler.pipe(
      Command.withSubcommands(children.map((child) => bindTree(child, [...prefix, node.name]))),
    ) as Command.Command<string, unknown, unknown, unknown, never>
  }

  const silentConsole: Console.Console = Object.assign(Object.create(console), {
    log: () => {},
    error: () => {},
  })

  const runArgs = (args: ReadonlyArray<string>) =>
    Effect.runPromise(
      Command.runWith(bindTree(Commands).pipe(Command.withGlobalFlags([PrintLogs])), {
        version: OPENCODE_VERSION,
        renderErrors: false,
      })(args).pipe(Effect.provideService(Console.Console, silentConsole), Effect.provide(NodeServices.layer)),
    )

  const url = "http://127.0.0.1:43210"
  const serverCases: ReadonlyArray<readonly [ReadonlyArray<string>, string]> = [
    [["--server", url, "session", "list"], "openforge session list"],
    [["session", "--server", url, "list"], "openforge session list"],
    [["session", "list", "--server", url], "openforge session list"],
    [["session", "--server", url, "delete", "ses_123"], "openforge session delete"],
    [["--server", url, "plugin", "list"], "openforge plugin list"],
    [["plugin", "--server", url, "list"], "openforge plugin list"],
    [["plugin", "list", "--server", url], "openforge plugin list"],
    [["plugin", "--server", url, "check"], "openforge plugin check"],
    [["plugin", "--server", url, "update"], "openforge plugin update"],
    [["--server", url, "mcp", "list"], "openforge mcp list"],
    [["mcp", "--server", url, "list"], "openforge mcp list"],
    [["mcp", "list", "--server", url], "openforge mcp list"],
    [["mcp", "--server", url, "auth", "linear"], "openforge mcp auth"],
    [["mcp", "--server", url, "logout", "linear"], "openforge mcp logout"],
    [["auth", "--server", url, "list"], "openforge auth list"],
    [["debug", "--server", url, "config"], "openforge debug config"],
    [["debug", "--server", url, "agents"], "openforge debug agents"],
    [["debug", "--server", url, "heap-dump"], "openforge debug heap-dump"],
    [["--server", url, "models"], "openforge models"],
    [["models", "--server", url], "openforge models"],
    [["--server", url, "run", "hello"], "openforge run"],
    [["run", "hello", "--server", url], "openforge run"],
  ]

  for (const [args, expectedPath] of serverCases) {
    captured.length = 0
    await runArgs(args)
    expect(captured).toEqual([{ path: expectedPath, server: url, standalone: false }])
  }

  captured.length = 0
  await runArgs(["session", "--standalone", "list"])
  expect(captured).toEqual([{ path: "openforge session list", server: undefined, standalone: true }])

  const inferred = [
    ["example.com", "https://example.com"],
    ["example.com:8443/base", "https://example.com:8443/base"],
    ["localhost:4096", "http://localhost:4096"],
    ["127.0.0.1:4096", "http://127.0.0.1:4096"],
    ["[::1]:4096", "http://[::1]:4096"],
    ["http://example.com", "http://example.com"],
  ]
  for (const [server, expected] of inferred) {
    captured.length = 0
    await runArgs(["--server", server, "session", "list"])
    expect(captured).toEqual([{ path: "openforge session list", server: expected, standalone: false }])
  }

  for (const server of ["ftp://example.com", "exa mple.com"]) {
    captured.length = 0
    await expect(runArgs(["--server", server, "session", "list"])).rejects.toMatchObject({
      errors: [
        {
          message: `Invalid value for flag --server: "${server}". Expected an http(s) server URL or a host such as example.com`,
        },
      ],
    })
    expect(captured).toEqual([])
  }

  await expect(runArgs(["plugin", "add", "some-plugin", "--server", url])).rejects.toThrow()
  await expect(runArgs(["plugin", "remove", "some-plugin", "--server", url])).rejects.toThrow()
  await expect(runArgs(["mcp", "add", "my-mcp", "--url", "https://example.com/mcp", "--server", url])).rejects.toThrow()
  await expect(runArgs(["serve", "--server", url])).rejects.toThrow()
  await expect(runArgs(["--server", url, "serve"])).rejects.toThrow()
  await expect(runArgs(["service", "status", "--server", url])).rejects.toThrow()
  await expect(runArgs(["service", "--server", url, "start"])).rejects.toThrow()
})

test("local config commands do not start or require a server", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "opencode-local-config-cmd-"))
  try {
    const env = isolatedEnv(root)
    const child = Bun.spawn(
      [
        process.execPath,
        "run",
        path.join(import.meta.dir, "../src/index.ts"),
        "mcp",
        "add",
        "demo",
        "--global",
        "--url",
        "https://example.com/mcp",
      ],
      {
        cwd: path.join(import.meta.dir, ".."),
        env,
        stdout: "pipe",
        stderr: "pipe",
      },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" })
    expect(stdout).toContain('MCP server "demo" added')
    const config = await Bun.file(path.join(root, "config", "opencode.json")).json()
    expect(config).toMatchObject({
      mcp: {
        servers: {
          demo: { type: "remote", url: "https://example.com/mcp" },
        },
      },
    })
    expect(await Bun.file(path.join(root, "state", "openforge", ServiceConfig.filename())).exists()).toBe(false)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
