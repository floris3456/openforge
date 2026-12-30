export * as ServiceRecorder from "./service-recorder"

// The background service's side of the service record (packages/client/src/service-record.ts holds the clients'
// side and the format). Once registered, the service writes how the service before it ended when that one left no
// exit line, its own start with the reason its starter passed, each SIGTERM or SIGINT it gets, its exit, and each
// stall of its event loop, seen from a worker thread with what the main thread was doing; and how long each message a
// person sent waited, from Enter (`fromEnter`). A chat's step or a folder's loading can wait while the event loop runs
// on, whoever asked for it: each such wait of a second or more has its line too, with what it waited for (`stepWaited`,
// `folderWaited`), and so has each time Bun's threads for file calls were all taken (`fileCalls`).

import { ServiceRecord } from "@opencode/client/service-record"
import { FolderTimes, PromptTimes } from "@opencode/server/prompt-times"
import { takeSlowStatements, type SlowStatements } from "@opencode/server/slow-statements"
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { stat } from "node:fs/promises"
import { Worker } from "node:worker_threads"
import { profile, samplingProfilerStackTraces, startSamplingProfiler, type SamplingProfileStackTraces } from "bun:jsc"

// Bun's runtime has these, its types (1.4.4) not yet: JavaScriptCore's sampling profiler, left running, and the samples
// it took since the last call.
declare module "bun:jsc" {
  function startSamplingProfiler(directory?: string): void
  function samplingProfilerStackTraces(): SamplingProfileStackTraces
}

/** Bounded, as every log: past `limit` bytes, at a start and looked at each minute, it goes back to `kept` (`trimmed`). */
const limit = 2 * 1024 * 1024
const kept = 1024 * 1024
/** How long the event loop may not run before a stall is recorded, unless OPENFORGE_STALL_MS says otherwise. */
const stallMs = 1_000
/** How often the samples are taken off the profiler and dropped when no stall came: each take costs, keeping them less. */
const drainMs = 2_000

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
  // Two words, as `stalled in`: how a service ended is read from the lines of one word (`ended`).
  PromptTimes.listen((times) => ServiceRecord.append(registration, process.pid, "from Enter", fromEnter(times)))
  const files = fileCalls(registration, (took) =>
    ServiceRecord.append(registration, process.pid, "files waited", `${(took / 1000).toFixed(1)} s for one file call`),
  )
  PromptTimes.listenSteps((times) =>
    ServiceRecord.append(registration, process.pid, "step waited", stepWaited(times, files.longest(times.waited))),
  )
  FolderTimes.listen((times) =>
    ServiceRecord.append(registration, process.pid, "folder waited", folderWaited(times, files.longest(times.took))),
  )
  const stop = watch(file, Number(process.env.OPENFORGE_STALL_MS) || stallMs)
  return () => {
    files.stop()
    return stop()
  }
}

/**
 * How long a person's message waited: the chat, the message, whether the chat was at rest or at work, Enter to recorded,
 * Enter to the first words, then what the time went into, in its order, what rounds to nothing left out, and the
 * statement that held it up longest.
 */
