import { workerData } from "node:worker_threads"
import { EnvFolders } from "@opencode/core/pacer/env-folders"

// The thread that looks for .env files (pacer/env-worker.ts) on a disk that doesn't answer: listing a folder whose path
// holds `held` stands still until the test lets it go on. `gate`: whether one stands there, and whether they may go on.

const { gate, held } = workerData as { readonly gate: Int32Array; readonly held: string }
const { list } = EnvFolders.held
Object.assign(EnvFolders.held, {
  list: (folder: string) => {
    if (folder.includes(held)) {
      Atomics.store(gate, 0, 1)
      Atomics.wait(gate, 1, 0)
    }
    return list(folder)
  },
})
await import("@opencode/core/pacer/env-worker")
