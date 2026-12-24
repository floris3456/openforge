export * as SubagentTool from "./subagent.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Option, Predicate, Schema } from "effect"
import { Agent } from "../../agent.js"
import { Config } from "../../config.js"
import { SessionContinuity } from "../../continuity.js"
import { SessionArrivals } from "../../session/arrivals.js"
import { Job } from "../../job.js"
import { MemoryHeld } from "../../memory/held.js"
import { MemoryTask } from "../../memory/task.js"
import { Model } from "../../model.js"
import { PacerModels } from "../../pacer/models.js"
import { Permission } from "../../permission.js"
import { PermissionRefusal } from "../../permission/refusal.js"
import { Session } from "../../session.js"
import { SessionPlaceInstructions } from "../../session/place-instructions.js"
import { SessionSchema } from "../../session/schema.js"
import { SubagentCaps } from "../../session/subagent-caps.js"
import { SubagentCompletion } from "../../session/subagent-completion.js"
import { SubagentDepth } from "../../session/subagent-depth.js"
import { SubagentEnded } from "../../session/subagent-ended.js"
import { SubagentJob } from "../../session/subagent-job.js"
import { normalizeContent } from "../runtime.js"
import { ToolRefusal } from "../refusal.js"

export const name = "subagent"

const backgroundResult = (sessionID: SessionSchema.ID, moved?: Job.Info["movedBy"], busy?: string) => ({
  sessionID,
  status: "running" as const,
  output: [
    ...(moved
      ? [
          `This call moved to the background. ${SessionArrivals.MOVED[moved]} The subagent goes on: don't start it again. Its answer to this call will reach you as a message, marked for you or not.`,
        ]
      : []),
    ...(busy === undefined ? [] : [busy]),
    `The subagent is working in the background (sessionID: ${sessionID}). You will receive a <background-result kind="subagent"> message when it fails, is stopped by the person, or sends you a reply marked for you (done, blocked, a decision or a question); its other replies stay in its own chat.`,
    "DO NOT sleep, poll, proactively check on its progress, or duplicate this subagent's work.",
    "Work on non-overlapping tasks, or briefly tell the user what you launched and end your response.",
    "To send it follow-ups or change its instructions while it runs, call subagent again with this sessionID.",
  ].join("\n"),
})

/** What a parent's foreground subagent call stores while it waits, so the next process waits for the same child. */
const Attached = Schema.Struct({ childSessionID: SessionSchema.ID, agent: Schema.String })
const decodeAttached = Schema.decodeUnknownOption(Attached)

// openforge: every text the model reads is as short as it can be (the workspace's task apwm0ahjafbz); a wrong model or
// agent gets an answer that says what to send instead, so the schema need not.
export const Input = Schema.Struct({
  agent: Schema.String.annotate({
    description:
      "An available subagent's name. A name the user gives that isn't one most likely means a model: pick an agent and pass the name as model.",
  }),
  description: Schema.String.annotate({ description: "A 3-5 word label shown to the user" }),
  prompt: Schema.String.annotate({ description: "The task for the subagent" }),
  model: Schema.optionalKey(Schema.String).annotate({
    description:
      'Only when the user asks for a model: "providerID/modelID" or "providerID/modelID#variant", a chat model from the models tool.',
  }),
  sessionID: Schema.optionalKey(SessionSchema.ID).annotate({
    description: "A child to follow up, running or finished. Omit to start a new one.",
  }),
  background: Schema.optionalKey(Schema.Boolean).annotate({
    description: "Return at once; the result comes later.",
  }),
  taskID: Schema.optionalKey(Schema.String).annotate({
    description:
      "Give it whenever the work is a task (task tool): for a plan's step, the subtask's id, since your own task's id is refused while you are on one of its steps.",
  }),
})

export const Output = Schema.Struct({
  sessionID: SessionSchema.ID,
  status: Schema.Literals(["completed", "running"]),
  output: Schema.String,
})
// openforge: foreground subagents stay the default (specs v0.0.2-tool-runner-and-live-switch, cliproxypacer-step-1).
export const description = [
  "Starts an agent in a child session, or sends a follow-up to one you started (sessionID).",
  "A new child starts with fresh context: put everything it needs in the prompt.",
  "By default the call waits for the child's final answer. With background: true it returns at once, for independent work, and a `<background-result kind=\"subagent\">` message comes when the child fails, is stopped by the person, or sends a reply marked for you (done, blocked, a decision or a question); its other replies stay in its own chat. Don't sleep or poll for it.",
  "A follow-up to a running child joins its run.",
].join("\n")

