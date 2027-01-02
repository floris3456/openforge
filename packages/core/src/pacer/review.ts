export * as PacerReview from "./review.js"

import { Context, Effect, Layer, Schema, Stream } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import type { Pacer } from "@opencode/schema/pacer"
import { SessionID } from "@opencode/schema/session-id"
import { PacerClips } from "./clips.js"
import { PacerHeaders } from "./headers.js"
import { PacerHttp } from "./http.js"
import type { PacerIdentity } from "./identity.js"
import { PacerModels } from "./models.js"
import { PacerReviews } from "./reviews.js"

// The person's review in the TUI (the workspace's spec `docs/specs/review-in-openforge.md`, sections 1 to 5): a task's
// review as the dashboard shows it, which of a chat's words are tasks, what waits for the person by chat tree, and his
// answers, read from and written to CLIProxyPacer's client routes with the chat's headers. CPP takes a write sent with
// the key as the answer of the person the key is mapped to (decision `5yvft9zwcypr`). Offered only while CPP's
// capabilities say `memory.person_review`; no agent tool reaches any of it.
//
// A task of another project (the workspace's spec `docs/specs/links-to-review-items.md`) is read and written there, by
// what the person's key may see, whatever the chat's project may: CPP says which project it is in. Such a call leaves
// out the chat's headers, as CPP answers a chat that was moved into a project by that project alone.

/**
 * A chat as these reads name it to CPP: its project and the headers that name it ({@link PacerIdentity.Chat}); and the
 * chat whose command makes the call, which a write names too (`PacerHeaders.command`).
 */
export type Chat = PacerIdentity.Chat & { readonly command?: SessionID }

/** How long a word CPP said is no task stays so, before it is asked again. */
export const UNKNOWN_MS = 60_000
/** How long a task's line (its title, state and what waits) is kept before it is asked again. */
export const KNOWN_MS = 10 * 60_000
/** Words remembered, known or not; past it the oldest goes. */
export const KEPT = 5_000
/** Bytes of files kept; past it the oldest goes. */
export const FILE_BYTES = 64 * 1024 * 1024

/**
 * CPP said why not, in words for the person; `stands` when it is that the item he saw has a newer version by now, or has
 * left the review.
 */
export class Refused extends Schema.TaggedError<Refused>()("PacerReview.Refused", {
  reason: Schema.String,
  stands: Schema.optional(Schema.Literals(["newer", "left"])),
}) {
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

/** A main chat, as a review that waits names the one it comes from. */
export type Main = NonNullable<Pacer.ReviewWaiting["items"][number]["chat"]>

export interface Interface {
  readonly offered: () => Effect.Effect<boolean>
  /** Which of `ids` are tasks of the chat's project; known ones are kept a while, so most asks read nothing. */
  readonly known: (chat: Chat, ids: ReadonlyArray<string>) => Effect.Effect<Pacer.ReviewKnown, Error>
  /** Which of `ids` are tasks of any project the person can see; of the chat's own alone from a CPP that can't say. */
  readonly refs: (chat: Chat, ids: ReadonlyArray<string>) => Effect.Effect<Pacer.ReviewRefs, Error>
  /**
   * What waits in the chat's project, by the chat's tree alone from a CPP that can't say; `mainOf` a chat's main chat.
   * With `task`, in the project that one is in.
   */
  readonly waiting: (
    chat: Chat,
    mainOf: (sessionID: SessionID) => Effect.Effect<Main | undefined>,
    task?: string,
  ) => Effect.Effect<Pacer.ReviewWaiting, Error>
  /** What waits in all his projects, by top-level task; none for a key that may not read it. */
  readonly everywhere: () => Effect.Effect<Pacer.ReviewEverywhere, Error>
  /** `held`: as he left it when he ended it, of one that is held (`PacerHeld`). */
  readonly read: (chat: Chat, task: string, held?: boolean) => Effect.Effect<Pacer.Review, Error>
  /** Item `n` of the task's round `round` as it was before, with what the person answered then. */
  readonly earlier: (chat: Chat, task: string, round: number, n: number) => Effect.Effect<Pacer.ReviewEarlier, Error>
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
  /** The person's note on the task itself, in its history and told to who works on it. */
  readonly taskNote: (chat: Chat, task: string, note: string) => Effect.Effect<Pacer.ReviewWritten, Error>
  readonly verdict: (
    chat: Chat,
    task: string,
    verdict: Pacer.ReviewVerdict,
  ) => Effect.Effect<Pacer.ReviewWritten, Error>
  readonly undo: (chat: Chat, task: string, what: Pacer.ReviewUndo) => Effect.Effect<Pacer.ReviewWritten, Error>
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
    clip: Schema.optional(Schema.NullOr(Schema.Struct({ kind: Schema.String, ms: Schema.Finite }))),
  }),
)
const Answer = Schema.Literals(["pass", "deny", "dismiss"])

