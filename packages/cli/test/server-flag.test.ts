import { afterAll, beforeAll, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { GlobalFlag } from "effect/cli"
import { Commands, Server } from "../src/commands/commands"
import type { Spec } from "../src/framework/spec"
import { ServiceConfig } from "../src/services/service-config"
import { OPENCODE_VERSION } from "../src/version"
import { isolatedEnv, stopLeftovers } from "./fixture/environment"

// Every command whose help offers `--server` uses the server it names, or fails: on 17 Dec 2026 `openforge cpp goal add
// … --server <an address nobody answers at>` made its goal on the production board, as `cpp` in a chat's shell never
// looked at the flag. Each runs here with such an address, where a stand-in is both the background service and the
// service of the chat it runs in, and nothing may reach that one. The CLI runs from source in an isolated home.

/** Arguments with which each command that offers `--server` gets as far as asking its server. */
const COMMANDS: Record<string, string[]> = {
  api: ["get", "/api/info"],
  "debug agents": [],
  "debug config": [],
  "debug heap-dump": [],
  "auth list": [],
  "auth login": ["anthropic"],
  "auth logout": ["anthropic", "work"],
  "auth export": [],
  "auth import": ["empty.json"],
  "auth switch": ["anthropic", "work"],
  login: ["anthropic"],
  "mcp list": [],
  "mcp auth": ["docs"],
  "mcp logout": ["docs"],
  "plugin list": [],
  "plugin check": [],
  "plugin update": [],
  models: [],
  stats: [],
  mini: [],
  run: ["hello"],
  "session list": [],
  "session delete": ["ses_flag_test"],
  "session export": ["ses_flag_test"],
  "session move": ["ses_flag_test", "--to", "http://127.0.0.1:1"],
  "session import": ["session.json"],
  "cpp projects": [],
  "cpp tasks": ["theorysnap"],
  "cpp goals": ["theorysnap"],
  "cpp read": ["t1"],
  "cpp review": ["t1"],
  "cpp recall": ["theorysnap", "key"],
  "cpp entries": ["theorysnap"],
  "cpp verdicts": ["theorysnap"],
  "cpp feed": ["theorysnap"],
  "cpp rule list": ["theorysnap"],
  "cpp rule add": ["theorysnap", "A rule", "--title", "Rule", "--for", "every"],
  "cpp rule edit": ["theorysnap", "r1", "A rule"],
  "cpp rule end": ["theorysnap", "r1", "--note", "why"],
  "cpp task add": ["theorysnap", "--title", "Task"],
  "cpp task edit": ["t1", "--title", "Task"],
  "cpp task note": ["t1", "note"],
  "cpp task drop": ["t1", "why"],
  "cpp hand-in": ["t1", "--program", "renders", "--picture", "gone.png"],
  "cpp goal add": ["theorysnap", "--title", "Goal", "--category", "Checks"],
  "cpp goal edit": ["g1", "--title", "Goal"],
  "cpp cloud accounts": [],
  "cpp cloud envs": ["--account", "a1"],
  "cpp cloud list": [],
  "cpp cloud show": ["cse_1"],
  "cpp cloud start": ["Fix it", "--account", "a1", "--repo", "owner/repo"],
  "cpp cloud send": ["cse_1", "more"],
  "cpp cloud transcript": ["cse_1"],
  "cpp cloud follow": ["cse_1"],
  "cpp cloud stop": ["cse_1"],
  "cpp cloud archive": ["cse_1"],
  "cpp cloud unarchive": ["cse_1"],
  "cpp cloud teleport": ["cse_1"],
  "cpp admin show": [],
  "cpp admin set": ["access.example", "true", "--why", "why"],
  "cpp guard ask": ["start-one", "--what", "Start one", "--cost", "$1"],
  "cpp guard set": ["file_store.hold_gb", "540"],
  "cpp guard call": ["one", "GET", "/zones"],
  "cpp guard list": [],
  "cpp dataset list": [],
  "cpp dataset show": ["set"],
  "cpp dataset export": ["set"],
  "cpp dataset add": ["set", "session.json"],
  "cpp dataset import": ["set", "session.json"],
  reload: [],
  "machine add": ["devbox"],
  "machine list": [],
  "machine remove": ["devbox"],
  "machine update": ["devbox"],
}

/** Those that ask for a terminal before they look for their server. */
const IN_TERMINAL = new Set(["mini"])

let root = ""
let nowhere = ""
let service: ReturnType<typeof Bun.serve> | undefined
const seen: string[] = []

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openforge-server-flag-"))
  service = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      seen.push(`${request.method} ${new URL(request.url).pathname}`)
      return Response.json({ version: OPENCODE_VERSION, pid: process.pid, urls: [] })
    },
  })
  const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
  nowhere = `http://127.0.0.1:${closed.port}`
  await closed.stop(true)
  const registration = path.join(root, "state", "openforge", ServiceConfig.filename())
  await fs.mkdir(path.dirname(registration), { recursive: true })
  await fs.writeFile(
    registration,
    JSON.stringify({
      id: "server-flag-test",
      version: OPENCODE_VERSION,
      url: service.url.toString(),
      pid: process.pid,
    }),
  )
  await fs.writeFile(path.join(root, "empty.json"), "[]")
  await fs.writeFile(path.join(root, "session.json"), "{}\n")
})

