import { isAbsolute } from "node:path"
import { Agent } from "@opencode/core/agent"
import { App } from "@opencode/core/app"
import { ConfigGlobal } from "@opencode/core/config/global"
import { FileSystem } from "@opencode/core/filesystem"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { MachinePlacePath } from "@opencode/core/machine/place-path"
import { PacerBadges } from "@opencode/core/pacer/badges"
import { PacerClips } from "@opencode/core/pacer/clips"
import { PacerConnection } from "@opencode/core/pacer/connection"
import { PacerFile } from "@opencode/core/pacer/file"
import { PacerHeaders } from "@opencode/core/pacer/headers"
import type { PacerHttp } from "@opencode/core/pacer/http"
import { PacerIdentity } from "@opencode/core/pacer/identity"
import { PacerInspect } from "@opencode/core/pacer/inspect"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerProject } from "@opencode/core/pacer/project"
import { PacerEntries } from "@opencode/core/pacer/entries"
import { PacerReplies } from "@opencode/core/pacer/replies"
import { PacerQuestions } from "@opencode/core/pacer/questions"
import { PacerNames } from "@opencode/core/pacer/names"
import { PacerHeld } from "@opencode/core/pacer/held"
import { PacerReview } from "@opencode/core/pacer/review"
import { PacerTasks } from "@opencode/core/pacer/tasks"
import { PacerTools } from "@opencode/core/pacer/tools"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionBlob } from "@opencode/core/session/blob"
import type { Clip } from "@opencode/util/clip"
import type { FileStore } from "@opencode/util/file-store"
import { InvalidRequestError, ServiceUnavailableError } from "@opencode/protocol/errors"
import { COMMAND_TOKEN_HEADER, type RequestsQuery } from "@opencode/protocol/groups/pacer"
import type { Pacer } from "@opencode/schema/pacer"
import { Cause, Effect, FiberHandle } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiSchema } from "effect/http-api"
import { locationErrors } from "../location"
import { missingSession } from "./session-error"

const unavailable = (error: PacerConnection.Unavailable | PacerNames.Unavailable) =>
  new ServiceUnavailableError({ message: error.message, service: "cliproxypacer" })

/** `/identity`'s refusals in words for the person, CPP's that can't be asked as unavailable. */
const identityError = (error: PacerIdentity.Error) =>
  error._tag === "PacerIdentity.Refused"
    ? new InvalidRequestError({ message: error.message, kind: "identity" })
    : new ServiceUnavailableError({ message: error.message, service: "cliproxypacer" })

/**
 * The review's refusals in CPP's words for the person, by their kind where the item he saw isn't there any more; the
 * rest as unavailable.
 */
const reviewError = (error: PacerReview.Error) =>
  error._tag === "PacerReview.Refused"
    ? new InvalidRequestError({ message: error.message, kind: error.stands ? `review.${error.stands}` : "review" })
    : new ServiceUnavailableError({ message: error.message, service: "cliproxypacer" })

