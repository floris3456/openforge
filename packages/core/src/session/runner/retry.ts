export * as SessionRunnerRetry from "./retry.js"

import { AIError, isRetryable } from "@opencode/ai/effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { SessionError } from "@opencode/schema/session-error"
import { Pacer } from "@opencode/schema/pacer"
import { Clock, Duration, Effect, Option, Stream } from "effect"
import { Bus } from "../../bus.js"
import type { SessionContinuity } from "../../continuity.js"
import { ModelRetry } from "../../model-retry.js"
import { PacerAnswers } from "../../pacer/answers.js"
import type { PacerEndpoint } from "../../pacer/endpoint.js"
import { PacerRoute } from "../../pacer/route.js"
import type { PluginHooks } from "../../plugin/hooks.js"
import { SessionEvent } from "../event.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"

export { isRetryable }

interface Input {
  readonly cause: AIError
  readonly error: SessionError.Error
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly hook: (event: PluginHooks.Domains["session"]["retry"]) => Effect.Effect<void>
  readonly retry: boolean
}

export interface Decision {
  readonly retry: true
  readonly attempt: number
  readonly delay: number
  /** A wait for a free login of this model: CPP's `ready` notice for it ends the wait early. */
  readonly login?: Model.Ref
  /** A wait out of an outage at this address of CPP's: a move to another address ends it early ({@link movedFrom}). */
  readonly outageAt?: string
}

/**
 * Where a step's retries stand: ModelRetry's count, when the run of CLIProxyPacer outages it is in began, and until when
 * its run of waits for a free login does not count against ModelRetry's.
 */
export interface Progress extends ModelRetry.Progress {
  readonly outageSince?: number
  readonly noLoginUntil?: number
  /** The run of sends in a row that failed the same way, by the failure's type, status and message. */
  readonly same?: { readonly failure: string; readonly sends: number }
}

/**
 * On the CLIProxyPacer provider, how many times one request goes out in a row when it fails the same way each time
 * ({@link PacerAnswers.repeatable}), with the schedule's gaps between them; then the failure goes to the chat. Another
 * failure, or a changed request (`changed`), starts the count again. Production's DeepSeek on Command Code sent one
 * body 11 to 64 times (task ppt0ytdffepp).
 */
export const MOST_SENDS = 3

/**
 * The longest wait for a free login before the step asks CPP again, whatever its `Retry-After` said: a login can come
 * back sooner (a renewal, a reset, an unpause), which CPP's `ready` notice tells at once, and this bounds the wait when
 * no notice comes (a CPP before 2026-11-19, a stream that was down).
 */
export const NO_LOGIN_WAIT = 60_000
/** The longest `Retry-After` a run of waits for a free login trusts, as ModelRetry's `RETRY_AFTER_MAX`. */
const NO_LOGIN_FOR = 15 * 60_000

/** The address of CPP's the failed request went to; undefined when its failure doesn't say, or says another. */
const sentTo = (cause: AIError, endpoints: PacerEndpoint.Interface) =>
  Effect.gen(function* () {
    const url = cause.reason.http?.url ?? (cause.reason._tag === "Transport" ? cause.reason.url : undefined)
    if (url === undefined || !endpoints.addresses) return undefined
    // A WebSocket's URL is its address's with the scheme changed.
    return PacerRoute.rootOf(yield* endpoints.addresses(), url.replace(/^ws(s?):/, "http$1:"))?.root
  })

/** Ends once CPP is called at another address than `root`; never without one. */
export const movedFrom = (endpoints: PacerEndpoint.Interface | undefined, root: string | undefined) =>
  endpoints === undefined || root === undefined
    ? Effect.never
    : endpoints.changes().pipe(
        Stream.filter((endpoint) => endpoint !== undefined && endpoint.root !== root),
        Stream.runHead,
        // Changes that end without a move, as a stand-in's, end no wait.
        Effect.flatMap((moved) => (Option.isSome(moved) ? Effect.void : Effect.never)),
      )

/**
 * With `endpoints`, an outage first moves to another of CPP's addresses that answers, and then retries at once, as it
 * does when another call moved it since the request went out; a failure at the address it moved to, within
 * `PacerEndpoint.MOVE_HOLD` of the move, waits its own gap and `Retry-After` there. Each retry is logged with its wait.
 */