const WireItem = Schema.Struct({
  n: Schema.Finite,
  kind: Schema.Literals(["picture", "text", "decision"]),
  name: Schema.String,
  // Any scope a newer CPP says: one refused would make the whole review unreadable.
  to_judge: Schema.optional(
    Schema.NullOr(Schema.Struct({ scope: Schema.String, text: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
  // The newest earlier version that was passed whole, which its reviewer compares the rest of a part with.
  whole_before: Schema.optional(Schema.Unknown),
  comment: Schema.optional(Schema.NullOr(Schema.String)),
  verdict: Schema.optional(Schema.NullOr(Answer)),
  choice: Schema.optional(Schema.NullOr(Schema.Finite)),
  judged: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        answer: Answer,
        choice: Schema.optional(Schema.NullOr(Schema.Finite)),
        by: Actor,
        rest_unchanged: Schema.optional(Schema.NullOr(Schema.Boolean)),
      }),
    ),
  ),
  file: Schema.optional(WireFile),
  compare: Schema.optional(WireFile),
  compare_name: Schema.optional(Schema.NullOr(Schema.String)),
  compare_comment: Schema.optional(Schema.NullOr(Schema.String)),
  question: Schema.optional(Schema.NullOr(Schema.String)),
  options: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  // Its number in its task's stream, by which people and agents name it; `n` where a row has none.
  place: Schema.optional(Schema.NullOr(Schema.Finite)),
  // Its item in its task's stream: every version of it has the same; and which version this is.
  item: Schema.optional(Schema.NullOr(Schema.String)),
  version: Schema.optional(Schema.NullOr(Schema.Finite)),
  // When its judge handed it to the person, and when his answer on it was settled.
  handed: Schema.optional(Schema.NullOr(Schema.Finite)),
  settled: Schema.optional(Schema.NullOr(Schema.Finite)),
  // Why it needs the person, null for one that doesn't; left out on a round his list doesn't show.
  needs: Schema.optional(Schema.NullOr(Schema.String)),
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
  // On a video or a sound file: its moment, and the frame that stands then.
  at_ms: Schema.optional(Schema.NullOr(Schema.Finite)),
  frame: Schema.optional(Schema.NullOr(Schema.Finite)),
})

/** An end of his that is held, of a round or a list's entry. */
export const WireEnd = Schema.Struct({
  at: Schema.Finite,
  verdict: Schema.String,
  why: Schema.optional(Schema.NullOr(Schema.String)),
})
const WireHeld = Schema.optional(Schema.NullOr(WireEnd))

const WireRound = Schema.Struct({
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
  held: WireHeld,
  items: Schema.Array(WireItem),
  notes: Schema.Array(WireNote),
})
type WireRound = typeof WireRound.Type

const WireReview = Schema.Struct({
  in_two: Schema.optional(Schema.NullOr(Schema.Boolean)),
  task: Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    state: Schema.String,
    parent: Parent,
    description: Schema.optional(Schema.NullOr(Schema.String)),
    changes: Schema.optional(
      Schema.NullOr(
        Schema.Array(
          Schema.Struct({
            note: Schema.optional(Schema.NullOr(Schema.String)),
            by: Schema.optional(Actor),
            at: Schema.Finite,
          }),
        ),
      ),
    ),
  }),
  project: Schema.Struct({ id: Schema.String, name: Schema.String }),
  goal: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.String }))),
  rounds: Schema.Array(WireRound),
  summary: Schema.optional(Schema.NullOr(Schema.String)),
  stream: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        parts: Schema.Array(
          Schema.Struct({
            task: Schema.String,
            title: Schema.String,
            round: Schema.Finite,
            held: WireHeld,
            items: Schema.Array(WireItem),
          }),
        ),
      }),
    ),
  ),
})

