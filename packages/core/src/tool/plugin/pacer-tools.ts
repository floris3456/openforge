export * as PacerToolsPlugin from "./pacer-tools.js"

import path from "path"
import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { PictureRemoved } from "@opencode/util/picture-removed"
import { Clip } from "@opencode/util/clip"
import { withItemFiles } from "@opencode/util/item-files"
import { isRecord } from "@opencode/util/record"
import { Effect, Option, Schema, Stream } from "effect"
import { FileAccess } from "../../file-access.js"
import { ImageBank } from "../../image/bank.js"
import { MediaArchive } from "../../media/archive.js"
import { MemoryHandIn } from "../../memory/hand-in.js"
import { MemoryTask } from "../../memory/task.js"
import { PacerClips } from "../../pacer/clips.js"
import { PacerFile } from "../../pacer/file.js"
import { PacerProject } from "../../pacer/project.js"
import { PacerTools } from "../../pacer/tools.js"
import { Permission } from "../../permission.js"
import { Session } from "../../session.js"
import { SessionBlob } from "../../session/blob.js"
import type { Tool } from "../../tool.js"

// Every tool CPP lists, as built-in tools: one per name its lists and capabilities named at the current endpoint
// (`PacerTools.known`, kept across restarts, so a step resumed right after one sends the tools it had), each asking
// the permission its meta names, where its meta places it (`codemode`). Nothing here knows any of them: CPP holds
// their definitions, rules and texts (the workspace's specs `docs/specs/cpp-tools.md`, `web-tools-code-mode.md`).
// A direct tool's definition here never reaches a model: each request puts the chat's own from CPP in its place, or
// leaves it out (`PacerOffer`). A Code Mode tool is described by CPP's definition, one for every chat, as Code Mode's
// registry is; a chat whose list doesn't hold it has none in its catalog (`SessionContext`), and a call of it is
// answered that it is unavailable.

/** CPP's definitions, from the chat's list, replace these on every request (a Code Mode tool's: when it has none). */
const placeholder = "One of CLIProxyPacer's tools; each request carries CLIProxyPacer's own definition instead."

