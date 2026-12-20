export * as WorkerStdio from "./stdio.js"

import { spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { WorkerPaths } from "./paths.js"

/** How long a link waits for the daemon it started to listen. */
const START_DEADLINE = 10_000
const RETRY = 20

/**
 * `openforge worker stdio --for <service> --machine <name>`: one link's process. Connects its stdin and stdout to the
 * daemon of this release, that service and that machine, starting it detached when none answers, and ends when either side does: the daemon, and
 * what it runs, outlive it. `self` starts this openforge (`[binary]`, or `[bun, entrypoint]` from source).
 */
export const main = async (input: {
  readonly version: string
  readonly service: string
  /** openforge: the machine's name in that service, handed to the daemon it starts. */
  readonly machine?: string
  readonly self: ReadonlyArray<string>
}) => {
  const paths = WorkerPaths.files(input.version, input.service, input.machine)
  const socket = (await connect(paths.socket)) ?? (await launch(input, paths))
  if (!socket) {
    process.stderr.write(`openforge worker: the daemon did not start; see ${paths.log}\n`)
    return 1
  }
  return new Promise<number>((resolve) => {
    const done = () => resolve(0)
    socket.once("close", done)
    socket.once("error", () => socket.destroy())
    process.stdin.once("end", () => socket.end())
    process.stdin.once("error", () => socket.destroy())
    process.stdout.once("error", () => socket.destroy())
    process.stdin.pipe(socket)
    socket.pipe(process.stdout)
  })
}

const connect = (file: string) =>
  new Promise<net.Socket | undefined>((resolve) => {
    const socket = net.connect(file)
    socket.once("connect", () => resolve(socket))
    socket.once("error", () => resolve(undefined))
  })

const launch = async (input: Parameters<typeof main>[0], paths: ReturnType<typeof WorkerPaths.files>) => {
  fs.mkdirSync(path.dirname(paths.log), { recursive: true, mode: 0o700 })
  // A start begins the log anew once it is past 1 MiB, as the tool runner's does.
  if ((fs.statSync(paths.log, { throwIfNoEntry: false })?.size ?? 0) > 1024 * 1024) fs.rmSync(paths.log)
  const log = fs.openSync(paths.log, "a", 0o600)
  const [command, ...args] = input.self
  spawn(
    command,
    [...args, "worker", "serve", "--for", input.service, ...(input.machine ? ["--machine", input.machine] : [])],
    {
      detached: true,
      stdio: ["ignore", log, log],
    },
  ).unref()
  fs.closeSync(log)
  const deadline = Date.now() + START_DEADLINE
  while (Date.now() < deadline) {
    const socket = await connect(paths.socket)
    if (socket) return socket
    await new Promise((resolve) => setTimeout(resolve, RETRY))
  }
  return undefined
}
