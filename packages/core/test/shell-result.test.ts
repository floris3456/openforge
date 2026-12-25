import { describe, expect, test } from "bun:test"
import { ShellResult } from "@opencode/core/shell/result"
import { Shell } from "@opencode/schema/shell"

const ended = (
  info: Partial<Shell.Info>,
  rest: Partial<Omit<ShellResult.Result, "info">> = {},
): ShellResult.Result => ({
  info: {
    id: Shell.ID.create(),
    status: "exited",
    command: "make test",
    cwd: "/project",
    shell: "/bin/sh",
    file: "/data/shell/project/out",
    metadata: {},
    time: { started: 1, completed: 2 },
    ...info,
  },
  capture: { output: "ok", truncated: false },
  ...rest,
})

// What the model is told about a command the user typed with `!`.
describe("a ! command's notice", () => {
  test("reports a command that exited with its output", () => {
    const notice = ShellResult.userNotification(ended({ exit: 0 }))
    expect(notice.metadata.state).toBe("completed")
    expect(notice.text).toContain('state="completed" command="make test">\nok\n</background-result>')
  })

  test("reports a command that was stopped as cancelled", () => {
    const notice = ShellResult.userNotification(ended({ status: "killed" }))
    expect(notice.metadata.state).toBe("cancelled")
    expect(notice.text).toContain("ok\n\nCancelled\n</background-result>")
  })

  test("reports a command whose tool runner died as failed, with why", () => {
    const notice = ShellResult.userNotification(
      ended(
        { status: "killed" },
        { capture: { output: "", truncated: false }, error: "the tool runner stopped unexpectedly" },
      ),
    )
    expect(notice.metadata.state).toBe("error")
    expect(notice.text).toContain(
      // openforge: since v2.5.1 a command that wrote nothing says so, also when it failed.
      'state="error" command="make test">\n(no output)\n\nFailed: the tool runner stopped unexpectedly\n</background-result>',
    )
    expect(notice.text).not.toContain("Cancelled")
  })
})

const info = (status: Shell.Status): Shell.Info => ({
  id: Shell.ID.make("sh_result"),
  status,
  command: "work",
  cwd: "/tmp",
  shell: "/bin/sh",
  file: "/tmp/sh_result.out",
  metadata: {},
  time: { started: 0, completed: 1 },
})

describe("ShellResult.interrupted", () => {
  test("names the output file and the shell even when the output fits", () => {
    expect(
      ShellResult.interrupted({ info: info("killed"), capture: { output: "partial\n", truncated: false } }),
    ).toEqual({
      output: "partial",
      notice: "[full output saved to /tmp/sh_result.out]\n\nCommand interrupted by the user (shell ID: sh_result).",
      message:
        "partial\n\n[full output saved to /tmp/sh_result.out]\n\nCommand interrupted by the user (shell ID: sh_result).",
    })
  })

  test("keeps a truncated tail's own notice", () => {
    const output = "tail\n\n[showing lines 9-10 of 10; full output saved to /tmp/sh_result.out]"
    expect(ShellResult.interrupted({ info: info("killed"), capture: { output, truncated: true } })).toEqual({
      output,
      notice: "Command interrupted by the user (shell ID: sh_result).",
      message: `${output}\n\nCommand interrupted by the user (shell ID: sh_result).`,
    })
  })

  test("says once that there was no output, and that a command still stopping is not done", () => {
    expect(ShellResult.interrupted({ info: info("running"), capture: { output: "", truncated: false } })).toEqual({
      output: "",
      notice:
        "[no output; output file: /tmp/sh_result.out]\n\nCommand interrupted by the user (shell ID: sh_result); it is still being stopped.",
      message:
        "[no output; output file: /tmp/sh_result.out]\n\nCommand interrupted by the user (shell ID: sh_result); it is still being stopped.",
    })
  })
})

describe("ShellResult.output", () => {
  test("reports a command killed without an exit code or signal of its own", () => {
    const lost = ShellResult.output({
      info: info("killed"),
      capture: { output: "partial\n", truncated: false, killed: "Command was killed: the process daemon stopped" },
    })
    expect(ShellResult.notice(lost)).toBe("Command was killed: the process daemon stopped")
    expect(ShellResult.metadata(lost)).toMatchObject({ killed: true })
  })

  test("keeps a removed command's result unchanged", () => {
    const removed = ShellResult.output({ info: info("killed"), capture: undefined })
    expect(removed).toEqual({ output: ShellResult.unavailable.output, truncated: false })
    expect(ShellResult.notice(removed)).toBeUndefined()
  })
})

// A chat on a machine reads a command's output with its own shell there (spec remote-machines: "as if openforge ran
// there"), so the file it is told of is the machine's copy when there is one.
describe("ShellResult.file", () => {
  const copied = {
    ...info("exited"),
    copy: { machine: "box", file: "/root/.local/share/openforge-worker/shell/sh_result.out" },
  }

  test("is this server's file for a chat on this server, wherever the command ran", () => {
    expect(ShellResult.file(info("exited"), undefined)).toBe("/tmp/sh_result.out")
    expect(ShellResult.file(copied, undefined)).toBe("/tmp/sh_result.out")
  })

  test("is the copy for a chat on the machine the command ran on", () => {
    expect(ShellResult.file(copied, "box")).toBe("/root/.local/share/openforge-worker/shell/sh_result.out")
    expect(
      ShellResult.interrupted({ info: copied, capture: { output: "partial\n", truncated: false } }, "box").notice,
    ).toContain("[full output saved to /root/.local/share/openforge-worker/shell/sh_result.out]")
  })

  test("names the other computer for a chat on another machine", () => {
    expect(ShellResult.file(copied, "other")).toBe("box:/root/.local/share/openforge-worker/shell/sh_result.out")
  })

  // A paired machine's commands leave no copy there. `local:` is closed to a chat on a machine by default, while its read
  // tool reaches openforge's own folders, where this server's file is.
  test("is this server's file, to open with the read tool, for a chat on a machine whose command left no copy", () => {
    expect(ShellResult.file(info("exited"), "box")).toBe("/tmp/sh_result.out")
    expect(ShellResult.named(info("exited"), "box")).toBe(
      "/tmp/sh_result.out (on the computer openforge runs on: open it with the read tool, which reaches it, not the shell)",
    )
    expect(
      ShellResult.interrupted({ info: info("exited"), capture: { output: "partial\n", truncated: false } }, "box")
        .notice,
    ).toContain(
      "[full output saved to /tmp/sh_result.out (on the computer openforge runs on: open it with the read tool, which reaches it, not the shell)]",
    )
    expect(ShellResult.named(copied, "box")).toBe("/root/.local/share/openforge-worker/shell/sh_result.out")
    expect(ShellResult.named(info("exited"), undefined)).toBe("/tmp/sh_result.out")
  })
})
