export * as ShellResult from "./result.js"

import os from "os"
import type { Shell } from "@opencode/schema/shell"
import { BackgroundResult } from "../session/background-result.js"

export type Result = {
  info: Shell.Info
  // `killed` says why a command was killed when no exit code or signal of its own tells, e.g. the process daemon stopped.
  capture: { output: string; truncated: boolean; killed?: string } | undefined
  /** Set when the command ran in the sandbox: where it may write, and how to go outside. */
  sandboxNote?: string
  /** openforge: a failure in its last pipe that the exit code 0 hides (`ShellPipe`). */
  pipeNote?: string
  /** Set when the command failed instead of ending, as when its tool runner died under it: why. */
  error?: string
}

type Output = {
  output: string
  truncated: boolean
  exit?: number
  signal?: string
  timeout?: boolean
  killed?: string
  pipeNote?: string
}

/** What the model reads for a command that printed nothing; the output itself stays empty. A failed exit has its own notice. */
export const noOutput = (exit?: number) => (exit === 0 ? "(no output, exit code 0)" : "(no output)")

const missing = "Shell command output is no longer available."
export const unavailable: Shell.Output = {
  output: missing,
  cursor: Buffer.byteLength(missing),
  size: Buffer.byteLength(missing),
  truncated: false,
}

export function output(result: Result): Output {
  return {
    output: result.capture?.output ?? unavailable.output,
    truncated: result.capture?.truncated ?? false,
    ...(result.info.exit !== undefined ? { exit: result.info.exit } : {}),
    ...(result.info.signal !== undefined ? { signal: result.info.signal } : {}),
    ...(result.info.status === "timeout" ? { timeout: true } : {}),
    ...(result.capture?.killed !== undefined ? { killed: result.capture.killed } : {}),
    ...(result.pipeNote !== undefined ? { pipeNote: result.pipeNote } : {}),
  }
}

/** The note of a sandboxed command that exited with an error: where the sandbox let it write, and how to go outside. */
export function sandboxNote(result: Result) {
  return result.info.exit !== undefined && result.info.exit !== 0 ? result.sandboxNote : undefined
}

/**
 * openforge: the command's output file as a chat names it, so that its own shell reads it. A chat on a machine (`machine`)
 * gets the copy that machine's worker wrote when the command ran there, and a copy on another machine by that machine's
 * name. A chat on this server gets this server's file, and so does a chat on a machine with no copy (a paired one): that
 * file is in openforge's own folders, which its read tool reaches but its shell doesn't (`named`).
 */
export function file(info: Shell.Info, machine: string | undefined) {
  if (machine === undefined || info.copy === undefined) return info.file
  return info.copy.machine === machine ? info.copy.file : `${info.copy.machine}:${info.copy.file}`
}

/** The output file as a message to the model names it: `file`, and how to read it when the chat's shell can't. */
export function named(info: Shell.Info, machine: string | undefined) {
  if (machine === undefined || info.copy !== undefined) return file(info, machine)
  return `${info.file} (on the computer openforge runs on: open it with the read tool, which reaches it, not the shell)`
}

// What the model gets for a command stopped because the user interrupted its call (`message`): the output so far,
// where the full output is, and the shell ID, even when the output fits (which `output` leaves unsaid). `output` and
// `notice` are its two parts, so a renderer can show the output like a finished call's, then the notice. `machine` is
// the one the chat is on, if any (`file`).
export function interrupted(result: Result, machine?: string) {
  const capture = result.capture
  const stopping = result.info.status === "running" ? "; it is still being stopped" : ""
  const stopped = `Command interrupted by the user (shell ID: ${result.info.id})${stopping}.`
  const [output, notice] = !capture
    ? [unavailable.output, stopped]
    : capture.truncated
      ? [capture.output, stopped]
      : capture.output === ""
        ? ["", `[no output; output file: ${named(result.info, machine)}]\n\n${stopped}`]
        : [capture.output.replace(/\n$/, ""), `[full output saved to ${named(result.info, machine)}]\n\n${stopped}`]
  return { output, notice, message: output ? `${output}\n\n${notice}` : notice }
}

export function notice(output: Pick<Output, "exit" | "signal" | "timeout" | "killed" | "pipeNote">, timeout?: number) {
  if (output.killed !== undefined) return output.killed
  if (output.timeout)
    return `Command timed out${timeout ? ` after ${timeout / 1_000} seconds` : ""}. If it needs longer and isn't waiting for input, rerun with a larger timeout.\nExit code: ${exitCode(output)}`
  if (output.signal !== undefined || (output.exit !== undefined && output.exit !== 0))
    return `Exit code: ${exitCode(output)}`
  return output.pipeNote
}

// A signal reads as the shell's 128 + signal number convention, followed by its name.
function exitCode(output: Pick<Output, "exit" | "signal">) {
  if (output.exit !== undefined) return output.exit
  const signal = output.signal === undefined ? undefined : os.constants.signals[output.signal as NodeJS.Signals]
  return signal === undefined ? "unknown" : `${128 + signal} (${output.signal})`
}

export function metadata(output: Output) {
  return {
    truncated: output.truncated,
    ...(output.exit !== undefined ? { exit: output.exit } : {}),
    ...(output.signal !== undefined ? { signal: output.signal } : {}),
    ...(output.timeout !== undefined ? { timeout: output.timeout } : {}),
    ...(output.killed !== undefined ? { killed: true } : {}),
  }
}

// A command can print text that looks like an exit notice. Keep the boundary
// between the command's own text and the notice the shell appended.
export function backgroundMetadata(output: Output) {
  return { outputLength: (output.output || noOutput(output.exit)).length }
}

export function notification(input: {
  shellID: string
  jobID?: string
  command: string
  state: "completed" | "cancelled" | "error"
  text: string
  output?: Output
}) {
  return {
    text: BackgroundResult.render(
      `kind="shell" id="${input.jobID ?? input.shellID}" state="${input.state}" command="${input.command}"`,
      input.text,
    ),
    metadata: {
      source: "shell",
      shellID: input.shellID,
      ...(input.jobID !== undefined ? { jobID: input.jobID } : {}),
      state: input.state,
      ...(input.output ? metadata(input.output) : {}),
      ...(input.jobID !== undefined && input.output ? backgroundMetadata(input.output) : {}),
    },
  }
}

export function userNotification(result: Result) {
  const captured = output(result)
  const { state, status } = ending(result, captured)
  const message = notification({
    shellID: result.info.id,
    command: result.info.command,
    state,
    text: [captured.output || noOutput(captured.exit), status]
      .filter((item) => item !== undefined && item !== "")
      .join("\n\n"),
    output: captured,
  })
  return { ...message, text: `The following shell command was executed by the user:\n${message.text}` }
}

// How a `!` command's end reads to the model: why it failed, that it was cancelled, or how it exited if not with 0.
function ending(result: Result, captured: Output) {
  if (result.error !== undefined) return { state: "error" as const, status: `Failed: ${result.error}` }
  if (result.info.status === "killed") return { state: "cancelled" as const, status: "Cancelled" }
  const status = captured.exit === 0 ? undefined : (notice(captured) ?? "Exit code: unknown")
  return { state: "completed" as const, status }
}
