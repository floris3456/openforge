// openforge (task 6h5p0kmm5xhz): how a TUI ended, for the log. A clean end wrote nothing before, so a TUI that closed
// during 0.0.115's upgrade left no record of whether it was quit, killed or failed.
import { Cause, Exit } from "effect"
import { errorMessage } from "./util/error"

export type Ending = {
  /** `quit`, `error`, `hangup` (its terminal went away), `signal` (SIGINT or SIGTERM) or `restart` (on a new release). */
  readonly why: "quit" | "error" | "hangup" | "signal" | "restart"
  /** The process's exit code; none for a restart, which goes on as the new release. */
  readonly code?: number
  readonly signal?: NodeJS.Signals
  readonly error?: string
  /** The chat it showed last, which its exit banner names. */
  readonly sessionID?: string
}

/**
 * How the TUI's run ended: `exit` is its outcome, which tells an error it printed; `signal` the first of SIGHUP,
 * SIGINT and SIGTERM that reached the process; `restart` whether it restarts itself on a new release; `exitCode` the
 * code a run that returned leaves (`process.exitCode`). The codes are those the CLI exits with (see cli.ts).
 */
export function describe(input: {
  readonly exit: Exit.Exit<{ readonly error?: string; readonly sessionID?: string }, unknown>
  readonly signal?: NodeJS.Signals
  readonly restart: boolean
  readonly exitCode?: number
}): Ending {
  if (Exit.isFailure(input.exit)) {
    // A hangup reaches the run as SIGTERM (shutdown-deadline.ts), so it exits 143 too.
    if (Cause.hasInterruptsOnly(input.exit.cause))
      return {
        why: input.signal === "SIGHUP" ? "hangup" : "signal",
        code: input.signal === "SIGINT" ? 130 : 143,
        signal: input.signal,
      }
    return { why: "error", code: 1, error: errorMessage(Cause.squash(input.exit.cause)) }
  }
  const ended = input.exit.value
  const sessionID = ended.sessionID ? { sessionID: ended.sessionID } : {}
  if (input.restart) return { why: "restart", ...sessionID }
  const code = input.exitCode ?? 0
  if (ended.error !== undefined) return { why: "error", code, error: ended.error, ...sessionID }
  if (input.signal === "SIGHUP") return { why: "hangup", code, signal: input.signal, ...sessionID }
  return { why: "quit", code, ...sessionID }
}

export * as TuiEnd from "./tui-end"
