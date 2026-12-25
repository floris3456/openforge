import { describe, expect, test } from "bun:test"
import { Terminals } from "../src/terminals"

describe("a key read just now", () => {
  // A step of Linux's: whole multiples of 8 s.
  const step = 1_800_000_000_000
  const linux = (read: number, now: number) => Terminals.justRead({ read: step + read, now: step + now, steps: true })

  test("on Linux is a time in the step the key fell into", () => {
    expect(linux(0, 100)).toBe(true)
    expect(linux(0, 7_900)).toBe(true)
    // The key fell just before the next step, the question came after it.
    expect(linux(0, 9_500)).toBe(true)
    expect(linux(0, 10_100)).toBe(false)
    expect(linux(-8_000, 5_000)).toBe(false)
    // A terminal opened within the step keeps the time of its start.
    expect(linux(3_400, 7_000)).toBe(true)
  })

  test("may have a shorter way, across a step too", () => {
    const own = (now: number) => Terminals.justRead({ read: step, now: step + now, steps: true }, 500)
    expect([own(7_900), own(8_100), own(8_600)]).toEqual([true, true, false])
  })

  test("elsewhere is the last key itself", () => {
    const mac = (age: number) => Terminals.justRead({ read: step - age, now: step, steps: false })
    expect([mac(50), mac(1_900), mac(2_100), mac(60_000)]).toEqual([true, true, false, false])
  })
})

test("a key somebody saw counts to the millisecond, and by the read time only until they watched long enough", () => {
  const now = 1_800_000_007_000
  const at = { now, read: 1_800_000_000_000, steps: true }
  expect(Terminals.justPressed(at, undefined)).toBe(true)
  expect(Terminals.justPressed(at, { since: 0, at: now - 100 })).toBe(true)
  // The same step of the clock, and still not just now.
  expect(Terminals.justPressed(at, { since: 0, at: now - 5_000 })).toBe(false)
  expect(Terminals.justPressed(at, { since: now - 5_000 })).toBe(false)
  expect(Terminals.justPressed(at, { since: now - 500 })).toBe(true)
})

test("a terminal counts by what runs in it, and not when it came in over ssh itself", () => {
  const processes = [
    { pid: 1, parent: 0, program: "systemd" },
    { pid: 10, parent: 1, program: "ghostty" },
    { pid: 11, parent: 10, program: "bash", tty: "/dev/pts/0" },
    { pid: 12, parent: 11, program: "docker", tty: "/dev/pts/0" },
    { pid: 13, parent: 10, program: "docker", tty: "/dev/pts/1" },
    { pid: 14, parent: 10, program: "vim", tty: "/dev/pts/2" },
    { pid: 20, parent: 1, program: "sshd-session" },
    { pid: 21, parent: 20, program: "bash", tty: "/dev/pts/3" },
    { pid: 22, parent: 21, program: "docker", tty: "/dev/pts/3" },
    { pid: 30, parent: 1, program: "docker" },
  ]
  expect(Terminals.running(processes, ["docker"])).toEqual(["/dev/pts/0", "/dev/pts/1"])
  expect(Terminals.running(processes, ["ssh"])).toEqual([])
})

test("a route with both ssh and docker counts each terminal once and leaves unrelated terminals unchanged", () => {
  const processes = [
    { pid: 1, parent: 0, program: "systemd" },
    { pid: 10, parent: 1, program: "ghostty" },
    { pid: 11, parent: 10, program: "docker", tty: "/dev/pts/0" },
    { pid: 12, parent: 10, program: "ssh", tty: "/dev/pts/1" },
    { pid: 13, parent: 10, program: "vim", tty: "/dev/pts/2" },
    // docker --context spawning ssh on the same terminal: counted once.
    { pid: 14, parent: 10, program: "docker", tty: "/dev/pts/3" },
    { pid: 15, parent: 14, program: "ssh", tty: "/dev/pts/3" },
    { pid: 16, parent: 10, program: "podman", tty: "/dev/pts/4" },
  ]
  expect(Terminals.running(processes, ["ssh", "docker"])).toEqual(["/dev/pts/0", "/dev/pts/1", "/dev/pts/3"])
  // For `terminals` (and thus `unseen`), adding "docker" to an "ssh" route adds no extra count over WAYS.
  const ways = ["ssh", "docker", "podman"]
  expect(Terminals.running(processes, ["ssh", "docker", ...ways])).toEqual(
    Terminals.running(processes, ["ssh", ...ways]),
  )
  // A local docker route still ignores an unrelated ssh terminal.
  expect(Terminals.running(processes, ["docker"])).toEqual(["/dev/pts/0", "/dev/pts/3"])
})

test("a terminal from outside is one ssh or the container's host opened, not one of tmux here", () => {
  const processes = [
    { pid: 1, parent: 0, program: "tini" },
    { pid: 10, parent: 0, program: "sh", tty: "/dev/pts/0" },
    { pid: 11, parent: 10, program: "tmux", tty: "/dev/pts/0" },
    { pid: 12, parent: 1, program: "tmux" },
    { pid: 13, parent: 12, program: "openforge", tty: "/dev/pts/1" },
    { pid: 20, parent: 1, program: "sshd-session" },
    { pid: 21, parent: 20, program: "bash", tty: "/dev/pts/2" },
  ]
  expect(Terminals.outside(processes)).toEqual(["/dev/pts/0", "/dev/pts/2"])
})

test("processes as Linux and ps tell them", () => {
  expect(Terminals.parseStat("77 (tmux: client) S 70 77 70 34819 77 4194304 0")).toEqual({
    program: "tmux",
    parent: 70,
    tty: "/dev/pts/3",
  })
  expect(Terminals.parseStat("78 (a) b) S 70 77 70 1083436 77 0")).toMatchObject({
    program: "a) b",
    tty: "/dev/pts/300",
  })
  expect(Terminals.parseStat("79 (docker) S 1 79 79 0 -1 0")).toEqual({ program: "docker", parent: 1 })
  expect(Terminals.fromPs("  501     1 ttys004  /usr/bin/ssh\n  502   501 ??       /usr/sbin/sshd\n\n")).toEqual([
    { pid: 501, parent: 1, tty: "/dev/ttys004", program: "ssh" },
    { pid: 502, parent: 501, program: "sshd" },
  ])
})

test("in tmux the client used last is the one the person sees", () => {
  expect(Terminals.lastUsed("1798128243 40\n1798128250 41\n")).toMatchObject({ pid: 41 })
  expect(Terminals.lastUsed("")).toBeUndefined()
})
