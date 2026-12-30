export * as PacerEnv from "./env.js"

import { createHmac } from "node:crypto"
import { readFileSync } from "node:fs"
import path from "path"
import type { HttpMiddleware } from "@opencode/ai/effect"
import { Context, Deferred, Effect, Layer, Option, Schema } from "effect"
import { HttpClientRequest, HttpClientResponse } from "effect/http"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { isRecord } from "@opencode/util/record"
import { PromptTimes } from "../session/prompt-times.js"
import { PacerEndpoint } from "./endpoint.js"
import { EnvFolders } from "./env-folders.js"
import { EnvKnown } from "./env-known.js"
import { EnvThread } from "./env-thread.js"
import { PacerHeaders } from "./headers.js"
import { PacerHttp } from "./http.js"
import { PacerModels } from "./models.js"

// What openforge hands CLIProxyPacer of a chat's .env files (workspace spec `docs/specs/env-redaction.md`): every value
// of 12 bytes or more of the .env files of the chat's repository, which CPP hides as an exact value (its layer 1) in
// every request of the key. Each model request names the set by its digest; CPP refuses one whose set it does not hold
// (428 `env_values_unknown`, nothing sent upstream), and openforge then hands it the set and sends the request once
// more. The sets live in this process only, one per place, and are never logged.
//
// A place is walked whole once per start, then kept current by a look before each request at what the walk found: each
// .env file's size, modification time and inode, and the modification time of each folder that holds a .env file
// (examples too) and of each repository's root, which a file made or removed in it changes. A changed file is read
// again; a changed folder is listed again for .env files. A .env file made in another folder is found once a tool call
// names it ({@link Interface.named}). openforge watches no chat's folders (only `.git/HEAD`), and a recursive watch
// would hold one inotify watch per folder (97,661 of them on the QuettaForge workspace); a watcher's event may also
// come after the request that carries a tool's output, where the look before it cannot.
//
// The folders the walk found are known over a restart (`EnvKnown`): the first request looks at those, and the walk goes
// on behind it; only in a repository never walked before it waits for the walk. What lies on a network mount comes
// last, and no request waits for it: neither for its walk nor for the look at what is known there.

/**
 * Where a chat's .env files are read: the root of its repository's checkout, nested repositories included (`deep`), or
 * only its own folder, for a chat in no project.
 */
export interface Place {
  readonly root: string
  readonly deep: boolean
}

/** The path CPP takes a set at. */
const PATH = "/pacer/v1/redaction/env"
/** Shorter than this a value would match ordinary text, as CPP's layer 1 leaves it out (`Needles::MIN_LEN`). */
const MIN_BYTES = 12
/** What a 428 of CPP's says when it holds no set under the request's digest. */
const UNKNOWN = "env_values_unknown"

export const valueFile = EnvFolders.valueFile

/**
 * Each value of a .env file's text as a dotenv reader takes it, cut as CPP's layer 1 cuts a value it holds
 * ({@link cut}), in the file's order: `KEY=value` and `export KEY=value`, a quoted value unquoted (over several lines
 * whole; in double quotes with `\n` and `\r` read as line breaks), comments and blank lines skipped. A plain value ends
 * at a `#` after a space, as most readers take it, and also at its first `#`, as dotenv does: both are taken.
 */
