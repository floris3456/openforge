import { afterEach, expect, test } from "bun:test"
import fs from "node:fs"
import { launchService } from "../src/service-launch"

const linux = process.platform === "linux"
const own = linux ? Number(fs.readFileSync("/proc/self/oom_score_adj", "utf8")) : 0
afterEach(() => {
  if (linux) fs.writeFileSync("/proc/self/oom_score_adj", String(own))
})

/** What a service started by a process of rank `rank` says of itself and of the shell that waits for it. */
async function ranks(rank: number) {
  fs.writeFileSync("/proc/self/oom_score_adj", String(rank))
  const service = launchService(
    "sh",
    ["-c", 'cat /proc/$$/oom_score_adj /proc/$PPID/oom_score_adj >&2; echo "${__rank-none}" >&2'],
    { ...process.env, SERVICE_TEST: "1" },
  )
  const said: string[] = []
  service.launcher.stderr?.setEncoding("utf8").on("data", (text: string) => void said.push(text))
  await new Promise((resolve) => service.launcher.once("close", resolve))
  return said.join("").trim().split("\n")
}

// An upgrade begun from a chat's command starts the next service from that command, whose rank it would keep: the kernel
// would then end the service as readily as a command when memory runs out.
test.skipIf(!linux || own >= 500)(
  "a service started from a command gives up its rank, never one set on purpose",
  async () => {
    expect(await ranks(500)).toEqual(["0", "0", "none"])
    expect(await ranks(700)).toEqual(["700", "700", "none"])
  },
)
