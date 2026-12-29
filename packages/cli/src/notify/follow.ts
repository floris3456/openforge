export * as Follow from "./follow"

import { mkdirSync, watch } from "node:fs"
import path from "node:path"
import { ClientError, OpenCode } from "@opencode/client"
import { Service, type Endpoint } from "@opencode/client/effect/service"
import { Attention } from "@opencode/schema/attention"
import { Product } from "@opencode/schema/product"
import { Option, Schema } from "effect"
import { errorMessage } from "../util/error"
import { Front } from "./front"
import { Relay } from "./relay"

// How `openforge notify` stays with one service: the one on this machine, followed over its attention stream, or one
// on another machine through the relay there. Nothing here polls: a missing service is waited for through its
// registration file, a connection that stays quiet too long is dropped and made again. Only a service that registered
// and answers that it is still starting is asked again on a timer, since it becomes ready without writing its file.

/** The service sends a heartbeat every 15 s, the relay says it is alive as often: this long without either is dead. */
export const IDLE_MS = 45_000
/** A lost connection is made again after 1 s, then after twice as long each time it fails, up to 30 s. */
export const RECONNECT_FIRST_MS = 1_000
export const RECONNECT_MAX_MS = 30_000
/** A connection that stayed up this long starts the waits over. */
export const STABLE_MS = 60_000
/** A service that is still starting is asked again after this long, then twice as long each time, up to 30 s. */
const STARTING_FIRST_MS = 250

const decodeEvent = Schema.decodeUnknownOption(Attention.FollowEvent)

export interface Events {
  /** For the person at the player. */
  readonly say: (line: string) => void
  /** Only with --verbose. */
  readonly debug: (line: string) => void
  readonly following: (url: string, version: string) => void
  readonly occurrence: (occurrence: Attention.Occurrence, test: boolean) => void
  /** The clipboard of the player's computer, when the player reads it: the computer's name, and its answers. */
  readonly clipboard?: ClipboardOf | ClipboardControl
  /** The browser of the player's computer, when the player is at the person's desktop: the computer's name, and its answers. */
  readonly browser?: BrowserOf
  /** Where the person is, between this service and the others this computer's players follow. */
  readonly fronts?: Front.Fronts
  /** How long a connection may stay quiet before it counts as dead; IDLE_MS unless a test shortens it. */
  readonly idleMs?: number
  /** How often a player tells its relay it is there; Relay.ALIVE_MS unless a test shortens it. */
  readonly aliveMs?: number
}

export interface ClipboardOf {
  readonly computer: string
  readonly asked: (ask: ClipboardAsk) => Promise<Attention.ClipboardReply>
}
export interface ClipboardControl {
  readonly get: () => ClipboardOf | undefined
  readonly onChange: (listener: (next: ClipboardOf | undefined) => void) => () => void
}
export type ClipboardAsk = Extract<Attention.FollowEvent, { readonly type: "clipboard" }>

export interface BrowserOf {
  readonly computer: string
  readonly asked: (ask: BrowserAsk) => Promise<Attention.BrowserReply>
}
export type BrowserAsk = Extract<Attention.FollowEvent, { readonly type: "browser" }>

function controlOf(clipboard: ClipboardOf | ClipboardControl | undefined): ClipboardControl {
  if (clipboard !== undefined && "onChange" in clipboard) return clipboard
  return { get: () => clipboard, onChange: () => () => {} }
}

/** Reconnect wait after `failures` failed connections in a row (the first is 1). */
export function reconnectDelay(failures: number) {
  return Math.min(RECONNECT_MAX_MS, RECONNECT_FIRST_MS * 2 ** Math.max(0, failures - 1))
}

/**
 * Follows the service on this machine until `signal` aborts, never starting one: while none runs it says so once and
 * waits for one to register; when the service goes away it waits for the next. With `test`, asks the first service it
 * follows for a test occurrence.
 */
