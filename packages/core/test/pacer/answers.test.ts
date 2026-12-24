import { describe, expect, test } from "bun:test"
import { AIError, HttpContext } from "@opencode/ai/effect"
import { classifyProviderFailure } from "@opencode/ai/openforge"
import { PacerAnswers } from "@opencode/core/pacer/answers"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/schema/provider"

const chat = Model.Ref.make({ id: Model.ID.make("claude-test-1"), providerID: Provider.ID.make(PacerEndpoint.id) })

/** An HTTP answer as the route's executor turns it into a failure. */
const answer = (status: number, body: unknown) => {
  const rawBody = typeof body === "string" ? body : JSON.stringify(body)
  return new AIError({
    reason: classifyProviderFailure({
      message: `HTTP ${status}: ${rawBody}`,
      status,
      rawBody,
      http: new HttpContext({ url: "https://cpp.test/v1/messages", status, headers: {} }),
    }),
  })
}

// The body CPP writes for a forced move (pacer_routing.rs, Route::Compact), with made-up account names.
const move = (models: unknown = ["haiku-test", "provb/claude-test-2"]) =>
  answer(409, {
    error: {
      type: "pacer_compact_required",
      reason: "move",
      message: "The pacer moves this chat from a (1) to b (2): compact it first, then continue.",
      models,
    },
  })

// The body CPP writes for a cold chat (pacer_routing.rs, `cold_refusal`), with made-up models.
const cold = (fields: Record<string, unknown> = {}) =>
  answer(409, {
    error: {
      type: "pacer_compact_required",
      reason: "cold",
      message:
        "This chat's prompt cache went cold (14 min idle) and it holds about 152000 tokens: compact it first, then continue.",
      writer: "provider",
      models: ["cheap-test", "haiku-test"],
      size_tokens: 152_000,
      idle_seconds: 840,
      ...fields,
    },
  })

const ids = (ask: PacerAnswers.CompactAsk | undefined) =>
  ask?.models.map((model) => [String(model.providerID), String(model.id)])

describe("PacerAnswers.compactAsk", () => {
  test("reads CPP's ask to compact before a move, with its models on the chat's provider, first first", () => {
    const failure = move()
    // Upstream reads a 409 as a provider failure worth retrying, which would resend without compacting.
    expect(failure.reason).toMatchObject({ _tag: "Provider", problem: "internal" })
    expect(failure.isRetryable).toBe(true)
    expect(PacerAnswers.compactAsk(chat, failure)?.reason).toBe("move")
    expect(ids(PacerAnswers.compactAsk(chat, failure))).toEqual([
      ["cliproxypacer", "haiku-test"],
      ["cliproxypacer", "provb/claude-test-2"],
    ])
  })

  test("tells CPP's ask to compact a cold chat first from a move, whatever writer it names", () => {
    for (const writer of ["provider", "server", "client"]) {
      const ask = PacerAnswers.compactAsk(chat, cold({ writer }))
      expect(ask?.reason).toBe("cold")
      expect(ids(ask)).toEqual([
        ["cliproxypacer", "cheap-test"],
        ["cliproxypacer", "haiku-test"],
      ])
    }
    expect(PacerAnswers.compactAsk(chat, cold({ models: undefined }))).toEqual({ reason: "cold", models: [] })
  })

  test("takes every other reason, or none, as a move, and an answer without models as one with none", () => {
    const unknown = answer(409, { error: { type: "pacer_compact_required", reason: "later", models: ["m-1"] } })
    expect(PacerAnswers.compactAsk(chat, unknown)?.reason).toBe("move")
    expect(ids(PacerAnswers.compactAsk(chat, unknown))).toEqual([["cliproxypacer", "m-1"]])
    const none = answer(409, { error: { type: "pacer_compact_required" } })
    expect(PacerAnswers.compactAsk(chat, none)).toEqual({ reason: "move", models: [] })
    for (const reason of ["Cold", " cold", 7, null, { cold: true }])
      expect(PacerAnswers.compactAsk(chat, cold({ reason }))?.reason).toBe("move")
  })

  test("ignores other answers and other providers", () => {
    const other = Model.Ref.make({ id: Model.ID.make("claude-test-1"), providerID: Provider.ID.make("anthropic") })
    expect(PacerAnswers.compactAsk(other, move())).toBeUndefined()
    expect(PacerAnswers.compactAsk(other, cold())).toBeUndefined()
    expect(PacerAnswers.compactAsk(chat, answer(409, { error: { type: "conflict", message: "busy" } }))).toBeUndefined()
    expect(PacerAnswers.compactAsk(chat, answer(409, "pacer_compact_required"))).toBeUndefined()
    expect(PacerAnswers.compactAsk(chat, move("not a list"))).toBeUndefined()
    const wrongStatus = answer(400, { error: { type: "pacer_compact_required", reason: "move", models: [] } })
    expect(PacerAnswers.compactAsk(chat, wrongStatus)).toBeUndefined()
    expect(PacerAnswers.compactAsk(chat, new Error("409 pacer_compact_required"))).toBeUndefined()
    expect(PacerAnswers.compactAsk(chat, undefined)).toBeUndefined()
  })
})

