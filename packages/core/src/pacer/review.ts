export * as PacerReview from "./review.js"

import { Context, Effect, Layer, Schema, Stream } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { Pacer } from "@opencode/schema/pacer"
import { PacerHeaders } from "./headers.js"
import { PacerHttp } from "./http.js"
import type { PacerIdentity } from "./identity.js"
import { PacerModels } from "./models.js"

// The person's review in the TUI (the workspace's spec `docs/specs/review-in-openforge.md`, sections 1 to 5): a task's
// review as the dashboard shows it, which of a chat's words are tasks, what waits for the person by chat tree, and his
// answers, read from and written to CLIProxyPacer's client routes with the chat's headers. CPP takes a write sent with
// the key as the answer of the person the key is mapped to (decision `5yvft9zwcypr`). Offered only while CPP's
// capabilities say `memory.person_review`; no agent tool reaches any of it.

/** A chat as these reads name it to CPP: its project and the headers that name it ({@link PacerIdentity.Chat}). */
export type Chat = PacerIdentity.Chat

/** How long a word CPP said is no task stays so, before it is asked again. */
export const UNKNOWN_MS = 60_000
/** How long a task's line (its title, state and what waits) is kept before it is asked again. */
export const KNOWN_MS = 10 * 60_000
/** Words remembered, known or not; past it the oldest goes. */
export const KEPT = 5_000
/** Bytes of files kept; past it the oldest goes. */
export const FILE_BYTES = 64 * 1024 * 1024

/** CPP said why not, in words for the person. */
export class Refused extends Schema.TaggedError<Refused>()("PacerReview.Refused", { reason: Schema.String }) {
  override get message() {
    return this.reason
  }
}

/** CPP cannot be asked now, or doesn't serve the person's review. */
export class Unavailable extends Schema.TaggedError<Unavailable>()("PacerReview.Unavailable", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

export type Error = Refused | Unavailable

export interface Interface {
  readonly offered: () => Effect.Effect<boolean>
  /** Which of `ids` are tasks of the chat's project; known ones are kept a while, so most asks read nothing. */
  readonly known: (chat: Chat, ids: ReadonlyArray<string>) => Effect.Effect<Pacer.ReviewKnown, Error>
  readonly waiting: (chat: Chat) => Effect.Effect<Pacer.ReviewWaiting, Error>
  readonly read: (chat: Chat, task: string) => Effect.Effect<Pacer.Review, Error>
  readonly mark: (
    chat: Chat,
    task: string,
    n: number,
    mark: Pacer.ReviewMark,
  ) => Effect.Effect<Pacer.ReviewWritten, Error>
  readonly note: (
    chat: Chat,
    task: string,
    note: string,
    write: Pacer.ReviewNoteWrite,
  ) => Effect.Effect<Pacer.ReviewWritten, Error>
  readonly unnote: (chat: Chat, task: string, note: string) => Effect.Effect<Pacer.ReviewWritten, Error>
  readonly comment: (chat: Chat, task: string, text: string) => Effect.Effect<Pacer.ReviewWritten, Error>
  readonly verdict: (
    chat: Chat,
    task: string,
    verdict: Pacer.ReviewVerdict,
  ) => Effect.Effect<Pacer.ReviewWritten, Error>
  readonly undo: (chat: Chat, task: string, round: number) => Effect.Effect<Pacer.ReviewWritten, Error>
  /** A file's bytes and type; `copy` a picture's copy at most that many pixels long (2560 or 320). */
  readonly file: (
    sha256: string,
    copy?: 2560 | 320,
  ) => Effect.Effect<{ readonly bytes: Uint8Array; readonly mime: string }, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerReview") {}

const Actor = Schema.NullOr(
  Schema.Struct({
    person: Schema.optional(Schema.NullOr(Schema.String)),
    role: Schema.optional(Schema.NullOr(Schema.String)),
    chat: Schema.optional(Schema.NullOr(Schema.String)),
    title: Schema.optional(Schema.NullOr(Schema.String)),
  }),
)
type Actor = typeof Actor.Type

const Parent = Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.String })))

