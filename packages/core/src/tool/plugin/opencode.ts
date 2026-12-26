export * as OpenCodeTools from "./opencode.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Model } from "@opencode/schema/model"
import { AbsolutePath } from "@opencode/schema/schema"
import { Session } from "@opencode/schema/session"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect, Schema } from "effect"
import { toolFailure } from "../runtime.js"
import { Environment } from "../../environment/index.js"
import { FileAccess } from "../../file-access.js"
import { Git } from "../../git.js"
import { Location } from "../../location.js"
import { PacerHttp } from "../../pacer/http.js"
import { PacerModels } from "../../pacer/models.js"
import { PacerProject } from "../../pacer/project.js"
import { PacerUsage } from "../../pacer/usage.js"
import { Permission } from "../../permission.js"
import { providerID as pacerID } from "../../plugin/provider/cliproxypacer.js"
import { Worktree } from "../../worktree.js"

export const RenameInput = Schema.Struct({
  sessionID: Schema.optionalKey(Session.ID).annotate({ description: "Omit to rename the current session." }),
  title: Schema.String.check(Schema.isMinLength(1)).annotate({ description: "New session title." }),
})

const RenameOutput = Schema.Struct({ sessionID: Session.ID, title: Schema.String })

export const MoveInput = Schema.Struct({
  sessionID: Schema.optionalKey(Session.ID).annotate({ description: "Omit to move the current session." }),
  directory: AbsolutePath.check(Schema.isMinLength(1)).annotate({
    description: "Destination directory, relative to the target session's directory or absolute. Supports ~.",
  }),
})

const MoveOutput = Schema.Struct({ sessionID: Session.ID, directory: AbsolutePath })

export const WorktreeCreateInput = Schema.Struct({
  name: Schema.Trim.check(Schema.isNonEmpty()).annotate({ description: "Worktree name." }),
})

export const WorktreeRemoveInput = Schema.Struct({
  directory: AbsolutePath.check(Schema.isMinLength(1)).annotate({
    description: "Absolute path of the worktree to remove.",
  }),
  force: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Discard modified and untracked files. Only set this when the user has confirmed forced removal.",
  }),
})

const WorktreeRemoveOutput = Schema.Struct({ directory: AbsolutePath, removed: Schema.Boolean })

export const ModelsInput = Schema.Struct({
  query: Schema.optionalKey(Schema.String).annotate({
    description: "Text to search for in model names and IDs.",
  }),
  provider: Schema.optionalKey(Schema.String).annotate({
    description: "Provider ID or name to filter by. Try your own provider first.",
  }),
  type: Schema.optionalKey(Schema.Literals(["chat", "image", "video", "decision"])).annotate({
    description: [
      'Which kind of model to list. Defaults to "chat".',
      '"chat": a language model (LLM). Powers sessions, agents and subagents, and can call tools.',
      '"image": generates or edits images from a prompt. It can\'t chat or call tools.',
      '"video": generates videos from a prompt. It can\'t chat or call tools.',
      '"decision": a classifier that answers questions with probabilities, for the classify tool. It can\'t chat or call tools.',
    ].join("\n"),
  }),
  all: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Include older versions of each model family. By default only the newest version is listed.",
  }),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))).annotate({
    description: "Maximum number of models to return. Defaults to 20.",
  }),
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: "Number of models to skip, for paging through results.",
  }),
})

const ModelEntry = Schema.Struct({
  id: Schema.String.annotate({ description: "providerID/modelID" }),
  name: Schema.String,
  out: Schema.optionalKey(Schema.String).annotate({ description: "Only while requests are refused." }),
  usage: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "Each usage window: what is left of all accounts together, the pace now across the server, when it runs out at exactly that pace, and the next reset.",
  }),
  released: Model.Info.fields.time.fields.released.annotate({
    description: "Release date as a Unix timestamp in milliseconds, or 0 when unknown.",
  }),
  variants: Schema.Array(Model.VariantID),
  cost: Model.Info.fields.cost.annotate({ description: "Pricing in USD per million tokens." }),
  status: Model.Info.fields.status,
})