export const Plugin = {
  id: "opencode.tool.pacer-tools",
  effect: Effect.fn("PacerToolsPlugin")(function* (ctx: Context) {
    const permission = yield* Permission.Service
    const calls = yield* PacerTools.Service
    const clips = yield* PacerClips.Service
    const sessions = yield* Session.Service
    const projects = yield* PacerProject.Service
    const access = yield* FileAccess.Service
    const handIn = yield* MemoryHandIn.Service

    /** What the model wrote, when the call does not go: `Not sent:` and why, and nothing reaches CPP. */
    const notSent = (reason: string, metadata?: Readonly<Record<string, unknown>>) =>
      new ToolFailure({ message: `Not sent: ${reason}`, ...(metadata ? { metadata } : {}) })

    /** Image `number` of the chat, as `image.show` numbers them: its original's hash, and its name `image N`. */
    const fromChat = Effect.fnUntraced(function* (written: string, number: number) {
      const chat = yield* ImageBank.Current
      if (!chat) return yield* notSent(`${written} is not an image of this chat`)
      const found = yield* ImageBank.get(chat.db, chat.sessionID, number)
      if (!found) return yield* notSent(`${written} is not an image of this chat`)
      if (found.original === MediaArchive.AWAY)
        return yield* notSent(`${written} is kept, but the disk it lies on doesn't answer now. Try again later`)
      if (!found.original) return yield* notSent(PictureRemoved.shown(written))
      yield* calls
        .upload(found.original.data, found.original.mime, found.image.hash)
        .pipe(Effect.mapError((error) => notSent(PacerFile.notUploaded(written, error))))
      return { sha256: found.image.hash, name: `image ${number}` }
    })

    /**
     * One file the model wrote (`#N`, or a path the chat may read): a picture, or a text by its name (`.md`, `.txt`,
     * read as UTF-8), read, hashed, sent to CPP once, and named; or a video or a sound file, whose parts the computer it
     * lies on makes (`Clip`), however large it is.
     */
    const file = Effect.fnUntraced(function* (
      written: string,
      context: Pick<Tool.Context, "progress"> & FileAccess.Invocation,
      project: string | undefined,
    ) {
      const number = /^#(\d+)$/.exec(written)?.[1]
      if (number !== undefined) return yield* fromChat(written, Number(number))
      const target = yield* access
        .authorizeRead(written, context)
        .pipe(Effect.mapError((error) => new ToolFailure({ message: error.message, error })))
      // A file that cannot be described or read is answered as one that is not there: the model wrote a wrong path.
      const unreadable = () => notSent(`${written} does not exist`)
      const files = target.environment.files
      const info = yield* files.stat(target.absolute).pipe(Effect.catch(unreadable))
      if (project !== undefined) {
        const head = yield* files.read(target.absolute, { offset: 0, length: 64 }).pipe(Effect.catch(unreadable))
        const sha256 = Clip.possible(written, head.bytes)
          ? yield* Clip.handIn(
              PacerClips.computer(target.environment),
              clips.server(project),
              { path: target.absolute, written },
              (doing) => context.progress({ doing }),
            ).pipe(Effect.mapError((error) => notSent(error.message)))
          : undefined
        if (sha256 !== undefined) return { sha256, name: path.basename(written) }
      }
      const tooBig = PacerFile.tooBig(written, info.size)
      if (tooBig !== undefined) return yield* notSent(tooBig)
      const bytes = (yield* files.read(target.absolute).pipe(Effect.catch(unreadable))).bytes
      const typed = PacerFile.typed(written, bytes)
      if ("refused" in typed) return yield* notSent(typed.refused)
      const sha256 = SessionBlob.hashBytes(bytes)
      yield* calls
        .upload(bytes, typed.mime, sha256)
        .pipe(Effect.mapError((error) => notSent(PacerFile.notUploaded(written, error))))
      return { sha256, name: path.basename(written) }
    })

    /**
     * A call's arguments that hold local files (CPP's `meta.files`): each string of those is a file, replaced by its
     * hash and name once CPP holds its bytes, so the model writes only the paths; so are the files an entry names
     * ({@link withItemFiles}). Each holds at most as many items as the tool's schema allows it.
     */
    const withFiles = Effect.fn("PacerToolsPlugin.withFiles")(function* (
      input: Readonly<Record<string, unknown>>,
      named: ReadonlyArray<string> | undefined,
      schema: unknown,
      context: Pick<Tool.Context, "progress"> & FileAccess.Invocation,
      project: string | undefined,
    ) {
      const fields = (named ?? []).filter((name) => input[name] !== undefined)
      if (fields.length === 0) return input
      const sent = { ...input }
      for (const name of fields) {
        const value = input[name]
        if (!Array.isArray(value)) continue
        const limit = itemLimit(schema, name)
        if (value.length > limit) return yield* notSent(`${name} has more than ${limit} items`)
        sent[name] = yield* Effect.forEach(value, (item) => withItemFiles(item, (written) => file(written, context, project)))
      }
      return sent
    })

    /**
     * A picture CPP names by its hash: from the chat's own store when it holds it, else CPP's; or why not. A video's
     * or a sound file's are its stills, or its wave.
     */
    const picture = Effect.fnUntraced(function* (named: typeof Named.Type) {
      if (named.clip === true) {
        const seen = yield* clips.see(named.sha256).pipe(Effect.option, Effect.map(Option.getOrUndefined))
        if (!seen?.pictures.length)
          return { said: [`(${named.name}: CLIProxyPacer can't show its stills now.)`], file: [] }
        return {
          said: [],
          file: seen.pictures.map((one) => shownFile(one, `${named.name}. ${one.name}`)),
        }
      }
      const chat = yield* ImageBank.Current
      const held = chat ? yield* SessionBlob.read(chat.db, named.sha256) : undefined
      const bytes =
        held && held !== MediaArchive.AWAY
          ? { bytes: held.data, mime: held.mime }
          : yield* calls.download(named.sha256).pipe(Effect.option, Effect.map(Option.getOrUndefined))
      if (!bytes) return { said: [`(${named.name}: CLIProxyPacer no longer keeps its picture.)`], file: [] }
      return {
        said: [],
        file: [shownFile(bytes, named.name)],
      }
    })

    const state = { known: yield* calls.known() }
    yield* calls.knownChanges().pipe(
      Stream.runForEach((known) => {
        if (known === state.known) return Effect.void
        state.known = known
        return ctx.tool.reload()
      }),
      Effect.forkScoped({ startImmediately: true }),
    )

    yield* ctx.tool
      .transform((editor) => {
        for (const [name, meta] of state.known)
          editor.add({
            name,
            options:
              meta.codemode === true
                ? {
                    codemode: true,
                    permission: meta.permission,
                    pinned: meta.pinned === true,
                    reported: meta.reported === true,
                  }
                : { codemode: false, permission: meta.permission },
            description: (meta.codemode === true ? meta.definition?.description : undefined) ?? placeholder,
            input: (meta.codemode === true ? meta.definition?.input_schema : undefined) ?? { type: "object" },
            execute: (input, context) =>
              Effect.gen(function* () {
                // Code Mode's tools are the registry's, not the chat's: the chat's list still decides what it has.
                if (meta.codemode === true && calls.holds(context.sessionID, name) === false)
                  return yield* new ToolFailure({ message: `${name} is not available in this chat.` })
                const args = isRecord(input) ? input : {}
                yield* permission
                  .assert({
                    action: meta.permission,
                    resources: subject(args, meta.subject),
                    save: ["*"],
                    metadata: args,
                    sessionID: context.sessionID,
                    agent: context.agent,
                    source: { type: "tool", messageID: context.messageID, id: context.id },
                  })
                  .pipe(Effect.mapError((error) => new ToolFailure({ message: error.message, error })))
                // What the model wrote stays the call's own input; only what CPP is sent has the files' hashes, and a
                // hand-in that goes without its pictures the note that tells its lead. The schema is the chat's own copy
                // of the tool, or Code Mode's for every chat while the chat holds none.
                const schema =
                  calls.held(context.sessionID)?.byName.get(name)?.inputSchema ?? meta.definition?.input_schema
                const session = yield* sessions.get(context.sessionID).pipe(Effect.orElseSucceed(() => undefined))
                // A helper's work that made pictures goes to review with them, unless its pictures show none of its
                // work (the workspace's spec picture-hand-ins).
                const checked =
                  name === "task" && session
                    ? yield* handIn.check(
                        session,
                        String(context.agent),
                        input,
                        context.id,
                        itemTakes(schema, "toJudge"),
                      )
                    : undefined
                if (checked !== undefined && "refused" in checked)
                  return yield* notSent(checked.refused, checked.metadata)
                const written = checked === undefined ? input : { ...args, note: checked.note }
                const place = session ? yield* projects.session(session) : undefined
                const sent = isRecord(written)
                  ? yield* withFiles(written, meta.files, schema, context, place?.project)
                  : written
                // A subagent's calls are rows of its own chat, nested under its parent's, as its model requests are.
                const project = place?.headers
                const answer = yield* calls
                  .call({
                    sessionID: context.sessionID,
                    parentID: session?.parentID,
                    project,
                    agent: String(context.agent),
                    name,
                    args: sent,
                  })
                  // Not as the failure's cause, which would make it an unknown error rather than the tool's.
                  .pipe(Effect.mapError((error) => new ToolFailure({ message: error.message })))
                // CPP keeps the chat's place; openforge's own hooks read it from the session's metadata. Making a goal
                // from nothing never moves the chat; turning a task into one may.
                if (session && answer.place !== undefined && !MemoryTask.goalCall(name, args)) {
                  const place = MemoryTask.fromPlace(answer.place)
                  if (!MemoryTask.at(session.metadata, place))
                    yield* sessions
                      .setMetadata({ sessionID: session.id, metadata: MemoryTask.placed(session.metadata, place) })
                      .pipe(Effect.ignore)
                }
                // A failed call is still CPP's answer, whose text tells the model what to do.
                if (answer.error)
                  return yield* new ToolFailure({
                    message: answer.text || answer.error.message,
                    metadata: answer.metadata,
                  })
                // The row of a task turned into a goal names it ("Goal from task: <title>"), from CPP's answer.
                const title =
                  MemoryTask.promotion(name, args) && typeof answer.metadata.title !== "string"
                    ? MemoryTask.promotedTitle(answer.data, args.id)
                    : undefined
                const metadata = title ? { ...answer.metadata, title } : answer.metadata
                // The pictures an answer names (a review item the task tool read) arrive as images of the chat, after
                // its text, so a zoom takes them by their numbers as any other.
                const pictures = Option.getOrUndefined(decodePictures(answer.metadata.pictures)) ?? []
                if (pictures.length === 0) return { content: answer.text, metadata }
                const shown = yield* Effect.forEach(pictures, picture)
                return {
                  content: [
                    { type: "text" as const, text: [answer.text, ...shown.flatMap((one) => one.said)].join("\n") },
                    ...shown.flatMap((one) => one.file),
                  ],
                  metadata,
                }
              }),
          })
      })
      .pipe(Effect.orDie)
  }),
}