export function fromEnter(times: PromptTimes.Times) {
  const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`
  const shows = (ms: number) => Math.abs(ms) >= 5
  const parts = times.parts
    .filter((part) => shows(part.ms))
    .map(
      (part) =>
        `${part.what} ${seconds(part.ms)}${shows(part.database) ? ` (database ${seconds(part.database)})` : ""}`,
    )
  const chat = times.chatWas === "restart" ? "taken in before a restart" : times.chatWas
  const words = times.words === undefined ? "no words" : `first words ${seconds(times.words)}`
  const statement = times.statement
  return (
    `${times.chat} ${times.message} ${chat}: recorded ${seconds(times.recorded)}, ${words}` +
    (parts.length ? `; ${parts.join(", ")}` : "") +
    (statement?.sql && shows(statement.took)
      ? `; longest statement ${seconds(statement.took)} in ${statement.during}, ${whose(statement.chat, times.chat)}: ${withoutValues(statement.sql)}`
      : "")
  )
}

/**
 * Asks the disk for `file` every quarter of a second, one call at a time, as any file call of the service's asks: in the
 * threads Bun keeps for them. The file is in memory, so one that takes `LONG_MS` waited for a free thread. `longest`:
 * the longest such wait in the last `ms`, one still under way too.
 */
export function fileCalls(file: string, tell: (took: number) => void, call: (file: string) => Promise<unknown> = stat) {
  const state: { since?: number; waits: Array<{ readonly ended: number; readonly took: number }> } = { waits: [] }
  const timer = setInterval(() => {
    if (state.since !== undefined) return
    const since = performance.now()
    state.since = since
    const over = () => {
      const ended = performance.now()
      state.since = undefined
      if (ended - since < PromptTimes.LONG_MS) return
      state.waits = [...state.waits.slice(-31), { ended, took: ended - since }]
      tell(ended - since)
    }
    void call(file).then(over, over)
  }, 250)
  timer.unref()
  return {
    longest: (ms: number) => {
      const now = performance.now()
      const under = state.since === undefined ? 0 : now - state.since
      const longest = Math.max(under, ...state.waits.filter((wait) => wait.ended >= now - ms).map((wait) => wait.took))
      return longest >= PromptTimes.LONG_MS ? longest : undefined
    },
    stop: () => clearInterval(timer),
  }
}

const meanwhile = (files: number | undefined) =>
  files === undefined ? "" : `; file calls waited up to ${(files / 1000).toFixed(1)} s for a free thread meanwhile`

/** A step that waited long before its request: the chat, how long, what for, and whether file calls got through. */
export function stepWaited(times: PromptTimes.StepTimes, files?: number) {
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`
  const parts = times.parts
    .filter((part) => part.ms >= 50)
    .toSorted((a, b) => b.ms - a.ms)
    .map(
      (part) => `${part.what} ${seconds(part.ms)}${part.database >= 50 ? ` (database ${seconds(part.database)})` : ""}`,
    )
  const statement = times.statement
  return (
    `${times.chat} ${seconds(times.waited)} before its request: ${parts.join(", ")}` +
    (statement?.sql && statement.took >= 50
      ? `; longest statement ${seconds(statement.took)} in ${statement.during}, ${whose(statement.chat, times.chat)}: ${withoutValues(statement.sql)}`
      : "") +
    meanwhile(files)
  )
}

/** A folder that took long to load. */
export function folderWaited(times: FolderTimes.Times, files?: number) {
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`
  const statement = times.statement
  return (
    `${times.folder} ${seconds(times.took)} to load` +
    (statement?.sql && statement.took >= 50
      ? `; longest statement meanwhile ${seconds(statement.took)}: ${withoutValues(statement.sql)}`
      : "") +
    meanwhile(files)
  )
}

function whose(chat: string | undefined, own: string) {
  if (chat === undefined) return "of no chat"
  return chat === own ? "this chat's" : `another chat's (${chat})`
}

/**
 * Records each time the event loop does not run for `threshold` ms: a worker thread, which runs on while the main
 * thread is stuck, writes a `stall` line then, with the main thread's state from /proc on Linux, and a `resumed` line
 * once the loop runs again, with what the main thread waited for at each look meanwhile. A service killed in its stall
 * leaves the first. Returns a stop function.
 */
