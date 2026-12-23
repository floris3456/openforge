import { describe, expect, test } from "bun:test"
import { MachineReason } from "@opencode/core/machine/reason"

// The words ssh and docker give when they don't reach a machine, as they were printed (OpenSSH 9, Docker 28).
describe("why a machine's command didn't reach it", () => {
  for (const [stderr, reason] of [
    ["ssh: connect to host 10.0.0.9 port 22: Connection refused\n", "ssh: 10.0.0.9 refused the connection on port 22"],
    ["ssh: connect to host box port 22: Connection timed out\r\n", "ssh: no answer from box"],
    ["ssh: connect to host box port 22: Operation timed out", "ssh: no answer from box"],
    ["ssh: connect to host box port 22: No route to host", "ssh: no way to box over the network"],
    ["ssh: Could not resolve hostname bxo: Name or service not known", "ssh: no computer named bxo was found"],
    ["me@box: Permission denied (publickey,password).", "ssh: me@box refused the login (publickey,password)"],
    ["Error response from daemon: container devbox is not running", "its container devbox is stopped"],
    [`Error response from daemon: container ${"4f1b2c3d".repeat(8)} is not running`, "its container is stopped"],
    [
      "Error response from daemon: container devbox is paused, unpause the container before exec",
      "its container devbox is paused",
    ],
    ["Error response from daemon: No such container: devbox", "there is no container devbox"],
  ] as const)
    test(reason, () => expect(MachineReason.said(stderr)).toBe(reason))

  test("passes on what it doesn't know as it came, its last line", () => {
    expect(MachineReason.said("Warning: something else\nkex_exchange_identification: read: reset\n\n")).toBe(
      "kex_exchange_identification: read: reset",
    )
  })

  test("says what was tried and what came back when the command said nothing", () => {
    expect(MachineReason.said(" \n")).toBeUndefined()
    expect(MachineReason.silent(["ssh", "box"], 3)).toBe("`ssh box` ended with code 3 and said nothing")
  })
})
