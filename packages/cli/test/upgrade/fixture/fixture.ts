import { NodeServices } from "@effect/platform-node"
import { Service } from "@opencode/client/effect/service"
import { EffectFlock } from "@opencode/util/effect-flock"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Database } from "bun:sqlite"
import { Clock, Duration, Effect, Layer } from "effect"
import { rmSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ReleaseLayout } from "../../../src/upgrade/layout"
import type { Release } from "../../../src/upgrade/release"
import type { ReleaseSwitch } from "../../../src/upgrade/switch"

export type Serve = "ok" | "crash" | "wrong-version" | "unreadable" | "runner-lost" | "held" | "unresumable" | "mute"

const program = path.join(import.meta.dir, "fake-openforge.ts")

/** Writes a small `openforge` that reports `version` and runs a fake service (see fake-openforge.ts). */
export async function fakeBinary(
  file: string,
  version: string,
  options: { serve?: Serve; print?: string; runs?: string } = {},
) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
  await fs.writeFile(
    file,
    [
      "#!/bin/sh",
      // Where it ran from, and with what: `<path> --version`.
      ...(options.runs === undefined ? [] : [`echo "$0 $*" >> ${quote(options.runs)}`]),
      `export FAKE_VERSION=${quote(version)}`,
      `export FAKE_SERVE=${quote(options.serve ?? "ok")}`,
      ...(options.print === undefined ? [] : [`export FAKE_PRINT=${quote(options.print)}`]),
      `exec ${quote(process.execPath)} ${quote(program)} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  )
}

/** A temporary root holding an isolated install: `data`, `state`, `config` and friends. Removed at scope end. */
export const root = Effect.acquireRelease(
  Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "openforge-upgrade-"))),
  (directory) => Effect.promise(() => fs.rm(directory, { recursive: true, force: true })),
)

export function paths(directory: string) {
  return {
    home: directory,
    data: path.join(directory, "data"),
    config: path.join(directory, "config"),
    state: path.join(directory, "state"),
    cache: path.join(directory, "cache"),
    tmp: path.join(directory, "tmp"),
    bin: path.join(directory, "cache", "bin"),
    log: path.join(directory, "data", "log"),
    repos: path.join(directory, "data", "repos"),
  }
}

/** Services the upgrade code needs, with Global pointed at `directory`, and the switch's checks on `checkClock`. */
export function layer(directory: string) {
  return LayerNode.compile(LayerNode.group([Global.node, AppProcess.node, EffectFlock.node]), {
    replacements: [Global.node.replace(Global.layerWith(paths(directory)))],
  }).pipe(Layer.provideMerge(NodeServices.layer), Layer.provideMerge(Layer.succeed(Clock.Clock, checkClock(directory))))
}

/** The switch target for an install under `directory`; its services stop at scope end. */
export const target = Effect.fnUntraced(function* (directory: string) {
  const switching = switchTarget(directory)
  yield* Effect.promise(() => fs.mkdir(paths(directory).state, { recursive: true }))
  yield* Effect.addFinalizer(() => Service.stop({ file: switching.service.file }).pipe(Effect.ignore))
  return switching
})

/** How long the switch's check of a started release waits in these tests (the product's is 10 s). */
export const checkTimeout = Duration.seconds(4)

/** The switch target for an install under `directory`, as `target` makes it, for another process of the same test. */
export function switchTarget(directory: string) {
  const dirs = paths(directory)
  const file = path.join(dirs.state, "service.json")
  const database = path.join(dirs.data, "opencode.db")
  return {
    layout: ReleaseLayout.at(dirs.data),
    database,
    service: {
      file,
      env: { FAKE_REGISTRATION: file, FAKE_DATABASE: database, FAKE_LOG: history(directory) },
      pty: "handoff" as const,
    },
    log: path.join(dirs.log, "upgrade.log"),
    timeout: checkTimeout,
  } satisfies ReleaseSwitch.Target
}

/**
 * The live clock, but for the switch's check of a started release, which waits as long as the target's `timeout`: the
 * check gives up only once the service registered for `directory` runs and answers with another version than the one
 * `current` points at, the one case in which it never passes; otherwise it waits until the release answers or exits,
 * bounded by the test's timeout. On real time each check had 4 s, and on the busy 5090 a release that does start took
 * longer.
 */
function checkClock(directory: string): Clock.Clock {
  const live = Clock.Clock.defaultValue()
  const switching = switchTarget(directory)
  const answersOther = async () => {
    const started = path.basename(await fs.readlink(switching.layout.current).catch(() => ""))
    const registered = await Bun.file(switching.service.file)
      .json()
      .catch(() => undefined)
    if (typeof registered?.pid !== "number" || registered.version === started) return false
    try {
      process.kill(registered.pid, 0)
      return true
    } catch {
      return false
    }
  }
  return {
    currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
    currentTimeMillis: live.currentTimeMillis,
    currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
    currentTimeNanos: live.currentTimeNanos,
    monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: live.monotonicTimeNanos,
    sleep: (duration) => {
      if (Duration.toMillis(duration) !== Duration.toMillis(checkTimeout)) return live.sleep(duration)
      return Effect.promise(async () => {
        while (!(await answersOther())) await Bun.sleep(20)
      })
    },
  }
}

/** `flock` with locks that count as stale after `staleMs` instead of 60 s, for every process of a test alike. */
export function staleAfter(flock: EffectFlock.Interface, staleMs: number): EffectFlock.Interface {
  return {
    ...flock,
    acquire: (key, dir, options) => flock.acquire(key, dir, { ...options, staleMs }),
    held: (key, dir) => flock.held(key, dir, { staleMs }),
  }
}

/**
 * Adds empty tables to `file` until its copy with VACUUM INTO takes at least `copyMs` on this machine: SQLite copies the
 * tables one by one, in a time that grows with the square of their number, so a small file makes a long copy. A fixed
 * 8,000 tables took 1.7 s to make and 1.7 s to copy on a slower machine (20 Dec 2026), and a test using it ran past its
 * 5 s; the count now comes from one measured copy of 2,000.
 */
export function slowToCopy(file: string, copyMs: number) {
  using db = new Database(file)
  const add = (from: number, to: number) =>
    db.transaction(() => {
      for (let index = from; index < to; index++) db.run(`CREATE TABLE filler_${index} (id INTEGER PRIMARY KEY)`)
    })()
  const probe = 2_000
  add(0, probe)
  const copy = `${file}.probe`
  const started = performance.now()
  db.run("VACUUM INTO ?", [copy])
  const took = Math.max(1, performance.now() - started)
  rmSync(copy, { force: true })
  // The copy's time grows with the square of the tables: a tenth more than the count that should take copyMs.
  add(probe, Math.max(probe, Math.ceil(probe * Math.sqrt(copyMs / took) * 1.1)))
}

/** What another process of a test does while the test switches releases (see contender.ts). */
export type Contender = {
  readonly directory: string
  readonly mode: "watch" | "wait" | "switch"
  /** The switch lock counts as stale after this many milliseconds, as in the test's own process. */
  readonly staleMs: number
  readonly from: string
  readonly to: string
  /** Written once it runs. */
  readonly ready: string
}

const contenderProgram = path.join(import.meta.dir, "contender.ts")

/**
 * Starts another process of the test (contender.ts) and returns once it runs. The effect it returns waits for it to
 * end and gives the lines it printed. It is stopped at scope end.
 */
export const contender = Effect.fnUntraced(function* (input: Omit<Contender, "ready">) {
  const ready = path.join(input.directory, `${input.mode}.ready`)
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.spawn([process.execPath, contenderProgram, JSON.stringify({ ...input, ready } satisfies Contender)], {
        stdout: "pipe",
        stderr: "pipe",
      }),
    ),
    (child) => Effect.sync(() => child.kill()),
  )
  // Bounded by the test's timeout; one that fails to start shows why in its output.
  yield* Effect.promise(async () => {
    while (child.exitCode === null && !(await fs.exists(ready))) await Bun.sleep(20)
  })
  return Effect.promise(async () => {
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { lines: stdout.split("\n").filter(Boolean), stderr, code: await child.exited }
  })
})

/** Where the fake services under `directory` write what happened to them (see fake-openforge.ts). */
export function history(directory: string) {
  return path.join(paths(directory).state, "fake.log")
}

/** What happened to the fake services under `directory`, one line each: `0.1.0 started`, `0.1.0 paused`, … */
export async function happened(directory: string) {
  const text = await fs.readFile(history(directory), "utf8").catch(() => "")
  return text.split("\n").filter(Boolean)
}

/** Asks the fake service at `url` something only tests ask: `/fake/work`, `/fake/finish`, `/fake/reads`, … */
export async function fake(url: string, route: string, body?: unknown) {
  const response = await fetch(new URL(route, url), {
    method: "POST",
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return response.text()
}

/** Puts a fake release straight into the layout, as an install would leave it. */
export async function keep(layout: ReleaseLayout.Layout, version: string, options: { serve?: Serve } = {}) {
  await fakeBinary(ReleaseLayout.binary(layout, version), version, options)
}

export function migrations(file: string) {
  using db = new Database(file, { readonly: true })
  return db
    .query<{ id: string }, []>("SELECT id FROM migration ORDER BY id")
    .all()
    .map((row) => row.id)
}

export function writeMigrations(file: string, ids: ReadonlyArray<string>) {
  using db = new Database(file)
  db.run("CREATE TABLE IF NOT EXISTS migration (id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL)")
  ids.forEach((id) => db.run("INSERT OR IGNORE INTO migration (id, time_completed) VALUES (?, ?)", [id, Date.now()]))
}

/** Builds a release's assets the way the release script publishes them. */
export async function publish(
  directory: string,
  version: string,
  options: {
    readonly serve?: Serve
    readonly print?: string
    readonly runs?: string
    readonly extra?: boolean
    readonly sums?: (sha256: string) => string
    readonly manifestSha?: (sha256: string) => string
  } = {},
) {
  const staging = path.join(directory, `stage-${version}`)
  await fakeBinary(path.join(staging, "openforge"), version, options)
  if (options.extra) await fs.writeFile(path.join(staging, "README"), "extra")
  const archive = path.join(directory, `openforge-linux-x64-${version}.tar.gz`)
  const tar = Bun.spawnSync([
    "tar",
    "-czf",
    archive,
    "-C",
    staging,
    ...(options.extra ? ["openforge", "README"] : ["openforge"]),
  ])
  if (tar.exitCode !== 0) throw new Error(tar.stderr.toString())
  const bytes = new Uint8Array(await Bun.file(archive).arrayBuffer())
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  const assets = {
    "linux-x64": { name: "openforge-linux-x64.tar.gz", sha256: options.manifestSha?.(sha256) ?? sha256 },
    "darwin-arm64": { name: "openforge-darwin-arm64.tar.gz", sha256: options.manifestSha?.(sha256) ?? sha256 },
  } satisfies Record<Release.Platform, { name: string; sha256: string }>
  return {
    "release.json": JSON.stringify({ version, assets }),
    "openforge-linux-x64.tar.gz": bytes,
    "openforge-darwin-arm64.tar.gz": bytes,
    SHA256SUMS: [
      `${options.sums?.(sha256) ?? sha256}  openforge-linux-x64.tar.gz`,
      `${options.sums?.(sha256) ?? sha256}  openforge-darwin-arm64.tar.gz`,
      "",
    ].join("\n"),
  } satisfies Record<string, string | Uint8Array>
}

/** A local stand-in for GitHub Releases: `<url>/download/v<version>/<asset>` and `<url>/latest/download/<asset>`. */
export const releaseServer = Effect.fnUntraced(function* (
  releases: Record<string, Record<string, string | Uint8Array>>,
  latest?: string,
) {
  const requests: string[] = []
  const state = { latest }
  const server = yield* Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
          const pathname = new URL(request.url).pathname
          requests.push(pathname)
          const match =
            pathname.match(/^\/releases\/download\/v([^/]+)\/([^/]+)$/) ??
            (state.latest ? pathname.match(/^\/releases\/latest\/download\/([^/]+)$/) : null)
          const version = match?.length === 3 ? match[1] : state.latest
          const name = match?.at(-1)
          const body = version && name ? releases[version]?.[name] : undefined
          if (body === undefined) return new Response("not found", { status: 404 })
          return new Response(typeof body === "string" ? body : new Blob([new Uint8Array(body)]))
        },
      }),
    ),
    (server) => Effect.promise(() => server.stop(true)),
  )
  return {
    url: `http://127.0.0.1:${server.port}/releases`,
    requests,
    /** Marks another release as GitHub's Latest. */
    latest: (version: string) => {
      state.latest = version
    },
  }
})