export function watch(file: string, threshold: number, size = { limit, kept, every: 60_000 }) {
  const beats = new Int32Array(new SharedArrayBuffer(4))
  const sampled = sample(file, threshold)
  // The loop beats well within the threshold, so a gap between two beats is never a stall.
  const timer = setInterval(
    () => {
      Atomics.add(beats, 0, 1)
      sampled.beat()
    },
    Math.min(250, threshold / 4),
  )
  timer.unref()
  const worker = new Worker(watcher, {
    eval: true,
    workerData: {
      file,
      pid: process.pid,
      threshold,
      size,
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

/**
 * What the main thread ran during each stall, from JavaScriptCore's sampling profiler: its own thread takes the main
 * thread's stack every 50 ms, also while that thread is stuck in a native call, so a 5 s stall has about 100 samples.
 * A beat that came `threshold` ms late takes the samples and writes a `stalled in` line naming the stacks the stall's
 * samples share most, and the database's slow statements since the beat before; otherwise the samples are taken and
 * dropped every 2 s.
 * Its cost, measured on the Mac against a service without it, 40 s runs (run/evidence/b0vtwejpw7w2): a start with the
 * owner's 1.7 GB store, 6 chats resumed and a TUI on a 35,000-message chat, 6.84 s of CPU without and 6.86 s with
 * (4 runs each, ±0.2 s); a quiet one, 4.16 s both. A sample every 10 ms with the samples taken 4 times a second cost
 * 0.2 to 0.6 s of those runs.
 */
function sample(file: string, threshold: number) {
  // `profile` leaves its interval (in microseconds) set for the profiler started after it.
  profile(() => {}, 50_000)
  startSamplingProfiler()
  const state = { last: performance.now(), drained: performance.now() }
  return {
    beat() {
      const now = performance.now()
      const late = now - state.last
      state.last = now
      const statements = takeSlowStatements()
      if (late < threshold && now - state.drained < drainMs) return
      state.drained = now
      const traces = samplingProfilerStackTraces().traces
      if (late < threshold) return
      // The samples since the last drain, of which the stall's are the last `late` ms.
      const end = Math.max(...traces.map((trace) => trace.timestamp))
      ServiceRecord.write(
        file,
        process.pid,
        "stalled in",
        stalledIn(
          traces.filter((trace) => trace.timestamp >= end - late / 1000),
          late,
        ) + (statements ? `; ${statementsIn(statements)}` : ""),
      )
    },
  }
}

type Trace = SamplingProfileStackTraces["traces"][number]

/**
 * The stacks most of a stall's samples share, with their share of the samples. Each stack is its innermost frame, the
 * call that held the thread, then the next 5 named frames out: the scheduler's and the array methods' own frames say
 * nothing about which work it was, so they are left out.
 */
export function stalledIn(traces: readonly Trace[], late: number) {
  const stacks = new Map<string, number>()
  for (const trace of traces) {
    const [inner, ...outer] = trace.frames
    const key = [
      ...(inner ? [inner] : []),
      ...outer.filter((frame) => frame.name !== "" && !plumbing.has(frame.name)).slice(0, 5),
    ]
      .map(
        (frame) => `${frame.name || "(anonymous)"}${frame.sourceURL ? ` ${place(frame.sourceURL)}:${frame.line}` : ""}`,
      )
      .filter((label, index, labels) => label !== labels[index - 1])
      .join(" < ")
    stacks.set(key || "(no JavaScript on the stack)", (stacks.get(key) ?? 0) + 1)
  }
  const top = [...stacks].sort((a, b) => b[1] - a[1]).slice(0, 3)
  return (
    `${(late / 1000).toFixed(1)} s, ${traces.length} samples` +
    top.map(([stack, count]) => `; ${Math.round((count / Math.max(1, traces.length)) * 100)}% ${stack}`).join("")
  ).slice(0, 1500)
}

/**
 * The slow statements of a stall, by the longest one's text without any value: the service's own statements carry theirs
 * apart, and what one names in its text all the same goes.
 */
export function statementsIn(slow: SlowStatements) {
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`
  const longest = `${seconds(slow.longest.took)}: ${withoutValues(slow.longest.sql)}`
  return slow.count === 1
    ? `a database statement took ${longest}`
    : `${slow.count} database statements took ${seconds(slow.took)}, the longest ${longest}`
}

function withoutValues(sql: string) {
  const text = sql
    .replace(/'(?:[^']|'')*'/g, "?")
    .replace(/(?<![\w"`])-?\d+(?:\.\d+)?\b/g, "?")
    .replace(/\s+/g, " ")
    .trim()
  return text.length > 400 ? `${text.slice(0, 399)}…` : text
}

const plumbing = new Set([
  "(anonymous)",
  "runLoop",
  "evaluate",
  "runTasks",
  "afterScheduled",
  "generatorResume",
  "next",
  "forEach",
  "map",
  "flatMap",
  "filter",
  "reduce",
  "call",
  "apply",
])

/** A source's place, its last two path parts: the package file, or the bundle's chunk in a release. */
function place(url: string) {
  return url.split("/").slice(-2).join("/")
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
    writeFileSync(file + ".tmp", trimmed(text, kept))
    renameSync(file + ".tmp", file)
  } catch {}
}

