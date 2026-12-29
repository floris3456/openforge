export * as Relay from "./relay"

import { Attention } from "@opencode/schema/attention"
import { Product } from "@opencode/schema/product"
import path from "node:path"
import { Option, Schema } from "effect"
import { errorMessage } from "../util/error"
import { Front } from "./front"

// `openforge notify <ssh-target>` and `notify --via <command>`: the player starts `openforge notify --relay` on the
// other machine. The relay follows its own service and writes what it gets to stdout, one JSON object per line, so no
// port is forwarded and the service's password stays on that machine. The relay ends when its stdin closes.

/** The line format; the relay's first line says which one it writes. */
export const VERSION = 1
/**
 * How often a relay says it is alive, so the player notices a connection that died without closing; the player says
 * so on the relay's stdin as often.
 */
export const ALIVE_MS = 15_000
/**
 * A relay whose player said it is there and then nothing for this long ends. Its stdin need not close when the player
 * goes: a `docker exec` can leave it open after its client ended, and such a relay ran on for days beside the next
 * one, which made the service count a player that was gone.
 */
export const PLAYER_QUIET_MS = 45_000
/** What the remote command writes to stderr when it finds no openforge. */
export const NOT_FOUND = `${Product.binary}-notify: ${Product.name} is not installed here`
// A custom sound file larger than this is not sent; the player plays the built-in sound instead.
const SOUND_FILE_LIMIT = 4 * 1024 * 1024

/** A custom sound file the TUI named, read by the relay and sent with the first occurrence that names it. */
const SoundFile = Schema.Union([
  Schema.Struct({ file: Schema.String, data: Schema.String }),
  Schema.Struct({ file: Schema.String, error: Schema.String }),
])