export async function local(
  input: Events & {
    readonly desktop: boolean
    readonly test?: Attention.TestKind
    /**
     * The service its registration file names and how it answers, never started: none for no file, a stale one or a
     * service that does not answer as one.
     */
    readonly discover: () => Promise<{ readonly endpoint: Endpoint; readonly state: Found } | undefined>
    readonly registration: string
  },
  signal: AbortSignal,
) {
  const state = { tested: input.test === undefined, waiting: false, failed: "", retry: STARTING_FIRST_MS }
  while (!signal.aborted) {
    // Watch before looking, so a service that registers in between is not missed.
    const registered = watchRegistration(input.registration)
    const found = await input.discover().catch((error: unknown) => {
      input.debug(`Looking for the service failed: ${errorMessage(error)}`)
      return undefined
    })
    if (found?.state !== "ready") {
      if (!state.waiting) input.say(`No ${Product.name} service runs here; waiting for one to start.`)
      state.waiting = true
      if (found?.state === "failed" && state.failed !== found.endpoint.url)
        input.say(`The service at ${found.endpoint.url} failed to start; waiting for one to start.`)
      state.failed = found?.state === "failed" ? found.endpoint.url : ""
      // It becomes ready without writing its file again, so only it is asked again on a timer.
      const starting = found?.state === "waiting"
      if (starting) input.debug(`The service at ${found.endpoint.url} is starting; looking again in ${state.retry} ms.`)
      const changed = await registered.next(signal, starting ? state.retry : undefined)
      registered.close()
      state.retry = starting && !changed ? Math.min(RECONNECT_MAX_MS, state.retry * 2) : STARTING_FIRST_MS
      continue
    }
    registered.close()
    state.waiting = false
    const end = await follow(found.endpoint, input, state, signal)
    if (signal.aborted) return
    if (end.following) {
      input.say(`The service at ${found.endpoint.url} stopped: ${end.reason}.`)
      continue
    }
    // A service that refused the stream stays as it is until another one registers.
    input.say(`Could not follow the service at ${found.endpoint.url}: ${end.reason}.`)
    state.waiting = true
    const next = watchRegistration(input.registration)
    input.say(`Waiting for another ${Product.name} service to start.`)
    await next.next(signal)
    next.close()
  }
}

/** How a registered service answers: ready, still starting (503), or failed to start (500). */
export type Found = "ready" | "waiting" | "failed"

async function follow(
  endpoint: Endpoint,
  input: Parameters<typeof local>[0],
  state: { tested: boolean },
  outer: AbortSignal,
) {
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  const clip = controlOf(input.clipboard)
  const idleMs = input.idleMs ?? IDLE_MS
  const quiet = new AbortController()
  const signal = AbortSignal.any([outer, quiet.signal])
  const idle = { timer: setTimeout(() => quiet.abort(), idleMs) }
  const active = () => {
    clearTimeout(idle.timer)
    idle.timer = setTimeout(() => quiet.abort(), idleMs)
  }
  const result = { following: false }
  const done = Promise.withResolvers<string>()

  type StreamHandle = {
    readonly computer: string | undefined
    readonly stop: AbortController
    readonly ready: Promise<boolean>
    replaced: boolean
  }

  // What the other services say of where the person is, told to this one by the stream it is followed with.
  const front = { stream: undefined as string | undefined, said: false, last: Promise.resolve() }
  const sayFront = () => {
    const stream = front.stream
    const word = input.fronts?.others()
    if (stream === undefined || (word === undefined && !front.said)) return
    front.said = word !== undefined
    front.last = front.last
      .then(() =>
        client.experimental.attention.front(
          word === undefined ? { stream, at: "pc", front: false } : { stream, front: true, ...Front.sayOf(word) },
          { signal },
        ),
      )
      .catch((error: unknown) => input.debug(`Saying where the person is failed: ${errorMessage(error)}`))
  }

  const startStream = (initial: ClipboardOf | undefined): StreamHandle => {
    const stop = new AbortController()
    const ready = Promise.withResolvers<boolean>()
    const handle: StreamHandle = { computer: initial?.computer, stop, ready: ready.promise, replaced: false }
    const streamSignal = AbortSignal.any([signal, stop.signal])
    void (async () => {
      for await (const event of client.experimental.attention.follow(
        {
          desktop: input.desktop,
          ...(initial === undefined ? {} : { clipboard: initial.computer }),
          ...(input.browser === undefined ? {} : { browser: input.browser.computer }),
        },
        { signal: streamSignal, onActivity: active },
      )) {
        const decoded = Option.getOrUndefined(decodeEvent(event))
        if (decoded === undefined) {
          input.debug(`Ignored an event this version cannot read: ${JSON.stringify(event)}`)
          continue
        }
        if (decoded.type === "occurrence") {
          input.occurrence(decoded.occurrence, decoded.test === true)
          continue
        }
        if (decoded.type === "clipboard") {
          const now = clip.get()
          const answer =
            now === undefined
              ? Promise.resolve({ type: "where" as const, here: false, terminals: 0 })
              : now.asked(decoded)
          void answer
            .then((reply) => client.experimental.attention.clipboardReply({ id: decoded.id, reply }, { signal }))
            .catch((error: unknown) => input.debug(`Answering about the clipboard failed: ${errorMessage(error)}`))
          continue
        }
        if (decoded.type === "browser") {
          void input.browser
            ?.asked(decoded)
            .then((reply) => client.experimental.attention.browserReply({ id: decoded.id, reply }, { signal }))
            .catch((error: unknown) => input.debug(`Answering about an address failed: ${errorMessage(error)}`))
          continue
        }
        if (decoded.type === "front") {
          input.fronts?.heard(Front.wordOf(decoded))
          continue
        }
        ready.resolve(true)
        front.stream = decoded.stream
        sayFront()
        if (result.following) continue
        result.following = true
        input.following(endpoint.url, decoded.version)
        if (state.tested || input.test === undefined) continue
        state.tested = true
        const kind = input.test
        void client.experimental.attention.test({ kind }, { signal }).then(
          () => input.debug(`Asked the service for a test ${kind}.`),
          (error: unknown) => input.say(`The test failed: ${errorMessage(error)}.`),
        )
      }
      ready.resolve(false)
      if (!handle.replaced) done.resolve("it closed the stream")
    })().catch((error: unknown) => {
      ready.resolve(false)
      if (handle.replaced) return
      if (quiet.signal.aborted) return done.resolve(`no data from it for ${idleMs / 1_000} s`)
      if (error instanceof ClientError && error.reason === "UnexpectedStatus" && statusOf(error) === 404)
        return done.resolve("it has no notification stream (an older release)")
      if (error instanceof ClientError && error.reason === "Transport") return done.resolve("the connection broke")
      done.resolve(errorMessage(error))
    })
    return handle
  }

  let current = startStream(clip.get())
  let swapping: Promise<void> = Promise.resolve()
  const unwatch = clip.onChange((next) => {
    swapping = swapping
      .then(async () => {
        if (signal.aborted || next?.computer === current.computer) return
        const replacement = startStream(next)
        const ok = await replacement.ready
        if (!ok || signal.aborted) {
          replacement.replaced = true
          replacement.stop.abort()
          return
        }
        const previous = current
        current = replacement
        previous.replaced = true
        previous.stop.abort()
      })
      .catch(() => {})
  })
  const unwatchFronts = input.fronts?.onChange(sayFront)
  const reason = await done.promise
  unwatch()
  unwatchFronts?.()
  input.fronts?.heard(undefined)
  current.replaced = true
  current.stop.abort()
  clearTimeout(idle.timer)
  return { reason, following: result.following }
}

