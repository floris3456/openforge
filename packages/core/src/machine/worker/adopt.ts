export * as WorkerAdopt from "./adopt.js"

import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import type { FromWorkerAny, ToWorkerAny } from "../extension.js"
import type { Hello, ProcessID } from "../wire.js"
import { WorkerFrames } from "./frames.js"
import { WorkerPaths } from "./paths.js"

// openforge: the commands an earlier release's daemon still runs for this service. Each release brings its own worker,
// so after an upgrade the service links to a new daemon while the earlier one runs on with its processes. Asked for
// them by id (`x-adopt`), this daemon connects to the earlier one as its link and relays: the earlier daemon serves
// them until they end, and this one passes on what the service sends for them and what comes back. Plain Node, as the
// daemon is.

export type Listed = Hello["processes"][number]

/** How long an earlier daemon has to say hello once connected. */
const HELLO_WAIT = 3_000

/**
 * A per-service daemon's socket ends in 12 hex characters (`WorkerPaths.files`): its service's key, or after it, its
 * machine's.
 */
const PER_SERVICE = /-[0-9a-f]{12}\.sock$/

interface Relay {
  readonly file: string
  readonly socket: net.Socket
  /** The earlier daemon's hello: the processes it held when this one connected. It starts no new ones. */
  readonly hello: Hello
  /** The processes taken up from it. */
  readonly ids: Set<ProcessID>
}

interface Adopted {
  readonly relay: Relay
  listed: Listed
  /** Attached on the current link: what the earlier daemon sends for it is passed on. */
  attached: boolean
}

export interface Options {
  /** The folder of this user's daemons (`WorkerPaths.directory`). */
  readonly directory: string
  /** This daemon's own socket, never taken for an earlier one. */
  readonly own?: string
  /** This daemon's service: the earlier daemons of the same service are the ones looked through. */
  readonly service?: string
  /** This daemon's machine in that service: another machine's daemons are never looked through. */
  readonly machine?: string
  /** Sends a message on this daemon's link. */
  readonly emit: (message: FromWorkerAny) => void
  /** Told whenever whether anything is taken up may have changed. */
  readonly changed: () => void
}

export interface Interface {
  /**
   * Takes up those of `ids` an earlier daemon runs: first the same machine's, then the same service's from releases
   * with one daemon per service, then those of releases before workers were per service (whose daemon every service of
   * this user shared). Answers what it found, as a hello lists it.
   */
  readonly adopt: (ids: ReadonlyArray<ProcessID>) => Promise<ReadonlyArray<Listed>>
  /** Passes a message for a process taken up to the daemon that runs it; false when the message is not for one. */
  readonly forward: (message: ToWorkerAny) => boolean
  /** The processes taken up and not yet released, for a hello. */
  readonly listed: () => ReadonlyArray<Listed>
  /** The link changed: nothing is attached until the service attaches again. */
  readonly linked: () => void
  readonly size: () => number
  /** Lets go of every earlier daemon; what they run goes on. */
  readonly stop: () => void
}