const WireEarlier = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      n: Schema.Finite,
      versions: Schema.Array(
        Schema.Struct({ task: Schema.String, title: Schema.String, own: Schema.Boolean, round: WireRound }),
      ),
      likely: Schema.optional(Schema.NullOr(Schema.Boolean)),
    }),
  ),
})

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

const WireRefs = Schema.Struct({
  refs: Schema.Array(
    Schema.NullOr(
      Schema.Struct({
        task: Schema.Struct({ id: Schema.String, title: Schema.String, state: Schema.String, parent: Parent }),
        // The review's routes take its `identity`; its `id` need be none.
        project: Schema.Struct({ id: Schema.String, name: Schema.String, identity: Schema.String }),
        opens: Schema.optional(Schema.NullOr(Schema.Finite)),
        round: Schema.optional(Schema.NullOr(Schema.Struct({ round: Schema.Finite, state: Schema.String }))),
      }),
    ),
  ),
})

/** A review in one of the person's lists. */
export const WireEntry = Schema.Struct({
  task: Schema.Struct({ id: Schema.String, title: Schema.String, parent: Parent }),
  goal: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.String }))),
  // None on a task that waits for its steps' items alone.
  round: Schema.optional(Schema.NullOr(Schema.Finite)),
  since: Schema.Finite,
  newest: Schema.optional(Schema.NullOr(Schema.Finite)),
  // Both 0 on one with nothing attached.
  items: Schema.Finite,
  waiting: Schema.Finite,
  // Those without the person's answer; `kinds` has the answered ones too, from a CPP that doesn't tell them apart.
  questions: Schema.optional(Schema.NullOr(Schema.Finite)),
  kinds: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Finite))),
  part: Schema.optional(Schema.NullOr(Schema.String)),
  needs: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({ why: Schema.String, items: Schema.Finite })))),
  by: Schema.optional(Actor),
  steps: Schema.optional(Schema.NullOr(Schema.Finite)),
  step: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.String }))),
})

const WireWaiting = Schema.Struct({
  in_two: Schema.optional(Schema.NullOr(Schema.Boolean)),
  held: Schema.optional(Schema.NullOr(Schema.Struct({ on: Schema.Boolean, count: Schema.Finite }))),
  items: Schema.Array(
    Schema.Struct({
      ...WireEntry.fields,
      project: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String }))),
    }),
  ),
})

const WireWritten = Schema.Struct({
  withdrawn: Schema.optional(Schema.NullOr(Schema.Finite)),
  round: Schema.optional(Schema.NullOr(Schema.Finite)),
  state: Schema.optional(Schema.NullOr(Schema.String)),
  moved: Schema.optional(Schema.NullOr(Schema.Boolean)),
  held: Schema.optional(Schema.NullOr(Schema.Boolean)),
})
const decodeWritten = Schema.decodeUnknownOption(Schema.fromJsonString(WireWritten))
const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({ message: Schema.optional(Schema.String) }),
      stands: Schema.optional(Schema.Struct({ version: Schema.NullOr(Schema.Finite) })),
    }),
  ),
)

/** An ID openforge gave a chat, not another client's or the dashboard's. */
const isSession = Schema.is(SessionID)