export function values(text: string) {
  const source = text.replace(/\r\n?/g, "\n")
  const out: string[] = []
  for (let at = 0; at < source.length; ) {
    const end = lineEnd(source, at)
    const assigned = ASSIGNMENT.exec(source.slice(at, end))
    if (!assigned) {
      at = end + 1
      continue
    }
    const rest = source.slice(at + assigned[0].length, end)
    const quote = rest[0]
    const close =
      quote === '"' || quote === "'" || quote === "`" ? closing(source, at + assigned[0].length + 1, quote) : -1
    if (close !== -1) {
      const quoted = source.slice(at + assigned[0].length + 1, close)
      cut(quote === '"' ? quoted.replaceAll("\\n", "\n").replaceAll("\\r", "\r") : quoted, out)
      at = lineEnd(source, close) + 1
      continue
    }
    // A quote never closed is part of no value.
    const plain = quote === '"' || quote === "'" || quote === "`" ? rest.slice(1) : rest
    const spaced = plain.replace(/\s#.*$/, "").trim()
    const first = plain.split("#")[0]!.trim()
    if (first !== spaced) cut(first, out)
    cut(spaced, out)
    at = end + 1
  }
  return out
}

const ASSIGNMENT = /^\s*(?:export\s+)?[\w.-]+(?:\s*=\s*|:\s+)/

function lineEnd(source: string, from: number) {
  const end = source.indexOf("\n", from)
  return end === -1 ? source.length : end
}

/** The quote that closes one opened before `from`; an escaped quote does not. -1 when none does. */
function closing(source: string, from: number, quote: string) {
  for (let at = from; at < source.length; at++) {
    if (source[at] === "\\" && source[at + 1] === quote) at++
    else if (source[at] === quote) return at
  }
  return -1
}

/**
 * A value cut as CPP's layer 1 cuts one it holds (`push_secret`, `crates/cpa-server/src/redaction.rs`): over several
 * lines, each line but a PEM block's `-----` ones; with spaces or semicolons, each token between spaces, semicolons and
 * commas, a `name=value` token's value alone; else whole. Each piece then as {@link piece} takes it.
 */
function cut(value: string, out: string[]) {
  const trimmed = value.trim()
  if (trimmed.includes("\n")) {
    for (const line of trimmed.split("\n")) if (!line.trimStart().startsWith("-----")) cut(line, out)
    return
  }
  if (/\s/.test(trimmed) || trimmed.includes(";")) {
    for (const token of trimmed.split(/[\s;,]/)) piece(/^[A-Za-z0-9_.-]+=(.+)$/.exec(token)?.[1] ?? token, out)
    return
  }
  piece(trimmed, out)
}

/**
 * A piece of 12 bytes or more, whatever its name; not a path, a password hash or a URL, which layer 1 leaves out too
 * (`push_value`), but a URL's password, as layer 1 takes a connection string's.
 */
function piece(value: string, out: string[]) {
  const trimmed = value.trim()
  if (trimmed.includes("://")) {
    const password = /^[a-z][a-z0-9+.-]*:\/\/[^/:@\s]*:([^@/\s]+)@/i.exec(trimmed)?.[1]
    if (password) piece(password, out)
    return
  }
  if (
    Buffer.byteLength(trimmed) < MIN_BYTES ||
    trimmed.includes("\0") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("~") ||
    trimmed.startsWith("$2")
  )
    return
  out.push(trimmed)
}

/** The set: each value once, sorted by its UTF-8 bytes, as CPP sorts its strings. */
export function sorted(values: Iterable<string>) {
  return [...new Set(values)]
    .map((value) => ({ value, bytes: Buffer.from(value) }))
    .sort((a, b) => Buffer.compare(a.bytes, b.bytes))
    .map((entry) => entry.value)
}

/**
 * The set's digest: HMAC-SHA-256 over its values joined by one NUL byte, keyed with the client key's bytes, in
 * lower-case hex. Keyed, because request logs show headers and a plain hash of a set of one short value could be
 * guessed back from them.
 */
export function digest(key: string, set: ReadonlyArray<string>) {
  return createHmac("sha256", key).update(set.join("\0")).digest("hex")
}

export interface Interface {
  /** The set of `place` now: read at its first ask, then kept current by a look at what was found. */
  readonly current: (place: Place) => Effect.Effect<ReadonlyArray<string>>
  /**
   * Notes the folders of the .env files a tool call's `input` names, as a write tool's path or a command's words name
   * them (relative ones from `directory`, or the call's own `workdir`): a file made there is in the set from the next
   * look on.
   */
  readonly named: (place: Place, input: unknown, directory: string) => Effect.Effect<void>
  /**
   * HTTP middleware for a model request to CPP of a chat in `place`: names the set (`X-Pacer-Env`), hands it over first
   * when the serving instance is not known to hold it (a set that changed, or one no request named since the change
   * stream opened), and on CPP's refusal of an unknown set hands it over and sends the same request once more. A second
   * refusal, or a set CPP does not take then, fails the request with a plain error; it never goes without the set.
   * Nothing while the catalog says the server lacks `redaction.env`, while no CPP is set up, or while the place has no
   * value. `chat`: whose request it is, whose times the look is counted in. A catalog not read yet, as after a restart, names the set but hands it over only when refused.
   */
  readonly http: (place: Place, chat?: string) => HttpMiddleware
  /**
   * The connection's: CPP's change stream opened at `endpoint`, on the instance now serving, which holds no set it was
   * not given since. Every set held is handed over, the chats' next requests waiting for it (at most {@link WAIT}).
   */
  readonly opened: (endpoint: PacerEndpoint.Endpoint) => Effect.Effect<void>
  /** The connection's: the change stream ended; the instance may be gone with the sets it held. */
  readonly closed: Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerEnv") {}

/** What is known of a place's folders, or of those behind one of its network mounts. */
interface Known {
  /** The .env files whose values are handed over, with what their read saw. */
  readonly files: Map<string, { readonly mark: EnvFolders.Mark; readonly values: ReadonlyArray<string> }>
  /** The folders looked at; undefined for one a tool call named, which the next look lists. */
  readonly folders: Map<string, EnvFolders.Mark | undefined>
}

interface Distant extends Known {
  /** Looks at them, one request's look after the other. */
  thread?: EnvThread.Thread
  looking: boolean
}

interface State extends Known {
  /** The look that began last. They go one after another, as each changes what is kept here. */
  last: Promise<unknown>
  /** The look that begins once that one ends: whoever asks before then shares it. */
  next?: Promise<ReadonlyArray<string>>
  /** The place's root as its real path, which its mounts are named by; undefined until the first read. */
  root?: string
  /** The network mounts below the root, as last read, and what is known behind each. */
  mounts: ReadonlyArray<string>
  readonly distant: Map<string, Distant>
  /** The folders tool calls named since the start: the walk may have passed them before. */
  readonly named: Set<string>
  /** Once the walk is over: whether the folders known have changed since they were kept for the next start. */
  unkept?: boolean
  set: ReadonlyArray<string>
}

/** How many places' sets are kept: one or two per project a chat works in. */
const KEPT = 64
/** How long a model request waits for the sets handed over as the change stream opened; then the refusal covers it. */
const WAIT = "5 seconds"

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const models = yield* PacerModels.Service
    const endpoints = yield* PacerEndpoint.Service
    const http = yield* PacerHttp.Service
    const scope = yield* Effect.scope
    const states = new Map<string, State>()
    const digests = new WeakMap<ReadonlyArray<string>, { readonly key: string; readonly digest: string }>()
    /** The digests the serving instance holds as far as openforge knows: handed over since its stream opened. */
    const held = new Set<string>()
    /** The sets being handed over as the stream opened. */
    const sending: { current?: Deferred.Deferred<void> } = {}

    const leave = () => {
      for (const state of states.values()) for (const distant of state.distant.values()) distant.thread?.end()
      states.clear()
    }
    yield* Effect.addFinalizer(() => Effect.sync(leave))

    const stateOf = (place: Place) => {
      const found = states.get(keyOf(place))
      if (found) return found
      const made: State = {
        last: Promise.resolve(),
        files: new Map(),
        folders: new Map(),
        mounts: [],
        distant: new Map(),
        named: new Set(),
        set: [],
      }
      if (states.size >= KEPT) leave()
      states.set(keyOf(place), made)
      return made
    }

    const current = (place: Place) =>
      Effect.suspend(() => {
        // The home folder holds every project's .env files, and others' (workspace spec, section 2).
        if (FSUtil.contains(place.root, Global.Path.home)) return Effect.succeed<ReadonlyArray<string>>([])
        const state = stateOf(place)
        return Effect.promise(() => (state.next ??= state.last.then(() => begin(place, state))))
      })

    const digestOf = (key: string, set: ReadonlyArray<string>) => {
      const found = digests.get(set)
      if (found?.key === key) return found.digest
      const made = digest(key, set)
      digests.set(set, { key, digest: made })
      return made
    }

    /** Hands `set` over as `named`; the instance then holds it. */
    const put = (endpoint: PacerEndpoint.Endpoint, set: ReadonlyArray<string>, named: string) =>
      http
        .put(PATH, new TextEncoder().encode(JSON.stringify({ digest: named, values: set })), "application/json", {
          endpoint,
        })
        .pipe(Effect.tap(() => Effect.sync(() => held.add(named))))

    const handed = (
      endpoint: PacerEndpoint.Endpoint,
      sent: HttpClientRequest.HttpClientRequest,
      set: ReadonlyArray<string>,
      named: string,
    ) =>
      put(endpoint, set, named).pipe(
        Effect.map(() => undefined),
        Effect.catch((error) =>
          Effect.succeed(
            error._tag === "PacerHttp.Unreachable"
              ? plain(
                  sent,
                  503,
                  `CLIProxyPacer could not be reached to take the chat's .env values: ${error.reason}`,
                  error.retryAfter,
                )
              : plain(
                  sent,
                  428,
                  `CLIProxyPacer did not take the chat's .env values, so the request was not sent without them: ${reasonOf(error)}`,
                ),
          ),
        ),
      )

    return Service.of({
      current,
      named: (place, input, directory) =>
        Effect.sync(() => {
          const state = states.get(keyOf(place))
          if (!place.deep || !state) return
          const base =
            isRecord(input) && typeof input.workdir === "string" ? path.resolve(directory, input.workdir) : directory
          for (const text of strings(input))
            for (const match of text.matchAll(NAMED)) {
              const folder = path.resolve(base, match[1] || ".")
              if (!FSUtil.contains(place.root, folder)) continue
              state.named.add(folder)
              if (!state.folders.has(folder) && !distantOf(state, folder)?.folders.has(folder))
                state.folders.set(folder, undefined)
            }
        }),
      http: (place, chat) => (request, handler) =>
        Effect.gen(function* () {
          const catalog = yield* models.get()
          const endpoint = yield* endpoints.get()
          if (!endpoint || (catalog !== undefined && catalog.pacer?.redaction?.env !== true))
            return yield* handler(request)
          const set = yield* current(place)
          if (chat !== undefined) PromptTimes.step(chat, "the .env files")
          if (set.length === 0) return yield* handler(request)
          // The sets handed over as the stream opened go before the chats' next requests (workspace spec, section 3).
          if (sending.current) yield* Deferred.await(sending.current).pipe(Effect.timeoutOption(WAIT))
          const named = digestOf(endpoint.key, set)
          // A set the instance is not known to hold goes before the request; one it does not take is left to its refusal.
          if (catalog !== undefined && !held.has(named))
            yield* put(endpoint, set, named).pipe(
              Effect.catch((error) =>
                Effect.logWarning("could not hand CLIProxyPacer a set of .env values", { reason: reasonOf(error) }),
              ),
            )
          const sent = HttpClientRequest.setHeader(request, PacerHeaders.ENV, named)
          const first = yield* refusal(yield* handler(sent))
          if (first.passes) return first.response
          held.delete(named)
          const failed = yield* handed(endpoint, sent, set, named)
          if (failed) return failed
          const again = yield* refusal(yield* handler(sent))
          if (again.passes) return again.response
          return plain(
            sent,
            428,
            "CLIProxyPacer refused this request again after openforge sent it the chat's .env values; it was not sent without them.",
          )
        }),
      opened: (endpoint) =>
        Effect.gen(function* () {
          held.clear()
          if ((yield* models.get())?.pacer?.redaction?.env !== true) return
          const sets = new Map(
            [...states.values()].flatMap((state) =>
              state.set.length === 0 ? [] : [[digestOf(endpoint.key, state.set), state.set] as const],
            ),
          )
          if (sets.size === 0) return
          const done = yield* Deferred.make<void>()
          sending.current = done
          yield* Effect.forEach(
            sets,
            ([named, set]) =>
              put(endpoint, set, named).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("could not hand CLIProxyPacer a set of .env values", { reason: reasonOf(error) }),
                ),
              ),
            { concurrency: 4, discard: true },
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (sending.current === done) sending.current = undefined
              }).pipe(Effect.andThen(Deferred.succeed(done, undefined))),
            ),
            Effect.forkIn(scope, { startImmediately: true }),
          )
        }),
      closed: Effect.sync(() => held.clear()),
    })
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [PacerModels.node, PacerEndpoint.node, PacerHttp.node],
})