/** `pacer.*` in the `server.experimental` group: the service's connection to CLIProxyPacer. */
export const makePacer = Effect.gen(function* () {
  const pacer = yield* PacerConnection.Service
  const models = yield* PacerModels.Service
  const inspect = yield* PacerInspect.Service
  const files = yield* PacerTools.Service
  const clips = yield* PacerClips.Service
  const identity = yield* PacerIdentity.Service
  const badges = yield* PacerBadges.Service
  const reviews = yield* PacerReview.Service
  const held = yield* PacerHeld.Service
  const questions = yield* PacerQuestions.Service
  const entries = yield* PacerEntries.Service
  const replies = yield* PacerReplies.Service
  const names = yield* PacerNames.Service
  const tasks = yield* PacerTasks.Service
  const sessions = yield* Session.Service
  const locations = yield* LocationServiceMap.Service
  const app = yield* App.Service
  const globalConfig = yield* ConfigGlobal.Service
  const overrides = yield* Flag.Overrides

  /** Whether the `review_links` flag is on in the server's base configuration: a TUI shows chats of every folder. */
  const reviewLinks = Effect.map(
    globalConfig.entries(),
    (entries) => Flag.resolve({ entries, channel: app.channel, overrides }).review_links.enabled,
  )

  /**
   * The chat as `/identity` names it to CPP: its project (a helper's own, else its lead's) and agent, in its own
   * location; refused outside a project.
   */
  const identityChat = Effect.fn("pacer.identityChat")(function* (sessionID: Session.ID) {
    const session = yield* sessions.get(sessionID).pipe(Effect.mapError(missingSession))
    const found = yield* Effect.gen(function* () {
      const projects = yield* PacerProject.Service
      const agents = yield* Agent.Service
      return { chat: yield* projects.session(session), agent: String((yield* agents.select(session.agent)).id) }
    }).pipe(Effect.provide(locations.get(session.location)), locationErrors)
    if (found.chat.project === undefined)
      return yield* new InvalidRequestError({ message: found.chat.why, kind: "identity" })
    return {
      sessionID,
      ...(session.parentID ? { parentID: session.parentID } : {}),
      agent: found.agent,
      project: found.chat.project,
      headers: found.chat.headers,
    } satisfies PacerIdentity.Chat
  })
  /**
   * Where an `openforge cpp` call comes from, as CPP names it (workspace spec cpp-inspect-cli.md, change of 2026-12-12,
   * "the rights to other projects belong to the project"): its chat's headers, else those of its folder's project (a
   * terminal's call), which CPP judges the call by and names as a write's author's; none for a chat the service can't
   * name (gone) or a folder in no project, and CPP then reads and posts by the key's rights for work outside any project.
   * A folder the service can't open (missing, unreadable, on a machine it can't reach, or no full path) is refused,
   * naming it: sent without a project, it would get the key's rights, which can be wider than its project's (TheorySnap's
   * box, 18 Dec 2026: a shell its worker didn't start named `/root/...`, the service's own disk, and read every project).
   */
  const asking = Effect.fn("pacer.asking")(function* (from: From) {
    const caller = yield* calling
    if (caller && from.session && from.session !== caller.sessionID) return { refused: refusal(ANOTHER_CHAT) } as Place
    return yield* placed(caller ? { session: caller.sessionID } : from)
  })
  /** The chat whose command's token the call carries, which it can't choose; none for the server's password. */
  const calling = HttpServerRequest.HttpServerRequest.pipe(
    Effect.map((request) => {
      const token = PacerInspect.bearer(request.headers.authorization)
      return token === undefined ? undefined : inspect.caller(token)
    }),
  )
  /** The chat whose command calls with the server's password (`openforge api`); none for a screen's call. */
  const commanding = HttpServerRequest.HttpServerRequest.pipe(
    Effect.map((request) => inspect.caller(request.headers[COMMAND_TOKEN_HEADER] ?? "")?.sessionID),
  )
  const placed = (from: From): Effect.Effect<Place> => {
    if (from.session)
      return identityChat(from.session).pipe(
        Effect.map(
          (found): Place => ({
            headers: PacerHeaders.chat({
              sessionID: found.sessionID,
              parentID: found.parentID,
              project: found.headers,
              agent: found.agent,
            }),
          }),
        ),
        Effect.orElseSucceed((): Place => ({})),
      )
    if (!from.directory) return Effect.succeed({})
    const directory = from.directory
    // A folder on one of the service's machines (`devbox:/root/x`, a CLI there names it so) is that machine's.
    if (!(isAbsolute(directory) || MachinePlacePath.isMachinePath(directory)))
      return Effect.succeed({ refused: unopened(directory, "it is no full path") })
    return Effect.gen(function* () {
      const location = yield* Location.Service
      const projects = yield* PacerProject.Service
      const chat = yield* projects.chat(location.project.id)
      return chat.project === undefined ? {} : { headers: chat.headers }
    }).pipe(
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
      Effect.catchCause((cause) => {
        const failure = Cause.hasFails(cause) ? Cause.squash(cause) : undefined
        const missing = failure instanceof FileSystem.DirectoryNotFoundError
        return Effect.logWarning("an openforge cpp call's folder can't be opened", {
          directory,
          cause: Cause.pretty(cause),
        }).pipe(
          Effect.as<Place>({
            refused: unopened(directory, missing ? "it doesn't exist" : "it can't be read or reached from here"),
            unreached: failure instanceof Location.UnavailableError && failure.machine !== undefined,
          }),
        )
      }),
    )
  }
  /**
   * The routes a chat holds by who it is: only its running command may call them, by its token, since the server's password
   * says nothing of who calls.
   */
  const proven = (send: PacerInspect.Interface["admin"]) => (path: string, query: Query, write?: Write) =>
    Effect.gen(function* () {
      const caller = yield* calling
      if (!caller?.running) return relayed(refusal(caller ? ENDED_COMMAND : NO_CHAT))
      const from = yield* asking(write?.payload ?? query)
      if (from.refused) return relayed(from.refused)
      const body = write ? { method: write.method, body: sent(write) } : undefined
      return relayed(yield* send(withFields(path, query), body, from.headers))
    })
  /** A call for the review's videos and sound files of the project it comes from ({@link asking}). */
  const forClips = (
    from: From,
    call: (project: string) => Effect.Effect<HttpServerResponse.HttpServerResponse, Clip.Refused>,
  ) =>
    Effect.gen(function* () {
      const place = yield* asking(from)
      if (place.refused) return relayed(place.unreached ? { ...place.refused, status: 503 } : place.refused)
      const project = place.headers?.["X-Pacer-Project"]
      if (project === undefined) return relayed(refusal(NO_CLIPS, 404))
      return yield* call(project).pipe(Effect.catch((error) => Effect.succeed(relayed(clipRefused(error)))))
    })
  /** The main chat of a chat's tree; none for one this service doesn't have, or that has no name yet. */
  const mainOf = (sessionID: Session.ID): Effect.Effect<PacerReview.Main | undefined> =>
    sessions.get(sessionID).pipe(
      Effect.flatMap((session) =>
        session.parentID
          ? mainOf(session.parentID)
          : Effect.succeed(session.title ? { sessionID: session.id, title: session.title } : undefined),
      ),
      Effect.orElseSucceed(() => undefined),
    )
  /**
   * A review call with the chat as CPP names it ({@link identityChat}) and the one whose command makes it
   * ({@link commanding}); its errors as the routes give them.
   */
  const reviewed = <A>(sessionID: Session.ID, call: (chat: PacerReview.Chat) => Effect.Effect<A, PacerReview.Error>) =>
    Effect.all([identityChat(sessionID), commanding]).pipe(
      Effect.flatMap(([chat, command]) => call({ ...chat, command }).pipe(Effect.mapError(reviewError))),
      Effect.map((data) => ({ data })),
    )
  const heldBy = <A, R>(call: Effect.Effect<A, PacerReview.Error, R>) =>
    call.pipe(
      Effect.mapError(reviewError),
      Effect.map((data) => ({ data })),
    )
  // The model picker's read of CPP's models outlives its request. While one runs, another call starts none: the read
  // under way already brings what a second would.
  const reading = yield* FiberHandle.make<void, never>()

  return {
    status: Effect.map(pacer.status(), (data) => ({ data })),
    accounts: Effect.map(pacer.accounts(), (data) => ({ data: data ?? null })),
    models: Effect.map(pacer.models(), (data) => ({ data: data ?? null })),
    chat: (sessionID: Session.ID) => Effect.map(pacer.chat(sessionID), (data) => ({ data: data ?? null })),
    update: (sessionID: Session.ID, input: Pacer.ChatUpdate) =>
      pacer.update(sessionID, input).pipe(
        Effect.map((data) => ({ data })),
        Effect.mapError(unavailable),
      ),
    requests: (sessionID: Session.ID, query: typeof RequestsQuery.Type) =>
      pacer
        .requests(sessionID, {
          filter: query.filter ?? "all",
          cursor: query.cursor,
          limit: query.limit,
          after: query.after,
        })
        .pipe(
          Effect.map((data) => ({ data })),
          Effect.mapError(unavailable),
        ),
    refresh: FiberHandle.run(reading, models.refresh(), { onlyIfMissing: true }).pipe(
      Effect.as(HttpApiSchema.NoContent.make()),
    ),
    prompt: (requestID: string) =>
      pacer.prompt(requestID).pipe(
        Effect.map((data) => ({ data: data ?? null })),
        Effect.mapError(unavailable),
      ),
    settings: () =>
      pacer.settings().pipe(
        Effect.map((data) => ({ data })),
        Effect.mapError(unavailable),
      ),
    updateSettings: (input: Pacer.SettingsUpdate) =>
      pacer.updateSettings(input).pipe(
        Effect.map((data) => ({ data })),
        Effect.mapError(unavailable),
      ),
    features: Effect.map(Effect.all({ offered: identity.features(), reviewLinks }), ({ offered, reviewLinks }) => ({
      data: { ...offered, reviewLinks },
    })),
    badges: (input: Pacer.BadgesQuery) => Effect.map(badges.get(input.sessionIDs), (data) => ({ data })),
    identities: (sessionID: Session.ID) =>
      identityChat(sessionID).pipe(
        Effect.flatMap((chat) => identity.list(chat).pipe(Effect.mapError(identityError))),
        Effect.map((data) => ({ data })),
      ),
    link: (sessionID: Session.ID, to: Pacer.IdentityLink) =>
      identityChat(sessionID).pipe(
        Effect.flatMap((chat) => identity.link(chat, to).pipe(Effect.mapError(identityError))),
        Effect.map((data) => ({ data })),
      ),
    /** What waits for the person's answer in the chat's project. */
    questions: {
      list: (sessionID: Session.ID) => reviewed(sessionID, questions.list),
      mark: (sessionID: Session.ID, change: Pacer.QuestionsChange) =>
        reviewed(sessionID, (chat) => questions.change(chat, change)),
    },
    entries: (sessionID: Session.ID, query: Pacer.EntriesQuery) =>
      reviewed(sessionID, (chat) => entries.list(chat, query)),
    replies: (sessionID: Session.ID, query: Pacer.RepliesQuery) =>
      reviewed(sessionID, (chat) => replies.list(chat, query)),
    activeTasks: (sessionID: Session.ID) => reviewed(sessionID, tasks.active),
    names: (sessionID: Session.ID, texts: ReadonlyArray<string>) =>
      identityChat(sessionID).pipe(
        Effect.flatMap((chat) => names.read(chat, texts).pipe(Effect.mapError(unavailable))),
        Effect.map((data) => ({ data })),
      ),
    /**
     * `pacer.review.*` (workspace spec review-in-openforge.md): the person's review, each read and write with the chat's
     * project and headers.
     */
    review: {
      known: (sessionID: Session.ID, ids: ReadonlyArray<string>) =>
        reviewed(sessionID, (chat) => reviews.known(chat, ids)),
      refs: (sessionID: Session.ID, ids: ReadonlyArray<string>) =>
        reviewed(sessionID, (chat) => reviews.refs(chat, ids)),
      waiting: (sessionID: Session.ID, task: string | undefined) =>
        reviewed(sessionID, (chat) => reviews.waiting(chat, mainOf, task)),
      everywhere: heldBy(reviews.everywhere()),
      /** What he ended and hasn't sent, of every project: no chat's. */
      held: {
        list: heldBy(held.list()),
        hold: (on: boolean) => heldBy(Effect.flatMap(commanding, (command) => held.hold(on, command))),
        send: heldBy(Effect.flatMap(commanding, held.send)),
      },
      read: (sessionID: Session.ID, task: string, held: boolean) =>
        reviewed(sessionID, (chat) => reviews.read(chat, task, held)),
      earlier: (sessionID: Session.ID, task: string, round: number, n: number) =>
        reviewed(sessionID, (chat) => reviews.earlier(chat, task, round, n)),
      mark: (sessionID: Session.ID, task: string, n: number, mark: Pacer.ReviewMark) =>
        reviewed(sessionID, (chat) => reviews.mark(chat, task, n, mark)),
      note: (sessionID: Session.ID, task: string, note: string, write: Pacer.ReviewNoteWrite) =>
        reviewed(sessionID, (chat) => reviews.note(chat, task, note, write)),
      unnote: (sessionID: Session.ID, task: string, note: string) =>
        reviewed(sessionID, (chat) => reviews.unnote(chat, task, note)),
      comment: (sessionID: Session.ID, task: string, text: string) =>
        reviewed(sessionID, (chat) => reviews.comment(chat, task, text)),
      taskNote: (sessionID: Session.ID, task: string, note: string) =>
        reviewed(sessionID, (chat) => reviews.taskNote(chat, task, note)),
      verdict: (sessionID: Session.ID, task: string, verdict: Pacer.ReviewVerdict) =>
        reviewed(sessionID, (chat) => reviews.verdict(chat, task, verdict)),
      undo: (sessionID: Session.ID, task: string, what: Pacer.ReviewUndo) =>
        reviewed(sessionID, (chat) => reviews.undo(chat, task, what)),
      file: (sha256: string, copy: "2560" | "320" | undefined) =>
        reviews.file(sha256, copy === undefined ? undefined : copy === "2560" ? 2560 : 320).pipe(
          Effect.map((file) =>
            HttpServerResponse.uint8Array(file.bytes, {
              status: 200,
              contentType: file.mime,
              headers: { "cache-control": "private, max-age=31536000, immutable" },
            }),
          ),
          Effect.mapError(reviewError),
        ),
    },
    /**
     * `pacer.inspect.*`: CPP's `/pacer/v1/inspect/<path>` with the route's own fields and the headers of where the call
     * comes from ({@link asking}), its answer as it came. Only the fields the route declares go on, so the key reaches
     * these reads and no other; `session` and `directory` go no further.
     */
    inspect: (path: string, query: Query) =>
      Effect.gen(function* () {
        const from = yield* asking(query)
        if (from.refused) return relayed(from.refused)
        return relayed(yield* inspect.relay(withFields(path, query), from.headers))
      }),
    /**
     * `pacer.inspect.rule*` (workspace spec standing-rules.md, section 6): CPP's standing rules' routes, their list or
     * a write sent once, each with the headers of where it comes from ({@link asking}), which CPP also names as a rule's
     * origin. `session` and `directory` go no further.
     */
    rules: (path: string, query: Query, write?: Write) =>
      Effect.gen(function* () {
        const from = yield* asking(write?.payload ?? query)
        if (from.refused) return relayed(from.refused)
        if (!write) return relayed(yield* inspect.rules(withFields(path, query), undefined, from.headers))
        return relayed(
          yield* inspect.rules(withFields(path, query), { method: write.method, body: sent(write) }, from.headers),
        )
      }),
    /**
     * `pacer.inspect.task*` and `goal*` (workspace spec cpp-inspect-cli.md, change of 2026-12-12): CPP's routes that
     * file and edit tasks and goals in another project, a write sent once with the headers of where it comes from as a
     * rule's.
     */
    posts: (path: string, query: Query, write: Write) =>
      Effect.gen(function* () {
        const from = yield* asking(write.payload)
        if (from.refused) return relayed(from.refused)
        return relayed(
          yield* inspect.posts(withFields(path, query), { method: write.method, body: sent(write) }, from.headers),
        )
      }),
    /**
     * `pacer.inspect.file`: a file of a program's hand-in, checked and kept as the task tool's files are, in its words;
     * CPP takes it by its hash, once.
     */
    file: (name: string, request: HttpServerRequest.HttpServerRequest) =>
      Effect.gen(function* () {
        const invalid = (why: string) => relayed(refusal({ type: "invalid_request", message: `Not sent: ${why}` }, 400))
        const body = yield* request.arrayBuffer.pipe(Effect.option)
        if (body._tag === "None") return invalid(`the upload of ${name} ended before it was complete`)
        const bytes = new Uint8Array(body.value)
        const tooBig = PacerFile.tooBig(name, bytes.byteLength)
        if (tooBig !== undefined) return invalid(tooBig)
        const typed = PacerFile.typed(name, bytes)
        if ("refused" in typed) return invalid(typed.refused)
        const sha256 = SessionBlob.hashBytes(bytes)
        return yield* files.upload(bytes, typed.mime, sha256).pipe(
          Effect.as(HttpServerResponse.jsonUnsafe({ sha256 }, { headers: { "cache-control": "no-store" } })),
          Effect.catch((error) => Effect.succeed(relayed(notUploaded(name, error)))),
        )
      }),
    /**
     * `pacer.inspect.clip*` and `fileStore`: what the CLI asks of CPP to hand in a video or a sound file, whose parts it
     * makes on its own computer (`Clip`). Its bytes go from there to the file store's place; the ticket stays here.
     */
    clips: (query: From) =>
      forClips(query, (project) =>
        clips
          .server(project)
          .asked.pipe(Effect.map((asked) => (asked === undefined ? relayed(refusal(NO_CLIPS, 404)) : said(asked)))),
      ),
    // What CPP knows of a file by its checksum is the same whatever the project.
    clip: (sha256: string) =>
      clips
        .server("")
        .known(sha256)
        .pipe(
          Effect.map((known) => said({ known })),
          Effect.catch((error) => Effect.succeed(relayed(clipRefused(error)))),
        ),
    clipRegister: (sha256: string, payload: From & { readonly clip: unknown }) =>
      forClips(payload, (project) =>
        clips
          .server(project)
          // CPP checks it field by field.
          .register(sha256, payload.clip as Clip.Registered)
          .pipe(Effect.as(said({ registered: true }))),
      ),
    fileStore: (call: FileStore.Name, payload: From & { readonly body: unknown }) =>
      forClips(payload, (project) =>
        clips
          .store(project)(call, payload.body)
          .pipe(
            Effect.map(said),
            Effect.catch((message) => Effect.succeed(relayed(refusal({ type: "unreachable", message }, 502)))),
          ),
      ),
    /**
     * `pacer.inspect.handIn`: CPP's hand-in of a program's finished items, with the headers of where it comes from. A
     * folder on a machine that can't be reached now is answered as unavailable, not refused: the call holds later.
     */
    handIn: (path: string, write: Write) =>
      Effect.gen(function* () {
        const from = yield* asking(write.payload)
        if (from.refused) return relayed(from.unreached ? { ...from.refused, status: 503 } : from.refused)
        return relayed(yield* inspect.handIn(path, { method: write.method, body: sent(write) }, from.headers))
      }),
    /**
     * `pacer.inspect.dataset*` (workspace spec cpp-cli.md, the Jobs family): CPP's `/pacer/v1/datasets…`, a read or a
     * write sent once (`body` when it is not the payload's fields, as an item added is its `item`), each with the
     * headers of where it comes from ({@link asking}), which CPP judges a write by and names as its writer.
     */
    datasets: (path: string, query: Query, write?: Write, body?: unknown) =>
      Effect.gen(function* () {
        const from = yield* asking(write?.payload ?? query)
        if (from.refused) return relayed(from.refused)
        const send = write ? { method: write.method, body: body ?? sent(write) } : undefined
        return relayed(yield* inspect.datasets(withFields(path, query), send, from.headers))
      }),
    /**
     * `pacer.inspect.cloud*` (workspace spec claude-cloud-sessions.md): CPP's `/pacer/v1/cloud/…`, a read or a write
     * sent once, each with the headers of where it comes from ({@link asking}), which CPP records with the call.
     */
    cloud: (path: string, query: Query, write?: Write) =>
      Effect.gen(function* () {
        const from = yield* asking(write?.payload ?? query)
        if (from.refused) return relayed(from.refused)
        const send = write ? { method: write.method, body: sent(write) } : undefined
        return relayed(yield* inspect.cloud(withFields(path, query), send, from.headers))
      }),
    /**
     * `pacer.inspect.admin*` (workspace spec admin-switch.md): CPP's `/pacer/v1/admin…`, a read or a write sent once,
     * each with the headers of where it comes from ({@link asking}): CPP holds admin for a chat by its project, role and
     * id. Only a chat's running command may call it ({@link proven}).
     */
    admin: proven(inspect.admin),
    /**
     * `pacer.inspect.guard*` (CPP's docs/pacer/GUARD.md): CPP's `/pacer/v1/guard…`, as the admin switch's: CPP takes the
     * planner's calls alone.
     */
    guard: proven(inspect.guard),
  }
})

