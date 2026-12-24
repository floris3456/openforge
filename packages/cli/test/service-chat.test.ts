import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { ServiceConfig } from "../src/services/service-config"
import { isolatedEnv, stopLeftovers } from "./fixture/environment"
import { tmpdir } from "./fixture/tmpdir"

// A chat's command may neither read nor change what signs in to the service its chat runs on (workspace task
// ng896b95d19j): on 23 Dec 2026 a worker's command read the password without needing it. The service is a stand-in, a
// process of its own, as `service set` stops the one registered. The CLI runs from source in an isolated home.

const PASSWORD = "stand-in-password"
const ROUTE = "0123456789abcdef"
const CODE = "PAIRCODE7"

/** The CLI from source, in any folder: the preload is `bunfig.toml`'s, which Bun reads only in this package's. */
const CLI = [
  process.execPath,
  "--preload",
  Bun.resolveSync("@opentui/solid/preload", import.meta.dir),
  path.join(import.meta.dir, "../src/index.ts"),
]

const STAND_IN = `
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname === "/api/info")
      return Response.json({ version: "stand-in", pid: process.pid, urls: [server.url.origin], paths: { tmp: "/tmp" } })
    if (pathname === "/api/pair") return Response.json({ code: "${CODE}", expires_in: 300 })
    return new Response(null, { status: 404 })
  },
})
console.log(server.port)
`

const ending: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const end of ending.splice(0).reverse()) await end()
})

/** A home whose settings hold a password and a remote address, and its service, registered at `host`. */
async function home(options: { readonly service?: boolean; readonly host?: string } = {}) {
  const root = await tmpdir()
  ending.push(async () => {
    const left = stopLeftovers(root.path)
    await root[Symbol.asyncDispose]()
    expect(left).toEqual([])
  })
  const settings = path.join(root.path, "config", ServiceConfig.filename())
  const registration = path.join(root.path, "state", "openforge", ServiceConfig.filename())
  await fs.mkdir(path.dirname(settings), { recursive: true })
  await fs.mkdir(path.dirname(registration), { recursive: true })
  await fs.writeFile(settings, JSON.stringify({ password: PASSWORD, remote: { route: ROUTE } }))
  const service =
    options.service === false ? undefined : Bun.spawn([process.execPath, "-e", STAND_IN], { stdout: "pipe" })
  let port = 0
  if (service) {
    ending.push(async () => {
      service.kill()
      await service.exited
    })
    const { value } = await service.stdout.getReader().read()
    port = Number(new TextDecoder().decode(value))
    await fs.writeFile(
      registration,
      JSON.stringify({
        id: "stand-in",
        version: "stand-in",
        url: `http://${options.host ?? "127.0.0.1"}:${port}`,
        pid: service.pid,
        password: PASSWORD,
      }),
    )
  }
  const files = () =>
    Promise.all([settings, registration].map((file) => fs.readFile(file, "utf8").catch(() => undefined)))
  const run = async (args: string[], env: Record<string, string | undefined>) => {
    const child = Bun.spawn([...CLI, ...args], {
      cwd: root.path,
      env: isolatedEnv(root.path, {
        OPENCODE_SESSION_ID: undefined,
        OPENFORGE_CPP_URL: undefined,
        OPENFORGE_CPP_TOKEN: undefined,
        OPENFORGE_MACHINE: undefined,
        OPENCODE_PASSWORD: undefined,
        ...env,
      }),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      killSignal: "SIGKILL",
    })
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { stdout, stderr, exitCode }
  }
  return { port, service, files, run }
}

/** What the shell tool gives the commands of a chat on the service at `port`. */
const chat = (port: number) => ({
  OPENCODE_SESSION_ID: "ses_service_test",
  OPENFORGE_CPP_URL: `http://127.0.0.1:${port}`,
  OPENFORGE_CPP_TOKEN: "ofcpp_ses_service_test_1_x",
})

describe("a chat's command, on the service its chat runs on", () => {
  for (const [args, says] of [
    [["service", "get", "password"], "may not read the password of the service it runs on"],
    [["service", "set", "password", "of-the-chat"], "may not change the password of the service it runs on"],
    [["service", "unset", "password"], "may not change the password of the service it runs on"],
    [["service", "set", "remote", "false"], "may not change the remote access of the service it runs on"],
    [["service", "unset", "remote"], "may not change the remote access of the service it runs on"],
    [["pair"], "may not pair a device with the service it runs on"],
  ] as const)
    test(`${args.slice(0, 3).join(" ")} is refused in one line, and nothing changes`, async () => {
      const own = await home()
      const before = await own.files()
      const ran = await own.run([...args], chat(own.port))
      expect(ran).toEqual({ stdout: "", stderr: expect.stringContaining(says), exitCode: 1 })
      expect(ran.stderr.trimEnd().split("\n")).toHaveLength(1)
      for (const secret of [PASSWORD, ROUTE, CODE, "of-the-chat"]) expect(ran.stderr).not.toContain(secret)
      expect(await own.files()).toEqual(before)
      expect(own.service?.exitCode).toBeNull()
    }, 60_000)

  test("it is known by a service that listens everywhere too, and without an address by its chat alone", async () => {
    const own = await home({ host: "0.0.0.0" })
    for (const env of [chat(own.port), { OPENCODE_SESSION_ID: "ses_service_test" }]) {
      const ran = await own.run(["service", "get", "password"], env)
      expect(ran).toEqual({ stdout: "", stderr: expect.stringContaining("may not read the password"), exitCode: 1 })
    }
  }, 60_000)

  test("the other settings still answer, without the password and the remote address", async () => {
    const own = await home()
    const all = await own.run(["service", "get"], chat(own.port))
    expect(all).toMatchObject({ exitCode: 0, stderr: "" })
    expect(JSON.parse(all.stdout)).toEqual({ remote: {} })
    expect(await own.run(["service", "get", "remote"], chat(own.port))).toMatchObject({ exitCode: 0, stdout: "true\n" })
  }, 60_000)
})

describe("the password is read as ever", () => {
  const read = { stdout: `${PASSWORD}\n`, stderr: "", exitCode: 0 }

  test("in a person's own terminal", async () => {
    expect(await (await home()).run(["service", "get", "password"], {})).toEqual(read)
  }, 60_000)

  test("by a chat's command from a service of its own, in a home of its own", async () => {
    const [own, other] = [await home(), await home()]
    expect(await other.run(["service", "get", "password"], chat(own.port))).toEqual(read)
  }, 60_000)

  test("by a chat's command on another machine, whose service is not the chat's", async () => {
    const env = { OPENCODE_SESSION_ID: "ses_service_test", OPENFORGE_MACHINE: "devbox" }
    expect(await (await home()).run(["service", "get", "password"], env)).toEqual(read)
  }, 60_000)

  test("and set by a chat's command where no service runs yet", async () => {
    const own = await home({ service: false })
    expect(await own.run(["service", "set", "password", "made-here"], chat(1))).toMatchObject({ exitCode: 0 })
    expect(await own.run(["service", "get", "password"], chat(1))).toEqual({ ...read, stdout: "made-here\n" })
  }, 60_000)
})
