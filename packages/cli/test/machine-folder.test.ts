import { afterAll, beforeAll, expect, test } from "bun:test"
import { WorkerRecord } from "@opencode/server/worker-record"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { pidIn } from "../../core/test/fixture/pid-file"
import { OPENCODE_VERSION } from "../src/version"
import { isolatedEnv, stopLeftovers } from "./fixture/environment"

// A CLI on one of a service's machines names its folder there (`box:/x`), whichever shell runs it (workspace issue
// gbhk3d0jjd8x: in a container terminal every command sent its bare folder, which the service looked for on its own
// disk and answered 500). Most cases run the CLI from source against a stand-in service that records what it is sent; the
// last runs a real service and a real worker on a stand-in machine, `env HOME=… sh` on this computer.

const PASSWORD = "machine-folder-test"
/** The CLI from source, in any folder: the preload is `bunfig.toml`'s, which Bun reads only in this package's. */
const source = [
  process.execPath,
  "--preload",
  Bun.resolveSync("@opentui/solid/preload", import.meta.dir),
  path.join(import.meta.dir, "../src/index.ts"),
]
const machineTest = process.platform === "win32" ? test.skip : test
const FOREIGN = "aaaaaaaaaaaa"
const OWN = "bbbbbbbbbbbb"
/** The folder a service answers with when none is named: where its chats have their place. */
const HOME = "/service/home"

let root = ""
let folder = ""
const servers: Array<ReturnType<typeof Bun.serve>> = []

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "opencode-machine-folder-")))
  folder = path.join(root, "project")
  await fs.mkdir(folder)
  await Bun.write(path.join(root, "session.json"), "{}")
})

afterAll(async () => {
  await Promise.all(servers.map((server) => server.stop(true)))
  const leftovers = stopLeftovers(root)
  await fs.rm(root, { recursive: true, force: true })
  expect(leftovers).toEqual([])
})

/** Leaves on the stand-in computer `home` what a worker started there leaves. */
const left = (home: string, info: Partial<WorkerRecord.Info> & Pick<WorkerRecord.Info, "service" | "machine">) =>
  Bun.write(
    path.join(home, ".local", "share", "openforge-worker", "machines", `${info.service}-${info.machine}.json`),
    JSON.stringify({ instance: `${info.service}-${info.machine}`, host: os.hostname(), pid: 1, ...info }),
  )

/**
 * A stand-in service that calls its machines `machines` (name to the daemon that serves it) and can't open a folder
 * without a machine's name, as one on another computer; `released` before the route that names a machine's worker.
 */
function service(options: {
  readonly key?: string
  readonly machines?: Record<string, string | { readonly down: string }>
  readonly host?: string
  readonly released?: boolean
  readonly opens?: boolean
}) {
  const folders: string[] = []
  const entered: string[] = []
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const at = new URL(request.url)
      if (at.pathname === "/api/info")
        return Response.json({
          version: OPENCODE_VERSION,
          pid: 1,
          hostname: options.host ?? "elsewhere",
          urls: [],
          paths: { tmp: "/tmp" },
        })
      const worker = /^\/api\/experimental\/machine\/([^/]+)\/worker$/.exec(at.pathname)
      if (worker) {
        if (options.released) return new Response(null, { status: 404 })
        const found =
          at.searchParams.get("service") === (options.key ?? OWN) ? options.machines?.[worker[1]!] : undefined
        if (found === undefined)
          return Response.json(
            { _tag: "MachineNotFoundError", machine: worker[1], message: "No such machine" },
            { status: 404 },
          )
        if (typeof found === "string") return Response.json({ data: { instance: found } })
        return Response.json({ _tag: "ServiceUnavailableError", message: found.down }, { status: 503 })
      }
      const body = request.method === "POST" ? await request.json().catch(() => undefined) : undefined
      const sent =
        at.searchParams.get("location[directory]") ??
        at.searchParams.get("directory") ??
        body?.location?.directory ??
        body?.directory
      if (body?.folder) entered.push(body.folder)
      if (typeof sent === "string" && sent !== HOME) folders.push(sent)
      if (typeof sent === "string" && sent.startsWith("/") && sent !== HOME && !options.opens)
        return new Response("EACCES", { status: 500 })
      if (at.pathname === "/api/location")
        return Response.json({
          directory: sent ?? HOME,
          project: { id: "project", directory: sent ?? HOME, canonical: sent ?? HOME },
        })
      if (at.pathname.startsWith("/api/experimental/pacer/inspect/")) return new Response("answer\n")
      if (at.pathname === "/api/session") return Response.json({ data: [], cursor: {} })
      return Response.json({ data: [{ id: "one", name: "one", source: { type: "builtin" } }], cursor: {} })
    },
  })
  servers.push(server)
  return { url: `http://127.0.0.1:${server.port}`, folders, entered }
}

