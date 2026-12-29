export * as PacerClips from "./clips.js"

import { Clock, Context, Duration, Effect, Layer, Schema, Stream } from "effect"
import { Clip } from "@opencode/util/clip"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FileStore } from "@opencode/util/file-store"
import { Environment } from "../environment/index.js"
import { PacerHttp } from "./http.js"
import { PacerTools } from "./tools.js"

// Videos and sound files in a review, as CLIProxyPacer takes and gives them (its `/pacer/v1/clips`): what
// `Clip.handIn` asks of it for a project, for the task tool and for `openforge cpp hand-in` through the service, and a
// clip as whoever opens its item sees it: its stills with their moments, or a sound's wave, and what is said in it.

const Shown = Schema.Struct({
  width: Schema.optional(Schema.NullOr(Schema.Finite)),
  height: Schema.optional(Schema.NullOr(Schema.Finite)),
  clip: Schema.Struct({ kind: Schema.String, ms: Schema.Finite }),
  stills: Schema.optional(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({ url: Schema.NullOr(Schema.String), frame: Schema.Finite, ms: Schema.Finite }),
      ),
    ),
  ),
  wave: Schema.optional(Schema.NullOr(Schema.Struct({ url: Schema.NullOr(Schema.String) }))),
  transcript: Schema.Struct({
    state: Schema.String,
    text: Schema.optional(Schema.NullOr(Schema.String)),
    why: Schema.optional(Schema.NullOr(Schema.String)),
  }),
})

/** A clip to look at: its pictures in order, each named by its moment, and what is said in it, in words. */
export interface Seen {
  readonly pictures: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array; readonly mime: string }>
  readonly transcript: string
  /** How a mark says where it is on it. */
  readonly marks: string
}

export interface Interface {
  /** CLIProxyPacer for a hand-in of `project` (its identity), `row` keeping the row's picture. */
  readonly server: (project: string) => Clip.Server
  /** One of the file store's calls for `project`, with a ticket of its own. */
  readonly store: (project: string) => FileStore.Call
  /** The clip of a checksum CLIProxyPacer knows as one. */
  readonly see: (sha256: string) => Effect.Effect<Seen, PacerHttp.Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerClips") {}

/** A picture's bytes wait this long, as any review file's do. */
const PICTURE_TIMEOUT = PacerTools.DOWNLOAD_TIMEOUT
/** A call of the file store: CLIProxyPacer answers each within 15 seconds, and says itself when it goes on. */
const STORE_TIMEOUT = Duration.seconds(30)
const Ticket = Schema.Struct({ ticket: Schema.String, ends: Schema.Finite })
/** A ticket is asked for anew this long before it ends. */
const TICKET_SPARE = Duration.minutes(5)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* PacerHttp.Service
    const tools = yield* PacerTools.Service
    const tickets = new Map<string, typeof Ticket.Type>()

    const ticket = Effect.fnUntraced(function* (project: string) {
      const held = tickets.get(project)
      if (held && held.ends - Duration.toMillis(TICKET_SPARE) > (yield* Clock.currentTimeMillis)) return held.ticket
      const answer = yield* http.post(
        "/pacer/v1/file-store/ticket",
        { project, job: "openforge-review" },
        Ticket,
        { timeout: STORE_TIMEOUT },
      )
      tickets.set(project, answer.body)
      return answer.body.ticket
    })

    const store =
      (project: string): FileStore.Call =>
      (name, body) =>
        Effect.gen(function* () {
          const answer = yield* http.relay(
            `/pacer/v1/file-store/${name}`,
            { timeout: STORE_TIMEOUT, ticket: yield* ticket(project) },
            { method: "POST", body },
          )
          // One of an earlier start of CLIProxyPacer's: the next call asks for another.
          if (answer.status === 401) tickets.delete(project)
          const wait = Number(answer.headers["retry-after"])
          return {
            status: answer.status === 401 ? 503 : answer.status,
            ...(wait > 0 ? { retryAfter: wait } : {}),
            body: parsed(answer.body),
          }
        }).pipe(
          // A ticket refused, as to a key without the file store, is an answer of the call.
          Effect.catchIf(
            (error) => error._tag !== "PacerHttp.Unreachable",
            (error) =>
              Effect.succeed({
                status: "status" in error ? (error.status ?? 400) : 400,
                body: { error: { type: "not_allowed", message: "reason" in error ? error.reason : error.message } },
              }),
          ),
          Effect.mapError((error) => error.message),
        )

