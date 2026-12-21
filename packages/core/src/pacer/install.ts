export * as PacerInstall from "./install.js"

import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Context, Effect, Layer } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"

// The install a request comes from (CPP's CLIENT-GUIDE, `X-Pacer-Install`; CPP's MEMORY.md, "One chat, two installs"):
// one id per openforge home, the same for all its chats, sent on every request to CPP, so that CPP tells two homes
// apart that send the same chat (a chat copied to a second home and still open in the first), gives its news to the
// home of its latest turn alone, and judges each home's turns against its own for the cache. The id is kept in the
// home's data folder with the folder and the machine it was made for: a home copied to another folder or machine is
// another install, so the copy makes an id of its own instead of sending the first home's.

/** The file in the data folder that keeps the id. */
export const FILE = "pacer-install.json"

/** What the file keeps: the id, and the data folder and machine it was made for. */
export interface Kept {
  readonly id: string
  readonly data: string
  readonly machine: string
}

/** This machine: its machine id where the system keeps one, else its host name. */
export function machine(): string {
  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const id = fs.readFileSync(file, "utf8").trim()
      if (id) return id
    } catch {}
  }
  return os.hostname()
}

/**
 * The id of the home whose data folder is `data` on machine `here`: the kept one when it was made for this folder and
 * machine, else a new one, kept for them. A file that can't be read or written gives a new id for this run.
 */
export function load(data: string, here: string): string {
  const file = path.join(data, FILE)
  try {
    const kept = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Kept>
    if (typeof kept.id === "string" && kept.id && kept.data === data && kept.machine === here) return kept.id
  } catch {}
  const made: Kept = { id: randomUUID(), data, machine: here }
  try {
    fs.mkdirSync(data, { recursive: true })
    const temporary = `${file}.${process.pid}.tmp`
    fs.writeFileSync(temporary, JSON.stringify(made) + "\n")
    fs.renameSync(temporary, file)
  } catch {}
  return made.id
}

export interface Interface {
  /** This home's install id. */
  readonly id: string
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerInstall") {}

export const layer = Layer.effect(
  Service,
  Effect.sync(() => Service.of({ id: load(path.resolve(Global.Path.data), machine()) })),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [] })