const WireFile = Schema.NullOr(
  Schema.Struct({
    sha256: Schema.String,
    mime: Schema.String,
    width: Schema.optional(Schema.NullOr(Schema.Finite)),
    height: Schema.optional(Schema.NullOr(Schema.Finite)),
    lines: Schema.optional(Schema.NullOr(Schema.Finite)),
  }),
)
const Answer = Schema.Literals(["pass", "deny", "dismiss"])

const WireItem = Schema.Struct({
  n: Schema.Finite,
  kind: Schema.Literals(["picture", "text", "decision"]),
  name: Schema.String,
  comment: Schema.optional(Schema.NullOr(Schema.String)),
  verdict: Schema.optional(Schema.NullOr(Answer)),
  choice: Schema.optional(Schema.NullOr(Schema.Finite)),
  judged: Schema.optional(
    Schema.NullOr(Schema.Struct({ answer: Answer, choice: Schema.optional(Schema.NullOr(Schema.Finite)), by: Actor })),
  ),
  file: Schema.optional(WireFile),
  compare: Schema.optional(WireFile),
  compare_name: Schema.optional(Schema.NullOr(Schema.String)),
  compare_comment: Schema.optional(Schema.NullOr(Schema.String)),
  question: Schema.optional(Schema.NullOr(Schema.String)),
  options: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  // Its item in its task's stream: every version of it has the same.
  item: Schema.optional(Schema.NullOr(Schema.String)),
})

const WireNote = Schema.Struct({
  id: Schema.String,
  item: Schema.Finite,
  pane: Schema.String,
  text: Schema.String,
  by: Schema.optional(Actor),
  x: Schema.optional(Schema.NullOr(Schema.Finite)),
  y: Schema.optional(Schema.NullOr(Schema.Finite)),
  w: Schema.optional(Schema.NullOr(Schema.Finite)),
  h: Schema.optional(Schema.NullOr(Schema.Finite)),
  points: Schema.optional(Schema.NullOr(Schema.Array(Schema.Array(Schema.Finite)))),
  line: Schema.optional(Schema.NullOr(Schema.Finite)),
  to: Schema.optional(Schema.NullOr(Schema.Finite)),
  quote: Schema.optional(Schema.NullOr(Schema.String)),
})

const WireReview = Schema.Struct({
  task: Schema.Struct({ id: Schema.String, title: Schema.String, state: Schema.String, parent: Parent }),
  project: Schema.Struct({ id: Schema.String, name: Schema.String }),
  goal: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.String }))),
  rounds: Schema.Array(
    Schema.Struct({
      round: Schema.Finite,
      opened: Schema.Finite,
      by: Schema.optional(Actor),
      // From a CPP that says it apart (2026-12-23); an older one puts the words in front of `comment`.
      notice: Schema.optional(Schema.NullOr(Schema.String)),
      comment: Schema.optional(Schema.NullOr(Schema.String)),
      // "pass", "deny" or "closed", and any word a newer CPP says: one refused would make the whole review unreadable.
      verdict: Schema.optional(Schema.NullOr(Schema.String)),
      closed: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            why: Schema.optional(Schema.NullOr(Schema.String)),
            task: Schema.optional(Schema.NullOr(Schema.String)),
            round: Schema.optional(Schema.NullOr(Schema.Finite)),
          }),
        ),
      ),
      decided: Schema.optional(Schema.NullOr(Schema.Finite)),
      items: Schema.Array(WireItem),
      notes: Schema.Array(WireNote),
    }),
  ),
  summary: Schema.optional(Schema.NullOr(Schema.String)),
  stream: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        parts: Schema.Array(
          Schema.Struct({
            task: Schema.String,
            title: Schema.String,
            round: Schema.Finite,
            items: Schema.Array(WireItem),
          }),
        ),
      }),
    ),
  ),
})

type WireRound = (typeof WireReview.Type)["rounds"][number]

const WireKnown = Schema.Struct({
  tasks: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      state: Schema.String,
      parent: Parent,
      round: Schema.optional(Schema.NullOr(Schema.Finite)),
      waiting: Schema.Finite,
    }),
  ),
})

