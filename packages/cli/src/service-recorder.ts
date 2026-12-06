export * as ServiceRecorder from "./service-recorder"

// The background service's side of the service record (packages/client/src/service-record.ts holds the clients'
// side and the format). Once registered, the service writes how the service before it ended when that one left no
// exit line, its own start with the reason its starter passed, each SIGTERM or SIGINT it gets, its exit, and each
// stall of its event loop, seen from a worker thread with what the main thread was doing.

import { ServiceRecord } from "@opencode/client/service-record"
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { Worker } from "node:worker_threads"

/** Bounded, as every log: past `limit` bytes at a start, only the last `kept` stay. */
const limit = 1024 * 1024
const kept = 256 * 1024
/** How long the event loop may not run before a stall is recorded, unless OPENFORGE_STALL_MS says otherwise. */
const stallMs = 5_000
/** Stalls one service records at most, to keep the record bounded while it runs; its next start trims it. */
const stallLimit = 500

/** Takes the reason a starter passed out of the environment, so the service's own children don't inherit it. */
export function takeReason() {
  const reason = process.env[ServiceRecord.reason]
  delete process.env[ServiceRecord.reason]
  return reason
}

/** Starts the record of a service that has just registered at `registration`. */
export function begin(registration: string, version: string, reason: string | undefined) {
  const file = ServiceRecord.file(registration)
  trim(file)
  const previous = ended(readText(file), process.pid)
  if (previous) ServiceRecord.write(registration, previous.pid, "ended", previous.text)
  ServiceRecord.write(
    registration,
    process.pid,
    "start",
    `${version}: ${reason ?? "no reason given, started directly"}`,
  )
  // The shutdown itself is ShutdownDeadline's; these only note the signal, at once, before a teardown that may hang.
  for (const name of ["SIGTERM", "SIGINT"] as const)
    process.on(name, () => ServiceRecord.write(registration, process.pid, "signal", `${name} after ${up()} up`))
  process.once("exit", (code) =>
    ServiceRecord.write(registration, process.pid, "exit", `code ${code} after ${up()} up`),
  )
  return watch(file, Number(process.env.OPENFORGE_STALL_MS) || stallMs)
}

/**
 * Records each time the event loop does not run for `threshold` ms: a worker thread, which runs on while the main
 * thread is stuck, writes a `stall` line then, with the main thread's state from /proc on Linux, and a `resumed` line
 * once the loop runs again. A service killed in its stall leaves the first. Returns a stop function.
 */
export function watch(file: string, threshold: number) {
  const beats = new Int32Array(new SharedArrayBuffer(4))
  // The loop beats well within the threshold, so a gap between two beats is never a stall.
  const timer = setInterval(() => Atomics.add(beats, 0, 1), Math.min(250, threshold / 4))
  timer.unref()
  const worker = new Worker(watcher, {
    eval: true,
    workerData: {
      file,
      pid: process.pid,
      threshold,
      limit: stallLimit,
      linux: process.platform === "linux",
      beats: beats.buffer,
    },
  })
  worker.unref()
  worker.on("error", () => {})
  return () => {
    clearInterval(timer)
    return worker.terminate()
  }
}

/** How the last service before `self` ended, when it left no exit line and no longer runs. */
export function ended(text: string, self: number) {
  const lines = text.split("\n").flatMap((line) => {
    const match = /^(\S+) (\d+) (\S+): (.*)$/.exec(line)
    return match ? [{ pid: Number(match[2]), event: match[3]!, text: match[4]! }] : []
  })
  const start = lines.findLastIndex((line) => line.event === "start" && line.pid !== self)
  if (start === -1) return undefined
  const pid = lines[start]!.pid
  const after = lines.slice(start + 1).filter((line) => line.pid === pid)
  if (after.some((line) => line.event === "exit" || line.event === "ended") || running(pid)) return undefined
  const last = after.at(-1)
  return {
    pid,
    text: last
      ? `without an exit line; its last line: ${last.event}: ${last.text}`
      : "without an exit line or any after its start: a crash, an out-of-memory kill or a SIGKILL from outside (see the kernel's log)",
  }
}

