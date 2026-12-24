// The exit code of `kill <argv[2]>` under the runner's filter, by each way this process can start a command.
import { spawnSync } from "node:child_process"
import { isMainThread, Worker, workerData } from "node:worker_threads"
import { installFilterOnThreads, noNewPrivileges } from "@opencode/sandbox/native.bun"
import { Seccomp } from "@opencode/sandbox/seccomp"

const kill = ["/bin/sh", "-c", `kill ${isMainThread ? process.argv[2] : workerData} 2>/dev/null`]

/** A thread that is there once this resolves; it runs the command when it is told to. */
async function thread() {
  const worker = new Worker(import.meta.filename, { workerData: process.argv[2] })
  await new Promise((resolve) => worker.once("message", resolve))
  return async () => {
    const code = new Promise((resolve) => worker.once("message", resolve))
    worker.postMessage("go")
    return code.finally(() => worker.terminate())
  }
}

if (isMainThread) {
  const before = await thread()
  noNewPrivileges()
  installFilterOnThreads(Seccomp.signals([Number(process.argv[2])]))
  const after = await thread()
  console.log(
    JSON.stringify({
      "Bun.spawn": await Bun.spawn(kill).exited,
      "Bun.spawnSync": Bun.spawnSync(kill).exitCode,
      "node:child_process": spawnSync(kill[0]!, kill.slice(1)).status,
      "a thread from before": await before(),
      "a thread from after": await after(),
    }),
  )
} else {
  const { parentPort } = await import("node:worker_threads")
  parentPort!.once("message", () => parentPort!.postMessage(Bun.spawnSync(kill).exitCode))
  parentPort!.postMessage("ready")
}