const other = Model.Ref.make({ id: Model.ID.make("claude-test-1"), providerID: Provider.ID.make("anthropic") })
const cppDown = "CPP is down: the active instance could not be reached from here"
const transport = (fields: { readonly operation: "request" | "read"; readonly code?: string }) =>
  new AIError({ reason: new AIError.Network({ message: "transport", transport: "http", ...fields }) })
// openforge: since v2.6.7 a time that ran out is a reason of its own, no longer a transport's code.
const timedOut = new AIError({ reason: new AIError.Timeout({ message: "timed out", operation: "request" }) })

// pair_health.rs's answer for a model whose accounts the pair's network rule blocks: before its code, and since.
const blockedBefore =
  "CPP is down: no account for claude-test-1 can be reached from here (this instance leaves from 2001:db8::1 and the other one from 192.0.2.7)"
const blocked =
  "no_reachable_account: No account for claude-test-1 can be reached from here: its proxy home cannot be reached from here: refused"

describe("PacerAnswers.badGateway", () => {
  test("is any 502 on the CLIProxyPacer provider", () => {
    expect(
      PacerAnswers.badGateway(
        chat,
        answer(502, { type: "error", error: { type: "overloaded_error", message: cppDown } }),
      ),
    ).toBe(true)
    expect(PacerAnswers.badGateway(chat, answer(502, "error code: 502"))).toBe(true)
    expect(PacerAnswers.badGateway(chat, answer(503, { error: { message: cppDown, code: "cpp_down" } }))).toBe(false)
    expect(PacerAnswers.badGateway(other, answer(502, "error code: 502"))).toBe(false)
  })
})