/** Where an `openforge cpp` call comes from: the chat it runs in, else (outside a chat) the folder it runs in. */
interface From {
  readonly session?: Session.ID
  readonly directory?: string
}

/** Where a call comes from as CPP is told it: a project's or chat's headers, none, or the service's own refusal. */
interface Place {
  readonly headers?: Readonly<Record<string, string>>
  readonly refused?: PacerInspect.Answer
  /** Refused only as the folder's machine can't be reached now. */
  readonly unreached?: boolean
}

/** Why a call is refused for the chat it comes from, or says it does. */
const ANOTHER_CHAT = {
  type: "another_chat",
  message:
    "This command names another chat than its own (OPENCODE_SESSION_ID). openforge goes by the chat that runs a command: leave that variable as it is.",
}
const NO_CLIPS = { type: "no_clips", message: "This project's reviews take no videos or sound files." }
const NO_CHAT = {
  type: "no_chat",
  message: "Only a command that a chat itself runs may do this, on openforge's own computer.",
}
const ENDED_COMMAND = {
  type: "command_ended",
  message:
    "The chat's command that this call belongs to has ended, and only a running one may do this: run it again as a command of the chat.",
}

/** The refusal of a call from a folder the service can't open. */
function unopened(directory: string, why: string) {
  return refusal({
    type: "unknown_folder",
    message: `openforge's service can't open ${directory} (${why}), so it can't tell which project this call comes from. Run it in a project's folder the service can open, or on a machine in a shell its worker started.`,
  })
}