const keyOf = (place: Place) => `${place.deep ? "repository" : "folder"}:${place.root}`

/** A path a tool call names that ends in a .env file's name; its first group the folder, as written. */
const NAMED = /((?:[^\s"'`<>|;&(){}=:,\\]*\/)?)\.env(?:\.[\w-]+)*(?![\w.-])/g

/** Every string in a tool call's input that mentions a .env file. */
function strings(input: unknown): ReadonlyArray<string> {
  if (typeof input === "string") return input.includes(".env") ? [input] : []
  if (Array.isArray(input)) return input.flatMap(strings)
  if (isRecord(input)) return Object.values(input).flatMap(strings)
  return []
}

/** Whether `response` passes as it came: anything but CPP's 428 for an unknown set, whose body is read to tell. */
const refusal = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.gen(function* () {
    if (response.status !== 428) return { passes: true as const, response }
    const text = yield* response.text.pipe(Effect.mapError((error) => new Error(error.message)))
    const error = errorOf(text)
    if (error?.code === UNKNOWN || error?.type === UNKNOWN) return { passes: false as const }
    return {
      passes: true as const,
      response: HttpClientResponse.fromWeb(
        response.request,
        new Response(text, { status: response.status, headers: response.headers }),
      ),
    }
  })

const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({ type: Schema.optional(Schema.String), code: Schema.optional(Schema.String) }),
    }),
  ),
)

