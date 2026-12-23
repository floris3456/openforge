import { expect, spyOn, test } from "bun:test"
import { ShellRunner } from "@opencode/core/shell/runner"

// No signal and no timer is let through: one to group 0 goes to this test run's own, and one to group 1 to every
// process, also from a timer that fires after the test.
test("only a process group gets a command's signals", () => {
  const kill = spyOn(process, "kill").mockImplementation(() => true)
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => {
    run()
    return { unref: () => {} }
  }) as unknown as typeof setTimeout)
  try {
    for (const pgid of [0, 1, -1, -4242, 1.5, Number.NaN]) ShellRunner.stop(pgid)
    expect(kill.mock.calls).toEqual([])
    ShellRunner.stop(4242)
    expect(kill.mock.calls).toEqual([
      [-4242, "SIGTERM"],
      [-4242, "SIGKILL"],
    ])
  } finally {
    timer.mockRestore()
    kill.mockRestore()
  }
})
