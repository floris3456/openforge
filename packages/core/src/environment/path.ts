export * as EnvironmentPath from "./path.js"

import { Effect, Schema } from "effect"
import { Machines } from "../machine/machines.js"
import { Workspace } from "../workspace.js"
import { Environment } from "./index.js"

export interface Parsed {
  readonly environment: Environment.ID
  /** The rest as written, `/...`, `~...`, or a drive or backslash path: locating a path owner checks and normalizes it. */
  readonly path: string
}

export class NotAbsolute extends Schema.TaggedError<NotAbsolute>()("Machine.NotAbsolute", {
  machine: Environment.ID,
  /** The machine runs Windows, where an absolute path starts at a drive. */
  windows: Schema.optionalKey(Schema.Boolean),
}) {
  override get message() {
    const absolute = this.windows ? `${this.machine}:C:\\…` : `${this.machine}:/…`
    return `Machine paths are absolute or start with ~/: write ${absolute} or ${this.machine}:~/… (for a local folder with that name, start with ./)`
  }
}

/**
 * openforge: a chat on a machine named the computer openforge runs on, which the install's config hasn't opened to it
 * (`MachineServerAccess`): a `local:` path, a change in openforge's own folders there, or a read there of a file
 * openforge didn't hand to it.
 */
export class ServerClosed extends Schema.TaggedError<ServerClosed>()("Machine.ServerClosed", {
  machine: Schema.String,
  kind: Schema.Literals(["local", "change", "read", "home"]),
  /** For `home`: the chat's home folder, and the folder on the machine it stands for. */
  home: Schema.optionalKey(Schema.String),
  place: Schema.optionalKey(Schema.String),
}) {
  override get message() {
    const opens = `The install's config opens it with "machines": { "server_access": true }.`
    if (this.kind === "home")
      return `This chat's home ${this.home} stands for ${this.place}: on the computer openforge runs on, its tools reach only that folder, the machines and the files openforge hands it. ${opens}`
    if (this.kind === "change")
      return `This chat works on ${this.machine}: it may read the files openforge hands it in its own folders on the computer openforge runs on, but not change them. ${opens}`
    if (this.kind === "read")
      return `This chat works on ${this.machine}, so openforge's own folders on the computer openforge runs on are closed to it, apart from the files openforge hands it. ${opens}`
    return `This chat works on ${this.machine}, so the computer openforge runs on (local:) is closed to its tools. ${opens}`
  }
}

/**
 * openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 9): a path in a home that stands for a folder on
 * a machine, which the home doesn't hold: the code is in that folder.
 */
export class NotHere extends Schema.TaggedError<NotHere>()("Machine.NotHere", { place: Schema.String }) {
  override get message() {
    return `The code isn't here: this is the home of ${this.place}. Enter it to work on the code: enter ${this.place}.`
  }
}

const isEnvironmentPrefix = (name: string) =>
  name === Environment.localID || Workspace.isID(name) || Schema.is(Machines.Name)(name)

/** Splits `env:rest` at a name an environment could have (local, workspace ID, or machine name). */
const split = (text: string): Parsed | undefined => {
  const colon = text.indexOf(":")
  if (colon <= 0) return
  const environment = text.slice(0, colon)
  if (!isEnvironmentPrefix(environment)) return
  return { environment: Environment.ID.make(environment), path: text.slice(colon + 1) }
}

// A machine may be Windows, so a drive or backslash path there (`win:C:\…`, `win:\\server\…`) is read as its own
// and locating it checks it by the machine's rules. On a Windows host a drive path is rooted too (`local:C:\…`). A
// workspace sandbox and any other host resolve one as relative, so it stays refused there.
const rooted = (named: Parsed) =>
  named.path.startsWith("/") ||
  named.path.startsWith("~") ||
  (Schema.is(Machines.Name)(named.environment) && /^(?:[A-Za-z]:[\\/]|\\)/.test(named.path)) ||
  (named.environment === Environment.localID && process.platform === "win32" && /^[A-Za-z]:[\\/]/.test(named.path))

/**
 * Splits `local:/a`, `gpu:/work/a`, `gpu:~/a`, `win:C:\a`, or `wrk_...:/workspace` into an environment and the rest.
 * A bare Windows drive (`C:\a`) or any URL (`skill://`, `https://`) is not an environment path.
 */
export const parse = (text: string): Parsed | undefined => {
  const named = split(text)
  if (!named || !rooted(named) || named.path.startsWith("//")) return
  return named
}

/**
 * Reads text someone typed: an environment path, or nothing when it is a plain path in the current environment.
 * Non-rooted `name:relative` text is refused for reserved environment prefixes (`local:`, `wrk_...:`) and
 * known paired machines so typos never silently misroute to another environment's relative path.
 */
export const typed = Effect.fnUntraced(function* (text: string, has: (id: Environment.ID) => Effect.Effect<boolean>) {
  const parsed = parse(text)
  if (parsed) return parsed
  const named = split(text)
  if (!named || rooted(named)) return
  if (yield* has(named.environment)) return yield* new NotAbsolute({ machine: named.environment })
})

/** An environment path's text: what `parse` reads back. */
export const format = (environment: Environment.ID, path: string) => `${environment}:${path}`

/** A local path's text, kept from reading as an environment path via a leading `./`. */
export const local = (path: string) => (parse(path) ? `./${path}` : path)