type KnownLine = Pacer.ReviewKnown["items"][number]
type RefLine = Pacer.ReviewRefs["items"][number]

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const http = yield* PacerHttp.Service
    const models = yield* PacerModels.Service

    const offered = () => Effect.map(models.get(), (catalog) => catalog?.pacer?.memory?.personReview === true)
    /** Whether CPP keeps the questions, and with them lists what waits by the whole project. */
    const asks = () => Effect.map(models.get(), (catalog) => catalog?.pacer?.memory?.questions === true)
    /** Whether CPP says of a reference's task where it is. */
    const named = () => Effect.map(models.get(), (catalog) => catalog?.pacer?.memory?.reviewRefs === true)
    const keepsEarlier = () => Effect.map(models.get(), (catalog) => catalog?.pacer?.memory?.reviewEarlier === true)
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
    const base = (project: string) => `/pacer/v1/memory/${encodeURIComponent(project)}`

    /** By project and word: the task's line, or `null` for no task, with when it was learnt. */
    const words = new Map<string, { readonly line: KnownLine | null; readonly at: number }>()
    /** By task: its line with its project, or `null` for none the person can see, with when it was learnt. */
    const elsewhere = new Map<string, { readonly line: RefLine | null; readonly at: number }>()
    const files = new Map<string, { readonly bytes: Uint8Array; readonly mime: string }>()
    let fileBytes = 0

    const keep = <Line>(
      lines: Map<string, { readonly line: Line | null; readonly at: number }>,
      key: string,
      line: Line | null,
      at: number,
    ) => {
      lines.delete(key)
      lines.set(key, { line, at })
      if (lines.size > KEPT) lines.delete(lines.keys().next().value!)
    }
    const fresh = (held: { readonly line: unknown; readonly at: number } | undefined, now: number) =>
      held !== undefined && now - held.at < (held.line === null ? UNKNOWN_MS : KNOWN_MS)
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
    const write = (chat: Chat, task: string, path: string, method: "PUT" | "DELETE" | "POST", body: unknown) =>
      Effect.gen(function* () {
        yield* refuseUnoffered
        const at = yield* place(chat, task)
        const answer = yield* http
          .relay(
            `${at.path}${path}`,
            { headers: { ...at.headers, ...PacerHeaders.command(chat.command) } },
            { method, body },
          )
          .pipe(Effect.mapError((error) => new Unavailable({ reason: error.message })))
        if (answer.status >= 200 && answer.status < 300) {
          const written = decodeWritten(answer.body)
          if (written._tag === "None") return {}
          return {
            ...(written.value.withdrawn == null ? {} : { withdrawn: written.value.withdrawn }),
            ...(written.value.round == null ? {} : { round: written.value.round }),
            ...(written.value.state == null ? {} : { state: written.value.state }),
            ...(written.value.moved == null ? {} : { moved: written.value.moved }),
            ...(written.value.held ? { held: true as const } : {}),
          } satisfies Pacer.ReviewWritten
        }
        const said = decodeError(answer.body)
        const reason = said._tag === "Some" ? said.value.error.message : undefined
        if (answer.status >= 500 || reason === undefined)
          return yield* new Unavailable({ reason: reason ?? `CLIProxyPacer answered ${answer.status}.` })
        const stands = said._tag === "Some" ? said.value.stands : undefined
        return yield* new Refused({
          reason: sentence(reason),
          ...(stands ? { stands: stands.version === null ? ("left" as const) : ("newer" as const) } : {}),
        })
      })

    const known = Effect.fn("PacerReview.known")(function* (chat: Chat, ids: ReadonlyArray<string>) {
      if (!(yield* offered())) return { items: [] }
      const now = Date.now()
      const unique = [...new Set(ids)]
      const asked = unique.filter((word) => !fresh(words.get(`${chat.project}\n${word}`), now))
      if (asked.length > 0) {
        const answer = yield* http
          .post(`${base(chat.project)}/tasks/known`, { ids: asked }, WireKnown, {
            headers: headers(chat),
            failover: true,
          })
          .pipe(Effect.mapError(failure))
        const found = new Map(answer.body.tasks.map((task) => [task.id, task]))
        asked.forEach((word) => {
          const task = found.get(word)
          keep(
            words,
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
    })

    /** What CPP says of `tasks`, wherever they are; the key alone decides which it tells of. */
    const askRefs = Effect.fnUntraced(function* (
      asked: ReadonlyArray<{ readonly task: string; readonly round?: number }>,
    ) {
      const answer = yield* http
        .post("/pacer/v1/review/refs", { refs: asked }, WireRefs, { failover: true })
        .pipe(Effect.mapError(failure))
      const now = Date.now()
      return asked.map(({ task }, index) => {
        const ref = answer.body.refs[index] ?? undefined
        const line = ref && {
          id: ref.task.id,
          title: ref.task.title,
          state: ref.task.state,
          ...(ref.task.parent ? { parent: ref.task.parent } : {}),
          project: { id: ref.project.identity, name: ref.project.name },
        }
        keep(elsewhere, task, line ?? null, now)
        return ref
      })
    })

    /**
     * What CPP alone knows of a review's rounds: the one to open, which a lead judges first, and which still waits for
     * the person though its lead or its task closed it.
     */
    const withStates = Effect.fnUntraced(function* (read: Pacer.Review, wire: typeof WireReview.Type) {
      if (!(yield* named())) return read
      const unsettled = new Set(wire.rounds.filter(isUnsettled).map((round) => round.round))
      const open = read.rounds.filter(
        (round) => round.verdict === undefined && (round.closed === undefined || unsettled.has(round.round)),
      )
      const task = read.task.id
      const [first, ...states] = yield* askRefs([{ task }, ...open.map(({ round }) => ({ task, round }))])
      const inState = (state: string) =>
        new Set(states.flatMap((ref) => (ref?.round?.state === state ? [ref.round.round] : [])))
      const lead = inState("lead")
      const waits = inState("open")
      return {
        ...read,
        rounds: read.rounds.map((round) => {
          if (lead.has(round.round)) return { ...round, lead: true as const }
          if (!round.closed || !waits.has(round.round)) return round
          const { closed: _, decided: __, ...open } = round
          return open
        }),
        ...(first?.opens == null ? {} : { opens: first.opens }),
      }
    })

    const refs = Effect.fn("PacerReview.refs")(function* (chat: Chat, ids: ReadonlyArray<string>) {
      const unique = [...new Set(ids)]
      const own = new Map((yield* known(chat, unique)).items.map((line) => [line.id, line]))
      const others = unique.filter((id) => !own.has(id))
      if (others.length > 0 && (yield* named())) {
        const now = Date.now()
        const asked = others.filter((id) => !fresh(elsewhere.get(id), now))
        if (asked.length > 0) yield* askRefs(asked.map((task) => ({ task })))
      }
      return {
        items: unique.flatMap((id): RefLine[] => {
          const line = own.get(id)
          if (line)
            return [{ id, title: line.title, state: line.state, ...(line.parent ? { parent: line.parent } : {}) }]
          const other = elsewhere.get(id)?.line
          return other ? [other] : []
        }),
      }
    })

    /**
     * Where CPP keeps `task`'s review, and how it is asked there: in the chat's project as the chat, else in its own. A
     * task CPP can't place is the chat's: a read or a write then says itself what is wrong.
     */
    const place = Effect.fnUntraced(function* (chat: Chat, task: string) {
      const line = (yield* named())
        ? (yield* refs(chat, [task]).pipe(Effect.orElseSucceed(() => ({ items: [] as RefLine[] })))).items[0]
        : undefined
      const project = line?.project ? base(line.project.id) : base(chat.project)
      return {
        project,
        path: `${project}/tasks/${encodeURIComponent(task)}`,
        headers: line?.project ? undefined : headers(chat),
      }
    })

    return Service.of({
      offered,
      known,
      refs,

      waiting: Effect.fn("PacerReview.waiting")(function* (chat, mainOf, task) {
        yield* refuseUnoffered
        const at = task === undefined ? { project: base(chat.project), headers: headers(chat) } : yield* place(chat, task)
        // One with nothing attached comes only to who asks, as an older openforge has no answer to give on it.
        const chats = (yield* asks()) ? "&chats=all" : ""
        const answer = yield* http
          .get(`${at.project}/review/waiting?include=unattached${chats}`, WireWaiting, {
            headers: at.headers,
            failover: true,
          })
          .pipe(Effect.mapError(failure))
        const skew = skewOf(answer.offset)
        const own = (yield* mainOf(chat.sessionID))?.sessionID
        const by = [...new Set(answer.body.items.flatMap((item) => item.by?.chat ?? []))].filter(isSession)
        const mains = new Map(
          yield* Effect.forEach(by, (id) => Effect.map(mainOf(id), (main) => [id as string, main] as const)),
        )
        const mainFor = (id: string | null | undefined) => {
          const main = id ? mains.get(id) : undefined
          return main && main.sessionID !== own ? { chat: main } : {}
        }
        return {
          ...(answer.body.in_two ? { inTwo: true } : {}),
          ...(answer.body.held ? { held: { on: answer.body.held.on, count: count(answer.body.held.count) } } : {}),
          items: answer.body.items.map((item) => ({
            ...mainFor(item.by?.chat),
            ...(item.project ? { project: item.project } : {}),
            ...entryOf(item, skew),
          })),
        }
      }),

      everywhere: Effect.fn("PacerReview.everywhere")(function* () {
        yield* refuseUnoffered
        const answer = yield* http.get("/pacer/v1/reviews", PacerReviews.List, { failover: true }).pipe(
          Effect.catchIf(
            (error) =>
              (error._tag === "PacerHttp.Refused" && error.type === "not_allowed") || error._tag === "PacerHttp.NotFound",
            () => Effect.succeed(undefined),
          ),
          Effect.mapError(failure),
        )
        const skew = skewOf(answer?.offset)
        return {
          items: (answer?.body.items ?? []).map(({ project, task, since, part }) => ({
            project: { id: project.id, ...(project.name ? { name: project.name } : {}) },
            task: { id: task.id, title: task.title },
            since: (since ?? 0) - skew,
            ...partOf(part),
          })),
        }
      }),

      read: Effect.fn("PacerReview.read")(function* (chat, task, held) {
        yield* refuseUnoffered
        const at = yield* place(chat, task)
        const answer = yield* http
          .get(`${at.path}/review${held ? "?held=1" : ""}`, WireReview, { headers: at.headers, failover: true })
          .pipe(Effect.mapError(failure))
        const read = reviewOf(answer.body, skewOf(answer.offset))
        // The review opens without them too, by its rounds alone.
        return yield* withStates(read, answer.body).pipe(Effect.orElseSucceed(() => read))
      }),

      earlier: Effect.fn("PacerReview.earlier")(function* (chat, task, round, n) {
        if (!(yield* keepsEarlier()))
          return yield* new Unavailable({ reason: "CLIProxyPacer doesn't give earlier versions to openforge." })
        const at = yield* place(chat, task)
        const answer = yield* http
          .get(`${at.path}/review/earlier?round=${round}&item=${n}`, WireEarlier, {
            headers: at.headers,
            failover: true,
          })
          .pipe(Effect.mapError(failure))
        const skew = skewOf(answer.offset)
        const found = answer.body.items.find((item) => item.n === n)
        return {
          versions: (found?.versions ?? []).flatMap((version) => {
            const item = version.round.items[0]
            if (!item) return []
            const answered = item.settled ?? version.round.decided
            return [
              {
                task: version.task,
                title: version.title,
                own: version.own,
                ...(answered == null ? {} : { answered: answered - skew }),
                round: roundOf(version.round, skew),
              },
            ]
          }),
          likely: found?.likely === true,
        }
      }),

      mark: (chat, task, n, mark) =>
        write(chat, task, `/review/items/${n}`, "PUT", {
          verdict: mark.verdict,
          ...(mark.choice === undefined ? {} : { choice: mark.choice }),
          ...(mark.version === undefined ? {} : { version: mark.version }),
        }),
      note: (chat, task, note, body) => write(chat, task, `/review/notes/${encodeURIComponent(note)}`, "PUT", body),
      unnote: (chat, task, note) => write(chat, task, `/review/notes/${encodeURIComponent(note)}`, "DELETE", {}),
      comment: (chat, task, text) => write(chat, task, "/review/comment", "PUT", { text }),
      taskNote: (chat, task, note) => write(chat, task, "/review/note", "POST", { note }),
      verdict: (chat, task, verdict) => write(chat, task, "/review/verdict", "POST", verdict),
      undo: (chat, task, what) => write(chat, task, "/review/undo", "POST", what),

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

/** A number of things as CPP counts them. */
export const count = (value: number) => Math.max(0, Math.floor(value))

/** A list's entry in openforge's own shape; `skew` as {@link skewOf} gives it. */
export function entryOf(item: typeof WireEntry.Type, skew: number) {
  const questions = item.questions ?? item.kinds?.decision
  return {
    task: {
      id: item.task.id,
      title: item.task.title,
      ...(item.task.parent ? { parent: item.task.parent } : {}),
    },
    ...(item.goal ? { goal: item.goal } : {}),
    ...(item.round == null ? {} : { round: item.round }),
    since: item.since - skew,
    ...(item.newest == null ? {} : { newest: item.newest - skew }),
    items: count(item.items),
    waiting: count(item.waiting),
    ...(questions == null ? {} : { questions: count(questions) }),
    ...partOf(item.part),
    ...(item.needs ? { needs: item.needs.map(({ why, items }) => ({ why, items: count(items) })) } : {}),
    ...(item.steps ? { steps: count(item.steps) } : {}),
    ...(item.step ? { step: item.step } : {}),
  } satisfies Pacer.ReviewWaiting["items"][number]
}

const partOf = (part: string | null | undefined): { readonly part?: "waiting" | "passed" } =>
  part === "waiting" || part === "passed" ? { part } : {}

/** An end that is held, in openforge's own shape. */
export function heldEndOf(end: typeof WireEnd.Type, skew: number) {
  return {
    at: end.at - skew,
    verdict: end.verdict === "pass" ? ("pass" as const) : ("deny" as const),
    ...(end.why ? { why: end.why } : {}),
  }
}

/** CPP's clock minus this one's, from an answer's `Date`; 0 without one. */
export function skewOf(offset: PacerHttp.Offset | undefined) {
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

/** A sound file's picture, its wave, whose size CPP doesn't say. */
const WAVE = { width: 320, height: 180 }

function fileOf(file: typeof WireFile.Type | undefined): Pacer.ReviewFile | undefined {
  if (!file) return undefined
  const sound = file.clip != null && file.clip.kind !== "video"
  return {
    sha256: file.sha256,
    mime: file.mime,
    ...(file.width == null ? {} : { width: file.width }),
    ...(file.height == null ? {} : { height: file.height }),
    ...(file.lines == null ? {} : { lines: file.lines }),
    ...(sound ? WAVE : {}),
    ...(file.clip == null ? {} : { clip: { kind: sound ? "sound" : "video", ms: file.clip.ms } }),
  }
}

/** What the person is asked to judge of an item; nothing for a scope not known here. */
function toJudgeOf(item: typeof WireItem.Type): Pacer.ReviewToJudge | undefined {
  const asked = item.to_judge
  if (asked?.scope === "everything" || asked?.scope === "not_written") return { scope: asked.scope }
  const text = asked?.scope === "part" ? asked.text?.trim() : undefined
  return text ? { scope: "part", text, rest: restOf(item) } : undefined
}

/** How the rest of an item asked for in part stands: what its reviewer says of it holds against a version passed whole. */
function restOf(item: typeof WireItem.Type): Pacer.ReviewToJudge["rest"] {
  if (item.whole_before == null) return "not_judged"
  const unchanged = item.judged?.rest_unchanged
  if (unchanged == null) return "not_compared"
  return unchanged ? "unchanged" : "changed"
}

/** Where a note is on its item, in words. */
function whereOf(note: typeof WireNote.Type) {
  const moment =
    note.at_ms == null
      ? undefined
      : `at ${PacerClips.time(note.at_ms)}${note.frame == null ? "" : ` (frame ${note.frame})`}`
  const spot = spotOf(note)
  if (moment === undefined) return spot
  return spot === undefined ? `${note.pane === "compare" ? "on the comparison, " : ""}${moment}` : `${moment}, ${spot}`
}

function spotOf(note: typeof WireNote.Type) {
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
  // The spot is on the frame of its moment, not on the one that shows.
  if (note.at_ms != null) return {}
  if (note.x == null || note.y == null || note.w == null || note.h == null) return {}
  const points = note.points?.flatMap((point) => (point.length >= 2 ? [[point[0]!, point[1]!] as const] : []))
  return { x: note.x, y: note.y, w: note.w, h: note.h, ...(points && points.length >= 3 ? { points } : {}) }
}

/**
 * Whether the person's list shows this round, while he sees it in two parts: he answers its items in place then, though
 * its lead or its task ended it, and his own end settles them.
 */
const isHis = (round: WireRound, wire: typeof WireReview.Type) =>
  wire.in_two === true && round.items.some((item) => item.needs !== undefined)

/** Whether an item of the round was handed to the person and his answer on it isn't settled. */
const isUnsettled = (round: WireRound) => round.items.some((item) => item.handed != null && item.settled == null)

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

/**
 * What the person judges a task or step in review by when nothing is attached to it: no item waits for him there, and its
 * last round, if it had one, was judged. One whose round ended without a verdict is in no list of his.
 */
function unattachedOf(wire: typeof WireReview.Type, skew: number): Pacer.Review["unattached"] {
  if (wire.task.state !== "review" || wire.stream?.parts.length) return
  const last = wire.rounds.at(-1)
  if (last && (endOf(last).closed || (!last.verdict && last.items.length > 0))) return
  if (last?.items.some((item) => item.handed != null && item.settled == null)) return
  const description = wire.task.description?.trim()
  return {
    ...(description ? { description } : {}),
    notes: (wire.task.changes ?? []).toReversed().flatMap((change) => {
      const text = change.note?.trim()
      const by = who(change.by)
      return text ? [{ text, ...(by === undefined ? {} : { by }), at: change.at - skew }] : []
    }),
  }
}

/** Which of a part's items need the person, and which their reviewer passed; nothing from a CPP that doesn't say. */
function needsOf(items: readonly (typeof WireItem.Type)[]) {
  if (items.every((item) => item.needs === undefined)) return {}
  return {
    needs: items.flatMap((item) =>
      item.needs ? [{ n: item.n, ...(item.item ? { item: item.item } : {}), why: item.needs }] : [],
    ),
    passed: items.flatMap((item) => (item.judged?.answer === "pass" ? [item.n] : [])),
  }
}

/** A round in openforge's own shape; without its review's read `wire`, one that stands by itself, long over. */
function roundOf(round: WireRound, skew: number, wire?: typeof WireReview.Type): Pacer.ReviewRound {
  const by = sender(round.by)
  return {
    round: round.round,
    opened: round.opened - skew,
    ...(by === undefined ? {} : { by }),
    ...(round.notice?.trim() ? { notice: round.notice.trim() } : {}),
    ...(round.comment ? { comment: round.comment } : {}),
    ...(wire && isHis(round, wire)
      ? {}
      : { ...endOf(round), ...(round.decided == null ? {} : { decided: round.decided - skew }) }),
    ...(round.held ? { held: heldEndOf(round.held, skew) } : {}),
    items: round.items.map((item) => {
      const file = fileOf(item.file)
      const compare = fileOf(item.compare)
      const judged = item.judged
      const newer = wire && newerOf(item, round, wire)
      const toJudge = toJudgeOf(item)
      return {
        n: item.n,
        ...(item.place == null || item.place === item.n ? {} : { place: item.place }),
        ...(item.item ? { item: item.item } : {}),
        ...(item.version == null ? {} : { version: item.version }),
        kind: item.kind,
        name: item.name,
        ...(toJudge ? { toJudge } : {}),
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
        ...(item.needs === undefined ? {} : { needs: item.needs }),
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
}

export function reviewOf(wire: typeof WireReview.Type, skew = 0): Pacer.Review {
  const unattached = unattachedOf(wire, skew)
  return {
    task: {
      id: wire.task.id,
      title: wire.task.title,
      state: wire.task.state,
      ...(wire.task.parent ? { parent: wire.task.parent } : {}),
    },
    project: wire.project,
    ...(wire.goal ? { goal: wire.goal } : {}),
    ...(wire.in_two ? { inTwo: true } : {}),
    rounds: wire.rounds.map((round) => roundOf(round, skew, wire)),
    ...(wire.stream?.parts.length
      ? {
          waiting: wire.stream.parts.map((part) => ({
            task: part.task,
            title: part.title,
            round: part.round,
            items: part.items.map((item) => item.n),
            ...needsOf(part.items),
            ...(part.held ? { held: heldEndOf(part.held, skew) } : {}),
          })),
        }
      : {}),
    ...(wire.summary ? { summary: wire.summary } : {}),
    ...(unattached ? { unattached } : {}),
  }
}

/** CPP's refusals in its own words, which are written for a person; the rest as unavailable. */
export function failure(error: PacerHttp.Error): Error {
  if (error._tag === "PacerHttp.NotFound") return new Refused({ reason: "CLIProxyPacer knows no such task." })
  if (error._tag === "PacerHttp.Unexpected" && error.status !== undefined && error.status >= 400 && error.status < 500)
    return new Refused({ reason: sentence(error.reason) })
  if (error._tag === "PacerHttp.Refused" && error.status === 403) return new Refused({ reason: sentence(error.reason) })
  return new Unavailable({ reason: error.message })
}

export function sentence(text: string) {
  const trimmed = text.trim()
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}${/[.!?]$/.test(trimmed) ? "" : "."}`
}