/** The pictures a CPP tool's answer names in its metadata, to show after its text. */
const Named = Schema.Struct({ sha256: Schema.String, name: Schema.String, clip: Schema.optional(Schema.Boolean) })
const decodePictures = Schema.decodeUnknownOption(Schema.Array(Named))

const shownFile = (picture: { readonly bytes: Uint8Array; readonly mime: string }, name: string) => ({
  type: "file" as const,
  uri: `data:${picture.mime};base64,${Buffer.from(picture.bytes).toString("base64")}`,
  mime: picture.mime,
  name,
})

/** The values of the first subject argument the call holds, a string or a list's strings; `*` when it holds none. */
function subject(args: Readonly<Record<string, unknown>>, names: ReadonlyArray<string>) {
  const found = names.find((name) => args[name] !== undefined)
  const value = found === undefined ? undefined : args[found]
  const values =
    typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value.filter((item): item is string => typeof item === "string")
        : []
  return values.length > 0 ? values : ["*"]
}

/**
 * The most items a file-bearing argument may hold: its `maxItems` in the tool's schema, on the argument or on a branch
 * of its `anyOf` or `oneOf` (`[{type: "array", maxItems: 100}, {type: "null"}]`), the largest one given; PICTURE_LIMIT
 * when the schema gives none, as an older CPP's.
 */