const ModelsOutput = Schema.Struct({
  total: Schema.Int.annotate({ description: "Number of matching models across all pages." }),
  next: Schema.NullOr(Schema.Int).annotate({ description: "Offset of the next page, or null on the last page." }),
  providers: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      models: Schema.Array(ModelEntry).annotate({ description: "Newest first." }),
    }),
  ).annotate({ description: "Matching models grouped by provider. Your own provider comes first." }),
  closed: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description: "Names of matching models left out: closed to agents, only a chat the person starts can use them.",
  }),
})

export const Plugin = {
  id: "opencode.tools",
  effect: Effect.fn("OpenCodeTools.Plugin")(function* (ctx: Context) {
    const access = yield* FileAccess.Service
    const permission = yield* Permission.Service
    const environment = yield* Environment.Service
    const location = yield* Location.Service
    const http = yield* PacerHttp.Service
    const catalogs = yield* PacerModels.Service
    const projects = yield* PacerProject.Service
    yield* ctx.tool
      .transform((draft) => {
        draft.namespace({
          name: "openforge",
          description:
            "Tools for managing openforge itself, such as working with sessions and worktrees, searching the available models, and reading MCP resources.",
        })
        draft.add({
          name: "rename",
          description:
            "Rename a session, or omit sessionID to rename the current session. Use a short, specific title that summarizes the work being done.",
          input: RenameInput,
          output: RenameOutput,
          options: { namespace: "openforge.session", codemode: true },
          execute: (input, context) => {
            const sessionID = input.sessionID ?? context.sessionID
            const title = input.title.trim()
            if (!title) return Effect.fail(new ToolFailure({ message: "Session title must not be empty" }))
            return ctx.session.update({ sessionID, title }).pipe(
              Effect.as({
                output: { sessionID, title },
                content: `Renamed session ${sessionID} to ${title}.`,
              }),
              Effect.mapError((error) => new ToolFailure({ message: `Unable to rename session ${sessionID}`, error })),
            )
          },
        })
        // Worktrees and directory-based session moves require the server's local host filesystem, so non-local
        // environments (workspace sandboxes and bare runtimes) never register them. openforge: a chat on a machine does,
        // since `move` brings one an earlier release put there home.
        if (environment.local || location.machine !== undefined) {
          draft.add({
            name: "move",
            description:
              "Move a session to another directory, or omit sessionID to move the current session. The current session moves at the next safe boundary; do not run destination-dependent tools in the same execute call.",
            input: MoveInput,
            output: MoveOutput,
            options: { namespace: "openforge.session", codemode: true },
            execute: (input, context) =>
              Effect.gen(function* () {
                const sessionID = input.sessionID ?? context.sessionID
                const session = yield* ctx.session.get({ sessionID })
                // A workspace session's `workspaceID` is what confines its paths. Moving it would quietly
                // strip that and leave it resolving against this server's filesystem.
                if (session.location.workspaceID !== undefined)
                  return yield* new ToolFailure({
                    message: `Unable to move session ${sessionID}: a session in a workspace environment cannot change directories.`,
                  })
                const requested = input.directory.trim()
                // openforge: a chat moves only to a home on this computer. One an earlier release placed on a machine names
                // it as `local:`, and this computer's access rules for that chat (`FileAccess`) decide whether it may go.
                const here = /^local:(?=[/~])/.test(requested)
                const directory = AbsolutePath.make(
                  here ? requested : FileAccess.resolvePath(session.location.directory, requested),
                )
                // The destination becomes the session's internal directory, so leaving the project
                // needs the same approval as reaching outside it. The project's own worktrees don't.
                const target = yield* access.resolve({ path: directory, kind: "directory" })
                const worktrees = target.externalDirectory
                  ? yield* ctx.worktree.list({ projectID: ctx.location.project.id })
                  : []
                if (
                  !worktrees.some((worktree) => FSUtil.contains(worktree.directory, here ? target.absolute : directory))
                )
                  yield* access.authorizeExternal([target], context)
                const moved = here ? target.absolute : directory
                yield* ctx.session.move({
                  sessionID,
                  directory: moved,
                  delivery: "steer",
                })
                return {
                  output: { sessionID, directory: moved },
                  content: `Moved session ${sessionID} to ${moved}.`,
                }
              }).pipe(Effect.mapError(toolFailure(`Unable to move session to ${input.directory}`))),
          })
          draft.add({
            name: "worktree_create",
            description: "Create a named worktree. Returns its directory.",
            input: WorktreeCreateInput,
            output: Worktree.Info,
            options: { namespace: "openforge", codemode: true },
            execute: (input) =>
              ctx.worktree.create({ projectID: ctx.location.project.id, name: input.name }).pipe(
                Effect.map((output) => ({ output, content: `Created worktree in ${output.directory}.` })),
                Effect.mapError(
                  (error) => new ToolFailure({ message: `Unable to create worktree ${input.name}`, error }),
                ),
              ),
          })
          draft.add({
            name: "worktree_list",
            description: "List a repository's worktrees.",
            input: Schema.Struct({}),
            output: Schema.Struct({ worktrees: Worktree.List }),
            options: { namespace: "openforge", codemode: { idempotent: true } },
            execute: () => {
              const projectID = ctx.location.project.id
              return ctx.worktree.refresh({ projectID }).pipe(
                Effect.flatMap(() => ctx.worktree.list({ projectID })),
                Effect.map((worktrees) => ({ output: { worktrees } })),
                Effect.mapError((error) => new ToolFailure({ message: "Unable to list worktrees", error })),
              )
            },
          })
          draft.add({
            name: "worktree_remove",
            description:
              "Remove a worktree. The repository location selects configuration; directory identifies the worktree to remove.",
            input: WorktreeRemoveInput,
            output: WorktreeRemoveOutput,
            options: { namespace: "openforge", codemode: true, permission: "edit" },
            execute: (input, context) =>
              Effect.gen(function* () {
                // Removing a worktree deletes files, so it requires the same approval as editing them.
                const target = yield* access.resolve({ path: input.directory, kind: "directory" })
                yield* permission.assert({
                  action: "edit",
                  resources: [target.resource],
                  save: [FileAccess.always(target)],
                  ...Permission.invocation(context),
                })
                yield* ctx.worktree
                  .remove({
                    projectID: ctx.location.project.id,
                    directory: target.absolute,
                    force: input.force ?? false,
                  })
                  .pipe(Effect.mapError((error) => new ToolFailure({ message: removeFailure(target.absolute, error) })))
                return {
                  output: { directory: target.absolute, removed: true },
                  content: `Removed worktree ${target.absolute}.`,
                }
              }).pipe(Effect.mapError(toolFailure(`Unable to remove worktree ${input.directory}`))),
          })
        }
        draft.add({
          name: "models",
          description:
            "Search the models available to use. Use this to turn a model name the user mentions into an exact reference for a tool that takes a model. Check your own provider first. Prefer the standard offering unless the user explicitly requests another tier. Use the listed pricing to compare costs when available; missing pricing does not mean free. `out` on a model says that its requests are refused, and why, since when and until when where that is known: take another model or wait for it.",
          input: ModelsInput,
          output: ModelsOutput,
          options: { namespace: "openforge", codemode: { idempotent: true } },
          execute: (input, context) =>
            Effect.gen(function* () {
              const offset = input.offset ?? 0
              const limit = input.limit ?? 20
              const session = yield* ctx.session.get({ sessionID: context.sessionID })
              const own = session.model?.providerID
              const terms = input.query?.toLowerCase().split(/\s+/).filter(Boolean) ?? []
              const names = new Map((yield* ctx.provider.list()).data.map((provider) => [provider.id, provider.name]))
              const provider = input.provider?.toLowerCase()
              // openforge: a model the owner keeps from agents is left out where the agent couldn't use it: a chat model
              // is for a subagent, an image or video model for this chat itself. A search that meets one says so, or the
              // person would be told that a model he named doesn't exist (the workspace's task 9fycf86rnkvv).
              const barred = (input.type ?? "chat") === "chat" || session.parentID !== undefined
              const shut = new Set(
                barred
                  ? (yield* catalogs.get())?.models.filter((model) => model.closed).map((model) => model.id)
                  : undefined,
              )
              const isClosed = (model: Pick<Model.Info, "providerID" | "id">) =>
                model.providerID === pacerID && shut.has(model.id)
              const found = (yield* ctx.model.list({ types: [input.type ?? "chat"] })).data
                .filter(
                  (model) =>
                    provider === undefined ||
                    model.providerID.toLowerCase() === provider ||
                    names.get(model.providerID)?.toLowerCase() === provider,
                )
                .filter((model) => {
                  const text = `${model.providerID}/${model.id} ${model.name}`.toLowerCase()
                  return terms.every((term) => text.includes(term))
                })
              const closed = terms.length === 0 ? [] : found.filter(isClosed).map((model) => model.name)
              const matching = found
                .filter((model) => !isClosed(model))
                .toSorted(
                  (left, right) =>
                    Number(right.providerID === own) - Number(left.providerID === own) ||
                    left.providerID.localeCompare(right.providerID) ||
                    right.time.released - left.time.released,
                )
                // When browsing, hide older versions only: a family's same-day siblings, like free and paid offerings,
                // stay listed. A search lists every match, so a version the user names is never hidden.
                .filter((model, _, sorted) => {
                  if (input.all || terms.length > 0 || model.family === undefined) return true
                  const newest = sorted.find(
                    (other) => other.providerID === model.providerID && other.family === model.family,
                  )
                  return newest?.time.released === model.time.released
                })
              const page = matching.slice(offset, offset + limit)
              const chat = (input.type ?? "chat") === "chat"
              const reaches = provider === undefined || [pacerID, names.get(pacerID)?.toLowerCase()].includes(provider)
              const usage =
                page.some((model) => model.providerID === pacerID) ||
                (chat && reaches && !found.some((model) => model.providerID === pacerID))
                  ? yield* PacerUsage.read(http, (yield* projects.session(session)).headers)
                  : undefined
              // openforge: a model whose logins are all refused or switched off is in no list of the server's: named on
              // the first page with the reason, or an agent would take it for one that doesn't exist.
              const listed = (yield* catalogs.get())?.models.map((model) => model.id)
              const gone = Array.from(usage ?? []).filter(
                ([id, texts]) =>
                  chat &&
                  texts.out !== undefined &&
                  listed !== undefined &&
                  !listed.includes(id) &&
                  terms.every((term) => `${pacerID}/${id}`.toLowerCase().includes(term)),
              )
              const missing = offset > 0 ? [] : gone
              const listing = new Set([
                ...page.map((model) => model.providerID),
                ...(missing.length > 0 ? [pacerID] : []),
              ])
              const providers = Array.from(listing).map((id) => ({
                id,
                name: names.get(id) ?? id,
                models: [
                  ...page
                    .filter((model) => model.providerID === id)
                    .map((model) => ({
                      id: `${model.providerID}/${model.id}`,
                      name: model.name,
                      ...(id === pacerID ? usage?.get(model.modelID) : undefined),
                      released: model.time.released,
                      variants: model.variants.map((variant) => variant.id),
                      cost: model.cost,
                      status: model.status,
                    })),
                  ...(id === pacerID ? missing : []).map(([model, texts]) => ({
                    id: `${id}/${model}`,
                    name: model,
                    ...texts,
                    released: 0,
                    variants: [],
                    cost: [],
                    status: "active" as const,
                  })),
                ],
              }))
              return {
                output: {
                  providers,
                  total: matching.length + gone.length,
                  next: offset + limit < matching.length ? offset + limit : null,
                  ...(closed.length > 0 ? { closed } : {}),
                },
              }
            }).pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to list models", error }))),
        })
      })
      .pipe(Effect.orDie)
  }),
}

// Worktree errors carry no model-facing message, and Git's own text suggests forcing removal.
function removeFailure(directory: string, error: unknown) {
  if (error instanceof Worktree.DirectoryUnavailableError)
    return `Unable to remove worktree ${directory}: the directory does not exist or is not a directory.`
  if (error instanceof Worktree.InvalidDirectoryError)
    return `Unable to remove ${directory}: it is not a worktree of this project. Use worktree_list to see the project's worktrees.`
  if (error instanceof Worktree.StrategyUnavailableError)
    return `Unable to remove worktree ${directory}: its worktree strategy ${error.strategy} is not available.`
  if ((error instanceof Git.WorktreeError || error instanceof Worktree.OperationError) && error.forceRequired)
    return `Unable to remove worktree ${directory}: it has modified or untracked files.`
  return `Unable to remove worktree ${directory}.`
}