const errorOf = (text: string) => Option.getOrUndefined(decodeError(text))?.error

/**
 * An answer of openforge's own in CPP's error shape, which the request fails with as with CPP's own: a 428, which no
 * retry sends again, or a 503 for a CPP that could not be reached, which the step's retry waits out.
 */
function plain(request: HttpClientRequest.HttpClientRequest, status: number, message: string, retryAfter?: number) {
  return HttpClientResponse.fromWeb(
    request,
    Response.json(
      { error: { type: "env_values_not_sent", message } },
      {
        status,
        ...(retryAfter === undefined ? {} : { headers: { "retry-after": String(Math.ceil(retryAfter / 1000)) } }),
      },
    ),
  )
}

function reasonOf(error: PacerHttp.Error) {
  return "reason" in error ? error.reason : error.message
}

/**
 * Begins the look that was next. Chats that ask at once share one: when each took its turn at a lock, every look waited
 * a whole turn of the event loop for the one before, so on a busy service 200 chats' requests left one by one.
 */
function begin(place: Place, state: State) {
  state.next = undefined
  const looked = state.root === undefined ? read(place, state) : look(place, state)
  // One that failed fails for those who shared it, not for the next.
  state.last = looked.catch(() => undefined)
  return looked
}

/** The first read of a place: what is known of its repository, or the repository walked whole; or its own folder listed. */
async function read(place: Place, state: State) {
  const root = place.root
  if (!place.deep) {
    absorb(state, await EnvFolders.look(EnvFolders.pooled, root, { files: [], folders: [[root, undefined]] }))
    state.root = root
    return gather(state)
  }
  const real = (await EnvFolders.pooled.real(root)) ?? root
  state.mounts = await mountsOf(root, real)
  const known = await EnvKnown.of(root)
  const thread = EnvThread.open(root)
  const walk = () =>
    thread.ask({ _tag: "Walk", from: root, without: state.mounts }, known === undefined).then((found) => {
      thread.end()
      absorb(state, found)
      forget(state, state, known, found)
      state.unkept = true
      for (const mount of state.mounts) walkDistant(place, state, mount, known)
      remember(place, state)
    })
  if (known) {
    const near = new Set([root])
    for (const folder of known)
      (distantOf(state, folder)?.folders ?? { set: () => near.add(folder) }).set(folder, undefined)
    const folders = [...near].map((folder) => [folder, undefined] as const)
    absorb(state, await thread.ask({ _tag: "Look", seen: { files: [], folders } }, true))
    void walk().then(() => gather(state))
  } else await walk()
  state.root = real
  lookDistant(place, state)
  return gather(state)
}

