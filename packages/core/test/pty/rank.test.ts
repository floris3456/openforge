import { expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import { OomRank } from "@opencode/util/oom-rank"
import { spawn } from "#pty"

test.skipIf(process.platform !== "linux")("a terminal ranks above the service that opens it", async () => {
  const own = Number(fs.readFileSync("/proc/self/oom_score_adj", "utf8"))
  const terminal = spawn("sh", ["-c", "read _; cat /proc/$$/oom_score_adj"], {
    name: "xterm-256color",
    cwd: os.tmpdir(),
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
  })
  let said = ""
  terminal.onData((data) => void (said += data))
  const ended = new Promise((resolve) => terminal.onExit(resolve))
  terminal.write("\n")
  await ended
  expect(said.trim().split(/\s+/).at(-1)).toBe(String(Math.max(own, OomRank.COMMAND)))
  expect(Number(fs.readFileSync("/proc/self/oom_score_adj", "utf8"))).toBe(own)
})
