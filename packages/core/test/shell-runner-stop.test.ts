import { expect, spyOn, test } from "bun:test"
import { ShellRunner } from "@opencode/core/shell/runner"
import { ProcessSession } from "@opencode/util/process-session"

// No signal and no timer is let through: one to group 0 goes to this test run's own, and one to group 1 to every
// process, also from a timer that fires after the test.
test.skipIf(process.platform === "win32")("only a command's own groups get its signals", async () => {
  const command = Bun.spawn(["sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] })
  const held = ProcessSession.hold(command.pid)
  // On macOS the system's library is loaded a moment after the program began.
  await Bun.sleep(50)
  const kill = spyOn(process, "kill").mockImplementation(() => true)
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => {
    run()
    return { unref: () => {} }
  }) as unknown as typeof setTimeout)
  try {
    for (const pgid of [0, 1, -1, -4242, 1.5, Number.NaN]) ShellRunner.stop(ProcessSession.hold(pgid))
    // Another command had the number before.
    ShellRunner.stop({ ...held, start: "another start", known: new Map() })
    expect(kill.mock.calls).toEqual([])
    ShellRunner.stop(held)
    expect(kill.mock.calls).toEqual([
      [-command.pid, "SIGTERM"],
      [-command.pid, "SIGKILL"],
    ])
  } finally {
    timer.mockRestore()
    kill.mockRestore()
    command.kill("SIGKILL")
  }
})