describe("PacerAnswers.outage", () => {
  test("is a refused or lost connection, a gateway's 502 or 504, or CPP's \"CPP is down\" 503 or 502, on each route's shape", () => {
    expect(PacerAnswers.outage(chat, transport({ operation: "request", code: "ECONNREFUSED" }))).toBe(true)
    expect(PacerAnswers.outage(chat, transport({ operation: "request" }))).toBe(true)
    expect(PacerAnswers.outage(chat, answer(502, "error code: 502"))).toBe(true)
    expect(PacerAnswers.outage(chat, answer(504, "error code: 504"))).toBe(true)
    expect(PacerAnswers.outage(chat, answer(502, "<html><body>Bad gateway</body></html>"))).toBe(true)
    // pair_forward.rs's bad_gateway: cpp_down's answer with the status changed.
    expect(
      PacerAnswers.outage(chat, answer(502, { type: "error", error: { type: "overloaded_error", message: cppDown } })),
    ).toBe(true)
    expect(
      PacerAnswers.outage(chat, answer(502, { error: { message: cppDown, type: "server_error", code: "cpp_down" } })),
    ).toBe(true)
    // pair_forward.rs's cpp_down on /v1/messages, /v1beta and the OpenAI routes.
    expect(
      PacerAnswers.outage(chat, answer(503, { type: "error", error: { type: "overloaded_error", message: cppDown } })),
    ).toBe(true)
    expect(
      PacerAnswers.outage(chat, answer(503, { error: { code: 503, message: cppDown, status: "UNAVAILABLE" } })),
    ).toBe(true)
    expect(
      PacerAnswers.outage(chat, answer(503, { error: { message: cppDown, type: "server_error", code: "cpp_down" } })),
    ).toBe(true)
  })

  test("is not a timeout, a cut stream, CPP's other 503s, a 429, or another provider's failure", () => {
    expect(PacerAnswers.outage(chat, timedOut)).toBe(false)
    expect(PacerAnswers.outage(chat, transport({ operation: "read", code: "ECONNRESET" }))).toBe(false)
    expect(
      PacerAnswers.outage(
        chat,
        answer(503, { error: { type: "pacer_transient_wait", message: "retry to keep its warm cache" } }),
      ),
    ).toBe(false)
    const unavailable = "auth_unavailable: no auth available (providers=claude, model=claude-test-1)"
    expect(
      PacerAnswers.outage(chat, answer(503, { type: "error", error: { type: "api_error", message: unavailable } })),
    ).toBe(false)
    expect(PacerAnswers.outage(chat, answer(503, { error: { message: `upstream: ${cppDown}` } }))).toBe(false)
    expect(PacerAnswers.outage(chat, answer(429, { error: { code: "model_cooldown", message: "cooling down" } }))).toBe(
      false,
    )
    expect(PacerAnswers.outage(other, answer(502, "error code: 502"))).toBe(false)
    expect(PacerAnswers.outage(other, transport({ operation: "request", code: "ECONNREFUSED" }))).toBe(false)
  })

  // Task ppt0ytdffepp: Command Code's own 502 on a body over its limit, which CPP passed on, kept a step retrying for
  // 30 minutes, moving between CPP's addresses at every try.
  test("is not a 502 or 504 with a provider's error, which CPP passes on", () => {
    expect(
      PacerAnswers.outage(chat, answer(502, { error: { code: 400, message: "Error processing stream start" } })),
    ).toBe(false)
    expect(
      PacerAnswers.outage(chat, answer(502, { type: "error", error: { type: "api_error", message: "Bad gateway" } })),
    ).toBe(false)
    expect(
      PacerAnswers.outage(chat, answer(504, { error: { message: "upstream timed out", type: "server_error" } })),
    ).toBe(false)
  })

  test("is not CPP's 503 for a model none of whose accounts it can reach, before its code and since", () => {
    expect(PacerAnswers.outage(chat, answer(503, { error: { message: blockedBefore, type: "server_error" } }))).toBe(
      false,
    )
    expect(
      PacerAnswers.outage(chat, answer(503, { type: "error", error: { type: "api_error", message: blockedBefore } })),
    ).toBe(false)
    expect(
      PacerAnswers.outage(
        chat,
        answer(503, { error: { message: blocked, type: "server_error", code: "internal_server_error" } }),
      ),
    ).toBe(false)
  })
})

