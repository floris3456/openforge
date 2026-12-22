import { NodeServices } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { OpenCode } from "@opencode/client/promise"
import { ServiceEnvironment } from "@opencode/client/service-environment"
import { EffectFlock } from "@opencode/util/effect-flock"
import { Global } from "@opencode/util/global"
import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { ServerConnection } from "../src/services/server-connection"
import { ServiceConfig } from "../src/services/service-config"
import { ReleaseLayout } from "../src/upgrade/layout"
import { ReleaseSwitch } from "../src/upgrade/switch"
import { SwitchLock } from "../src/upgrade/switch-lock"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { isolatedEnv, stopLeftovers } from "./fixture/environment"
import { keep, layer, root, target } from "./upgrade/fixture/fixture"

// What the background service is started with, by each kind of client: never what belongs to that client alone.

const own = {
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_CLIENT: "acp",
  TMUX: "/tmp/tmux",
  OPENCODE_SESSION_ID: "ses_x",
}
const users = { SERVICE_TEST_API_KEY: "key", SSH_AUTH_SOCK: "/run/agent", HTTPS_PROXY: "http://proxy.test:1" }
const entry = path.join(import.meta.dir, "../src/index.ts")
const posix = process.platform === "win32" ? test.skip : test

const before = { ...process.env }
afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name]
  Object.assign(process.env, before)
})

async function home() {
  const directory = await tmpdir()
  const reserved = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = reserved.port
  await reserved.stop(true)
  const config = path.join(directory.path, "config")
  const registration = path.join(directory.path, "state", "openforge", ServiceConfig.filename())
  await fs.mkdir(config, { recursive: true })
  const configure = (env?: Record<string, string>) =>
    fs.writeFile(path.join(config, ServiceConfig.filename()), JSON.stringify({ port, password: "pw", env }))
  await configure()
  await fs.writeFile(path.join(config, "opencode.json"), '{ "update": "auto" }')
  const run = async (args: string[], env: Record<string, string> = {}) => {
    const child = Bun.spawn([process.execPath, entry, ...args], {
      env: isolatedEnv(directory.path, env),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { stdout: stdout.trim(), stderr: stderr.trim(), code }
  }
  const api = async () => {
    const info = await Bun.file(registration).json()
    return OpenCode.make({
      baseUrl: info.url,
      headers: Service.headers({ url: info.url, auth: { type: "basic", username: "openforge", password: "pw" } }),
    })
  }
  return {
    path: directory.path,
    configure,
    run,
    updates: async () => (await api()).experimental.update.get(),
    variables: async () => (await (await api()).experimental.service.environment()).variables,
    log: () => fs.readFile(path.join(directory.path, "data", "openforge", "log", "upgrade.log"), "utf8"),
    async [Symbol.asyncDispose]() {
      await run(["service", "stop"])
      stopLeftovers(directory.path)
      await directory[Symbol.asyncDispose]()
    },
  }
}

// Only the variables a test gave: a failure prints what it compares, and an environment holds real keys.
const given = (variables: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(variables).filter(([name]) => name in users))
const kept = (variables: Readonly<Record<string, string>>) => Object.keys(own).filter((name) => name in variables)

for (const command of ["start", "restart"])
  posix(
    `openforge service ${command} from a client that turned its own update check off starts a service that updates`,
    async () => {
      await using test = await home()
      if (command === "restart") await test.run(["service", "start"])
      expect(await test.run(["service", command], { ...own, ...users })).toMatchObject({ code: 0 })
      // From source nothing can update; the client's setting must not be the reason.
      const status = await test.updates()
      expect(status.enabled).toBe(true)
      expect(status.unavailable).toContain("source checkout")
      const variables = await test.variables()
      expect(given(variables)).toEqual(users)
      expect(kept(variables)).toEqual([])
    },
    120_000,
  )

posix(
  "a service turned off by its own setting says so in service status and the upgrade log",
  async () => {
    await using test = await home()
    await test.configure({ OPENCODE_DISABLE_AUTOUPDATE: "1" })
    await test.run(["service", "start"])
    expect((await test.updates()).unavailable).toContain("OPENCODE_DISABLE_AUTOUPDATE")
    const status = await test.run(["service", "status"])
    // Scripts read the address from stdout.
    expect(status.stdout).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(status.stderr).toContain("Automatic updates are off")
    expect(status.stderr).toContain("openforge service unset env OPENCODE_DISABLE_AUTOUPDATE")
    expect(await test.log()).toContain("automatic updates are off: OPENCODE_DISABLE_AUTOUPDATE")
    // What its configuration sets is not part of what the next service inherits.
    expect(kept(await test.variables())).toEqual([])
  },
  120_000,
)

posix(
  "a service started by an older release's switch, which passes on everything, leaves out what is that client's",
  async () => {
    await using test = await home()
    // The switch holds this lock while it starts the service, and says so; waiting for it would fail the upgrade.
    const locks = path.join(test.path, "data", "openforge", "locks")
    const held = Promise.withResolvers<void>()
    const taken = Promise.withResolvers<void>()
    const holder = Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const flock = yield* EffectFlock.Service
          yield* flock.acquire(SwitchLock.key, locks, { timeoutMs: 10_000 })
          taken.resolve()
          yield* Effect.promise(() => held.promise)
        }),
      ).pipe(Effect.provide(layer(test.path))),
    )
    await Promise.race([taken.promise, holder])
    const child = Bun.spawn([process.execPath, entry, "serve", "--service"], {
      env: isolatedEnv(test.path, {
        ...own,
        ...users,
        OPENFORGE_SERVICE_START: "release switch; started by pid 1",
        OPENFORGE_UPGRADE_SWITCH: "1",
      }),
      stdout: "ignore",
      stderr: "ignore",
    })
    try {
      await until(() => test.updates())
      expect((await test.updates()).unavailable).toContain("source checkout")
      expect(kept(await test.variables())).toEqual([])
    } finally {
      held.resolve()
      await holder
      child.kill()
      await child.exited
    }
  },
  120_000,
)