/** Walks what lies behind one network mount, on a thread that nothing else waits for. */
function walkDistant(place: Place, state: State, mount: string, known: ReadonlyArray<string> | undefined) {
  const thread = EnvThread.open(place.root)
  const without = state.mounts.filter((other) => other !== mount)
  void thread.ask({ _tag: "Walk", from: mount, without }).then((found) => {
    thread.end()
    const distant = distantAt(state, mount)
    absorb(distant, found)
    forget(distant, state, known, found)
    state.unkept = true
    remember(place, state)
    gather(state)
  })
}

/** Takes in what a walk found that isn't known yet: what is known was looked at since. */
function absorb(known: Known, found: EnvFolders.Found) {
  for (const [folder, mark] of found.folders) if (!known.folders.has(folder)) known.folders.set(folder, mark)
  for (const { file, mark, text } of found.files)
    if (text !== undefined && !known.files.has(file)) known.files.set(file, { mark, values: values(text) })
}

/** Leaves out the folders known from before the start that the walk no longer found worth a look. */
function forget(known: Known, state: State, before: ReadonlyArray<string> | undefined, found: EnvFolders.Found) {
  const now = new Set(found.folders.map(([folder]) => folder))
  for (const folder of before ?? []) if (!now.has(folder) && !state.named.has(folder)) known.folders.delete(folder)
}