export const policy = (sessionID: SessionSchema.ID, from?: Progress, endpoints?: PacerEndpoint.Interface) =>
  Effect.gen(function* () {
    const retry = yield* ModelRetry.resume(from)
    // On the CLIProxyPacer provider: whether the last failure was a 502, when the run of outages began, and until when
    // the run of refusals for want of a free login is free of ModelRetry's count.
    let badGateway = false
    let outageSince = from?.outageSince
    let noLoginUntil = from?.noLoginUntil
    let same = from?.same
    const decide = (input: Input) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const gateway = PacerAnswers.badGateway(input.model, input.cause)
        const failure = `${input.error.type}\n${input.error.status ?? ""}\n${input.error.message}`
        same =
          input.retry && PacerAnswers.repeatable(input.model, input.cause)
            ? { failure, sends: same?.failure === failure ? same.sends + 1 : 1 }
            : undefined
        if (same && same.sends >= MOST_SENDS) return { retry: false as const }
        outageSince = input.retry && PacerAnswers.outage(input.model, input.cause) ? (outageSince ?? now) : undefined
        // No free login, or none that can be reached from CPP's instance: the wait is the Retry-After or NO_LOGIN_WAIT,
        // whichever is shorter, and the tries before the first such answer's Retry-After ends are free; past it they
        // count as any retry.
        const noLogin =
          input.retry &&
          (PacerAnswers.noLogin(input.model, input.cause) || PacerAnswers.noReachable(input.model, input.cause))
        const retryAfterMs = "retryAfterMs" in input.cause.reason ? input.cause.reason.retryAfterMs : undefined
        noLoginUntil = noLogin ? (noLoginUntil ?? now + Math.min(retryAfterMs ?? 0, NO_LOGIN_FOR)) : undefined
        const free = noLogin && now < (noLoginUntil ?? now)
        const counted = free
          ? { retry: true, attempt: retry.progress().attempt, delay: retryAfterMs ?? NO_LOGIN_WAIT }
          : yield* retry.decide({
              ...input,
              // CPP's 502 says Retry-After: 30, yet the next request usually reaches the other instance at once.
              skipRetryAfter: gateway && !badGateway,
              // A chat waits out a CPP restart: 30 minutes from the run's first failure, as OpenCodePlus's outage.ts.
              pastSchedule: outageSince !== undefined && now - outageSince < PacerAnswers.OUTAGE_RETRY_FOR,
            })
        const next = counted && noLogin ? { ...counted, delay: Math.min(counted.delay, NO_LOGIN_WAIT) } : counted
        badGateway = gateway
        if (!next) return { retry: false as const }
        const outage = next.retry && outageSince !== undefined ? endpoints : undefined
        const sent = outage && (yield* sentTo(input.cause, outage))
        const before = outage && (yield* outage.get())
        const moved =
          sent !== undefined && before !== undefined && before.root !== sent
            ? true
            : outage?.failover
              ? yield* outage.failover(before)
              : false
        const root = outage && (yield* outage.get())?.root
        const event: PluginHooks.Domains["session"]["retry"] = {
          sessionID,
          agent: input.agent,
          model: input.model,
          error: input.error,
          attempt: next.attempt,
          decision: next.retry ? { retry: true, delay: moved ? 0 : next.delay } : { retry: false },
        }
        yield* input.hook(event)
        if (!event.decision.retry) return event.decision
        const normalized =
          Number.isFinite(event.decision.delay) && event.decision.delay >= 0
            ? Math.ceil(event.decision.delay)
            : moved
              ? 0
              : next.delay
        yield* Effect.logWarning("a model request failed and is sent again", {
          sessionID,
          model: `${input.model.providerID}/${input.model.id}`,
          attempt: next.attempt,
          waitMs: normalized,
          reason: moved
            ? "CLIProxyPacer is called at another address"
            : noLogin
              ? "no free login"
              : retryAfterMs !== undefined && normalized === retryAfterMs
                ? "Retry-After"
                : "backoff",
          type: input.error.type,
          status: input.error.status,
          ...(outage ? { error: input.error.message, sent, now: root } : {}),
        })
        return {
          retry: true as const,
          attempt: next.attempt,
          delay: normalized,
          ...(noLogin ? { login: input.model } : {}),
          ...(root !== undefined && !moved ? { outageAt: root } : {}),
        }
      })
    return Object.assign(decide, {
      progress: (): Progress => ({ ...retry.progress(), outageSince, noLoginUntil, same }),
      /** The request changed: its next failure starts a new run of {@link MOST_SENDS}. */
      changed: () => {
        same = undefined
      },
    })
  })