function itemLimit(schema: unknown, name: string) {
  const argument = isRecord(schema) && isRecord(schema.properties) ? schema.properties[name] : undefined
  if (!isRecord(argument)) return PICTURE_LIMIT
  const branches = [argument.anyOf, argument.oneOf].flatMap((list) => (Array.isArray(list) ? list : []))
  const limits = [argument, ...branches].flatMap((branch) =>
    isRecord(branch) &&
    typeof branch.maxItems === "number" &&
    Number.isSafeInteger(branch.maxItems) &&
    branch.maxItems > 0
      ? [branch.maxItems]
      : [],
  )
  return limits.length > 0 ? Math.max(...limits) : PICTURE_LIMIT
}

/** Whether an entry of the tool's `items`, written as an object, takes the field `name`, by the tool's schema. */
function itemTakes(schema: unknown, name: string) {
  const forms = (one: unknown): ReadonlyArray<unknown> =>
    isRecord(one) ? [one, ...[one.anyOf, one.oneOf].flatMap((list) => (Array.isArray(list) ? list : []))] : []
  const items = isRecord(schema) && isRecord(schema.properties) ? schema.properties.items : undefined
  return forms(items)
    .flatMap((list) => (isRecord(list) ? forms(list.items) : []))
    .some((entry) => isRecord(entry) && isRecord(entry.properties) && name in entry.properties)
}

/** The most items a file-bearing argument may hold when the tool's schema says none. */
const PICTURE_LIMIT = 20