function running(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function readText(file: string) {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return ""
  }
}

function trim(file: string) {
  try {
    if (statSync(file).size <= limit) return
    const text = readFileSync(file, "utf8")
    const tail = text.slice(text.indexOf("\n", text.length - kept) + 1)
    writeFileSync(file + ".tmp", tail)
    renameSync(file + ".tmp", file)
  } catch {}
}

function up() {
  const seconds = Math.round(process.uptime())
  const parts = [Math.floor(seconds / 3600) + "h", Math.floor((seconds % 3600) / 60) + "m", (seconds % 60) + "s"]
  return parts.filter((part, index) => index === 2 || !part.startsWith("0")).join(" ")
}

// The worker's source, run with `eval`: a compiled release has no file for it. Plain JavaScript, Node APIs only.
// It polls every 100 ms, or a quarter of the threshold if that is shorter. On Linux it reads the main thread's /proc stat on each beat, so a stall's CPU time and
// major page faults count from its start. CLK_TCK is 100 on Linux.
const watcher = `
const { workerData } = require("node:worker_threads")
const { appendFileSync, readFileSync } = require("node:fs")
const { file, pid, threshold, limit, linux } = workerData
const beats = new Int32Array(workerData.beats)
const task = "/proc/" + pid + "/task/" + pid + "/"
const write = (event, text) => {
  try { appendFileSync(file, new Date().toISOString() + " " + pid + " " + event + ": " + text + "\\n") } catch {}
}
const read = (path) => {
  try { return readFileSync(path, "utf8") } catch { return "" }
}
const stat = () => {
  if (!linux) return undefined
  const text = read(task + "stat")
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
  return { state: fields[0], faults: Number(fields[9]), cpu: (Number(fields[11]) + Number(fields[12])) / 100 }
}
const states = { R: "computing", S: "asleep", D: "in an uninterruptible wait: disk or swap", T: "stopped" }
const kb = (status, key) => Math.round(Number((new RegExp("^" + key + ":\\\\s+(\\\\d+)", "m").exec(status) || [0, 0])[1]) / 1024) + " MB"
const describe = (now) => {
  if (!now) return "no /proc to read on " + process.platform
  const status = read("/proc/" + pid + "/status")
  const pressure = read("/proc/pressure/memory").trim().split("\\n").map((line) => line.split(" ").slice(0, 2).join(" "))
  return "main thread " + now.state + " (" + (states[now.state] || "?") + ", in " + (read(task + "wchan").trim() || "-") +
    "); RSS " + kb(status, "VmRSS") + ", swap " + kb(status, "VmSwap") + "; memory pressure " + (pressure.join(", ") || "-")
}
const seconds = (ms) => (ms / 1000).toFixed(1) + " s"
let seen = Atomics.load(beats, 0)
let since = Date.now()
let polled = since
let base = stat()
let stalled = false
let stalls = 0
setInterval(() => {
  const now = Date.now()
  const late = now - polled
  polled = now
  const value = Atomics.load(beats, 0)
  if (value !== seen) {
    const sample = stat()
    if (stalled && stalls <= limit) write("resumed", "the event loop ran again after " + seconds(now - since) + (sample && base
      ? "; meanwhile the main thread used " + (sample.cpu - base.cpu).toFixed(1) + " s CPU and had " + (sample.faults - base.faults) + " major page faults"
      : ""))
    seen = value
    since = now
    base = sample
    stalled = false
    return
  }
  if (stalled || now - since < threshold) return
  stalled = true
  stalls++
  if (stalls === limit + 1) write("stall", "more than " + limit + " stalls since this service started; no more are recorded")
  if (stalls > limit) return
  write("stall", "the event loop has not run for " + seconds(now - since) +
    (late >= threshold ? " (nor this watcher for " + seconds(late) + ": the whole process was stopped or starved)" : "") +
    "; " + describe(stat()))
}, Math.min(100, threshold / 4))
`