posix("a release switch starts the next service with the running one's environment", () =>
  Effect.gen(function* () {
    const directory = yield* root
    const base = yield* target(directory)
    yield* Effect.promise(() => keep(base.layout, "0.1.0"))
    yield* Effect.promise(() => keep(base.layout, "0.2.0"))
    yield* ReleaseLayout.point(base.layout, "0.1.0").pipe(Effect.provide(layer(directory)))
    const variables = () => Effect.promise(() => Bun.file(base.service.file + ".variables").json())
    Object.assign(process.env, users, own)
    const started = yield* ReleaseSwitch.start(base, "0.1.0").pipe(Effect.provide(layer(directory)))
    expect(given(yield* variables())).toEqual(users)
    expect(kept(yield* variables())).toEqual([])
    yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/service/resume", started.endpoint.url), { method: "POST" }),
    )
    // The process that upgrades has another environment: a bare `docker exec`, a cron job.
    for (const name of Object.keys(users)) delete process.env[name]
    process.env.UPGRADER_ONLY = "1"
    const result = yield* ReleaseSwitch.run(base, { from: "0.1.0", to: "0.2.0" }).pipe(Effect.provide(layer(directory)))
    expect(result.type).toBe("switched")
    const next = yield* variables()
    expect(given(next)).toEqual(users)
    expect(["UPGRADER_ONLY", ...kept(next)].filter((name) => name in next)).toEqual([])
    // A TUI that switched may start another service days later: not with what this one was started with.
    expect("SERVICE_TEST_API_KEY" in ServiceEnvironment.variables(base.service.file, {})).toBe(false)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise),
)

posix("a rollback starts the old release with the environment its service had", () =>
  Effect.gen(function* () {
    const directory = yield* root
    const base = yield* target(directory)
    yield* Effect.promise(() => keep(base.layout, "0.1.0"))
    // It registers and never answers, so it can't say what it was started with either.
    yield* Effect.promise(() => keep(base.layout, "0.2.0", { serve: "mute" }))
    yield* ReleaseLayout.point(base.layout, "0.1.0").pipe(Effect.provide(layer(directory)))
    const variables = () => Effect.promise(() => Bun.file(base.service.file + ".variables").json())
    Object.assign(process.env, users)
    const started = yield* ReleaseSwitch.start(base, "0.1.0").pipe(Effect.provide(layer(directory)))
    yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/service/resume", started.endpoint.url), { method: "POST" }),
    )
    for (const name of Object.keys(users)) delete process.env[name]
    Object.assign(process.env, own, { UPGRADER_ONLY: "1" })
    const result = yield* ReleaseSwitch.run(base, { from: "0.1.0", to: "0.2.0" }).pipe(Effect.provide(layer(directory)))
    expect(result).toMatchObject({ type: "rolled-back", restored: true })
    const restored = yield* variables()
    expect(restored.FAKE_VERSION).toBe("0.1.0")
    expect(given(restored)).toEqual(users)
    expect(["UPGRADER_ONLY", ...kept(restored)].filter((name) => name in restored)).toEqual([])
    expect("SERVICE_TEST_API_KEY" in ServiceEnvironment.variables(base.service.file, {})).toBe(false)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.runPromise),
)

posix(
  "an open client starts the service again with the settings of now, not those of its own start",
  async () => {
    await using test = await home()
    await test.configure({ OPENCODE_DISABLE_AUTOUPDATE: "1", SERVICE_TEST_SETTING: "old" })
    const env = isolatedEnv(test.path)
    for (const [name, value] of Object.entries(env)) if (value !== undefined) process.env[name] = value
    const global = Global.make({
      config: path.join(test.path, "config"),
      state: path.join(test.path, "state", "openforge"),
      data: path.join(test.path, "data", "openforge"),
    })
    const provide = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect)
    // From a test `selfCommand` names the test file, so the service it finds is started by the CLI.
    await test.run(["service", "start"])
    const options = await provide(
      ServerConnection.resolve().pipe(
        Effect.map((resolved) => resolved.service!.options),
        Effect.provideService(Global.Service, global),
        Effect.provide(NodeServices.layer),
        Effect.scoped,
      ) as never,
    )
    await test.configure({ SERVICE_TEST_SETTING: "new" })
    expect(((await provide(options as never)) as { env: unknown }).env).toEqual({ SERVICE_TEST_SETTING: "new" })
  },
  120_000,
)

async function until<A>(read: () => Promise<A>) {
  const deadline = Date.now() + 60_000
  while (true) {
    const value = await read().catch(() => undefined)
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error("Timed out waiting for the service")
    await Bun.sleep(50)
  }
}
