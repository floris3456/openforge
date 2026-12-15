// Preloaded into the TUI (`bun --preload lag.ts`). It writes to $LAG_LOG, one JSON line each:
// - every hold of the main thread of 20 ms or more past a 5 ms timer: when it ended (epoch ms) and how long it held;
// - every second, the process's CPU time so far (ms) and its memory (resident and JS heap, MB);
// - when the file `$LAG_LOG.gc` appears: a full garbage collection, then the memory after it, and the file goes.
import { appendFileSync, existsSync, rmSync } from "node:fs"

const log = process.env.LAG_LOG
const mb = (bytes: number) => Math.round(bytes / 1048576)
const memory = () => {
  const usage = process.memoryUsage()
  return { rss: mb(usage.rss), heap: mb(usage.heapUsed) }
}
if (log) {
  const write = (line: object) => appendFileSync(log, JSON.stringify(line) + "\n")
  // Lines up the CPU profile's clock with the wall clock.
  write({ anchor: Date.now(), now: performance.now(), origin: performance.timeOrigin })
  let last = performance.now()
  setInterval(() => {
    const now = performance.now()
    const held = now - last - 5
    if (held >= 20) write({ at: Date.now(), held: Math.round(held) })
    last = now
  }, 5).unref()
  setInterval(() => {
    const cpu = process.cpuUsage()
    write({ sample: Date.now(), cpu: Math.round((cpu.user + cpu.system) / 1000), ...memory() })
    if (!existsSync(`${log}.gc`)) return
    Bun.gc(true)
    write({ gc: Date.now(), ...memory() })
    rmSync(`${log}.gc`)
  }, 1000).unref()
}