const WireWaiting = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      task: Schema.Struct({ id: Schema.String, title: Schema.String, parent: Parent }),
      // None on a task that waits for its steps' items alone.
      round: Schema.optional(Schema.NullOr(Schema.Finite)),
      since: Schema.Finite,
      items: Schema.Finite,
      waiting: Schema.Finite,
    }),
  ),
})

const WireWritten = Schema.Struct({
  withdrawn: Schema.optional(Schema.NullOr(Schema.Finite)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  moved: Schema.optional(Schema.NullOr(Schema.Boolean)),
})
const decodeWritten = Schema.decodeUnknownOption(Schema.fromJsonString(WireWritten))
const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ message: Schema.optional(Schema.String) }) })),
)

type KnownLine = Pacer.ReviewKnown["items"][number]

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* PacerHttp.Service
    const models = yield* PacerModels.Service

    const offered = () => Effect.map(models.get(), (catalog) => catalog?.pacer?.memory?.personReview === true)
    const refuseUnoffered = Effect.flatMap(offered(), (yes) =>
      yes ? Effect.void : Effect.fail(new Unavailable({ reason: "CLIProxyPacer doesn't serve reviews to openforge." })),
    )
    const headers = (chat: Chat) =>
      PacerHeaders.chat({
        sessionID: chat.sessionID,
        parentID: chat.parentID,
        project: chat.headers,
        agent: chat.agent,
      })
    const base = (chat: Chat) => `/pacer/v1/memory/${encodeURIComponent(chat.project)}`
    const taskPath = (chat: Chat, task: string) => `${base(chat)}/tasks/${encodeURIComponent(task)}`

    /** By project and word: the task's line, or `null` for no task, with when it was learnt. */
    const words = new Map<string, { readonly line: KnownLine | null; readonly at: number }>()
    const files = new Map<string, { readonly bytes: Uint8Array; readonly mime: string }>()
    let fileBytes = 0

    const keepWord = (key: string, line: KnownLine | null, at: number) => {
      words.delete(key)
      words.set(key, { line, at })
      if (words.size > KEPT) words.delete(words.keys().next().value!)
    }
    const keepFile = (key: string, file: { readonly bytes: Uint8Array; readonly mime: string }) => {
      if (files.has(key)) return
      files.set(key, file)
      fileBytes += file.bytes.byteLength
      while (fileBytes > FILE_BYTES && files.size > 1) {
        const [oldest, held] = files.entries().next().value!
        files.delete(oldest)
        fileBytes -= held.bytes.byteLength
      }
    }

    /** A write: CPP's answer as it came, its refusal in its own words. */
    const write = (chat: Chat, path: string, method: "PUT" | "DELETE" | "POST", body: unknown) =>
      Effect.gen(function* () {
        yield* refuseUnoffered
        const answer = yield* http
          .relay(path, { headers: headers(chat) }, { method, body })
          .pipe(Effect.mapError((error) => new Unavailable({ reason: error.message })))
        if (answer.status >= 200 && answer.status < 300) {
          const written = decodeWritten(answer.body)
          if (written._tag === "None") return {}
          return {
            ...(written.value.withdrawn == null ? {} : { withdrawn: written.value.withdrawn }),
            ...(written.value.state == null ? {} : { state: written.value.state }),
            ...(written.value.moved == null ? {} : { moved: written.value.moved }),
          } satisfies Pacer.ReviewWritten
        }
        const said = decodeError(answer.body)
        const reason = said._tag === "Some" ? said.value.error.message : undefined
        if (answer.status >= 500 || reason === undefined)
          return yield* new Unavailable({ reason: reason ?? `CLIProxyPacer answered ${answer.status}.` })
        return yield* new Refused({ reason: sentence(reason) })
      })

    return Service.of({
      offered,

      known: Effect.fn("PacerReview.known")(function* (chat, ids) {
        if (!(yield* offered())) return { items: [] }
        const now = Date.now()
        const unique = [...new Set(ids)]
        const fresh = (word: string) => {
          const held = words.get(`${chat.project}\n${word}`)
          if (!held) return false
          return now - held.at < (held.line === null ? UNKNOWN_MS : KNOWN_MS)
        }
        const asked = unique.filter((word) => !fresh(word))
        if (asked.length > 0) {
          const answer = yield* http
            .post(`${base(chat)}/tasks/known`, { ids: asked }, WireKnown, { headers: headers(chat), failover: true })
            .pipe(Effect.mapError(failure))
          const found = new Map(answer.body.tasks.map((task) => [task.id, task]))
          asked.forEach((word) => {
            const task = found.get(word)
            keepWord(
              `${chat.project}\n${word}`,
              task === undefined
                ? null
                : {
                    id: task.id,
                    title: task.title,
                    state: task.state,
                    ...(task.parent ? { parent: task.parent } : {}),
                    ...(task.round == null ? {} : { round: task.round }),
                    waiting: Math.max(0, Math.floor(task.waiting)),
                  },
              now,
            )
          })
        }
        return {
          items: unique.flatMap((word) => {
            const line = words.get(`${chat.project}\n${word}`)?.line
            return line ? [line] : []
          }),
        }
      }),

      waiting: Effect.fn("PacerReview.waiting")(function* (chat) {
        yield* refuseUnoffered
        const answer = yield* http
          .get(`${base(chat)}/review/waiting`, WireWaiting, { headers: headers(chat), failover: true })
          .pipe(Effect.mapError(failure))
        const skew = skewOf(answer.offset)
        return {
          items: answer.body.items.map((item) => ({
            task: {
              id: item.task.id,
              title: item.task.title,
              ...(item.task.parent ? { parent: item.task.parent } : {}),
            },
            ...(item.round == null ? {} : { round: item.round }),
            since: item.since - skew,
            items: Math.max(0, Math.floor(item.items)),
            waiting: Math.max(0, Math.floor(item.waiting)),
          })),
        }
      }),

      read: Effect.fn("PacerReview.read")(function* (chat, task) {
        yield* refuseUnoffered
        const answer = yield* http
          .get(`${taskPath(chat, task)}/review`, WireReview, { headers: headers(chat), failover: true })
          .pipe(Effect.mapError(failure))
        return reviewOf(answer.body, skewOf(answer.offset))
      }),

      mark: (chat, task, n, mark) =>
        write(chat, `${taskPath(chat, task)}/review/items/${n}`, "PUT", {
          verdict: mark.verdict,
          ...(mark.choice === undefined ? {} : { choice: mark.choice }),
        }),
      note: (chat, task, note, body) =>
        write(chat, `${taskPath(chat, task)}/review/notes/${encodeURIComponent(note)}`, "PUT", body),
      unnote: (chat, task, note) =>
        write(chat, `${taskPath(chat, task)}/review/notes/${encodeURIComponent(note)}`, "DELETE", {}),
      comment: (chat, task, text) => write(chat, `${taskPath(chat, task)}/review/comment`, "PUT", { text }),
      verdict: (chat, task, verdict) => write(chat, `${taskPath(chat, task)}/review/verdict`, "POST", verdict),
      undo: (chat, task, round) => write(chat, `${taskPath(chat, task)}/review/undo`, "POST", { round }),

      file: Effect.fn("PacerReview.file")(function* (sha256, copy) {
        const key = `${sha256}:${copy ?? ""}`
        const held = files.get(key)
        if (held) return held
        if (!/^[0-9a-f]{64}$/.test(sha256)) return yield* new Refused({ reason: "No such file." })
        const answer = yield* http
          .stream(`/pacer/v1/files/${sha256}${copy === undefined ? "" : `?copy=${copy}`}`, { failover: true })
          .pipe(Effect.mapError(failure))
        const chunks = yield* Stream.runCollect(answer.body).pipe(
          Effect.mapError((error) => new Unavailable({ reason: error.message })),
        )
        const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0))
        chunks.reduce((at, chunk) => {
          bytes.set(chunk, at)
          return at + chunk.byteLength
        }, 0)
        const file = {
          bytes,
          mime: answer.headers["content-type"]?.split(";")[0]?.trim() || "application/octet-stream",
        }
        keepFile(key, file)
        return file
      }),
    })
  }),
)

