import { describe, expect, test } from "bun:test"
import { Exit } from "effect"
import { TuiEnd } from "../src/tui-end"

describe("how a TUI ended, for the log", () => {
  const closed = (value: { error?: string; sessionID?: string } = {}) => Exit.succeed(value)

  test("quit by the person, with the chat its exit banner names", () => {
    expect(TuiEnd.describe({ exit: closed({ sessionID: "ses_a" }), restart: false })).toEqual({
      why: "quit",
      code: 0,
      sessionID: "ses_a",
    })
    expect(TuiEnd.describe({ exit: closed(), restart: false })).toEqual({ why: "quit", code: 0 })
  })

  test("an error it showed as it closed, with the code the process leaves", () => {
    expect(TuiEnd.describe({ exit: closed({ error: "boom" }), restart: false, exitCode: 2 })).toEqual({
      why: "error",
      code: 2,
      error: "boom",
    })
  })

  test("a run that failed", () => {
    expect(TuiEnd.describe({ exit: Exit.fail(new Error("no service")), restart: false })).toEqual({
      why: "error",
      code: 1,
      error: "no service",
    })
  })

  test("its terminal went away", () => {
    expect(TuiEnd.describe({ exit: closed(), signal: "SIGHUP", restart: false })).toEqual({
      why: "hangup",
      code: 0,
      signal: "SIGHUP",
    })
    // The CLI turns a hangup into SIGTERM (shutdown-deadline.ts), which interrupts the run and exits 143.
    expect(TuiEnd.describe({ exit: Exit.interrupt(), signal: "SIGHUP", restart: false })).toEqual({
      why: "hangup",
      code: 143,
      signal: "SIGHUP",
    })
  })

  test("stopped by a signal, with the code the CLI exits with", () => {
    expect(TuiEnd.describe({ exit: Exit.interrupt(), signal: "SIGTERM", restart: false })).toEqual({
      why: "signal",
      code: 143,
      signal: "SIGTERM",
    })
    expect(TuiEnd.describe({ exit: Exit.interrupt(), signal: "SIGINT", restart: false })).toEqual({
      why: "signal",
      code: 130,
      signal: "SIGINT",
    })
  })

  test("restarting itself on a new release, which leaves no exit code", () => {
    expect(TuiEnd.describe({ exit: closed({ sessionID: "ses_a" }), restart: true })).toEqual({
      why: "restart",
      sessionID: "ses_a",
    })
  })
})
