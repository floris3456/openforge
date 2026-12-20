export * as RunnerAdmission from "./admission.js"

import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"

// An admission service decides when a command may start: it answers an ask with any number of `wait`, then `start` or
// `refused`, over JSON lines on a Unix socket, one connection per command. The command is spawned parked first (`gated`):
// its shell's first act is to read one line from fd 3. Once the service has started it, it is told the command's pid
// (`place`) and moves it, still alone, into the job's group (`placed`); then the line is written and the command runs.
// A service that is absent, down, slow or answers what isn't understood lets the command run as without one, and the
// runner warns once.

/** What the service is asked, beside the socket it is asked through. */
export type Ask = {
  readonly socket: string
  /** The command as the agent gave it, before any sandbox. */
  readonly command: ReadonlyArray<string>
  readonly cwd: string
  /** The chat that runs it. */
  readonly session?: string
  /** The chat's title. */
  readonly chat?: string
  /** The project's name. */
  readonly project?: string
  /** The track the command belongs to. */
  readonly track?: string
  /** The chat's task, as its task board names it. */
  readonly task?: string
  /** The agent that runs it. */
  readonly agent?: string
}

export type Timeouts = {
  /** How long the service gets to answer the ask at all (`wait` counts as an answer). */
  readonly answer: number
  /** How long it gets to place the command once it has started it. */
  readonly placed: number
}

export const TIMEOUTS: Timeouts = { answer: 1_000, placed: 500 }

// Reads the line, closes fd 3 and ends with the code it names, if any. One line, so a script's line numbers stay.
const GATE =
  'IFS= read -r __admission <&3; exec 3<&-; [ -z "$__admission" ] || exit "$__admission"; unset __admission; '
const POSIX_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh"])
// A shell's start that is cheapest to exec: on macOS /bin/sh is bash, whose start costs 2.5 ms, dash's 1.2 ms.
const WRAPPER = ["/bin/dash", "/bin/sh"].find((shell) => fs.existsSync(shell)) ?? "/bin/sh"

/**
 * The command's argv, parked until a line on fd 3: empty runs it, a number ends it with that exit code. A POSIX
 * shell's `-c` script (an agent's command as the service runs it) reads the line itself first, which costs nothing
 * more; anything else (a sandbox's wrapper, a program) runs under a shell that reads it and then execs it, one exec
 * more. Only what the shell runs at its own start comes before the gate (`BASH_ENV`, zsh's `.zshenv`).
 */
export function gated(argv: ReadonlyArray<string>): [string, ...string[]] {
  const script = argv.indexOf("-c") + 1
  // Only options before `-c` (`+o nomatch` included), so the script is the shell's, not an argument's.
  const options = argv.slice(1, Math.max(1, script - 1))
  const inShell =
    script > 1 &&
    script < argv.length &&
    POSIX_SHELLS.has(path.basename(argv[0] ?? "")) &&
    options.every((option, index) => /^[-+]/.test(option) || /^[-+]o$/.test(options[index - 1] ?? ""))
  if (inShell) return [argv[0]!, ...argv.slice(1, script), GATE + argv[script], ...argv.slice(script + 1)]
  return [WRAPPER, "-c", `${GATE}exec "$@"`, "sh", ...argv]
}

export type Command = {
  /** The parked command's pid, as this process sees it. */
  readonly pid: number
  /** Lets it run, or ends it with `code` before it runs. Called once. */
  readonly open: (code?: number) => void
  /** A line for the command's output, which the chat reads: why it waits, why it was refused. */
  readonly notice: (line: string) => void
  /** The service stopped the running command: it ends (its group SIGTERM, then SIGKILL) with exit `code`. */
  readonly stop: (code: number) => void
}

export type Admitted = {
  /** The command has ended; the service hears of it. */
  readonly end: (status: { readonly code: number | null; readonly signal: string | null }) => void
}

