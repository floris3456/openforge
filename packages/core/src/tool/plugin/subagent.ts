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
import { MemoryOrders } from "../../memory/orders.js"
import { MemoryTask } from "../../memory/task.js"
import { Model } from "../../model.js"
import { PacerModels } from "../../pacer/models.js"
import { Permission } from "../../permission.js"
import { PermissionRefusal } from "../../permission/refusal.js"
import { Session } from "../../session.js"
import { SessionMessage } from "../../session/message.js"
import { SessionNamedModel } from "../../session/runner/named-model.js"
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

/**
 * What a parent's subagent call stores while it waits, so the next process waits for the same child and sends it nothing
 * again. `background`: the child was not waited for, only what stands under the call's result.
 */
const Attached = Schema.Struct({
  childSessionID: SessionSchema.ID,
  agent: Schema.String,
  background: Schema.optionalKey(Schema.Boolean),
})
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

/** openforge: how many of the caller's chats a follow-up refused for its agent names. */
const NAMED = 3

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
    const orders = yield* MemoryOrders.Service
    const catalogs = yield* PacerModels.Service
    const named = yield* SessionNamedModel.Service
    const caps = yield* SubagentCaps.Service
    // openforge: the follow-ups refused for naming another agent than the chat's, by caller: `<chat> <agent>` and the
    // caller's message it was refused in. The same call in a later message switches the chat; any other message sent to
    // a subagent in between forgets it, so that the same slip hours later is refused again.
    const refusals = new Map<SessionSchema.ID, Map<string, SessionMessage.ID>>()

    // A foreground call starts the child as a job it waits for. The wait survives a stop: the child rests and resumes
    // itself, and the rerun of this call waits for it again.
    const follow = Effect.fnUntraced(function* (
      recovery: Extract<Job.Recovery, { kind: "subagent" }>,
      sessionID: SessionSchema.ID,
      callID: string,
      rerun = false,
      moved: { by?: Job.Info["movedBy"] } = {},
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
      if (result?.type === "backgrounded") {
        moved.by = result.info.movedBy
        return backgroundResult(child, result.info.movedBy)
      }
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

    const resolveModel = (input: string, session: SessionSchema.Info) => resolveModelRef(models, input, named, session)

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
            // `note`: what the answer says beside the child's, once the call switched its agent. `rulings`: what the
            // answer ends with, the rulings the order touches.
            const place: { slot?: SubagentCaps.Slot; note?: string; rulings?: string } = {}
            return Effect.gen(function* () {
              const attached = Option.getOrUndefined(decodeAttached(yield* continuity.resumed(context.id)))
              if (attached) {
                yield* context.progress({ sessionID: attached.childSessionID, status: "running" })
                if (attached.background) return backgroundResult(attached.childSessionID)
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
              // openforge (the workspace's task eh82shdh0whc): another agent's name beside a chat's ID is nearly always
              // a wrong ID, and the switch costs the chat its cache: on 24 Dec 2026 a lead's message for one helper made
              // another go on as that agent. A chat whose agent is gone, as after a role was renamed, is switched at once.
              const switching =
                existing?.agent === undefined || existing.agent === agent.id
                  ? undefined
                  : {
                      key: `${existing.id} ${agent.id}`,
                      from: existing.agent,
                      gone:
                        (yield* agents.resolve(existing.agent)) === undefined &&
                        (folder && (yield* folder.agent(existing.inside, existing.agent))) === undefined,
                    }
              if (existing !== undefined && switching !== undefined && !switching.gone) {
                const refused = refusals.get(parent.id)?.get(switching.key)
                if (refused === undefined || refused === context.messageID) {
                  const earlier = refusals.get(parent.id) ?? new Map<string, SessionMessage.ID>()
                  refusals.set(parent.id, earlier.set(switching.key, context.messageID))
                  const own = yield* sessions.list({ parentID: parent.id, archived: false }).pipe(
                    Effect.map((page) => page.data.filter((session) => session.agent === agent.id)),
                    Effect.orElseSucceed(() => []),
                  )
                  return yield* new ToolFailure({
                    message: otherAgent(existing, switching.from, agent.id, own.slice(0, NAMED)),
                    metadata: ToolRefusal.metadata("other agent"),
                  })
                }
              }
              const override = input.model === undefined ? undefined : yield* resolveModel(input.model, parent)
              // openforge: a model the owner keeps from agents is refused here, before a chat is made or written to
              // for nothing (the workspace's task 9fycf86rnkvv).
              const shut = yield* PacerModels.closedToAgents(
                catalogs,
                override ??
                  (existing === undefined
                    ? (agent.model ?? parent.model)
                    : existing.agent === agent.id
                      ? existing.model
                      : (agent.model ?? existing.model)),
              )
              if (shut !== undefined)
                return yield* new ToolFailure({
                  message: `${existing === undefined ? "Not started" : "Not sent"}: ${closedText(shut, override !== undefined)}`,
                  metadata: ToolRefusal.metadata("closed model"),
                })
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
                if (switching) {
                  refusals.get(parent.id)?.delete(switching.key)
                  place.note = `It now runs as ${agent.id}${switching.gone ? `, as there is no agent ${switching.from} any more` : ""}.`
                }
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
              if (switching === undefined) {
                const earlier = refusals.get(parent.id)
                for (const [key, message] of earlier ?? []) if (message !== context.messageID) earlier?.delete(key)
                if (earlier?.size === 0) refusals.delete(parent.id)
              }

              // openforge (the workspace's task r5qjs6f9tz9d): the order is out; what follows only adds to the result.
              const asked = yield* orders.ask(parent, {
                text: input.prompt,
                to: child.id,
                ...(taskID === undefined ? {} : { task: taskID }),
              })
              const rulings = Effect.fnUntraced(function* (status: typeof Output.Type.status) {
                // The child counts by its own job now: the wait keeps no place from another order.
                yield* caps.release(place.slot)
                place.rulings = asked.settled()
                  ? yield* asked.text
                  : yield* continuity.wait(context.id, asked.text, {
                      childSessionID: child.id,
                      agent: agent.name,
                      ...(status === "running" ? { background: true } : {}),
                    })
              })
              // For a call that ended before the answer: the chat reads it with its next request, once.
              const later = asked.text.pipe(
                Effect.flatMap((text) =>
                  text === undefined
                    ? Effect.void
                    : sessions.synthetic({
                        sessionID: context.sessionID,
                        text: MemoryOrders.noteText({ to: child.id, description: input.description }, text),
                        description: `Rulings for the order to ${input.description}`,
                        metadata: { source: "order-rulings", childID: child.id },
                        resume: false,
                      }),
                ),
                Effect.ignore,
                Effect.forkDetach,
              )

              const recovery = {
                kind: "subagent" as const,
                parentSessionID: context.sessionID,
                childSessionID: child.id,
                agent: agent.name,
                description: input.description,
              }
              if (input.background !== true) {
                const moved: { by?: Job.Info["movedBy"] } = {}
                const result = yield* follow(recovery, context.sessionID, context.id, false, moved).pipe(
                  Effect.tapError(() => later),
                )
                // A call that moved to the background is not kept for the answer: a message, news or the person waits.
                // One to a child that ran there before never waited for it.
                const left = result.status === "running" && (moved.by !== undefined || !running)
                yield* left && !asked.settled() ? later : rulings(result.status)
                return result
              }
              yield* subagents.start(recovery)
              const busy = running ? yield* arrivals.holding(child.id) : undefined
              yield* rulings("running")
              return backgroundResult(child.id, undefined, busy)
            }).pipe(
              Effect.ensuring(Effect.suspend(() => caps.release(place.slot))),
              Effect.map((output) => ({
                output,
                content: [
                  output.status === "completed"
                    ? `<subagent sessionID="${output.sessionID}" state="completed">\n${output.output}\n</subagent>`
                    : output.output,
                  ...(place.note ? [place.note] : []),
                  ...(place.rulings ? ["", place.rulings] : []),
                ].join("\n"),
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

/** openforge: what a follow-up naming another agent than its chat's is answered: whose chat it is, and what to send. */
export const otherAgent = (
  chat: SessionSchema.Info,
  from: string,
  named: string,
  own: ReadonlyArray<SessionSchema.Info>,
) =>
  [
    `Not sent, and nothing changed: ${chat.id} is "${chat.title}", which runs as ${from}, not ${named}.`,
    own.length === 0
      ? `You have no ${named} chat: omit sessionID to start one.`
      : `Your ${named} chats, last used first: ${own.map((session) => `"${session.title}" (${session.id})`).join(", ")}.`,
    `To go on with "${chat.title}", name the agent ${from}. Only to make it a ${named} for good, which has it read its whole chat anew, send this same call once more.`,
  ].join(" ")

/** A refusal by the rules, saying the rule and `instead` (`PermissionRefusal`); one with a reason of its own keeps it. */
export const refused = (error: Permission.BlockedError, instead: string) =>
  new Permission.BlockedError({
    rules: error.rules,
    permission: error.permission,
    resources: error.resources,
    reason: error.reason === undefined ? PermissionRefusal.message(error, instead) : `${error.reason}. ${instead}`,
  })

/** openforge: why a model closed to agents was refused, and what to send instead; `named`: the caller named it itself. */
export const closedText = (model: PacerModels.Model, named: boolean) =>
  `${model.name ?? model.id} is closed to agents: only a chat the person starts can use it. ${named ? "Leave out model, or name one the models tool lists." : "Name another model, one the models tool lists, or do this work yourself."}`

/**
 * A model a caller named as "providerID/modelID" or "providerID/modelID#variant", checked to be an available chat model.
 * openforge: one named by another name CPP takes for it is the model it lists, and one that is out says why.
 */
export const resolveModelRef = Effect.fn("SubagentTool.resolveModel")(function* (
  models: Model.Interface,
  input: string,
  named: SessionNamedModel.Interface,
  session: SessionSchema.Info,
) {
  const asked = yield* Effect.try({
    try: () => Model.Ref.parse(input),
    catch: () =>
      new ToolFailure({
        message: `Invalid model "${input}". Use "providerID/modelID" or "providerID/modelID#variant".`,
      }),
  })
  const ref = (yield* named.own(asked)) ?? asked
  const model = (yield* models.available()).find((model) => model.providerID === ref.providerID && model.id === ref.id)
  if (model === undefined) {
    const other = (yield* models.available(["image", "video", "decision"])).find(
      (model) => model.providerID === ref.providerID && model.id === ref.id,
    )
    const out = other ? undefined : yield* named.why(session, ref)
    return yield* new ToolFailure({
      message: other
        ? `Model "${ref.providerID}/${ref.id}" is ${other.type === "image" ? "an image" : other.type === "video" ? "a video" : "a decision"} model; subagents need a chat model. Use the models tool to find one.`
        : `Model "${ref.providerID}/${ref.id}" is not available${out === undefined ? "" : `. ${out}`}. Use the models tool to see what is available.`,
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