export const node = makeGlobalNode({ service: Service, layer, deps: [PacerHttp.node, PacerModels.node] })

/** CPP's clock minus this one's, from an answer's `Date`; 0 without one. */
function skewOf(offset: PacerHttp.Offset | undefined) {
  return offset === undefined ? 0 : Math.round((offset.low + offset.high) / 2)
}

/**
 * Who an actor is, in words: an agent's chat title, else "<person> as <role>"; none for the person himself, whose writes
 * CPP keeps as `chat: "dashboard"` wherever he gave them (one given in openforge says so only in its `via`).
 */
function who(actor: Actor | undefined) {
  if (!actor) return undefined
  if (actor.chat === "dashboard" || actor.role === "owner") return undefined
  if (actor.title) return actor.title
  if (actor.person && actor.role) return `${actor.person} as ${actor.role}`
  return actor.role ?? actor.person ?? undefined
}

/** A sender in words, the person's own name included. */
function sender(actor: Actor | undefined) {
  if (!actor) return undefined
  return who(actor) ?? actor.person ?? undefined
}

function fileOf(file: typeof WireFile.Type | undefined): Pacer.ReviewFile | undefined {
  if (!file) return undefined
  return {
    sha256: file.sha256,
    mime: file.mime,
    ...(file.width == null ? {} : { width: file.width }),
    ...(file.height == null ? {} : { height: file.height }),
    ...(file.lines == null ? {} : { lines: file.lines }),
  }
}