describe("PacerAnswers.noReachable", () => {
  test("is CPP's 503 no_reachable_account, or its 'CPP is down: no account … can be reached from here', on each route", () => {
    for (const message of [blocked, blockedBefore]) {
      expect(
        PacerAnswers.noReachable(chat, answer(503, { type: "error", error: { type: "api_error", message } })),
      ).toBe(true)
      expect(PacerAnswers.noReachable(chat, answer(503, { error: { message, type: "server_error" } }))).toBe(true)
      expect(
        PacerAnswers.noReachable(chat, answer(503, { error: { code: 503, message, status: "UNAVAILABLE" } })),
      ).toBe(true)
    }
    expect(
      PacerAnswers.noReachable(
        chat,
        answer(503, { error: { message: "no account can be reached", code: "no_reachable_account" } }),
      ),
    ).toBe(true)
  })

  test("is not CPP's other 'CPP is down', another 503, the same answer with another status, or another provider's", () => {
    expect(
      PacerAnswers.noReachable(
        chat,
        answer(503, { error: { message: cppDown, type: "server_error", code: "cpp_down" } }),
      ),
    ).toBe(false)
    expect(
      PacerAnswers.noReachable(chat, answer(503, { error: { message: "auth_unavailable: no auth available" } })),
    ).toBe(false)
    expect(PacerAnswers.noReachable(chat, answer(502, { error: { message: blocked } }))).toBe(false)
    expect(PacerAnswers.noReachable(chat, answer(503, { error: { message: `upstream: ${blockedBefore}` } }))).toBe(
      false,
    )
    expect(PacerAnswers.noReachable(other, answer(503, { error: { message: blocked } }))).toBe(false)
  })
})

describe("PacerAnswers.refused", () => {
  const antigravity =
    "Antigravity refused this request without using quota: the upstream answered 429 RESOURCE_EXHAUSTED"
  test("is CPP's 400 with code prompt_refused, or, from a server before the code, Antigravity's refusal", () => {
    expect(
      PacerAnswers.refused(
        chat,
        answer(400, {
          error: {
            code: "prompt_refused",
            message: "The provider refused this prompt.",
            type: "invalid_request_error",
          },
        }),
      ),
    ).toBe(true)
    expect(
      PacerAnswers.refused(chat, answer(400, { error: { message: antigravity, type: "invalid_request_error" } })),
    ).toBe(true)
  })

  test("is not another 400, the same answer with another status, or another provider's", () => {
    expect(
      PacerAnswers.refused(
        chat,
        answer(400, { error: { message: "max_tokens is too large", type: "invalid_request_error" } }),
      ),
    ).toBe(false)
    expect(PacerAnswers.refused(chat, answer(400, { error: { message: `upstream: ${antigravity}` } }))).toBe(false)
    expect(PacerAnswers.refused(chat, answer(429, { error: { code: "prompt_refused" } }))).toBe(false)
    expect(PacerAnswers.refused(other, answer(400, { error: { code: "prompt_refused" } }))).toBe(false)
    expect(PacerAnswers.refused(chat, new Error("prompt_refused"))).toBe(false)
  })
})

describe("PacerAnswers.noLogin", () => {
  const other = Model.Ref.make({ id: Model.ID.make("claude-test-1"), providerID: Provider.ID.make("anthropic") })
  // The bodies CPP writes (dispatch.rs `unavailable_text`, `Failure::Cooldown`), on the Messages and OpenAI routes.
  const unavailable =
    "auth_unavailable: no auth available (providers=claude, model=claude-test-1; last upstream error: rate_limit_error); check Claude auth/key session and cooldown state via /v0/management/auth-files"

  test("is CPP's 503 auth_unavailable or 429 model_cooldown", () => {
    expect(
      PacerAnswers.noLogin(chat, answer(503, { type: "error", error: { type: "api_error", message: unavailable } })),
    ).toBe(true)
    expect(PacerAnswers.noLogin(chat, answer(503, { error: { message: unavailable, type: "server_error" } }))).toBe(
      true,
    )
    expect(
      PacerAnswers.noLogin(
        chat,
        answer(429, {
          error: {
            code: "model_cooldown",
            message: "All credentials for model claude-test-1 are cooling down via provider claude",
            model: "claude-test-1",
            reset_seconds: 600,
          },
        }),
      ),
    ).toBe(true)
    // `model_cooldown` on the Messages route keeps only its message (`errors.rs`; run/evidence/r81s5r56h94w/live).
    expect(
      PacerAnswers.noLogin(
        chat,
        answer(429, {
          type: "error",
          error: {
            type: "rate_limit_error",
            message:
              "All credentials for model claude-test-1 are cooling down via provider claude (last error: rate_limit_error: slow down)",
          },
        }),
      ),
    ).toBe(true)
  })

  test("is not auth_not_found, the terminal refusal, another 503 or 429, or another provider's", () => {
    expect(PacerAnswers.noLogin(chat, answer(503, { error: { message: "auth_not_found: no auth available" } }))).toBe(
      false,
    )
    expect(
      PacerAnswers.noLogin(
        chat,
        answer(503, {
          error: { message: unavailable, type: "authentication_error", code: "upstream_authentication_required" },
        }),
      ),
    ).toBe(false)
    expect(PacerAnswers.noLogin(chat, answer(503, { error: { type: "pacer_transient_wait", message: "Pacer" } }))).toBe(
      false,
    )
    expect(PacerAnswers.noLogin(chat, answer(429, { error: { type: "rate_limit_error", message: "slow" } }))).toBe(
      false,
    )
    expect(PacerAnswers.noLogin(other, answer(503, { error: { message: unavailable } }))).toBe(false)
  })
})

