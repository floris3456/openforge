import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ServiceRecorder } from "../src/service-recorder"

const linuxTest = process.platform === "linux" ? test : test.skip

test("names how the service before ended when it left no exit line", () => {
  const dead = Bun.spawnSync(["true"]).pid
  const line = (pid: number, event: string, text: string) => `2026-12-06T00:00:00.000Z ${pid} ${event}: ${text}`
  const start = line(dead, "start", "0.0.115: none registered")
  const self = line(1, "start", "0.0.116: none registered")

  expect(ServiceRecorder.ended(start, 1)).toEqual({
    pid: dead,
    text: "without an exit line or any after its start: a crash, an out-of-memory kill or a SIGKILL from outside (see the kernel's log)",
  })
  expect(
    ServiceRecorder.ended(
      [start, line(dead, "stall", "the event loop has not run for 5.0 s"), line(dead, "killing", "SIGKILL")].join("\n"),
      1,
    ),
  ).toEqual({ pid: dead, text: "without an exit line; its last line: killing: SIGKILL" })
  expect(ServiceRecorder.ended([start, line(dead, "exit", "code 0 after 5s up")].join("\n"), 1)).toBeUndefined()
  expect(ServiceRecorder.ended([start, line(dead, "ended", "without an exit line")].join("\n"), 1)).toBeUndefined()
  expect(ServiceRecorder.ended(line(process.pid, "start", "0.0.115: none registered"), 1)).toBeUndefined()
  expect(ServiceRecorder.ended(self, 1)).toBeUndefined()
  expect(ServiceRecorder.ended("", 1)).toBeUndefined()
})

linuxTest("records a stall of the event loop with what the main thread did", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "openforge-service-recorder-"))
  const file = path.join(directory, "service-record.log")
  const stop = ServiceRecorder.watch(file, 200)
  try {
    // The watcher starts on its own thread; give it the time to see the loop beat before the loop stops.
    await Bun.sleep(300)
    const before = process.cpuUsage()
    while (cpu(process.cpuUsage(before)) < 1_000_000) {}
    await resumed(file, 1)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000)
    const lines = await resumed(file, 2)

    const stalls = lines.filter((line) => line.includes(` ${process.pid} stall: `))
    expect(stalls, lines.join("\n")).toHaveLength(2)
    expect(stalls[0]).toContain("main thread R (computing")
    expect(stalls[1]).toContain("main thread S (asleep")
    const [computed, slept] = lines.flatMap((line) => {
      const match =
        / resumed: the event loop ran again after ([\d.]+) s; meanwhile the main thread used ([\d.]+) s CPU/.exec(line)
      return match ? [{ wall: Number(match[1]), cpu: Number(match[2]) }] : []
    })
    expect(computed!.wall).toBeGreaterThanOrEqual(0.9)
    expect(computed!.cpu).toBeGreaterThanOrEqual(0.8)
    expect(slept!.wall).toBeGreaterThanOrEqual(0.9)
    expect(slept!.cpu).toBeLessThan(0.3)
  } finally {
    await stop()
    await rm(directory, { recursive: true, force: true })
  }
})

test("names what the main thread ran in a stall", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "openforge-service-recorder-"))
  const file = path.join(directory, "service-record.log")
  const stop = ServiceRecorder.watch(file, 200)
  try {
    await Bun.sleep(300)
    spinWithoutYielding(800)
    const deadline = Date.now() + 10_000
    const line = await (async () => {
      while (Date.now() < deadline) {
        const found = (await readFile(file, "utf8").catch(() => ""))
          .split("\n")
          .find((line) => line.includes(` ${process.pid} stalled in: `))
        if (found) return found
        await Bun.sleep(50)
      }
      throw new Error("no stalled in line")
    })()
    expect(line).toMatch(/stalled in: \d+\.\d s, \d+ samples; \d+% /)
    expect(line).toContain("spinWithoutYielding test/service-recorder.test.ts:")
  } finally {
    await stop()
    await rm(directory, { recursive: true, force: true })
  }
})

function spinWithoutYielding(ms: number) {
  const end = performance.now() + ms
  while (performance.now() < end) {}
}

function cpu(usage: NodeJS.CpuUsage) {
  return usage.user + usage.system
}

async function resumed(file: string, count: number) {
  const deadline = Date.now() + 10_000
  while (true) {
    const lines = (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean)
    if (lines.filter((line) => line.includes(" resumed: ")).length >= count) return lines
    if (Date.now() >= deadline) throw new Error(`no ${count} resumed lines in: ${lines.join("\n")}`)
    await Bun.sleep(50)
  }
}