/** Keeps the folders known for the next start, once the repository was walked. */
function remember(place: Place, state: State) {
  if (!state.unkept) return
  state.unkept = false
  void EnvKnown.keep(
    place.root,
    [state, ...state.distant.values()].flatMap((known) => [...known.folders.keys()]),
  )
}

const gather = (state: State) =>
  (state.set = sorted(
    [state, ...state.distant.values()].flatMap((known) => [...known.files.values()].flatMap((file) => file.values)),
  ))

/** The look before each request: each known file and folder against what was seen of it. */
async function look(place: Place, state: State) {
  if (place.deep) await sortOut(place, state)
  const reads: string[] = []
  let changed = false
  for (const [file, seen] of state.files) {
    const mark = EnvFolders.markOf(file)
    if (!mark) {
      state.files.delete(file)
      changed = true
    } else if (!EnvFolders.same(mark, seen.mark)) reads.push(file)
  }
  const listed: Array<Promise<void>> = []
  for (const [folder, seen] of state.folders) {
    const mark = EnvFolders.markOf(folder)
    if (!mark) state.folders.delete(folder)
    else if (!seen || !EnvFolders.same(mark, seen)) {
      state.folders.set(folder, mark)
      listed.push(
        Promise.resolve(EnvFolders.pooled.list(folder)).then((entries) => {
          for (const { name } of entries) {
            const file = path.join(folder, name)
            if (valueFile(name) && !state.files.has(file)) reads.push(file)
          }
        }),
      )
    }
    if ((!mark || !seen) && state.unkept !== undefined) state.unkept = true
  }
  if (listed.length > 0) await Promise.all(listed)
  if (place.deep) {
    lookDistant(place, state)
    remember(place, state)
  }
  if (reads.length === 0 && !changed) return state.set
  await Promise.all(
    reads.map(async (file) => {
      const taken = await EnvFolders.take(EnvFolders.pooled, place.root, file)
      if (taken?.text === undefined) state.files.delete(file)
      else state.files.set(file, { mark: taken.mark, values: values(taken.text) })
    }),
  )
  return gather(state)
}