/** One per runner: it warns once, whatever the socket or the failure. */
export function make(options: { readonly warn: (line: string) => void; readonly timeouts?: Partial<Timeouts> }) {
  const timeouts = { ...TIMEOUTS, ...options.timeouts }
  let warned = false
  const warn = (socket: string, why: string) => {
    if (warned) return
    warned = true
    options.warn(`the admission service at ${socket} ${why}; commands run without it, and this is said only once`)
  }

  return (ask: Ask, command: Command): Admitted => {
    const state: { job?: number; phase: "asking" | "waiting" | "placing" | "running" | "done"; since: number } = {
      phase: "asking",
      since: Date.now(),
    }
    const socket = net.createConnection({ path: ask.socket })
    let timer = setTimeout(() => without("did not answer in time"), timeouts.answer)
    const opened = { done: false }
    const open = (code?: number) => {
      if (opened.done) return
      opened.done = true
      command.open(code)
    }
    // Run as without a service: the connection goes, so a job it starts later ends as its client's gone.
    const without = (why: string) => {
      clearTimeout(timer)
      if (state.phase === "done") return
      state.phase = "done"
      socket.destroy()
      warn(ask.socket, why)
      open()
    }
    const send = (value: object) => void (socket.destroyed || socket.write(JSON.stringify(value) + "\n"))

    socket.setEncoding("utf8")
    socket.on("error", (cause) => without(describe(cause)))
    socket.on("close", () => {
      if (state.phase === "running" || state.phase === "done") return
      without("closed the connection")
    })
    socket.once("connect", () =>
      send({
        op: "ask",
        ask: {
          cmd: ask.command,
          cwd: ask.cwd,
          ...(ask.session ? { session: ask.session } : {}),
          ...(ask.chat ? { chat: ask.chat } : {}),
          ...(ask.project ? { project: ask.project } : {}),
          ...(ask.track ? { track: ask.track } : {}),
          ...(ask.task ? { task: ask.task } : {}),
          ...(ask.agent ? { agent: ask.agent } : {}),
          lock: "auto",
          place: "later",
        },
      }),
    )
    let pending = ""
    socket.on("data", (chunk: string) => {
      pending += chunk
      for (let index = pending.indexOf("\n"); index !== -1; index = pending.indexOf("\n")) {
        const line = pending.slice(0, index)
        pending = pending.slice(index + 1)
        if (line) receive(line)
      }
    })

    const receive = (line: string) => {
      const answer = parse(line)
      if (!answer) return without(`answered what isn't understood: ${line.slice(0, 200)}`)
      if (answer.op === "error") return without(`answered an error: ${answer.why}`)
      if (state.phase === "asking" || state.phase === "waiting") {
        if (answer.op === "wait") {
          clearTimeout(timer)
          state.job = answer.job
          state.phase = "waiting"
          const ahead = answer.ahead > 0 ? `; ${answer.ahead} ahead` : ""
          const moves = answer.moves_to ? `; about to move to ${answer.moves_to}` : ""
          command.notice(`[waiting for admission: ${answer.why}${ahead}${moves}]`)
          return
        }
        // This runner never asks to be movable, so a job moved elsewhere runs here as without a service.
        if (answer.op === "moved") return without(`moved a command to ${answer.place}, which this runner can't follow`)
        if (answer.op === "refused") {
          clearTimeout(timer)
          state.phase = "done"
          command.notice(`[refused by admission (exit ${answer.code}): ${answer.why}]`)
          open(answer.code)
          socket.end()
          return
        }
        if (answer.op === "start") {
          clearTimeout(timer)
          if (state.phase === "waiting")
            command.notice(`[admitted after ${((Date.now() - state.since) / 1000).toFixed(1)} s]`)
          state.job = answer.job
          state.phase = "placing"
          send({ op: "place", job: answer.job, pid: command.pid })
          timer = setTimeout(() => {
            warn(ask.socket, "did not place a command in time")
            state.phase = "running"
            open()
          }, timeouts.placed)
          return
        }
      }
      if (answer.op === "placed" && state.phase === "placing") {
        clearTimeout(timer)
        state.phase = "running"
        open()
        return
      }
      if (answer.op === "stop") {
        command.notice(`[stopped by admission (exit ${answer.code}): ${answer.why}]`)
        if (!opened.done) return open(answer.code)
        command.stop(answer.code)
      }
    }

    return {
      end: (status) => {
        clearTimeout(timer)
        const job = state.job
        const was = state.phase
        state.phase = "done"
        // A command that ended parked never ran, and nothing reads its gate any more.
        opened.done = true
        if (job === undefined || (was !== "running" && was !== "placing")) return void socket.destroy()
        send({
          op: "end",
          job,
          exit: status.code ?? 128 + (os.constants.signals[status.signal as NodeJS.Signals] ?? 0),
        })
        socket.end()
        setTimeout(() => socket.destroy(), timeouts.answer).unref()
      },
    }
  }
}

type Answer =
  | { op: "wait"; job: number; why: string; ahead: number; moves_to?: string }
  | { op: "moved"; job: number; place: string }
  | { op: "stop"; job: number; code: number; why: string }
  | { op: "start"; job: number }
  | { op: "refused"; job: number; code: number; why: string }
  | { op: "placed"; job: number }
  | { op: "ended"; job: number }
  | { op: "error"; why: string }
  | { op: "ignored" }

function parse(line: string): Answer | undefined {
  const value: unknown = (() => {
    try {
      return JSON.parse(line)
    } catch {
      return undefined
    }
  })()
  if (typeof value !== "object" || value === null || !("op" in value)) return undefined
  const record = value as Record<string, unknown>
  const text = (key: string) => (typeof record[key] === "string" ? (record[key] as string) : "")
  const number = (key: string) => (typeof record[key] === "number" ? (record[key] as number) : undefined)
  const job = number("job")
  if (record.op === "error") return { op: "error", why: text("why") }
  if (job === undefined) return undefined
  if (record.op === "wait")
    return { op: "wait", job, why: text("why"), ahead: number("ahead") ?? 0, moves_to: text("moves_to") || undefined }
  if (record.op === "start" || record.op === "placed" || record.op === "ended") return { op: record.op, job }
  if (record.op === "moved") return { op: "moved", job, place: text("place") }
  // The GPU phases are a command's own asking, which a runner's command doesn't do.
  if (record.op === "gpu_wait" || record.op === "gpu_go") return { op: "ignored" }
  const code = number("code")
  if ((record.op === "refused" || record.op === "stop") && code !== undefined)
    return { op: record.op, job, code, why: text("why") }
  return undefined
}

function describe(cause: unknown) {
  const code = cause instanceof Error && "code" in cause ? cause.code : undefined
  if (code === "ENOENT") return "is absent"
  if (code === "ECONNREFUSED") return "is down"
  return `failed: ${cause instanceof Error ? cause.message : String(cause)}`
}