/** The service's own refusal, in CPP's shape. */
function refusal(error: { readonly type: string; readonly message: string }, status = 403): PacerInspect.Answer {
  return { status, contentType: "application/json", body: JSON.stringify({ error }) }
}

/** An answer of the service's own as JSON, kept nowhere: one of the file store's holds an address that is a secret. */
const said = (body: unknown) => HttpServerResponse.jsonUnsafe(body, { headers: { "cache-control": "no-store" } })

const clipRefused = (error: Clip.Refused) =>
  refusal({ type: error.again ? "unreachable" : "invalid_request", message: error.message }, error.again ? 502 : 400)

/** The answer when CPP did not take a file: its own status, a refused key's as 403, and 502 when it can't be reached. */
function notUploaded(name: string, error: PacerHttp.Error) {
  if (error._tag === "PacerHttp.NotSetUp") return refusal({ type: "not_set_up", message: PacerInspect.NO_CPP }, 503)
  const message = `Not sent: ${PacerFile.notUploaded(name, error)}`
  if (error._tag === "PacerHttp.Unreachable") return refusal({ type: "unreachable", message }, 502)
  if (error._tag === "PacerHttp.Refused") return refusal({ type: "refused", message })
  if (error._tag !== "PacerHttp.Unexpected") return refusal({ type: "not_uploaded", message }, 404)
  return refusal(
    { type: "not_uploaded", message },
    error.status !== undefined && error.status >= 400 ? error.status : 502,
  )
}

