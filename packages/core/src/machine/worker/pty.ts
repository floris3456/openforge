export * as WorkerPty from "./pty.js"

import { spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { MachinePlacePath } from "../place-path.js"
import { WorkerPaths } from "./paths.js"

// The TUI's terminals on this machine: the terminal program a service runs for its own terminals (opencode-pty), run
// here and owned by this daemon, so they outlive the link and the service as the daemon's processes do. The service
// talks to it through the link (`x-socket`), as its own talks to the local one; it never owns it, so a lost link can't
// stop it. Plain Node, as the rest of the daemon.

/** How often, with no link, the daemon asks whether a terminal still runs; with none it stops the program. */
const IDLE_CHECK = 30_000
/** How long the program has to write its registration. */
const READY = 5_000

export interface Interface {
  /** The program's registration (its socket and token, as JSON); started first when `start`, else "" if none runs. */
  readonly registration: (start: boolean) => Promise<string>
  /** The socket a link may open: the running program's only. */
  readonly socket: () => string | undefined
  /** Whether a program runs, owned by this daemon. */
  readonly running: () => boolean
  /** Told whether a link is up: without one, a program with no running terminal is stopped. */
  readonly linked: (up: boolean) => void
  readonly stop: () => void
}

interface Owned {
  readonly text: string
  readonly socket: string
  readonly token: string
  readonly owner: net.Socket
}

export const make = (options: { readonly changed: () => void }): Interface => {
  let owned: Owned | undefined
  let starting: Promise<Owned> | undefined
  let timer: ReturnType<typeof setInterval> | undefined

  const release = () => {
    if (!owned) return
    owned.owner.destroy()
    owned = undefined
    options.changed()
  }

  const start = async (): Promise<Owned> => {
    const { resolveBinary } = await import("#persistent-pty-binary")
    const executable = await resolveBinary(path.join(MachinePlacePath.workerData(os.homedir()), "bin"))
    const root = path.join(WorkerPaths.directory(), "pty")
    fs.mkdirSync(root, { recursive: true, mode: 0o700 })
    const name = crypto.randomUUID()
    const child = spawn(executable, ["daemon", "--runtime-dir", root, "--name", name], {
      detached: true,
      stdio: "ignore",
    })
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve)
      child.once("error", reject)
    })
    child.unref()
    const file = path.join(root, name, "service.json")
    const deadline = Date.now() + READY
    while (Date.now() < deadline && child.exitCode === null) {
      const text = await fs.promises.readFile(file, "utf8").catch(() => undefined)
      const value = text === undefined ? undefined : parse(text)
      if (text && value) {
        const owner = await own(value.socket, value.token, value.instance_id).catch((error: unknown) => {
          child.kill("SIGTERM")
          throw error
        })
        const entry: Owned = { text, socket: value.socket, token: value.token, owner }
        owner.once("close", () => {
          if (owned === entry) release()
        })
        return entry
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    child.kill("SIGTERM")
    throw new Error("the terminal program did not become ready")
  }

  const check = async () => {
    const current = owned
    if (!current) return
    const listed = await exchange(current.socket, current.token, { op: "list" }).catch(() => undefined)
    if (owned !== current || listed?.type !== "processes") return
    const processes = Array.isArray(listed.processes) ? listed.processes : []
    if (processes.some((process: { lifecycle?: { status?: string } }) => process.lifecycle?.status === "running"))
      return
    await exchange(current.socket, current.token, { op: "shutdown" }).catch(() => undefined)
    if (owned === current) release()
  }

  return {
    registration: async (wanted) => {
      if (owned) return owned.text
      if (!wanted) return ""
      starting ??= start().finally(() => (starting = undefined))
      const entry = await starting
      owned = entry
      options.changed()
      return entry.text
    },
    socket: () => owned?.socket,
    running: () => owned !== undefined,
    linked: (up) => {
      if (timer) clearInterval(timer)
      timer = undefined
      if (up) return
      timer = setInterval(() => void check(), IDLE_CHECK)
      timer.unref()
    },
    stop: () => {
      if (timer) clearInterval(timer)
      timer = undefined
      release()
    },
  }
}

const parse = (text: string) => {
  const value: unknown = (() => {
    try {
      return JSON.parse(text)
    } catch {
      return undefined
    }
  })()
  if (!value || typeof value !== "object") return undefined
  const { socket, token, instance_id } = value as Record<string, unknown>
  return typeof socket === "string" && typeof token === "string" && typeof instance_id === "string"
    ? { socket, token, instance_id }
    : undefined
}

/** The ownership connection the program needs within five seconds of starting; it stops when the connection does. */
const own = (socket: string, token: string, instance: string) =>
  new Promise<net.Socket>((resolve, reject) => {
    const connection = net.createConnection({ path: socket })
    const frames = framer()
    connection.once("error", reject)
    connection.once("connect", () => connection.write(frame({ token, request: { op: "own", instance_id: instance } })))
    connection.on("data", (chunk: Buffer) => {
      const answer = frames(chunk)[0]
      if (!answer) return
      connection.removeAllListeners("data")
      const response = JSON.parse(answer.toString("utf8"))
      if (response.type !== "owned") {
        connection.destroy()
        return reject(new Error(response.message ?? "the terminal program refused its owner"))
      }
      connection.removeListener("error", reject)
      connection.on("error", () => connection.destroy())
      connection.unref()
      resolve(connection)
    })
  })

/** One request on its own connection, as the service's client sends them. */
const exchange = (socket: string, token: string, request: object) =>
  new Promise<Record<string, unknown>>((resolve, reject) => {
    const connection = net.createConnection({ path: socket })
    const frames = framer()
    const timeout = setTimeout(() => {
      connection.destroy()
      reject(new Error("the terminal program did not answer"))
    }, READY)
    connection.once("error", (error) => {
      clearTimeout(timeout)
      reject(error)
    })
    connection.once("connect", () => connection.write(frame({ token, request })))
    connection.on("data", (chunk: Buffer) => {
      const answer = frames(chunk)[0]
      if (!answer) return
      clearTimeout(timeout)
      connection.destroy()
      resolve(JSON.parse(answer.toString("utf8")))
    })
  })

const frame = (value: unknown) => {
  const payload = Buffer.from(JSON.stringify(value))
  const output = Buffer.allocUnsafe(payload.length + 4)
  output.writeUInt32BE(payload.length)
  payload.copy(output, 4)
  return output
}

const framer = () => {
  let pending: Buffer = Buffer.alloc(0)
  return (chunk: Buffer) => {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk])
    const frames: Buffer[] = []
    while (pending.length >= 4 && pending.length >= pending.readUInt32BE(0) + 4) {
      const length = pending.readUInt32BE(0)
      frames.push(pending.subarray(4, length + 4))
      pending = pending.subarray(length + 4)
    }
    return frames
  }
}
