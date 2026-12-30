import { workerData } from "node:worker_threads"
import { disk } from "@opencode/core/media/archive-worker"

// The thread that reads a picture's second folder (media/archive-worker.ts) on a disk that doesn't answer: while `gate`'s
// first number is 1 each read stands still. The second counts those that began.

const { gate } = workerData as { readonly gate: Int32Array }
const { read } = disk
disk.read = (file) => {
  Atomics.add(gate, 1, 1)
  Atomics.wait(gate, 0, 1)
  return read(file)
}