describe("PacerAnswers.readyFor", () => {
  test("is a ready notice that names the model, without its variant suffix, or names no models", () => {
    expect(PacerAnswers.readyFor(chat, { models: ["claude-test-1"] })).toBe(true)
    expect(PacerAnswers.readyFor(chat, { models: [] })).toBe(true)
    expect(PacerAnswers.readyFor(chat, { models: ["claude-test-2"] })).toBe(false)
    const variant = Model.Ref.make({ id: Model.ID.make("claude-test-1(high)"), providerID: chat.providerID })
    expect(PacerAnswers.readyFor(variant, { models: ["claude-test-1"] })).toBe(true)
    const other = Model.Ref.make({ id: Model.ID.make("claude-test-1"), providerID: Provider.ID.make("anthropic") })
    expect(PacerAnswers.readyFor(other, { models: [] })).toBe(false)
  })
})

describe("PacerAnswers.repeatable", () => {
  test("is an error the provider or CPP answered about the request, or a stream that failed", () => {
    expect(
      PacerAnswers.repeatable(chat, answer(502, { error: { code: 400, message: "Error processing stream start" } })),
    ).toBe(true)
    expect(PacerAnswers.repeatable(chat, answer(500, { error: { message: "bufio.Scanner: token too long" } }))).toBe(
      true,
    )
    expect(
      PacerAnswers.repeatable(
        chat,
        new AIError({
          reason: new AIError.Provider({ problem: "unknown", message: "CommandCode stream ended before it finished" }),
        }),
      ),
    ).toBe(true)
  })

  test("is not an outage, a lost connection, a wait CPP or the provider asks for, or another provider's failure", () => {
    expect(PacerAnswers.repeatable(chat, answer(502, "error code: 502"))).toBe(false)
    expect(
      PacerAnswers.repeatable(
        chat,
        answer(503, { error: { message: cppDown, type: "server_error", code: "cpp_down" } }),
      ),
    ).toBe(false)
    expect(PacerAnswers.repeatable(chat, transport({ operation: "request", code: "ECONNREFUSED" }))).toBe(false)
    expect(PacerAnswers.repeatable(chat, timedOut)).toBe(false)
    expect(PacerAnswers.repeatable(chat, transport({ operation: "read", code: "ECONNRESET" }))).toBe(false)
    expect(
      PacerAnswers.repeatable(chat, answer(429, { error: { code: "model_cooldown", message: "cooling down" } })),
    ).toBe(false)
    expect(
      PacerAnswers.repeatable(
        chat,
        answer(503, { error: { type: "pacer_transient_wait", message: "retry to keep its warm cache" } }),
      ),
    ).toBe(false)
    expect(
      PacerAnswers.repeatable(
        chat,
        answer(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }),
      ),
    ).toBe(false)
    expect(
      PacerAnswers.repeatable(other, answer(502, { error: { code: 400, message: "Error processing stream start" } })),
    ).toBe(false)
  })
})