    return Service.of({
      store,
      server: (project) => ({
        asked: http
          .get(`/pacer/v1/clips?${new URLSearchParams({ project })}`, Clip.Asked, { failover: true })
          .pipe(
            Effect.map((answer) => answer.body),
            // One from before clips has no such route.
            Effect.catchTag("PacerHttp.NoPacer", (error) =>
              error.type === undefined ? Effect.undefined : Effect.fail(error),
            ),
            Effect.mapError(refused),
          ),
        known: (sha256) =>
          http.head(`/pacer/v1/files/${sha256}`).pipe(
            Effect.map((status) => status === 200),
            Effect.mapError(refused),
          ),
        row: (bytes, sha256) => tools.upload(bytes, "image/jpeg", sha256).pipe(Effect.mapError(refused)),
        store: store(project),
        register: (sha256, clip) =>
          http.relay(`/pacer/v1/clips/${sha256}`, { timeout: STORE_TIMEOUT }, { method: "PUT", body: { project, ...clip } }).pipe(
            Effect.mapError(refused),
            Effect.flatMap((answer) =>
              answer.status >= 200 && answer.status < 300 ? Effect.void : Effect.fail(notRegistered(answer)),
            ),
          ),
      }),
      see: Effect.fn("PacerClips.see")(function* (sha256) {
        const shown = (yield* http.get(`/pacer/v1/clips/${sha256}`, Shown, { failover: true })).body
        const stills = shown.stills ?? []
        const named = shown.wave
          ? [{ url: shown.wave.url, name: `The sound's wave, 0:00.00 to ${time(shown.clip.ms)}` }]
          : stills.map((still, at) => ({
              url: still.url,
              name: `Still ${at + 1} of ${stills.length}, at ${time(still.ms)} (frame ${still.frame})`,
            }))
        const pictures = yield* Effect.forEach(
          named,
          Effect.fnUntraced(function* ({ url, name }) {
            if (url === null) return []
            const answer = yield* http.stream(url, { timeout: PICTURE_TIMEOUT })
            const chunks = yield* Stream.runCollect(answer.body)
            return [
              {
                name,
                bytes: Buffer.concat(Array.from(chunks)),
                mime: answer.headers["content-type"]?.split(";")[0] ?? "image/jpeg",
              },
            ]
          }),
          { concurrency: 4 },
        )
        return {
          pictures: pictures.flat(),
          transcript: spoken(shown.transcript),
          marks: shown.wave
            ? "A mark names its moment with at, in seconds."
            : `A mark names its moment with at, in seconds; a box or outline is in the pixels of its ${shown.width}×${shown.height} frames, however large a still is shown.`,
        }
      }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [PacerHttp.node, PacerTools.node] })

/** A chat's computer, this one or a machine, as {@link Clip.handIn} reads and works on it. */
export const computer = (environment: Environment.Interface): Clip.Computer => {
  if (environment.local) return Clip.local(environment.spawner)
  const files = environment.files
  return {
    local: false,
    spawner: environment.spawner,
    path: environment.path,
    read: (file) => Environment.stream(files, file),
    list: (folder) => Effect.map(files.list(folder), (entries) => entries.map((entry) => entry.name)),
    mkdir: files.mkdir,
    remove: files.remove,
    // A machine's home is on its disk, where its temporary folder may be a part of its memory.
    temporary: (environment.home ?? Effect.undefined).pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.map((home) => (home === undefined ? "/tmp" : environment.path.join(home, ".cache"))),
    ),
  }
}

/** `0:02.46`, with hours only where there are any, as CLIProxyPacer writes a moment. */
export function time(ms: number) {
  const two = (value: number) => String(Math.floor(value)).padStart(2, "0")
  const rest = `${two((ms / 1000) % 60)}.${two((ms / 10) % 100)}`
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}:${rest}`
  return `${Math.floor(ms / 3_600_000)}:${two((ms / 60_000) % 60)}:${rest}`
}

function spoken(transcript: (typeof Shown.Type)["transcript"]) {
  if (transcript.state === "none") return "It has no sound."
  if (transcript.state === "making") return "What is said in it isn't written down yet."
  if (transcript.state !== "ready") return "What is said in it couldn't be written down."
  if (!transcript.text?.trim()) return "Nothing is said in it, as far as a machine could tell."
  return `What is said in it, as a machine wrote it down: ${JSON.stringify(transcript.text.trim())}`
}

const refused = (error: PacerHttp.Error) =>
  new Clip.Refused({
    // Its 404 says what is missing, such as the project: the proxy has a pacer.
    message: error._tag === "PacerHttp.NoPacer" ? `CLIProxyPacer: ${error.reason}` : error.message,
    again: error._tag === "PacerHttp.Unreachable",
  })

const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })),
)

/** Why CLIProxyPacer didn't register a clip, in its own words. */
export function notRegistered(answer: { readonly status: number; readonly body: string }) {
  const said = decodeError(answer.body)
  return new Clip.Refused({
    message: `CLIProxyPacer didn't take it: ${said._tag === "Some" ? said.value.error.message : `HTTP ${answer.status}`}`,
    again: answer.status >= 500 || answer.status === 429,
  })
}

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
function parsed(body: string) {
  const json = decodeJson(body)
  return json._tag === "Some" ? json.value : undefined
}