export const Line = Schema.Union([
  /** `at`: the relay's machine and home, `<host>:<home>`, by which `--find` knows whose service it follows. */
  Schema.Struct({ type: Schema.Literal("hello"), version: Schema.Number, at: Schema.optionalKey(Schema.String) }),
  /** For the person at the player: no service runs, the service went away. */
  Schema.Struct({ type: Schema.Literal("status"), text: Schema.String }),
  /** Only with --verbose. */
  Schema.Struct({ type: Schema.Literal("debug"), text: Schema.String }),
  /** The relay follows its service. */
  Schema.Struct({ type: Schema.Literal("following"), url: Schema.String, version: Schema.String }),
  /** From a player also with the name of its computer: `clipboard` when it can read that one's, `browser` when it can open an address there. */
  Schema.Struct({
    type: Schema.Literal("alive"),
    clipboard: Schema.optionalKey(Schema.String),
    browser: Schema.optionalKey(Schema.String),
  }),
  /** The service asks about the clipboard of the player's computer, and the player answers on its relay's stdin. */
  Schema.Struct({
    type: Schema.Literal("clipboard"),
    id: Schema.String,
    ask: Schema.Literals(["where", "content"]),
  }),
  /**
   * Where the person is, `ago` ms ago, and nowhere without `at`: from the relay by its service's clients, from the player
   * by the other services its computer's players follow.
   */
  Schema.Struct({
    type: Schema.Literal("front"),
    at: Schema.optionalKey(Schema.Literals(["phone", "pc"])),
    ago: Schema.optionalKey(Schema.Number),
    kinds: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  Schema.Struct({ type: Schema.Literal("clipboard_reply"), id: Schema.String, reply: Attention.ClipboardReply }),
  /** The same for its browser: without `url` whether the person is there, with it to open it. */
  Schema.Struct({ type: Schema.Literal("browser"), id: Schema.String, url: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ type: Schema.Literal("browser_reply"), id: Schema.String, reply: Attention.BrowserReply }),
  Schema.Struct({
    type: Schema.Literal("occurrence"),
    occurrence: Attention.Occurrence,
    test: Schema.optionalKey(Schema.Literal(true)),
    sound: Schema.optionalKey(SoundFile),
  }),
])
export type Line = typeof Line.Type
export type Encoded = typeof Line.Encoded

const decodeLine = Schema.decodeUnknownOption(Schema.fromJsonString(Line))

export function encode(line: Encoded) {
  return `${JSON.stringify(line)}\n`
}

/** A relay line, or none for anything else (what a shell startup file on the other machine printed). */
export function decode(text: string) {
  return Option.getOrUndefined(decodeLine(text))
}

/** What a player writes on its relay's stdin every ALIVE_MS, from the start, with its computer's name for each thing it can do there. */
export const playerAlive = (clipboard?: string, browser?: string) =>
  encode({
    type: "alive",
    ...(clipboard === undefined ? {} : { clipboard }),
    ...(browser === undefined ? {} : { browser }),
  })
export const PLAYER_ALIVE = playerAlive()

/** The line that says where the person is. */
export const front = (word: Front.Word | undefined) => encode({ type: "front", ...(word && Front.sayOf(word)) })

/** How long a relay waits for its player's first line, which says whether the player reads a clipboard. */
const FIRST_LINE_MS = 1_000

/**
 * The relay's side of its player's clipboard and browser: `said` takes the player's lines, `player` answers once the
 * first one is there (or a second passed) with the clipboard to follow the service with, whose questions go to the
 * player; `browser` then has its browser.
 */
export function clipboard(write: (line: Encoded) => void) {
  const first = Promise.withResolvers<string | undefined>()
  const state = { ready: false, computer: undefined as string | undefined, browser: undefined as string | undefined }
  const waiting = new Map<string, (reply: Attention.ClipboardReply) => void>()
  const opening = new Map<string, (reply: Attention.BrowserReply) => void>()
  const listeners = new Set<(next: { readonly computer: string; readonly asked: typeof asked } | undefined) => void>()
  const asked = (ask: Extract<Attention.FollowEvent, { readonly type: "clipboard" }>) => {
    if (state.computer === undefined) return Promise.resolve({ type: "where" as const, here: false, terminals: 0 })
    return new Promise<Attention.ClipboardReply>((resolve) => {
      waiting.set(ask.id, resolve)
      write(ask)
    })
  }
  const current = () => (state.computer === undefined ? undefined : { computer: state.computer, asked })
  return {
    said(line: Line) {
      if (line.type === "alive") {
        const next = line.clipboard
        if (!state.ready) {
          state.ready = true
          state.computer = next
          state.browser = line.browser
          first.resolve(next)
          return
        }
        if (next === state.computer) return
        state.computer = next
        if (next === undefined) {
          for (const resolve of waiting.values()) resolve({ type: "where", here: false, terminals: 0 })
          waiting.clear()
        }
        const value = current()
        for (const listener of listeners) listener(value)
        return
      }
      if (line.type === "browser_reply") {
        opening.get(line.id)?.(line.reply)
        opening.delete(line.id)
        return
      }
      if (line.type !== "clipboard_reply") return
      waiting.get(line.id)?.(line.reply)
      waiting.delete(line.id)
    },
    async player() {
      const timer = setTimeout(() => {
        if (state.ready) return
        state.ready = true
        first.resolve(undefined)
      }, FIRST_LINE_MS)
      await first.promise
      clearTimeout(timer)
      return current()
    },
    browser() {
      const computer = state.browser
      if (computer === undefined) return undefined
      return {
        computer,
        asked: (ask: Extract<Attention.FollowEvent, { readonly type: "browser" }>) =>
          new Promise<Attention.BrowserReply>((resolve) => {
            opening.set(ask.id, resolve)
            write(ask)
          }),
      }
    },
    control() {
      return {
        get: current,
        onChange(listener: (next: ReturnType<typeof current>) => void) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
    },
  }
}

/**
 * Resolves once the player is gone: the relay's stdin closed, or, after the player said it is there, nothing came for
 * `quietMs`. A player from before PLAYER_ALIVE says nothing, so for it only the close counts.
 */
export function playerGone(
  stdin: ReadableStream<Uint8Array>,
  quietMs = PLAYER_QUIET_MS,
  said: (line: Line) => void = () => {},
) {
  const rest = { parts: [] as string[] }
  const text = new TextDecoder()
  // A clipboard's line can be tens of MB, in many chunks: joined once, at its end.
  const read = (chunk: Uint8Array) => {
    const split = text.decode(chunk, { stream: true }).split("\n")
    split.forEach((part, index) => {
      rest.parts.push(part)
      if (index === split.length - 1) return
      const line = decode(rest.parts.join(""))
      rest.parts = []
      if (line !== undefined) said(line)
    })
  }
  return new Promise<"closed" | "quiet">((resolve) => {
    const reader = stdin.getReader()
    const timer = { id: undefined as ReturnType<typeof setTimeout> | undefined }
    const heard = () => {
      clearTimeout(timer.id)
      timer.id = setTimeout(() => {
        resolve("quiet")
        void reader.cancel().catch(() => {})
      }, quietMs)
    }
    void (async () => {
      while (true) {
        const chunk = await reader.read().catch(() => ({ done: true as const }))
        if (chunk.done) break
        heard()
        read(chunk.value)
      }
      clearTimeout(timer.id)
      resolve("closed")
    })()
  })
}

/** The relay's flags, passed on from the player: fixed words only. */
export function flags(input: { readonly desktop: boolean; readonly test?: string; readonly verbose: boolean }) {
  return [
    ...(input.desktop ? ["--desktop"] : []),
    ...(input.test === undefined ? [] : [`--test=${input.test}`]),
    ...(input.verbose ? ["--verbose"] : []),
  ]
}

/**
 * Finds openforge on the other machine and runs the relay: from PATH, else where the installer puts it. A command run
 * without a login shell (`--via`, a non-interactive ssh shell) often has a shorter PATH than a terminal.
 */
export function script(relayFlags: readonly string[]) {
  const binary = Product.binary
  const command = ["notify", "--relay", ...relayFlags].join(" ")
  return `for c in ${binary} "$HOME/.local/bin/${binary}"; do if command -v "$c" >/dev/null 2>&1; then exec "$c" ${command}; fi; done; echo "${NOT_FOUND}" >&2; exit 127`
}

export type Route = { readonly target: string } | { readonly via: readonly string[] }

/**
 * The command that starts the relay. `--via` runs its arguments on the other machine as they are (as `docker exec`
 * does), so the script goes as `sh -c <script>`; ssh hands its command to the login shell there, so it goes quoted.
 * A `--via` command whose program is ssh joins its words into one line for that shell too, so it gets the quoted
 * script as well. The script has no single quote or backslash, so the quoting holds in sh and in fish.
 */
export function command(route: Route, relayFlags: readonly string[]) {
  if ("via" in route && path.basename(route.via[0] ?? "") === "ssh")
    return [...route.via, `sh -c '${script(relayFlags)}'`]
  if ("via" in route) return [...route.via, "sh", "-c", script(relayFlags)]
  return [
    "ssh",
    "-T",
    "-o",
    "ConnectTimeout=20",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "--",
    route.target,
    `sh -c '${script(relayFlags)}'`,
  ]
}

/** Splits `--via` into words; a command that needs quoting goes in a script of its own. */
export function via(text: string) {
  return text.trim().split(/\s+/).filter(Boolean)
}

/** Why the relay's command ended, from its exit code and the last line it wrote to stderr. */
export function ended(label: string, ssh: boolean, code: number | null, last: string) {
  if (code === 127 && last.includes(NOT_FOUND))
    return `${Product.name} is not installed on ${label} (looked on PATH and in ~/.local/bin)`
  if (ssh && code === 255) return `ssh ${label} failed${last === "" ? "" : `: ${last}`}`
  return `the relay on ${label} ended (exit ${code ?? "by signal"}${last === "" ? "" : `: ${last}`})`
}

/**
 * The relay's side: each occurrence as a line, a custom sound file read here and sent the first time it is named
 * (again after a failed read).
 */
export function createSender(write: (line: Encoded) => void, read: (file: string) => Promise<Uint8Array>) {
  const sent = new Set<string>()
  // In order: the copy of an occurrence from a second TUI comes after the first, and its file is not sent twice.
  const queue = { tail: Promise.resolve() }
  const one = async (event: { readonly occurrence: typeof Attention.Occurrence.Encoded; readonly test?: true }) => {
    const file = event.occurrence.sound?.file
    if (file === undefined || sent.has(file)) return write({ type: "occurrence", ...event })
    const sound = await read(file).then(
      (bytes) =>
        bytes.byteLength > SOUND_FILE_LIMIT
          ? { file, error: `it is larger than ${SOUND_FILE_LIMIT / 1024 / 1024} MB` }
          : { file, data: Buffer.from(bytes).toString("base64") },
      (error: unknown) => ({ file, error: errorMessage(error) }),
    )
    if ("data" in sound) sent.add(file)
    write({ type: "occurrence", ...event, sound })
  }
  return (event: Parameters<typeof one>[0]) => {
    queue.tail = queue.tail.then(() => one(event))
    return queue.tail
  }
}