/** Where a note is on its item, in words. */
function whereOf(note: typeof WireNote.Type) {
  const side = note.pane === "compare" ? "on the comparison, " : ""
  if (note.line != null)
    return `${side}${note.to != null && note.to !== note.line ? `lines ${note.line}–${note.to}` : `line ${note.line}`}`
  if (note.points && note.points.length > 0) return `${side}an outline of ${note.points.length} points`
  if (note.x != null && note.y != null && note.w != null && note.h != null)
    return `${side}box at ${note.x},${note.y} size ${note.w}×${note.h}`
  return undefined
}

/** Where a note is, as numbers: a box (with an outline's points) or lines; nothing for a comment. */
function placeOf(note: typeof WireNote.Type) {
  if (note.line != null)
    return { line: note.line, to: note.to ?? note.line, ...(note.quote ? { quote: note.quote } : {}) }
  if (note.x == null || note.y == null || note.w == null || note.h == null) return {}
  const points = note.points?.flatMap((point) => (point.length >= 2 ? [[point[0]!, point[1]!] as const] : []))
  return { x: note.x, y: note.y, w: note.w, h: note.h, ...(points && points.length >= 3 ? { points } : {}) }
}

/** How a round ended: the person's verdict, or closed without one, as every word not known here is; nothing while open. */
function endOf(round: WireRound): Pick<Pacer.ReviewRound, "verdict" | "closed"> {
  if (!round.verdict) return {}
  if (round.verdict === "pass" || round.verdict === "deny") return { verdict: round.verdict }
  return {
    closed: {
      ...(round.closed?.why ? { why: round.closed.why } : {}),
      ...(round.closed?.task ? { task: round.closed.task } : {}),
      ...(round.closed?.round == null ? {} : { round: round.closed.round }),
    },
  }
}

/**
 * The item that waits in the place of `item` of a replaced round. CPP names one round for the whole replaced one, though
 * its items may have gone on in several steps; so each is found by the rule CPP replaces a round by (`replace_older`):
 * another version of it, an item of its name, or one compared with its file, in the round CPP names first.
 */
