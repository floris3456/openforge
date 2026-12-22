export * as WorkerRecord from "./record.js"

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { MachinePlacePath } from "../place-path.js"
import { WorkerPaths } from "./paths.js"

// openforge: what a machine's worker leaves on the machine about itself: the service it is for, the machine's name
// there, and which daemon it is. A CLI run there, by whichever shell, reads it, asks the service which daemon serves
// that name and compares the two, so it names its folders on this machine and never on another. The record outlives the
// daemon: its name is then what the CLI asks for, and the service's link starts a new daemon with a record of its own.
// Plain Node, as the daemon is.

export interface Info {
  /** The service's key, as `openforge worker serve --for` gives it. */
  readonly service: string
  /** The machine's name in that service. */
  readonly machine: string
  /** The daemon that wrote it, as its hello names it. */
  readonly instance: string
  /** The computer it was written on: a home folder may be shared between several. */
  readonly host: string
  readonly pid: number
}

/** In the user's home, which outlasts a restart; the temp folder of the daemon's socket may not. */
export const directory = () => path.join(MachinePlacePath.workerData(os.homedir()), "machines")

/** Leaves the record of the daemon of `version`, and clears those that ended daemons for the same machine left here. */
export const write = (version: string, info: Pick<Info, "service" | "machine" | "instance">) => {
  const folder = directory()
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  const name = `${version}-${WorkerPaths.key(info.service, info.machine)}`.replace(/[^A-Za-z0-9._-]/g, "_")
  const file = path.join(folder, `${name}.json`)
  const part = `${file}.${process.pid}.part`
  fs.writeFileSync(part, JSON.stringify({ ...info, host: os.hostname(), pid: process.pid } satisfies Info), {
    mode: 0o600,
  })
  fs.renameSync(part, file)
  for (const other of stored())
    if (
      other.file !== file &&
      other.info.service === info.service &&
      other.info.machine === info.machine &&
      other.info.host === os.hostname() &&
      !running(other.info.pid)
    )
      fs.rmSync(other.file, { force: true })
}

/** The records written on this computer for this user. */
export const read = (): ReadonlyArray<Info> =>
  stored()
    .map((entry) => entry.info)
    .filter((info) => info.host === os.hostname())

const stored = () => {
  const folder = directory()
  return names(folder).flatMap((name) => {
    const file = path.join(folder, name)
    const info = name.endsWith(".json") ? parse(file) : undefined
    return info ? [{ file, info }] : []
  })
}

const names = (folder: string) => {
  try {
    return fs.readdirSync(folder)
  } catch {
    return []
  }
}

const parse = (file: string): Info | undefined => {
  try {
    const value = JSON.parse(fs.readFileSync(file, "utf8"))
    const texts = [value?.service, value?.machine, value?.instance, value?.host]
    return texts.every((text) => typeof text === "string" && text) && typeof value.pid === "number" ? value : undefined
  } catch {
    return undefined
  }
}

const running = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}
