import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import { OomRank } from "../src/oom-rank.js"

const linux = process.platform === "linux"
const rank = (pid: number | "self") => Number(fs.readFileSync(`/proc/${pid}/oom_score_adj`, "utf8"))
const own = linux ? rank("self") : 0
const children: Bun.Subprocess[] = []
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL")
  if (linux) fs.writeFileSync("/proc/self/oom_score_adj", String(own))
})
const sleeping = () => {
  const child = Bun.spawn(["sleep", "60"])
  children.push(child)
  return child.pid
}

describe.skipIf(!linux)("ranks by the kernel's own files", () => {
  test("a command ranks above who starts it, which keeps its own; one that ranks higher keeps that", () => {
    const pid = sleeping()
    OomRank.raise(pid)
    expect(rank(pid)).toBe(Math.max(own, OomRank.COMMAND))
    expect(rank("self")).toBe(own)
    fs.writeFileSync(`/proc/${pid}/oom_score_adj`, "900")
    OomRank.raise(pid)
    expect(rank(pid)).toBe(900)
  })

  test("what it had already started ranks with it, and what that one had started", async () => {
    const child = Bun.spawn(["sh", "-c", `sh -c "sleep 60; :"; :`])
    const started = (pid: number) =>
      fs.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").split(" ").filter(Boolean).map(Number)
    const first = async (pid: number) => {
      while (started(pid).length === 0) await Bun.sleep(2)
      return started(pid)[0]!
    }
    const inner = await first(child.pid)
    const last = await first(inner)
    try {
      OomRank.raise(child.pid)
      expect([child.pid, inner, last].map(rank)).toEqual(Array(3).fill(Math.max(own, OomRank.COMMAND)))
    } finally {
      for (const pid of [last, inner, child.pid]) process.kill(pid, "SIGKILL")
    }
  })

  // A process may always go back to where it was, so this holds wherever the tests may rank below a command.
  test.skipIf(own >= OomRank.COMMAND)("a service gives up a command's rank, never one set on purpose", () => {
    for (const [before, after] of [
      [OomRank.COMMAND, 0],
      [OomRank.COMMAND + 1, OomRank.COMMAND + 1],
      [499, 499],
    ]) {
      fs.writeFileSync("/proc/self/oom_score_adj", String(before))
      OomRank.takeBack()
      expect(rank("self")).toBe(after!)
    }
  })
})

test("a process that is gone, or has no rank, is no error", () => {
  expect(() => OomRank.raise(2 ** 30)).not.toThrow()
  expect(() => OomRank.takeBack()).not.toThrow()
})