export const make = (options: Options): Interface => {
  const relays = new Map<string, Relay>()
  const adopted = new Map<ProcessID, Adopted>()
  // One adoption at a time: two connecting to the same earlier daemon would take its link from each other.
  let queue: Promise<unknown> = Promise.resolve()

  const candidates = () => {
    const names = attempt(() => fs.readdirSync(options.directory)) ?? []
    const sockets = names
      .filter((name) => name.endsWith(".sock"))
      .map((name) => path.join(options.directory, name))
      .filter((file) => file !== options.own)
    // The same machine's first, then those of releases with one daemon per service (whose daemon every machine of
    // that service shared), then those of releases before workers were per service.
    const service = options.service
    const same = service
      ? [...new Set([WorkerPaths.key(service, options.machine), service])].flatMap((key) =>
          sockets.filter((file) => file.endsWith(`-${key}.sock`)),
        )
      : []
    return [...same, ...sockets.filter((file) => !PER_SERVICE.test(path.basename(file)))]
  }

  const open = (file: string) =>
    new Promise<Relay | undefined>((resolve) => {
      const socket = net.connect(file)
      const frames = WorkerFrames.framer()
      let relay: Relay | undefined
      const timer = setTimeout(() => socket.destroy(), HELLO_WAIT)
      socket.on("data", (chunk: Buffer) => {
        const received = frames(chunk)
        if (!received) return socket.destroy()
        for (const frame of received) {
          const message = parse(frame)
          if (!message) return socket.destroy()
          if (relay) {
            receive(relay, message)
            continue
          }
          if (message.type !== "hello" || !Array.isArray(message.processes)) return socket.destroy()
          clearTimeout(timer)
          relay = { file, socket, hello: message as unknown as Hello, ids: new Set() }
          resolve(relay)
        }
      })
      socket.on("error", () => socket.destroy())
      socket.on("close", () => {
        clearTimeout(timer)
        if (relay) return closed(relay)
        resolve(undefined)
      })
    })

  // What the earlier daemon sends for a process taken up: its output (bytes back from base64), its end, a failed
  // attach or kill, a stdin's answer. Its state is kept for the next hello.
  const receive = (relay: Relay, message: Record<string, unknown>) => {
    const entry = typeof message.id === "string" ? adopted.get(message.id as ProcessID) : undefined
    if (!entry || entry.relay !== relay || message.type === "started") return
    if (message.type === "output" && typeof message.data === "string") {
      const data = new Uint8Array(Buffer.from(message.data, "base64"))
      entry.listed = { ...entry.listed, bytes: Math.max(entry.listed.bytes, Number(message.offset) + data.length) }
      if (entry.attached) options.emit({ ...message, data } as unknown as FromWorkerAny)
      return
    }
    if (message.type === "exit") {
      const bytes = Number(message.bytes)
      entry.listed =
        message.code === null
          ? {
              id: entry.listed.id,
              pid: entry.listed.pid,
              bytes,
              state: "exited",
              code: null,
              signal: String(message.signal),
            }
          : { id: entry.listed.id, pid: entry.listed.pid, bytes, state: "exited", code: Number(message.code) }
      if (!entry.attached) return
    }
    options.emit(message as unknown as FromWorkerAny)
  }

  // The earlier daemon went (it stopped, or another link took it): what it ran can no longer be followed from here.
  const closed = (relay: Relay) => {
    if (relays.get(relay.file) === relay) relays.delete(relay.file)
    for (const id of relay.ids) {
      const entry = adopted.get(id)
      if (!entry || entry.relay !== relay) continue
      adopted.delete(id)
      if (entry.listed.state === "running")
        options.emit({
          type: "failed",
          id,
          request: "attach",
          message: "the worker of an earlier release that ran it stopped",
        })
    }
    options.changed()
  }

  const claim = (relay: Relay, wanted: Set<ProcessID>, found: Listed[]) => {
    for (const listed of relay.hello.processes) {
      if (!wanted.has(listed.id) || adopted.has(listed.id)) continue
      wanted.delete(listed.id)
      relay.ids.add(listed.id)
      adopted.set(listed.id, { relay, listed, attached: false })
      found.push(listed)
    }
  }

  const take = async (ids: ReadonlyArray<ProcessID>) => {
    const found: Listed[] = []
    const wanted = new Set<ProcessID>()
    for (const id of ids) {
      const entry = adopted.get(id)
      if (entry) found.push(entry.listed)
      else wanted.add(id)
    }
    for (const file of candidates()) {
      if (wanted.size === 0) break
      const known = relays.get(file)
      if (known) {
        claim(known, wanted, found)
        continue
      }
      const relay = await open(file)
      if (!relay) continue
      relays.set(file, relay)
      claim(relay, wanted, found)
      if (relay.ids.size > 0) continue
      // Nothing of this service's there: its link is given back at once.
      relays.delete(file)
      relay.socket.end()
    }
    options.changed()
    return found
  }

  const letGo = (relay: Relay) => {
    if (relay.ids.size > 0) return
    relays.delete(relay.file)
    relay.socket.end()
  }

  return {
    adopt: (ids) => {
      const run = queue.then(() => take(ids))
      queue = run.catch(() => undefined)
      return run
    },
    forward: (message) => {
      if (!("id" in message) || typeof message.id !== "string") return false
      const entry = adopted.get(message.id as ProcessID)
      if (!entry) return false
      if (message.type === "attach") entry.attached = true
      else if (
        message.type !== "kill" &&
        message.type !== "stdin" &&
        message.type !== "resize" &&
        message.type !== "release"
      )
        return false
      if (!entry.relay.socket.destroyed) entry.relay.socket.write(WorkerFrames.frame(message))
      if (message.type === "release") {
        adopted.delete(message.id as ProcessID)
        entry.relay.ids.delete(message.id as ProcessID)
        letGo(entry.relay)
        options.changed()
      }
      return true
    },
    listed: () => [...adopted.values()].map((entry) => entry.listed),
    linked: () => {
      for (const entry of adopted.values()) entry.attached = false
    },
    size: () => adopted.size,
    stop: () => {
      const open = [...relays.values()]
      relays.clear()
      adopted.clear()
      open.forEach((relay) => relay.socket.destroy())
    },
  }
}

const parse = (frame: Uint8Array): Record<string, unknown> | undefined => {
  const parsed = attempt(() =>
    JSON.parse(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength).toString("utf8")),
  )
  return parsed && typeof parsed === "object" && typeof parsed.type === "string" ? parsed : undefined
}

const attempt = <A>(run: () => A): A | undefined => {
  try {
    return run()
  } catch {
    return undefined
  }
}