/**
 * The record's newest lines in `kept` bytes. Its starts and ends come before the stalls and the messages' times, which are
 * many: how the service before ended is read from them. Runs in the watcher too, so it uses nothing from outside itself.
 */
export function trimmed(text: string, kept: number) {
  const lines = text.split("\n").filter((line) => line !== "")
  const stall = /^\S+ \d+ (?:stall|stalled in|resumed|from Enter|step waited|folder waited|files waited): /
  const keep = new Set<number>()
  let left = kept
  for (const stalls of [false, true])
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index]!
      if (stall.test(line) !== stalls) continue
      left -= Buffer.byteLength(line) + 1
      if (left < 0) break
      keep.add(index)
    }
  return lines.flatMap((line, index) => (keep.has(index) ? [line + "\n"] : [])).join("")
}

function up() {
  const seconds = Math.round(process.uptime())
  const parts = [Math.floor(seconds / 3600) + "h", Math.floor((seconds % 3600) / 60) + "m", (seconds % 60) + "s"]
  return parts.filter((part, index) => index === 2 || !part.startsWith("0")).join(" ")
}

// The worker's source, run with `eval`: a compiled release has no file for it. Plain JavaScript, Node APIs only.
// It polls every 100 ms, or a quarter of the threshold if that is shorter. On Linux it reads the main thread's /proc stat on
// each beat, so a stall's CPU time and major page faults count from its start, and at each poll once a beat is late, so
// that a stall's end says what it waited for all through it. CLK_TCK is 100 on Linux.
const watcher = `
const { workerData } = require("node:worker_threads")
const { appendFileSync, readFileSync, renameSync, statSync, writeFileSync } = require("node:fs")
const { file, pid, threshold, size, linux } = workerData
const trimmed = ${trimmed.toString()}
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
let looked = since
const waits = new Map()
const look = () => {
  const now = stat()
  if (!now || !now.state) return
  const wait = now.state === "R" ? "computing" : read(task + "wchan").trim().replace(/^0?$/, now.state === "D" ? "an unnamed wait" : "asleep")
  waits.set(wait, (waits.get(wait) || 0) + 1)
}
const waited = () => {
  const all = [...waits.values()].reduce((sum, count) => sum + count, 0)
  return all === 0 ? "" : "; " + all + " looks: " + [...waits].sort((a, b) => b[1] - a[1]).slice(0, 5)
    .map(([wait, count]) => Math.round((count / all) * 100) + "% " + wait).join(", ")
}
const trim = () => {
  try {
    if (statSync(file).size <= size.limit) return
    writeFileSync(file + ".tmp", trimmed(readFileSync(file, "utf8"), size.kept))
    renameSync(file + ".tmp", file)
  } catch {}
}
setInterval(() => {
  const now = Date.now()
  const late = now - polled
  polled = now
  const value = Atomics.load(beats, 0)
  if (value !== seen) {
    const sample = stat()
    if (stalled) write("resumed", "the event loop ran again after " + seconds(now - since) + (sample && base
      ? "; meanwhile the main thread used " + (sample.cpu - base.cpu).toFixed(1) + " s CPU and had " + (sample.faults - base.faults) + " major page faults"
      : "") + waited())
    // While the loop runs, and not right after a stall, when the main thread writes its own line.
    else if (now - looked >= size.every) {
      looked = now
      trim()
    }
    waits.clear()
    seen = value
    since = now
    base = sample
    stalled = false
    return
  }
  // The loop beats every 250 ms or a quarter of the threshold: later than that and a poll, a beat is late.
  if (linux && now - since > Math.min(250, threshold / 4) + 100) look()
  if (stalled || now - since < threshold) return
  stalled = true
  write("stall", "the event loop has not run for " + seconds(now - since) +
    (late >= threshold ? " (nor this watcher for " + seconds(late) + ": the whole process was stopped or starved)" : "") +
    "; " + describe(stat()))
}, Math.min(100, threshold / 4))
`
