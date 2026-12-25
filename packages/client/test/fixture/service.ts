import { existsSync, writeFileSync } from "node:fs"
import { appendFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { ServiceProcess } from "../../src/service-process"

const [registration, mode, delay] = process.argv.slice(2)
if (registration === undefined || mode === undefined) throw new Error("Missing service fixture arguments")
// Every fixture service records itself, so its fixture stops it even when the test never learned its pid.
await appendFile(registration + ".pids", process.pid + "\n")
// A test run that was killed never disposes its fixtures: their services end with it.
const runner = Number(
  await Bun.file(join(dirname(registration), "runner"))
    .text()
    .catch(() => ""),
)
const endWithRunner = () => {
  if (runner && !alive(runner)) process.exit(0)
}
setInterval(endWithRunner, 500).unref()
if (mode === "failed") process.exit(1)
if (mode === "stderr-failed") {
  process.stderr.write("x".repeat(16_384) + "\nactionable startup failure\n")
  process.exit(1)
}
if (mode === "record-start") {
  await writeFile(registration + ".started", "")
  process.exit(1)
}
// A contender that ensure starts for a replacement takes the place as openforge's service takes its lock: the first one
// registers and a later one exits cleanly, as one that lost does. Both registering let the later one overwrite the
// registration ensure had already answered with, when a busy machine's slow start had ensure start a second one.
// Both registering at once also crossed over: one published the other's registration, the other then crashed, and
// ensure waited for the first, which nothing named.
if (["compatible", "delayed-compatible", "environment"].includes(mode) && !(await place())) process.exit(0)
if (mode === "environment") {
  await writeFile(registration + ".environment", process.env.OPENCODE_SERVICE_ENV_TEST ?? "")
  await writeFile(registration + ".handoff", process.env.OPENCODE_PTY_HANDOFF ?? "null")
  await writeFile(registration + ".start-reason", process.env.OPENFORGE_SERVICE_START ?? "")
  await writeFile(registration + ".variables", JSON.stringify(process.env))
}
if (mode === "signal") process.kill(process.pid, process.platform === "win32" ? "SIGTERM" : "SIGKILL")

let controlled = ""
if (mode === "controlled") {
  await appendFile(registration + ".starts", process.pid + "\n")
  const release = registration + `.release-${process.pid}`
  while (!(await Bun.file(release).exists())) await Bun.sleep(5)
  controlled = await Bun.file(release).text()
  if (controlled === "fail") {
    process.stderr.write("actionable startup failure: storage initialization denied\n")
    process.exit(23)
  }
}

if (mode === "delayed" || mode === "delayed-failed" || mode === "coordinated" || mode === "coordinated-failed-loser") {
  await appendFile(registration + ".starts", process.pid + "\n")
  const owner = await writeFile(registration + ".owner", String(process.pid), { flag: "wx" })
    .then(() => true)
    .catch(() => false)
  // The loser of "coordinated" stays until the winner has registered: had it gone, a third start would be due in time.
  if (!owner && mode === "coordinated") while (!existsSync(registration)) await Bun.sleep(5)
  if (!owner) process.exit(mode === "coordinated-failed-loser" ? 1 : 0)
  if (mode === "coordinated" || mode === "coordinated-failed-loser") {
    while ((await Bun.file(registration + ".starts").text()).trim().split("\n").length < 2) await Bun.sleep(10)
    await Bun.sleep(Number(delay ?? 0))
  } else await Bun.sleep(Number(delay))
  if (mode === "delayed-failed") process.exit(1)
}

let requests = 0
let version = "test"
if (mode === "old" || mode === "handoff" || mode === "slow-handoff") version = "old"
if (mode === "incompatible") version = "1.9.0"
if (mode === "compatible" || mode === "delayed-compatible") version = "2.1.0-next.1"
const id = crypto.randomUUID()
const handoff = {
  directory: registration + ".daemon",
  instanceID: crypto.randomUUID(),
  ticket: crypto.randomUUID(),
  expiresAt: Date.now() + 30_000,
}
const server = Bun.serve({
  port: 0,
  async fetch(request): Promise<Response> {
    const pathname = new URL(request.url).pathname
    if (mode === "protocol" && pathname === "/api/experimental/persistent-pty/handoff") {
      await writeFile(registration + ".handoff-request", "")
      return Response.json({ handoff: null })
    }
    if (pathname === "/api/experimental/persistent-pty/handoff" && (mode === "handoff" || mode === "slow-handoff")) {
      // As a service's auth: the user openforge, or opencode, which clients before openforge 0.0.4 send.
      const accepted = ["openforge", "opencode"].map((user) => "Basic " + btoa(`${user}:private`))
      if (request.method !== "POST" || !accepted.includes(request.headers.get("authorization") ?? ""))
        return new Response(null, { status: 401 })
      // A handoff suspends running Code Mode scripts before answering, past the old 2-second request timeout.
      if (mode === "slow-handoff") await Bun.sleep(2_200)
      await writeFile(registration + ".prepared", JSON.stringify(handoff))
      return Response.json({ handoff })
    }
    if (pathname === "/api/experimental/service/environment" && mode === "handoff")
      return Response.json({ data: { variables: { ...process.env, SERVICE_KEY: "the service's" } } })
    if (pathname === "/api/experimental/persistent-pty/handoff" && mode === "handoff-broken")
      return new Response(null, { status: 500 })
    if (pathname !== "/api/info") return new Response(null, { status: 404 })
    if (mode === "protocol" && (await Bun.file(registration + ".missing-health").exists()))
      return new Response(null, { status: 404 })
    requests += 1
    if (mode === "starting") await writeFile(registration + ".status-request", "")
    if (mode === "hanging" || controlled === "hang") {
      await appendFile(registration + ".requests", process.pid + "\n")
      return new Promise<Response>(() => {})
    }
    if (mode === "modern" && requests === 1) {
      await writeFile(registration + ".first-request", "")
      while (!(await Bun.file(registration + ".release").exists())) await Bun.sleep(5)
      return new Response(null, { status: 503 })
    }
    if (mode === "starting" && !(await Bun.file(registration + ".release").exists()))
      return Response.json(
        { version, pid: process.pid, urls: [server.url.toString()], paths: { tmp: "/tmp/opencode" } },
        { status: 503 },
      )
    if (mode === "failed-owner")
      return Response.json(
        { version, pid: process.pid, urls: [server.url.toString()], paths: { tmp: "/tmp/opencode" } },
        { status: 500 },
      )
    return Response.json({
      version,
      pid: process.pid,
      urls: [server.url.toString()],
      paths: { tmp: "/tmp/opencode" },
    })
  },
})

// Install handlers before publishing: a test may signal as soon as the registration appears.
if (controlled !== "hang") {
  process.on("SIGTERM", () => void shutdown("SIGTERM"))
  process.on("SIGINT", () => void shutdown("SIGINT"))
}

await writeFile(
  registration + ".tmp",
  JSON.stringify({
    id,
    version,
    url: server.url.toString(),
    pid: process.pid,
    started: await ServiceProcess.self(),
    password: "private",
  }),
  { mode: 0o600 },
)
await rename(registration + ".tmp", registration)

// A service that registered and then stalls, as a fresh one under memory pressure does: its event loop does not run,
// so it accepts no connection, until a test writes `.resume`.
if (mode === "stalled") {
  while (!existsSync(registration + ".resume")) {
    endWithRunner()
    Bun.sleepSync(10)
  }
  // Written before the event loop runs again: written asynchronously, a check could be answered first, and on a busy
  // machine the client went on before the file was there.
  writeFileSync(registration + ".resumed", "")
}
// A running service that answers until a test writes `.freeze`, then stalls until it is killed or its test run is gone.
if (mode === "freezes") {
  const freeze = setInterval(() => {
    if (!existsSync(registration + ".freeze")) return
    writeFileSync(registration + ".frozen", "")
    while (true) {
      endWithRunner()
      Bun.sleepSync(100)
    }
  }, 10)
}

async function shutdown(signal?: NodeJS.Signals) {
  if (signal !== undefined) await writeFile(registration + ".signal", signal)
  // A lingering server unregisters on SIGTERM but keeps running, and holds its port, until killed.
  if (mode === "lingering") {
    await rm(registration, { force: true })
    await writeFile(registration + ".unregistered", "")
    await Bun.sleep(Number(delay))
  }
  server.stop(true)
  process.exit()
}

// The place is held while its holder lives, as a lock is.
async function place() {
  const file = registration + ".owner"
  const take = () =>
    writeFile(file, String(process.pid), { flag: "wx" })
      .then(() => true)
      .catch(() => false)
  if (await take()) return true
  if (alive(Number(await Bun.file(file).text()))) return false
  await rm(file, { force: true })
  return take()
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