/** openforge: ends a message to a child at work, which might otherwise answer it and stop there. */
const WHILE_WORKING =
  "This came while you were working. Answer what it asks, then go on with your task, unless it tells you to stop."

/**
 * openforge: what the description says while the connected CLIProxyPacer says what a lead owes its helper's rounds
 * (`review_owed`; `MemoryHeld`, the workspace's task khtzd8a7qje3), to a chat at any depth whose agent judges its
 * subagents' rounds (the workspace's spec `docs/specs/nested-agents.md`, section 9).
 */
export const HELD =
  "A follow-up to a child that handed in a review round you have not answered is held, and given back to you unsent once your task tool marks answer it."

export const Plugin = {
  id: "opencode.tool.subagent",
  effect: Effect.fn("SubagentTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const agents = yield* Agent.Service
    const folder = Option.getOrUndefined(yield* Effect.serviceOption(SessionPlaceInstructions.Service))
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const models = yield* Model.Service
    const subagents = yield* SubagentJob.Service
    const tasks = yield* MemoryTask.Service
    const ended = yield* SubagentEnded.Service
    const continuity = yield* SessionContinuity.Service
    const arrivals = yield* SessionArrivals.Service
    const held = yield* MemoryHeld.Service
    const catalogs = yield* PacerModels.Service
    const caps = yield* SubagentCaps.Service

    // A foreground call starts the child as a job it waits for. The wait survives a stop: the child rests and resumes
    // itself, and the rerun of this call waits for it again.
    const follow = Effect.fnUntraced(function* (
      recovery: Extract<Job.Recovery, { kind: "subagent" }>,
      sessionID: SessionSchema.ID,
      callID: string,
      rerun = false,
    ) {
      const child = recovery.childSessionID
      yield* subagents.start(recovery, { background: false, rerun })
      const result = yield* arrivals
        .during(
          sessionID,
          "subagent",
          continuity.wait(callID, jobs.block({ id: child, sessionID }), {
            childSessionID: child,
            agent: recovery.agent,
          }),
        )
        .pipe(
          Effect.onInterrupt(() =>
            continuity.stopping()
              ? Effect.void
              : Effect.all([sessions.interrupt(child), jobs.cancel(child)], { discard: true }),
          ),
        )
      // Backgrounded while it waited (or already running in the background): its report arrives as a message.
      if (result?.type === "backgrounded") return backgroundResult(child, result.info.movedBy)
      // The stop interrupted the child first; the next process waits for it again.
      if (result?.info.status === "running") return yield* Effect.interrupt
      // Failure surfaces keep the sessionID visible so the model can continue the child.
      if (result?.info.status === "error")
        return yield* new ToolFailure({
          message: `Subagent failed (sessionID: ${child}): ${result.info.error ?? "unknown error"}`,
        })
      if (result?.info.status === "cancelled")
        return yield* new ToolFailure({ message: `Subagent cancelled (sessionID: ${child})` })
      const messages = yield* sessions
        .messages({ sessionID: child, order: "desc", limit: 20 })
        .pipe(Effect.orElseSucceed(() => []))
      const assistant = messages.find(
        (message) =>
          message.type === "assistant" && message.time.completed !== undefined && message.error === undefined,
      )
      const output = yield* ended.apply(child, SubagentCompletion.text(assistant))
      return { sessionID: child, status: "completed" as const, output }
    })

    const resolveModel = (input: string) => resolveModelRef(models, input)

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Output,
          execute: (input, context) => {
            // openforge: the place this call holds against its parent's caps (SubagentCaps), given back when it ends.
            const place: { slot?: SubagentCaps.Slot } = {}
            return Effect.gen(function* () {
              const attached = Option.getOrUndefined(decodeAttached(yield* continuity.resumed(context.id)))
              if (attached) {
                yield* context.progress({ sessionID: attached.childSessionID, status: "running" })
                return yield* follow(
                  {
                    kind: "subagent" as const,
                    parentSessionID: context.sessionID,
                    childSessionID: attached.childSessionID,
                    agent: attached.agent,
                    description: input.description,
                  },
                  context.sessionID,
                  context.id,
                  true,
                )
              }
              const parent = yield* sessions
                .get(context.sessionID)
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Parent session not found: ${context.sessionID}`, error }),
                  ),
                )
              // openforge: a follow-up adds no level.
              const deep =
                input.sessionID !== undefined
                  ? undefined
                  : yield* SubagentDepth.reached(parent, sessions, config, agents).pipe(
                      Effect.mapError(
                        (error) => new ToolFailure({ message: `Parent session not found: ${error.sessionID}`, error }),
                      ),
                    )
              if (deep !== undefined) {
                const own = yield* sessions.list({ parentID: parent.id, limit: 1 }).pipe(
                  Effect.map((page) => page.data),
                  Effect.orElseSucceed(() => []),
                )
                const still =
                  own.length > 0 ? " The subagents you have still take messages: name one by its sessionID." : ""
                return yield* new ToolFailure({
                  message: `Subagent depth limit reached (${deep.limit}): a subagent can't start its own subagents here, as ${deep.reason}. Do this work yourself, or tell your lead what needs another helper.${still}`,
                  metadata: ToolRefusal.metadata("depth limit"),
                })
              }
              // openforge: inside a folder, a subagent of the folder's is started by its name (workspace spec
              // `docs/specs/enter-remote-folder.md`, section 4); the child starts inside it too.
              const agent =
                (folder && (yield* folder.agent(parent.inside, input.agent))) ?? (yield* agents.resolve(input.agent))
              // openforge: each refusal names the subagents this caller may start (the workspace's task apwm0ahjafbz).
              const offer = Effect.gen(function* () {
                return offered(startable(yield* agents.list(), yield* agents.resolve(context.agent)))
              })
              if (agent === undefined)
                return yield* new ToolFailure({ message: `Unknown agent: ${input.agent}. ${yield* offer}` })
              if (agent.mode === "primary")
                return yield* new ToolFailure({
                  message: `Agent ${input.agent} is a primary agent and cannot run as a subagent. ${yield* offer}`,
                })
              yield* permission
                .assert({
                  action: name,
                  resources: [agent.id],
                  save: [agent.id],
                  ...Permission.invocation(context),
                })
                .pipe(
                  Effect.catchTag("Permission.BlockedError", (error) =>
                    Effect.flatMap(offer, (instead) => Effect.fail(refused(error, instead))),
                  ),
                  Effect.mapError(
                    (error) =>
                      new ToolFailure({
                        message: `Subagent denied: ${agent.id}`,
                        error,
                        metadata: ToolRefusal.metadata("permission"),
                      }),
                  ),
                )

              const existing =
                input.sessionID === undefined
                  ? undefined
                  : yield* sessions
                      .get(input.sessionID)
                      .pipe(
                        Effect.mapError(
                          (error) =>
                            new ToolFailure({ message: `Subagent session not found: ${input.sessionID}`, error }),
                        ),
                      )
              if (existing !== undefined && existing.parentID !== context.sessionID)
                return yield* new ToolFailure({
                  message: `Session ${existing.id} is not a child of the current session`,
                })
              const override = input.model === undefined ? undefined : yield* resolveModel(input.model)
              // openforge: a lead's message to a helper whose handed-in round it has not answered is held, a newer one
              // in place of the one held, until its marks answer it; then it comes back unsent (`MemoryHeld`, the
              // workspace's tasks khtzd8a7qje3 and 2ykxbrh7syva).
              if (existing !== undefined) {
                const owed = yield* held.owed(parent, existing)
                if (owed.length > 0) {
                  yield* held.hold(parent.id, existing.id, { description: input.description, prompt: input.prompt })
                  return yield* new ToolFailure({
                    message: MemoryHeld.heldText(owed),
                    metadata: ToolRefusal.metadata("held"),
                  })
                }
                yield* held.drop(existing.id)
              }
              place.slot = yield* caps.reserve({
                parent: parent.id,
                caps: (yield* agents.resolve(parent.agent))?.subagents,
                role: agent.id,
                title: existing?.title ?? input.description,
                target: existing,
              })
              // Continuing with a different agent switches the child, mirroring create semantics
              // where an explicit model wins over the agent's configured model, which wins over the inherited one.
              if (existing !== undefined) {
                const switched = existing.agent !== agent.id
                const model = override ?? (switched ? agent.model : undefined)
                yield* Effect.all([
                  switched ? sessions.switchAgent({ sessionID: existing.id, agent: agent.id }) : Effect.void,
                  model === undefined ? Effect.void : sessions.switchModel({ sessionID: existing.id, model }),
                ]).pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Failed to switch subagent session: ${existing.id}`, error }),
                  ),
                )
              }

              const model = override ?? agent.model ?? parent.model
              // A child started or continued on a task moves into the task as a new one does, and its maker gets the
              // task's state in its reports once the task is no longer active.
              const taskID = input.taskID
              const assigned = taskID === undefined ? undefined : yield* tasks.assign(parent, taskID)
              const child =
                existing ??
                (yield* sessions
                  .create({
                    parentID: context.sessionID,
                    title: input.description,
                    agent: agent.id,
                    model,
                    ...(assigned ? { metadata: assigned.metadata } : {}),
                  })
                  .pipe(
                    Effect.mapError(
                      (error) =>
                        new ToolFailure({
                          message:
                            error._tag === "Session.MachineFolderUnavailableError"
                              ? error.message
                              : `Parent session not found: ${context.sessionID}`,
                          error,
                        }),
                    ),
                  ))

              if (place.slot) place.slot.id = child.id
              // Known and left so: when setting the task active fails, the child session made above already exists.
              if (assigned) {
                const metadata = yield* tasks.activate(assigned, child, agent.id)
                if (metadata) yield* sessions.setMetadata({ sessionID: child.id, metadata }).pipe(Effect.ignore)
              }
              if (taskID !== undefined)
                yield* ended.set(child.id, (output) =>
                  sessions.get(context.sessionID).pipe(
                    Effect.flatMap((current) => tasks.ended(current, taskID, output)),
                    Effect.orElseSucceed(() => output),
                  ),
                )
              // A child that is not draining yet must be admitted without waking: the job's resume
              // owns the start, so the period cannot run before its boundary is registered.
              const running =
                existing !== undefined &&
                ((yield* sessions.active).has(existing.id) || (yield* jobs.get(existing.id))?.status === "running")
              yield* context.progress({ sessionID: child.id, status: "running" })

              yield* sessions
                .prompt({
                  sessionID: child.id,
                  text:
                    existing === undefined
                      ? ["You are a subagent spawned by another session.", input.prompt].join("\n")
                      : running
                        ? `${input.prompt}\n\n${WHILE_WORKING}`
                        : input.prompt,
                  ...(running ? {} : { resume: false }),
                  sender: "agent",
                })
                .pipe(
                  Effect.mapError(
                    (error) => new ToolFailure({ message: `Failed to prompt subagent: ${child.id}`, error }),
                  ),
                )

              const recovery = {
                kind: "subagent" as const,
                parentSessionID: context.sessionID,
                childSessionID: child.id,
                agent: agent.name,
                description: input.description,
              }
              if (input.background !== true) return yield* follow(recovery, context.sessionID, context.id)
              yield* subagents.start(recovery)
              return backgroundResult(child.id, undefined, running ? yield* arrivals.holding(child.id) : undefined)
            }).pipe(
              Effect.ensuring(Effect.suspend(() => caps.release(place.slot))),
              Effect.map((output) => ({
                output,
                content:
                  output.status === "completed"
                    ? `<subagent sessionID="${output.sessionID}" state="completed">\n${output.output}\n</subagent>`
                    : output.output,
                metadata: { sessionID: output.sessionID, status: output.status },
              })),
            )
          },
        }),
      )
      .pipe(Effect.orDie)

    /**
     * openforge: a message held for `lead`'s helper comes back once the lead owes it nothing, unsent: the lead wrote it
     * before it saw what it answered. Undefined while still owed; its quote for the lead's answer otherwise.
     */
    const release = Effect.fnUntraced(function* (lead: SessionSchema.Info, item: MemoryHeld.Held) {
      const helper = Option.getOrUndefined(yield* sessions.get(item.helper).pipe(Effect.option))
      if (helper === undefined || helper.parentID !== lead.id)
        return yield* held.drop(item.helper).pipe(Effect.as(undefined))
      if ((yield* held.owed(lead, helper)).length > 0) return undefined
      yield* held.drop(item.helper, item.messageID)
      return MemoryHeld.backText(item)
    })

    // openforge: a lead's task call that leaves its helper owed nothing releases the message held for that helper: the
    // call's answer ends quoting it, for the lead to send again or leave, since what the call answered may change it
    // (`MemoryHeld`, the workspace's tasks khtzd8a7qje3 and 2ykxbrh7syva).
    yield* ctx.tool.hook("execute.after", (event) =>
      Effect.gen(function* () {
        if (event.tool !== "task" || event.status !== "completed") return
        const waiting = yield* held.held(event.sessionID)
        if (waiting.length === 0) return
        const lead = yield* sessions.get(event.sessionID)
        const quotes = (yield* Effect.forEach(waiting, (item) => release(lead, item))).filter(
          (quote): quote is string => quote !== undefined,
        )
        if (quotes.length === 0) return
        const content = normalizeContent(event.result.content, event.result.output)
        const notice = quotes.join("\n\n")
        const last = content.findLastIndex((item) => item.type === "text")
        event.result = {
          ...event.result,
          content:
            last === -1
              ? [...content, { type: "text", text: notice }]
              : content.map((item, index) =>
                  index === last && item.type === "text" ? { ...item, text: `${item.text}\n\n${notice}` } : item,
                ),
        }
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("could not release a lead's held messages", { sessionID: event.sessionID, error }),
        ),
      ),
    )

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.sync(() => {
        if (event.tool !== name || !Predicate.isObject(event.input)) return
        if (event.input.model !== "" && event.input.sessionID !== "") return
        const input = { ...event.input }
        if (input.model === "") delete input.model
        if (input.sessionID === "") delete input.sessionID
        event.input = input
      }),
    )

    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const tool = event.tools[name]
        if (!tool) return
        const memory = (yield* catalogs.get())?.pacer?.memory
        const selected = yield* agents.resolve(event.agent)
        if (memory?.reviewOwed === true && memory.tools === true && selected?.subagents?.judges !== false)
          tool.description = `${tool.description}\n${HELD}`
        if (!selected) return
        const available = startable(yield* agents.list(), selected)
        if (available.length === 0) return
        tool.description = [
          tool.description,
          "",
          "Available subagents:",
          ...available.map(
            (agent) =>
              `- ${agent.id}: ${agent.description ?? "This subagent should only be called when explicitly requested."}`,
          ),
        ].join("\n")
      })
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
}

/** The subagents an agent may start, by its own rules, in its tool's description and its refusals: none for no agent. */
export const startable = (list: ReadonlyArray<Agent.Info>, caller: Agent.Info | undefined) =>
  caller === undefined
    ? []
    : list
        .filter(
          (agent) =>
            agent.mode !== "primary" &&
            !agent.hidden &&
            Permission.evaluate(name, agent.id, caller.permissions).effect !== "deny",
        )
        .toSorted((a, b) => a.id.localeCompare(b.id))

/** What a refusal to start a subagent says to do instead. */
export const offered = (list: ReadonlyArray<Agent.Info>) =>
  list.length === 0
    ? "You may start no subagent: do this work yourself."
    : `You may start: ${list.map((agent) => agent.id).join(", ")}.`

/** A refusal by the rules, saying the rule and `instead` (`PermissionRefusal`); one with a reason of its own keeps it. */
export const refused = (error: Permission.BlockedError, instead: string) =>
  new Permission.BlockedError({
    rules: error.rules,
    permission: error.permission,
    resources: error.resources,
    reason: error.reason === undefined ? PermissionRefusal.message(error, instead) : `${error.reason}. ${instead}`,
  })

/** A model a caller named as "providerID/modelID" or "providerID/modelID#variant", checked to be an available chat model. */
export const resolveModelRef = Effect.fn("SubagentTool.resolveModel")(function* (
  models: Model.Interface,
  input: string,
) {
  const ref = yield* Effect.try({
    try: () => Model.Ref.parse(input),
    catch: () =>
      new ToolFailure({
        message: `Invalid model "${input}". Use "providerID/modelID" or "providerID/modelID#variant".`,
      }),
  })
  const model = (yield* models.available()).find((model) => model.providerID === ref.providerID && model.id === ref.id)
  if (model === undefined) {
    const other = (yield* models.available(["image", "video", "decision"])).find(
      (model) => model.providerID === ref.providerID && model.id === ref.id,
    )
    return yield* new ToolFailure({
      message: other
        ? `Model "${ref.providerID}/${ref.id}" is ${other.type === "image" ? "an image" : other.type === "video" ? "a video" : "a decision"} model; subagents need a chat model. Use the models tool to find one.`
        : `Model "${ref.providerID}/${ref.id}" is not available. Use the models tool to see what is available.`,
    })
  }
  if (ref.variant !== undefined && !model.variants.some((variant) => variant.id === ref.variant))
    return yield* new ToolFailure({
      message:
        model.variants.length === 0
          ? `Model "${ref.providerID}/${ref.id}" has no variants. Omit the variant.`
          : `Variant "${ref.variant}" is not available for "${ref.providerID}/${ref.id}". Available: ${model.variants.map((variant) => variant.id).join(", ")}.`,
    })
  return ref
})