/**
 * Retry waits for one logical step. Each wait is stored with its deadline and attempt count, so a restart waits only
 * the time left and keeps counting from `from`. A wait ends early, and the step tries again at once, when a message
 * steers the chat, for a wait for a free login on CPP's `ready` notice for its model, and for one out of an outage when
 * CPP is called at another address.
 */
export const make = (
  bus: Bus.Interface,
  continuity: SessionContinuity.Interface,
  sessionID: SessionSchema.ID,
  step: number,
  from?: SessionContinuity.RetryRest,
  endpoints?: PacerEndpoint.Interface,
) =>
  Effect.gen(function* () {
    const decide = yield* policy(sessionID, from, endpoints)
    const steered = bus
      .subscribe(SessionEvent.InboxEnqueued)
      .pipe(
        Stream.filter(
          (event) =>
            event.data.sessionID === sessionID &&
            (event.data.item.type === "user" || event.data.item.type === "synthetic") &&
            event.data.item.delivery === "steer",
        ),
      )
    const ready = (login: Model.Ref) =>
      bus.subscribe(Pacer.Event.LoginsReady).pipe(Stream.filter((event) => PacerAnswers.readyFor(login, event.data)))
    const until = (at: number, login?: Model.Ref, outageAt?: string) =>
      continuity
        .idle(
          Effect.raceFirst(
            Effect.gen(function* () {
              yield* Effect.sleep(Duration.millis(Math.max(0, at - (yield* Clock.currentTimeMillis))))
            }),
            Effect.raceFirst(
              Stream.runHead(login ? Stream.merge(steered, ready(login)) : steered),
              movedFrom(endpoints, outageAt),
            ),
          ),
        )
        .pipe(Effect.andThen(continuity.boundary()), Effect.andThen(continuity.clearRest(sessionID)))
    const wait = (input: {
      readonly decision: Decision
      readonly assistantMessageID: SessionMessage.ID
      readonly error: SessionError.Error
      readonly mode?: SessionContinuity.RetryRest["mode"]
    }) =>
      Effect.gen(function* () {
        const at = (yield* Clock.currentTimeMillis) + input.decision.delay
        const progress = decide.progress()
        yield* bus.publish(
          SessionEvent.RetryScheduled,
          {
            sessionID,
            assistantMessageID: input.assistantMessageID,
            attempt: input.decision.attempt,
            at,
            error: input.error,
          },
          {
            commit: () =>
              continuity.save(sessionID, {
                kind: "retry",
                step,
                assistantMessageID: input.assistantMessageID,
                mode: input.mode ?? "retry",
                attempt: input.decision.attempt,
                timeouts: progress.timeouts,
                outageSince: progress.outageSince,
                noLoginUntil: progress.noLoginUntil,
                same: progress.same,
                at,
                error: input.error,
              }),
          },
        )
        yield* until(at, input.decision.login, input.decision.outageAt)
      })
    // A shutdown cleared the shown retry; show the stored one again, then wait only the time left.
    const resume = (rest: SessionContinuity.RetryRest) =>
      Effect.gen(function* () {
        const outageAt = rest.outageSince === undefined ? undefined : (yield* endpoints?.get() ?? Effect.void)?.root
        yield* bus.publish(SessionEvent.RetryScheduled, {
          sessionID,
          assistantMessageID: rest.assistantMessageID,
          attempt: rest.attempt,
          at: rest.at,
          error: rest.error,
        })
        yield* until(rest.at, undefined, outageAt)
      })
    return { decide, wait, resume }
  })