function newerOf(
  item: typeof WireItem.Type,
  round: WireRound,
  wire: typeof WireReview.Type,
): Pacer.ReviewItem["newer"] {
  if (round.closed?.why !== "replaced" || item.kind === "decision") return
  const named = (part: { readonly task: string }) => (part.task === round.closed?.task ? 0 : 1)
  const waiting = [...(wire.stream?.parts ?? [])]
    .sort((a, b) => named(a) - named(b))
    .flatMap((part) => part.items.filter((one) => one.kind !== "decision").map((one) => ({ part, one })))
  const found =
    waiting.find(({ one }) => item.item && one.item === item.item) ??
    waiting.find(({ one }) => one.name === item.name) ??
    waiting.find(({ one }) => item.file && one.compare?.sha256 === item.file.sha256)
  if (!found) return
  return { task: found.part.task, title: found.part.title, round: found.part.round, n: found.one.n }
}

export function reviewOf(wire: typeof WireReview.Type, skew = 0): Pacer.Review {
  return {
    task: {
      id: wire.task.id,
      title: wire.task.title,
      state: wire.task.state,
      ...(wire.task.parent ? { parent: wire.task.parent } : {}),
    },
    project: wire.project,
    ...(wire.goal ? { goal: wire.goal } : {}),
    rounds: wire.rounds.map((round) => {
      const by = sender(round.by)
      return {
        round: round.round,
        opened: round.opened - skew,
        ...(by === undefined ? {} : { by }),
        ...(round.notice?.trim() ? { notice: round.notice.trim() } : {}),
        ...(round.comment ? { comment: round.comment } : {}),
        ...endOf(round),
        ...(round.decided == null ? {} : { decided: round.decided - skew }),
        items: round.items.map((item) => {
          const file = fileOf(item.file)
          const compare = fileOf(item.compare)
          const judged = item.judged
          const newer = newerOf(item, round, wire)
          return {
            n: item.n,
            kind: item.kind,
            name: item.name,
            ...(item.comment ? { comment: item.comment } : {}),
            ...(item.verdict ? { verdict: item.verdict } : {}),
            ...(item.choice == null ? {} : { choice: item.choice }),
            ...(judged
              ? {
                  judged: {
                    answer: judged.answer,
                    ...(judged.choice == null ? {} : { choice: judged.choice }),
                    by: sender(judged.by) ?? "its reviewer",
                  },
                }
              : {}),
            ...(file ? { file } : {}),
            ...(compare ? { compare } : {}),
            ...(item.compare_name ? { compareName: item.compare_name } : {}),
            ...(item.compare_comment ? { compareComment: item.compare_comment } : {}),
            ...(item.question ? { question: item.question } : {}),
            ...(item.options ? { options: item.options } : {}),
            ...(newer ? { newer } : {}),
          } satisfies Pacer.ReviewItem
        }),
        notes: round.notes.map((note) => {
          const author = who(note.by)
          const where = whereOf(note)
          return {
            id: note.id,
            item: note.item,
            pane: note.pane,
            text: note.text,
            ...(author === undefined ? {} : { by: author }),
            ...(where === undefined ? {} : { where }),
            ...placeOf(note),
          } satisfies Pacer.ReviewNote
        }),
      }
    }),
    ...(wire.stream?.parts.length
      ? {
          waiting: wire.stream.parts.map((part) => ({
            task: part.task,
            title: part.title,
            round: part.round,
            items: part.items.map((item) => item.n),
          })),
        }
      : {}),
    ...(wire.summary ? { summary: wire.summary } : {}),
  }
}

/** CPP's refusals in its own words, which are written for a person; the rest as unavailable. */
function failure(error: PacerHttp.Error): Error {
  if (error._tag === "PacerHttp.NotFound") return new Refused({ reason: "CLIProxyPacer knows no such task." })
  if (error._tag === "PacerHttp.Unexpected" && error.status !== undefined && error.status >= 400 && error.status < 500)
    return new Refused({ reason: sentence(error.reason) })
  if (error._tag === "PacerHttp.Refused" && error.status === 403) return new Refused({ reason: sentence(error.reason) })
  return new Unavailable({ reason: error.message })
}

function sentence(text: string) {
  const trimmed = text.trim()
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}${/[.!?]$/.test(trimmed) ? "" : "."}`
}