async function home(name: string) {
  const directory = path.join(root, name)
  await fs.mkdir(directory, { recursive: true })
  return directory
}

/** Runs the CLI in `cwd` as a shell on the computer `home` does; `named` as one a worker started. */
async function cli(
  args: string[],
  input: { readonly home: string; readonly named?: string; readonly command?: string[]; readonly cwd?: string },
) {
  const child = Bun.spawn([...(input.command ?? source), ...args], {
    cwd: input.cwd ?? folder,
    env: isolatedEnv(input.home, {
      OPENCODE_TEST_HOME: root,
      OPENCODE_PASSWORD: PASSWORD,
      OPENCODE_SESSION_ID: undefined,
      OPENFORGE_CPP_URL: undefined,
      OPENFORGE_CPP_TOKEN: undefined,
      OPENFORGE_MACHINE: input.named,
    }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout, stderr, exitCode }
}

machineTest(
  "every command that sends its folder names it on the machine, from a shell the worker didn't start",
  async () => {
    const box = await home("every")
    await left(box, { service: OWN, machine: "box" })
    const commands = [
      ["debug", "agents"],
      ["debug", "config"],
      ["models"],
      ["mcp", "list"],
      ["mcp", "logout", "one"],
      ["mcp", "auth", "one"],
      ["plugin", "list"],
      ["plugin", "check"],
      ["auth", "list"],
      ["auth", "export", "one"],
      ["auth", "login", "one"],
      ["auth", "logout", "one", "one"],
      ["auth", "switch", "one", "one"],
      ["session", "list"],
      ["session", "import", path.join(root, "session.json")],
      ["stats", "--project", "."],
      ["run", "--agent", "one", "hello"],
      ["cpp", "read", "t-1"],
      ["cpp", "task", "note", "t-1", "text"],
    ]
    const sent = await Promise.all(
      commands.map(async (command) => {
        const own = service({ machines: { box: `${OWN}-box` } })
        const result = await cli([...command, "--server", own.url], { home: box })
        return {
          command: command.join(" "),
          folders: [...new Set(own.folders)],
          entered: own.entered,
          stderr: result.stderr,
        }
      }),
    )
    for (const one of sent) expect(one).toMatchObject({ command: one.command, folders: [`box:${folder}`] })
    // A chat's place is the service's home, from which it enters the folder.
    expect(sent.find((one) => one.command.startsWith("run"))?.entered).toEqual([`box:${folder}`])
  },
  120_000,
)

machineTest(
  "names the machine as the service it talks to does, and never by another service's name",
  async () => {
    const box = await home("two")
    await Promise.all([left(box, { service: OWN, machine: "box" }), left(box, { service: FOREIGN, machine: "gpu" })])
    const first = service({ machines: { box: `${OWN}-box` } })
    // It has a `box` of its own too, another computer.
    const second = service({ key: FOREIGN, machines: { gpu: `${FOREIGN}-gpu`, box: "another" } })
    // One neither worker was started for, on this very computer, that also calls some other computer `box`.
    const own = service({ key: "cccccccccccc", machines: { box: "another" }, host: os.hostname(), opens: true })
    await Promise.all([
      cli(["session", "list", "--server", first.url], { home: box }),
      cli(["session", "list", "--server", second.url], { home: box, named: "box" }),
      cli(["session", "list", "--server", own.url], { home: box, named: "box" }),
    ])
    expect(first.folders[0]).toBe(`box:${folder}`)
    expect(second.folders[0]).toBe(`gpu:${folder}`)
    expect(own.folders[0]).toBe(folder)
  },
  60_000,
)

machineTest(
  "says in one line that it can't tell which machine this is, instead of the service's 500",
  async () => {
    const [none, moved, shared, gone] = await Promise.all(["none", "moved", "shared", "gone"].map(home))
    await Promise.all([
      left(moved!, { service: OWN, machine: "box" }),
      left(shared!, { service: OWN, machine: "box", host: "another-computer" }),
      left(gone!, { service: OWN, machine: "box" }),
    ])
    const cases = [
      { home: none!, server: service({ machines: { box: `${OWN}-box` } }) },
      // The name now reaches another computer, whose worker is another.
      { home: moved!, server: service({ machines: { box: "another" } }) },
      // A home folder shared with the computer that is the machine.
      { home: shared!, server: service({ machines: { box: `${OWN}-box` } }) },
      // Removed from the service since.
      { home: gone!, server: service({}) },
    ]
    for (const command of [
      ["debug", "agents"],
      ["session", "list"],
      ["run", "--agent", "one", "hello"],
    ])
      await Promise.all(
        cases.map(async (one) => {
          const result = await cli([...command, "--server", one.server.url], { home: one.home })
          expect(result.exitCode).toBe(1)
          expect(result.stderr.trim().split("\n")).toHaveLength(1)
          expect(result.stderr).toContain(
            `The server at ${one.server.url} runs on elsewhere and can't open ${folder} there, and nothing here says which of its machines this computer is`,
          )
        }),
      )
  },
  120_000,
)

machineTest(
  "says that the machine is down, and that a folder of the same name is the service's",
  async () => {
    const [down, same] = await Promise.all(["down", "same"].map(home))
    await left(down!, { service: OWN, machine: "box" })
    const reason = "box can't be reached since 17:40 CET (ssh: no route to host)."
    const [unreachable, open] = [service({ machines: { box: { down: reason } } }), service({ opens: true })]
    const [first, second] = await Promise.all([
      cli(["session", "list", "--server", unreachable.url], { home: down! }),
      cli(["session", "list", "--server", open.url], { home: same! }),
    ])
    expect(first).toMatchObject({
      exitCode: 1,
      stderr: `The server at ${unreachable.url} runs on elsewhere and can't open folders here: ${reason}\n`,
    })
    expect(unreachable.folders).toEqual([])
    expect(second.exitCode).toBe(0)
    expect(second.stderr).toBe(
      `Note: The server at ${open.url} runs on elsewhere; ${folder} is the folder there, not the one here.\n`,
    )
  },
  60_000,
)

machineTest(
  "takes the name its shell was given with a service of an earlier release",
  async () => {
    const [bare, recorded] = await Promise.all(["earlier-bare", "earlier-recorded"].map(home))
    await left(recorded!, { service: OWN, machine: "box" })
    const [first, second] = [service({ released: true }), service({ released: true })]
    await Promise.all([
      cli(["session", "list", "--server", first.url], { home: bare!, named: "box" }),
      cli(["session", "list", "--server", second.url], { home: recorded!, named: "box" }),
    ])
    expect(first.folders[0]).toBe(`box:${folder}`)
    expect(second.folders[0]).toBe(`box:${folder}`)
  },
  60_000,
)

machineTest(
  "a real worker's machine: from any shell, through a wrapper, for two services, and after its worker ended",
  async () => {
    const box = await home("machine")
    // Straight under /tmp: a socket's path may hold about 100 characters, and a temp folder's own is often long.
    const sockets = await fs.mkdtemp("/tmp/openforge-sockets-")
    const release = path.join(box, ".local", "share", "openforge-worker", "local", "openforge")
    const run = `exec ${source.map((word) => JSON.stringify(word)).join(" ")}`
    await Bun.write(release, `#!/bin/sh\n${run} "$@"\n`)
    await fs.chmod(release, 0o755)
    // Ended last, once no service is left to start another.
    await using _ = {
      async [Symbol.asyncDispose]() {
        await endWorkers(sockets)
        await fs.rm(sockets, { recursive: true, force: true })
      },
    }
    await using first = await serve("service-1")
    await using second = await serve("service-2")
    // Each service has its own name for this machine, and works there once, which brings its worker.
    const command = `env HOME=${box} OPENFORGE_WORKER_DIR=${sockets} PATH=${process.env.PATH}`
    for (const [service, name] of [
      [first, "box"],
      [second, "gpu"],
    ] as const) {
      await service.request("/api/experimental/machine/command", { name, command })
      await service.request(`/api/location?location[directory]=${encodeURIComponent(`${name}:${folder}`)}`)
    }
    // As a wrapper on the machine does: the service's address, and every argument passed on.
    const wrapper = path.join(root, "openforge-wrapper")
    await Bun.write(wrapper, `#!/bin/sh\n${run} --server ${first.url} "$@"\n`)
    await fs.chmod(wrapper, 0o755)
    const agents = async (service: typeof first, options: { named?: string; command?: string[] } = {}) => {
      service.folders.length = 0
      const args = ["debug", "agents", ...(options.command ? [] : ["--server", service.url])]
      const result = await cli(args, { home: box, ...options })
      expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" })
      expect(JSON.parse(result.stdout).length).toBeGreaterThan(0)
      return [...new Set(service.folders)]
    }
    expect(await agents(first)).toEqual([`box:${folder}`])
    expect(await agents(second, { named: "box" })).toEqual([`gpu:${folder}`])
    expect(await agents(first, { command: [wrapper] })).toEqual([`box:${folder}`])
    expect(await endWorkers(sockets)).toBe(2)
    expect(await agents(first)).toEqual([`box:${folder}`])
  },
  180_000,
)

/** Ends every worker of the stand-in machine and waits until they are gone: how many there were. */
async function endWorkers(sockets: string) {
  const names = (await fs.readdir(sockets).catch(() => [])).filter((name) => name.endsWith(".pid"))
  const pids = await Promise.all(names.map((name) => pidIn(path.join(sockets, name))))
  for (const pid of pids) process.kill(pid, "SIGTERM")
  const deadline = Date.now() + 20_000
  while (pids.some(running)) {
    if (Date.now() > deadline) throw new Error("a worker did not end within 20 s")
    await Bun.sleep(20)
  }
  return pids.length
}

function running(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** A real service in a home of its own, reached through a relay that records the folders it is sent. */
async function serve(name: string) {
  const child = Bun.spawn([...source, "serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: folder,
    env: isolatedEnv(await home(name), {
      OPENCODE_TEST_HOME: root,
      OPENCODE_PASSWORD: PASSWORD,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ experimental: { machines: true } }),
      OPENFORGE_MACHINE: undefined,
    }),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  })
  let said = ""
  let url: string | undefined
  for await (const chunk of child.stdout) {
    said += new TextDecoder().decode(chunk)
    url = /server listening on (\S+)/.exec(said)?.[1]
    if (url) break
  }
  if (!url) throw new Error(`the service did not start: ${said}`)
  const target = url
  const folders: string[] = []
  const relay = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch(request) {
      const at = new URL(request.url)
      const directory = at.searchParams.get("location[directory]")
      if (directory) folders.push(directory)
      const headers = new Headers(request.headers)
      headers.set("accept-encoding", "identity")
      return fetch(new URL(at.pathname + at.search, target), {
        method: request.method,
        headers,
        body: request.body,
      })
    },
  })
  return {
    url: `http://127.0.0.1:${relay.port}`,
    folders,
    async request(route: string, body?: unknown) {
      const response = await fetch(new URL(route, target), {
        method: body ? "POST" : "GET",
        headers: { authorization: `Basic ${btoa(`opencode:${PASSWORD}`)}`, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      if (!response.ok) throw new Error(`${route}: HTTP ${response.status} ${await response.text()}`)
    },
    async [Symbol.asyncDispose]() {
      await relay.stop(true)
      child.kill()
      await child.exited
    },
  }
}
