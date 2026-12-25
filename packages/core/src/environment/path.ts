export * as EnvironmentPath from "./path.js"

import { Machine } from "@opencode/schema/machine"
import { Workspace } from "@opencode/schema/workspace"
import { Effect, Schema } from "effect"
import type { PlatformPath } from "node:path"
import { Environment } from "./index.js"

export interface Parsed {
  readonly environment: Environment.ID
  /** The rest as written, `/...`, `~...`, or a drive or backslash path: locating a path owner checks and normalizes it. */
  readonly path: string
}

/** No paired machine has this name; re-exported as `Machines.NotFound`. */
export class NotFound extends Schema.TaggedError<NotFound>()("Machines.NotFound", {
  machine: Environment.ID,
}) {
  override get message() {
    return `No machine named ${JSON.stringify(this.machine)}.`
  }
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

export class WindowsShareNotAllowed extends Schema.TaggedError<WindowsShareNotAllowed>()(
  "Machine.WindowsShareNotAllowed",
  {
    machine: Environment.ID,
    text: Schema.String,
  },
) {
  override get message() {
    return `Windows network shares and device paths are not read on machines: ${JSON.stringify(this.text)}. Write ${this.machine}:C:\\… or ${this.machine}:~/…`
  }
}

const isWorkspaceID = Schema.is(Workspace.ID)
const isMachineName = Schema.is(Machine.Name)

const isReservedPrefix = (name: string) => name === Environment.localID || isWorkspaceID(name)

const isEnvironmentPrefix = (name: string) => isReservedPrefix(name) || isMachineName(name)

// Machine-like prefixes (2+ chars, no path separators, including uppercase or underscore typos like `GPU:/work/x`)
// paired with a clearly rooted rest (excluding URLs `//...`) are refused by `typed` so typos never silently fall back
// to a local path under cwd.
const MACHINE_LIKE_PREFIX = /^[A-Za-z][A-Za-z0-9._-]{1,62}$/
const ROOTED_REST = /^(?:\/(?!\/)|~|[A-Za-z]:[\\/]|\\)/

/** Splits `prefix:rest` when the prefix has at least two characters (never a bare Windows drive such as `C:`). */
const splitColon = (text: string) => {
  const colon = text.indexOf(":")
  if (colon <= 1) return
  return { prefix: text.slice(0, colon), path: text.slice(colon + 1) }
}

// A machine may be Windows, so a drive or backslash path there (`win:C:\…`, `win:\\server\…`) is read as its own
// and locating it checks it by the machine's rules. On a Windows host a drive or UNC path is rooted too (`local:C:\…`,
// `local:\\server\…`). A workspace sandbox and any other host resolve one as relative, so it stays refused there.
const rooted = (named: Parsed) =>
  named.path.startsWith("/") ||
  named.path.startsWith("~") ||
  (isMachineName(named.environment) && /^(?:[A-Za-z]:[\\/]|\\)/.test(named.path)) ||
  (named.environment === Environment.localID &&
    process.platform === "win32" &&
    /^(?:[A-Za-z]:[\\/]|\\\\)/.test(named.path))

/**
 * Splits `local:/a`, `gpu:/work/a`, `gpu:~/a`, `win:C:\a`, or `wrk_...:/workspace` into an environment and the rest.
 * A bare Windows drive (`C:\a`) or any URL (`skill://`, `https://`) is not an environment path.
 */
export const parse = (text: string): Parsed | undefined => {
  const parts = splitColon(text)
  if (!parts || parts.path.startsWith("//") || !isEnvironmentPrefix(parts.prefix)) return
  const named = { environment: Environment.ID.make(parts.prefix), path: parts.path }
  return rooted(named) ? named : undefined
}

/**
 * Formats an addressable path or permission resource in `environment`. Windows drive paths use forward slashes to
 * match local Windows resources; UNC shares keep backslashes so `parse` reads them back (it rejects `://`).
 */
export const resource = (environment: Environment.ID, value: string, rules: PlatformPath) => {
  if (rules.sep !== "\\") return format(environment, value)
  const native = rules.normalize(value)
  return format(environment, /^[A-Za-z]:[\\/]/.test(native) ? native.replaceAll("\\", "/") : native)
}

/**
 * Reads text someone typed: an environment path, or nothing when it is a plain path in the current environment.
 * Non-rooted `name:relative` text is refused for reserved environment prefixes (`local:`, `wrk_...:`) and
 * known paired machines, and invalid/uppercase machine-like rooted prefixes (e.g. `GPU:/work/x`) are refused
 * so typos never silently resolve locally under cwd.
 */
export const typed = Effect.fnUntraced(function* (text: string, has: (id: Environment.ID) => Effect.Effect<boolean>) {
  const parts = splitColon(text)
  if (!parts || parts.path.startsWith("//")) return
  if (isEnvironmentPrefix(parts.prefix)) {
    const named = { environment: Environment.ID.make(parts.prefix), path: parts.path }
    if (rooted(named)) return named
    if (yield* has(named.environment)) return yield* new NotAbsolute({ machine: named.environment })
    return
  }
  if (MACHINE_LIKE_PREFIX.test(parts.prefix) && ROOTED_REST.test(parts.path))
    return yield* new NotFound({ machine: Environment.ID.make(parts.prefix) })
})

/** An environment path's text: what `parse` reads back. */
export const format = (environment: Environment.ID, path: string) => `${environment}:${path}`

export interface ResolvePrefixedInput<E = never> {
  readonly machine: Environment.ID
  readonly written: string
  readonly rules: PlatformPath
  /** Raw typed text used when rejecting Windows network shares or device paths. */
  readonly text?: string
  /** Resolves the target environment's home directory when `written` starts with `~` or `~/` (or `~\` on Windows). */
  readonly home?: Effect.Effect<string | undefined, E>
  /** Base directory for resolving relative paths when `requireAbsolute` is false. */
  readonly origin?: string
  /** Whether `written` (after `~` expansion) must be absolute under `rules`. Defaults to `true`. */
  readonly requireAbsolute?: boolean
  /** Reject Windows UNC shares (`\\server\share`) and device paths (`\\.\…`, `\\?\…`). Defaults to `false`. */
  readonly rejectWindowsShare?: boolean
}

/** Whether `written` requests home expansion under `rules` (`~`, `~/…`, and `~\…` on Windows). */
export const isHomePath = (written: string, rules: PlatformPath) =>
  written === "~" || written.startsWith("~/") || (rules.sep === "\\" && written.startsWith("~\\"))

/**
 * Expands a leading `~` (when supported by `rules` and `home`), validates Windows drive-root / absoluteness rules,
 * optionally refuses Windows UNC shares and device paths, and returns the resolved or normalized target path.
 */
export const resolvePrefixed = <E = never>(
  input: ResolvePrefixedInput<E>,
): Effect.Effect<string, NotAbsolute | WindowsShareNotAllowed | E> =>
  Effect.gen(function* () {
    const windows = input.rules.sep === "\\"
    const home = isHomePath(input.written, input.rules) && input.home ? yield* input.home : undefined
    const rooted = home !== undefined ? input.rules.join(home, input.written.slice(1)) : input.written
    // A UNC share (`\\server\share`, `\\?\UNC\…`) or a device path (`\\.\…`, `\\?\…`) is refused when requested:
    // reaching for a share signs the machine in to that server, which a path in a markdown image could name.
    if (input.rejectWindowsShare && windows && /^[\\/]{2}/.test(rooted))
      return yield* new WindowsShareNotAllowed({
        machine: input.machine,
        text: input.text ?? format(input.machine, input.written),
      })
    // A prefixed path must be absolute by its machine's own rules, or it would resolve against this server's working
    // directory (`gpu:C:/x` on a POSIX machine, `ghost:C:/x` on an unknown one) or the worker's current drive
    // (`win:/x`). On Windows only a drive with its root (`C:\`) or a whole UNC share is: a bare drive (`C:sub`)
    // is relative to that drive's own directory, wherever it is written.
    const winRoot = windows ? input.rules.parse(rooted).root.length : 0
    const absolute = windows ? winRoot > 2 : input.rules.isAbsolute(rooted)
    if (rooted.startsWith("~") || (input.requireAbsolute !== false && !absolute) || winRoot === 2)
      return yield* new NotAbsolute({ machine: input.machine, ...(windows ? { windows } : {}) })
    return input.origin !== undefined ? input.rules.resolve(input.origin, rooted) : input.rules.normalize(rooted)
  })

/** A local path's text, kept from reading as an environment path via a leading `./`. */
export const local = (path: string, options?: { readonly reservedOnly?: boolean }) => {
  const parsed = parse(path)
  if (!parsed) return path
  if (options?.reservedOnly && !isReservedPrefix(parsed.environment)) return path
  return `./${path}`
}