function statusOf(error: ClientError) {
  const cause: unknown = error.cause
  if (typeof cause === "object" && cause !== null && "status" in cause) return cause.status
}

/** Resolves when the registration file is written or removed; `next` answers whether it changed or the wait ended. */
function watchRegistration(file: string) {
  const directory = path.dirname(file)
  // The service makes this folder when it registers; making it first lets the folder be watched.
  mkdirSync(directory, { recursive: true })
  const changed = Promise.withResolvers<boolean>()
  const watcher = watch(directory, (_event, name) => {
    if (name === null || name === path.basename(file)) changed.resolve(true)
  })
  watcher.on("error", () => changed.resolve(true))
  return {
    next(signal: AbortSignal, ms?: number) {
      if (signal.aborted) return Promise.resolve(false)
      const timer = ms === undefined ? undefined : setTimeout(() => changed.resolve(false), ms)
      const abort = () => changed.resolve(false)
      signal.addEventListener("abort", abort, { once: true })
      return changed.promise.finally(() => {
        clearTimeout(timer)
        signal.removeEventListener("abort", abort)
      })
    },
    close: () => watcher.close(),
  }
}

/**
 * The service on another machine, through the relay there (`ssh -T <target>` or `--via <command>`), until `signal`
 * aborts. When the connection ends it is made again after 1 s, then twice as long each time, up to 30 s, saying so
 * each time.
 */
export async function remote(
  input: Events & {
    readonly route: Relay.Route
    readonly label: string
    readonly desktop: boolean
    readonly verbose: boolean
    readonly test?: Attention.TestKind
    /** A custom sound file the relay sent along. */
    readonly soundFile: (file: string, data: Uint8Array | Error) => void
    readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  },
  signal: AbortSignal,
) {
  const sleep = input.sleep ?? wait
  const state = { failures: 0, tested: input.test === undefined }
  while (!signal.aborted) {
    // The test is asked for by the first relay that follows its service, not again after a reconnect.
    const flags = Relay.flags({
      desktop: input.desktop,
      verbose: input.verbose,
      test: state.tested ? undefined : input.test,
    })
    const end = await connect(input, flags, signal)
    state.tested ||= end.following
    if (signal.aborted) return
    state.failures = end.upMs >= STABLE_MS ? 1 : state.failures + 1
    const delay = reconnectDelay(state.failures)
    input.say(
      end.hello
        ? `Lost the connection to ${input.label}: ${end.reason}. Reconnecting in ${delay / 1_000} s.`
        : `Could not reach ${Product.name} on ${input.label}: ${end.reason}. Trying again in ${delay / 1_000} s.`,
    )
    await sleep(delay, signal)
  }
}

