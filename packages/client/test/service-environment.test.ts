import { NodeFileSystem } from "@effect/platform-node"
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { Effect } from "effect"
import { rm } from "node:fs/promises"
import { Service as EffectService } from "../src/effect/service"
import { Service as PromiseService } from "../src/promise/service"
import { serviceFixture } from "./fixture/service-fixture"
import { accelerate, serviceTestLimit } from "./fixture/service-timing"

setDefaultTimeout(serviceTestLimit)

// The environment a client starts the background service with: the user's, without what belongs to that one client,
// and the running service's own when the client replaces it.

const own = {
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  OPENCODE_CLIENT: "acp",
  OPENCODE_SESSION_ID: "ses_client",
  OPENFORGE_CPP_TOKEN: "token",
  AGENT: "1",
  OPENCODE: "1",
  AI_AGENT: "opencode",
  TMUX: "/tmp/tmux-1/default,1,0",
  TMUX_PANE: "%7",
  TERM_PROGRAM: "tmux",
}
const users = {
  SERVICE_TEST_API_KEY: "key",
  HTTPS_PROXY: "http://proxy.test:3128",
  NODE_EXTRA_CA_CERTS: "/etc/ssl/company.pem",
  SSH_AUTH_SOCK: "/run/user/1000/agent",
  XDG_RUNTIME_DIR: "/run/user/1000",
  OPENCODE_DISABLE_MODELS_FETCH: "1",
  OPENCODE_DB: "/data/opencode.db",
}

const before = { ...process.env }
afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name]
  Object.assign(process.env, before)
})

const run = <A>(effect: Effect.Effect<A, unknown, never>) => Effect.runPromise(effect)
const clients = [
  {
    name: "effect",
    ensure: (options: Parameters<typeof PromiseService.ensure>[0]) =>
      run(accelerate(EffectService.ensure)(options).pipe(Effect.provide(NodeFileSystem.layer))),
  },
  { name: "promise", ensure: accelerate(PromiseService.ensure) },
]

for (const client of clients)
  describe(`the ${client.name} client`, () => {
    test("starts a service with the user's environment, and keeps what belongs to itself", async () => {
      await using fixture = await serviceFixture()
      Object.assign(process.env, own, users)
      await client.ensure({ file: fixture.registration, version: "test", command: fixture.command("environment") })
      const started = await Bun.file(fixture.registration + ".variables").json()
      // Only the variables given here: a failure prints what it compares, and an environment holds real keys.
      expect(Object.fromEntries(Object.keys(users).map((name) => [name, started[name]]))).toEqual(users)
      expect(Object.keys(own).filter((name) => name in started)).toEqual([])
    })

    test("gives a service what its configuration sets, also a setting that is otherwise a client's", async () => {
      await using fixture = await serviceFixture()
      process.env.OPENCODE_DISABLE_AUTOUPDATE = "0"
      await client.ensure({
        file: fixture.registration,
        version: "test",
        command: fixture.command("environment"),
        env: { OPENCODE_DISABLE_AUTOUPDATE: "1" },
      })
      const started = await Bun.file(fixture.registration + ".variables").json()
      expect(started.OPENCODE_DISABLE_AUTOUPDATE).toBe("1")
    })

    test("replaces a running service with that service's environment, not its own", async () => {
      await using fixture = await serviceFixture()
      fixture.spawn("handoff")
      await fixture.waitForFile()
      Object.assign(process.env, own, { SERVICE_KEY: "the client's", CLIENT_ONLY: "1" })
      await client.ensure({ file: fixture.registration, version: "test", command: fixture.command("environment") })
      const started = await Bun.file(fixture.registration + ".variables").json()
      expect(started.SERVICE_KEY).toBe("the service's")
      expect(["CLIENT_ONLY", ...Object.keys(own)].filter((name) => name in started)).toEqual([])
    })

    test("uses a replaced service's environment for the next service only", async () => {
      await using fixture = await serviceFixture()
      fixture.spawn("handoff")
      await fixture.waitForFile()
      process.env.SERVICE_KEY = "the client's"
      const options = { file: fixture.registration, version: "test", command: fixture.command("environment") }
      await client.ensure(options)
      // That one dies much later, when what it was started with may be long out of date.
      const { pid } = await Bun.file(fixture.registration).json()
      process.kill(pid, "SIGKILL")
      await rm(fixture.registration)
      await client.ensure(options)
      const started = await Bun.file(fixture.registration + ".variables").json()
      expect(started.SERVICE_KEY).toBe("the client's")
    })
  })