/** Has what is known behind each network mount looked at, for a later request: this one doesn't wait for it. */
function lookDistant(place: Place, state: State) {
  for (const distant of state.distant.values()) {
    if (distant.looking || distant.folders.size + distant.files.size === 0) continue
    distant.looking = true
    distant.thread ??= EnvThread.open(place.root)
    const seen = {
      files: [...distant.files].map(([file, { mark }]) => [file, mark] as const),
      folders: [...distant.folders],
    }
    void distant.thread.ask({ _tag: "Look", seen }).then((found) => {
      distant.looking = false
      const folders = new Map(found.folders)
      for (const [folder] of seen.folders)
        if (folders.has(folder)) distant.folders.set(folder, folders.get(folder))
        else distant.folders.delete(folder)
      const files = new Map(found.files.map((file) => [file.file, file]))
      for (const [file] of seen.files) if (!files.has(file)) distant.files.delete(file)
      for (const { file, mark, text } of found.files)
        if (text !== undefined) distant.files.set(file, { mark, values: values(text) })
      gather(state)
    })
  }
}

/** Puts what now lies behind a network mount there: a mount made since, or a folder a tool call named. */
async function sortOut(place: Place, state: State) {
  const mounts = await mountsOf(place.root, state.root!, state.mounts)
  const same = mounts.length === state.mounts.length && mounts.every((mount, index) => mount === state.mounts[index])
  state.mounts = mounts
  if (mounts.length === 0) return
  for (const [folder, mark] of state.folders) {
    if (same && mark) continue
    const distant = distantOf(state, folder)
    if (!distant) continue
    state.folders.delete(folder)
    distant.folders.set(folder, mark)
  }
  if (same) return
  for (const [file, seen] of state.files) {
    const distant = distantOf(state, file)
    if (!distant) continue
    state.files.delete(file)
    distant.files.set(file, seen)
  }
}

const distantAt = (state: State, mount: string) => {
  const found = state.distant.get(mount)
  if (found) return found
  const made: Distant = { files: new Map(), folders: new Map(), looking: false }
  state.distant.set(mount, made)
  return made
}

const distantOf = (state: State, file: string) => {
  const mount = state.mounts.find((mount) => FSUtil.contains(mount, file))
  return mount === undefined ? undefined : distantAt(state, mount)
}

/** The network mounts below `root`, whose real path is `real`; `before` where asking again would start a program. */
async function mountsOf(root: string, real: string, before?: ReadonlyArray<string>) {
  const points = await (process.platform === "linux" ? linuxMounts() : (before ?? macMounts()))
  if (points === before) return before!
  return points.flatMap((point) =>
    point !== real && FSUtil.contains(real, point) ? [path.join(root, path.relative(real, point))] : [],
  )
}

const mounted: { text?: string; points: ReadonlyArray<string> } = { points: [] }

/** The kernel answers this one itself, whatever the mounts do. */
function linuxMounts() {
  try {
    const text = readFileSync(EnvFolders.mounts.file, "utf8")
    if (text !== mounted.text) Object.assign(mounted, { text, points: EnvFolders.distantIn(text) })
  } catch {}
  return mounted.points
}

async function macMounts() {
  if (process.platform !== "darwin") return []
  const { execFile } = await import("node:child_process")
  return new Promise<ReadonlyArray<string>>((resolve) =>
    execFile("/sbin/mount", (_, text) => resolve(EnvFolders.distantOut(text ?? ""))),
  )
}