async function connect(input: Parameters<typeof remote>[0], flags: readonly string[], signal: AbortSignal) {
  const argv = Relay.command(input.route, flags)
  input.debug(
    `Starting the relay: ${argv.map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word}'`)).join(" ")}`,
  )
  // Its stdin stays open: the relay there stops when it closes, or when this stops saying it is there on it. ssh asks
  // for passwords on the terminal itself.
  const child = Bun.spawn(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
  const tell = (line: string) => {
    try {
      child.stdin.write(line)
      void Promise.resolve(child.stdin.flush()).catch(() => {})
    } catch {}
  }
  const clip = controlOf(input.clipboard)
  const beat = () => tell(Relay.playerAlive(clip.get()?.computer, input.browser?.computer))
  beat()
  const beats = setInterval(beat, input.aliveMs ?? Relay.ALIVE_MS)
  const unwatch = clip.onChange(() => beat())
  const sayFront = () => tell(Relay.front(input.fronts?.others()))
  if (input.fronts?.others()) sayFront()
  const unwatchFronts = input.fronts?.onChange(sayFront)
  const stop = () => child.kill()
  signal.addEventListener("abort", stop, { once: true })
  const state = { hello: false, following: false, at: 0, last: "", quiet: false, mismatch: "" }
  const idleMs = input.idleMs ?? IDLE_MS
  const idle = { timer: undefined as ReturnType<typeof setTimeout> | undefined }
  const active = () => {
    clearTimeout(idle.timer)
    idle.timer = setTimeout(() => {
      state.quiet = true
      child.kill()
    }, idleMs)
  }
  const stderr = (async () => {
    for await (const line of lines(child.stderr)) {
      state.last = line
      input.debug(`${input.label}: ${line}`)
    }
  })()
  for await (const text of lines(child.stdout)) {
    const line = Relay.decode(text)
    if (line === undefined) {
      input.debug(`${input.label} printed: ${text}`)
      continue
    }
    if (state.hello) active()
    if (line.type === "hello") {
      state.hello = true
      state.at = Date.now()
      active()
      if (line.version === Relay.VERSION) continue
      state.mismatch = `${Product.name} there writes relay lines of version ${line.version}, this one reads ${Relay.VERSION}; update both`
      child.kill()
      break
    }
    if (line.type === "status") input.say(`${input.label}: ${line.text}`)
    if (line.type === "debug") input.debug(`${input.label}: ${line.text}`)
    if (line.type === "following") {
      state.following = true
      input.following(line.url, line.version)
    }
    if (line.type === "front") input.fronts?.heard(Front.wordOf(line))
    if (line.type === "clipboard") {
      const now = clip.get()
      const answer =
        now === undefined ? Promise.resolve({ type: "where" as const, here: false, terminals: 0 }) : now.asked(line)
      void answer
        .then((reply) => tell(Relay.encode({ type: "clipboard_reply", id: line.id, reply })))
        .catch((error: unknown) => input.debug(`Answering about the clipboard failed: ${errorMessage(error)}`))
    }
    if (line.type === "browser")
      void input.browser
        ?.asked(line)
        .then((reply) => tell(Relay.encode({ type: "browser_reply", id: line.id, reply })))
        .catch((error: unknown) => input.debug(`Answering about an address failed: ${errorMessage(error)}`))
    if (line.type !== "occurrence") continue
    if (line.sound !== undefined)
      input.soundFile(
        line.sound.file,
        "data" in line.sound ? Buffer.from(line.sound.data, "base64") : new Error(line.sound.error),
      )
    input.occurrence(line.occurrence, line.test === true)
  }
  const code = await child.exited
  await stderr
  unwatch()
  unwatchFronts?.()
  input.fronts?.heard(undefined)
  clearTimeout(idle.timer)
  clearInterval(beats)
  signal.removeEventListener("abort", stop)
  const reason =
    state.mismatch ||
    (state.quiet ? `no word from the relay for ${idleMs / 1_000} s` : "") ||
    Relay.ended(input.label, "target" in input.route, code, state.last)
  return { hello: state.hello, following: state.following, upMs: state.hello ? Date.now() - state.at : 0, reason }
}

async function* lines(stream: ReadableStream<Uint8Array>) {
  const state = { rest: "" }
  const decoder = new TextDecoder()
  for await (const chunk of stream) {
    const split = (state.rest + decoder.decode(chunk, { stream: true })).split(/\r?\n/)
    state.rest = split.pop() ?? ""
    yield* split.filter((line) => line.trim() !== "")
  }
  if (state.rest.trim() !== "") yield state.rest
}

function wait(ms: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener("abort", done, { once: true })
  })
}