/** A route's query fields, with where the call comes from. */
type Query = Readonly<Record<string, string | undefined>> & From

/** The fields naming where a call comes from, which the service turns into headers and passes on no further. */
const FROM = new Set(["session", "directory"])

/** A write of `openforge cpp`: its method, and its fields with where it comes from. */
interface Write {
  readonly method: "POST" | "PATCH"
  readonly payload: From & Readonly<Record<string, unknown>>
}

/** A write's body as CPP gets it: the fields given, without where it comes from. */
function sent(write: Write) {
  return Object.fromEntries(
    Object.entries(write.payload).filter(([name, value]) => !FROM.has(name) && value !== undefined),
  )
}

/** `path` with the fields of `query` that are given, without where it comes from. */
function withFields(path: string, query: Readonly<Record<string, string | undefined>>) {
  const fields = new URLSearchParams(
    Object.entries(query).flatMap(([name, value]) => (value === undefined || FROM.has(name) ? [] : [[name, value]])),
  ).toString()
  return fields ? `${path}?${fields}` : path
}

/** CPP's answer as it came, with the headers `openforge cpp` reads. */
function relayed(answer: PacerInspect.Answer) {
  return HttpServerResponse.text(answer.body, {
    status: answer.status,
    contentType: answer.contentType,
    headers: {
      "cache-control": "no-store",
      ...(answer.next ? { "x-pacer-next": answer.next } : {}),
      ...(answer.head ? { "x-feed-head": answer.head } : {}),
    },
  })
}
