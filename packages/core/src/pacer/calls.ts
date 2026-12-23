export * as PacerCalls from "./calls.js"

import { Clock, Context, Effect, FiberSet, Layer, Stream } from "effect"
import type { SessionID } from "@opencode/schema/session-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Bus } from "../bus.js"
import { SessionEvent } from "../session/event.js"
import { PacerEndpoint } from "./endpoint.js"
import { PacerHeaders } from "./headers.js"
import { PacerHttp } from "./http.js"
import { PacerModels } from "./models.js"
import { ToolRefusal } from "../tool/refusal.js"

// Each tool call's own start and end (workspace spec `docs/specs/measured-time-limits.md`, section 1): CLIProxyPacer
// sees only the requests around a call, whose gap holds the chat's other waits too, so openforge, which runs the call,
// tells it when the call started and ended, with its command. A chat whose latest step went through CPP, on a server
// whose capabilities say memory `call_times`, keeps its ended calls and sends them together when its next step starts
// or its run ends: one request a step, not one a call. Fire and forget, as the idle notice.

export const PATH = "/pacer/v1/chats/calls"
/** How long a send may take before it is given up. */
export const TIMEOUT = "5 seconds"
/** Chats held whose latest step went through CPP; past it the oldest goes. */
export const CHATS = 1_000
/** Calls a chat keeps between two sends; past it the oldest go. */
export const CALLS = 200
/** How many characters of a call's command go with it: whole but for a script written into it, as CPP names a chained
 * command by the command in it that took the time, wherever it stands. CPP keeps only its beginning. */
export const COMMAND = 16_000

/** A call as CPP takes it. */
export interface Call {
  readonly id: string
  readonly tool: string
  readonly start: number
  readonly end: number
  readonly error: boolean
  /** Refused by design rather than failed (`ToolRefusal`), sent with `error`; CPP's health sweep counts it apart. */
  readonly refused?: true
  readonly command?: string
}

export interface Interface {}

export class Service extends Context.Service<Service, Interface>()("@opencode/PacerCalls") {}

const provider: string = PacerEndpoint.id

/** A call as CPP takes it, once it ended at `end`: started as `running`, failed or not, and its failure's metadata. */
export const ended = (
  id: string,
  running: { readonly tool: string; readonly start: number; readonly command?: string },
  outcome: { readonly failed: boolean; readonly metadata?: Readonly<Record<string, unknown>> },
  end: number,
): Call => ({
  id,
  tool: running.tool,
  start: running.start,
  end,
  error: outcome.failed,
  ...(outcome.failed && ToolRefusal.of(outcome.metadata) !== undefined ? { refused: true as const } : {}),
  ...(running.command === undefined ? {} : { command: running.command }),
})

/** The command a call runs, when its input has one (a shell's); a cut one ends in `…`. */
export const commandOf = (input: Record<string, unknown>): string | undefined => {
  if (typeof input.command !== "string") return undefined
  return input.command.length > COMMAND ? `${input.command.slice(0, COMMAND - 1)}…` : input.command
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const http = yield* PacerHttp.Service
    const models = yield* PacerModels.Service
    const fork = yield* FiberSet.makeRuntime<never, void, never>()
    // The chats whose latest step went through CPP, with their ended calls not yet sent.
    const chats = new Map<SessionID, Call[]>()
    // The calls running, by chat and call id: their tool, start and command.
    const running = new Map<string, { tool: string; start: number; command?: string }>()
    // The tools named as their calls' inputs began, until they end.
    const toolName = new Map<string, string>()
    const runningKey = (sessionID: SessionID, id: string) => `${sessionID}\u0000${id}`

    const send = Effect.fnUntraced(function* (sessionID: SessionID, calls: Call[]) {
      if ((yield* models.get())?.pacer?.memory?.callTimes !== true) return
      yield* http.notify(PATH, { calls }, { timeout: TIMEOUT, headers: PacerHeaders.chat({ sessionID }) })
    })

    const flush = (sessionID: SessionID) => {
      const calls = chats.get(sessionID)
      if (!calls || calls.length === 0) return
      chats.set(sessionID, [])
      fork(
        send(sessionID, calls).pipe(
          Effect.catch((error) =>
            Effect.logDebug("CLIProxyPacer was not told a chat's call times", { sessionID, reason: error.message }),
          ),
        ),
      )
    }

    yield* bus
      .subscribe([
        SessionEvent.Step.Started,
        SessionEvent.Tool.Input.Started,
        SessionEvent.Tool.Called,
        SessionEvent.Tool.Success,
        SessionEvent.Tool.Failed,
        SessionEvent.Execution.Succeeded,
        SessionEvent.Execution.Failed,
        SessionEvent.Execution.Interrupted,
        SessionEvent.Deleted,
      ])
      .pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const sessionID = event.data.sessionID
            switch (event.type) {
              case "session.step.started": {
                flush(sessionID)
                if (event.data.model.providerID !== provider) {
                  chats.delete(sessionID)
                  return
                }
                if (!chats.has(sessionID)) chats.set(sessionID, [])
                if (chats.size > CHATS) chats.delete(chats.keys().next().value!)
                return
              }
              case "session.tool.input.started": {
                if (chats.has(sessionID)) toolName.set(runningKey(sessionID, event.data.id), event.data.name)
                return
              }
              case "session.tool.called": {
                // A call the provider ran itself (`executed`) is no call of this chat's machine.
                if (!chats.has(sessionID) || event.data.executed) return
                const key = runningKey(sessionID, event.data.id)
                running.set(key, { tool: toolName.get(key) ?? "", start: now, command: commandOf(event.data.input) })
                return
              }
              case "session.tool.success":
              case "session.tool.failed": {
                const key = runningKey(sessionID, event.data.id)
                const call = running.get(key)
                running.delete(key)
                toolName.delete(key)
                const calls = chats.get(sessionID)
                if (!call || !calls) return
                calls.push(
                  ended(
                    event.data.id,
                    call,
                    { failed: event.type === "session.tool.failed", metadata: event.data.metadata },
                    now,
                  ),
                )
                if (calls.length > CALLS) calls.shift()
                return
              }
              case "session.deleted": {
                chats.delete(sessionID)
                return
              }
              default:
                flush(sessionID)
            }
          }),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )

    return Service.of({})
  }),
)

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [Bus.node, PacerHttp.node, PacerModels.node],
})