afterAll(async () => {
  await service?.stop(true)
  const leftovers = stopLeftovers(root)
  await fs.rm(root, { recursive: true, force: true })
  expect(leftovers).toEqual([])
})

/** The commands under `node` that offer `--server`, by their path; a parent's flag is its children's too. */
function offering(node: Spec.Any, at: string[] = [], inherited = false): string[] {
  // Effect keeps a command's global flags on it, but not in its type.
  const own = (node.spec as unknown as { readonly globalFlags: ReadonlyArray<GlobalFlag.GlobalFlag<unknown>> })
    .globalFlags
  const offers = inherited || own.some((flag) => flag === Server)
  const children = Object.values(node.commands)
  if (children.length === 0) return offers ? [at.join(" ")] : []
  return children.flatMap((child) => offering(child, [...at, child.name], offers))
}

/** Runs `openforge <args>` in the shell of a chat of the stand-in service. */
async function openforge(args: string[], terminal = false) {
  const config = `--config=${path.join(import.meta.dir, "../bunfig.toml")}`
  const command = [process.execPath, config, "run", path.join(import.meta.dir, "../src/index.ts"), ...args]
  const env = isolatedEnv(root, {
    OPENCODE_SESSION_ID: "ses_flag_test",
    OPENFORGE_CPP_URL: service!.url.origin,
    OPENFORGE_CPP_TOKEN: "flag-test-token",
    OPENCODE_PASSWORD: undefined,
  })
  // One that goes on with another server may never end.
  const limit = { timeout: 30_000, killSignal: "SIGKILL" } as const
  if (terminal) {
    let output = ""
    const child = Bun.spawn(command, {
      cwd: root,
      env,
      ...limit,
      terminal: { cols: 200, rows: 50, data: (_, data) => void (output += Buffer.from(data).toString()) },
    })
    return { exitCode: await child.exited, output }
  }
  const child = Bun.spawn(command, { cwd: root, env, ...limit, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { exitCode, output: stdout + stderr }
}

test("the list above names every command that offers --server", () => {
  expect(offering(Commands).toSorted()).toEqual(Object.keys(COMMANDS).toSorted())
})

test(
  "each fails at an address nobody answers at, naming it, and nothing reaches the service",
  async () => {
    const waiting = [
      ...Object.entries(COMMANDS)
        .filter(([name]) => process.platform !== "win32" || !IN_TERMINAL.has(name))
        .map(([name, args]) => ({ name, args: [...name.split(" "), ...args, "--server", nowhere] })),
      // The interface itself, and the flag before the command.
      ...(process.platform === "win32" ? [] : [{ name: "openforge", args: ["--server", nowhere] }]),
      {
        name: "--server first",
        args: ["--server", nowhere, "cpp", "goal", "add", "theorysnap", ...COMMANDS["cpp goal add"]!.slice(1)],
      },
    ]
    const wrong: Record<string, unknown> = {}
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        for (let next = waiting.shift(); next; next = waiting.shift()) {
          const ran = await openforge(next.args, next.name === "openforge" || IN_TERMINAL.has(next.name))
          if (ran.exitCode === 0 || !ran.output.includes(nowhere)) wrong[next.name] = ran
        }
      }),
    )
    expect({ wrong, seen }).toEqual({ wrong: {}, seen: [] })
  },
  { timeout: 240_000 },
)
