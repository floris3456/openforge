// Preloaded into the TUI (`bun --preload lag.ts`): writes every stall of the main thread of 20 ms or more past a
// 5 ms timer to $LAG_LOG, one JSON line each: when it ended (epoch ms) and how long the thread was held.
import { appendFileSync } from "node:fs"

const log = process.env.LAG_LOG
if (log) {
  // Lines up the CPU profile's clock with the wall clock.
  appendFileSync(
    log,
    JSON.stringify({ anchor: Date.now(), now: performance.now(), origin: performance.timeOrigin }) + "\n",
  )
  let last = performance.now()
  setInterval(() => {
    const now = performance.now()
    const held = now - last - 5
    if (held >= 20) appendFileSync(log, JSON.stringify({ at: Date.now(), held: Math.round(held) }) + "\n")
    last = now
  }, 5).unref()
}
