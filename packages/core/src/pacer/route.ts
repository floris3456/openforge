export * as PacerRoute from "./route.js"

import {
  LanguageModel,
  type AIError,
  type CompactionCheckpointResponse,
  type CompactionResponse,
  type LLMRequest,
} from "@opencode/ai/effect"
import {
  RequestExecutor,
  type CheckpointRequest,
  type CompactionRequest,
  type EndpointCompactOptions,
  type LLMClientService,
  type TriggerCompactOptions,
} from "@opencode/ai/route"
import { Duration, Effect, Stream } from "effect"
import { PacerEndpoint } from "./endpoint.js"

type Client = LLMClientService["Service"]
type TriggerCompact = [request: LLMRequest & Pick<CheckpointRequest, "model">, options: TriggerCompactOptions]
type EndpointCompact = [request: LLMRequest & Pick<CompactionRequest, "model">, options?: EndpointCompactOptions]
const triggers = (args: TriggerCompact | EndpointCompact): args is TriggerCompact => args[1]?.mechanism === "trigger"

/**
 * How long a CLIProxyPacer model request waits for its answer's headers before its address's `/healthz` is asked, and
 * again each time as long after. A CPP that takes requests answers `/healthz` at once, also while it holds the request
 * in its pacing queue, so the request waits on; one that answers no probe within `PacerEndpoint.PROBE_TIMEOUT` is away
 * (a CPP before 2026-12-14 took connections while its store upgrade ran for minutes, and answered none), and the
 * request fails as an outage, which moves it to another of CPP's addresses and sends it there at once.
 */
export const PROBE_AFTER = Duration.seconds(15)

/**
 * The model client with every CLIProxyPacer request sent to where CPP is reached now. A model's address is fixed when
 * the provider builds it, from settings the provider's reload updates on its own fiber; a request whose route is on
 * one of CPP's addresses goes to the current endpoint instead, so a retry right after a move (a step's, a compaction's)
 * goes to the new address. Mapped before the route prepares the request, so its HTTP URL and its WebSocket channel's
 * both follow. Its HTTP requests are watched for an address that stopped answering ({@link PROBE_AFTER}).
 */
export const client = (
  llm: Client,
  endpoints: PacerEndpoint.Interface,
  probeAfter: Duration.Input = PROBE_AFTER,
): Client => {
  const routed = <R extends LLMRequest>(request: R) =>
    Effect.gen(function* () {
      const mapped = yield* current(endpoints, request)
      return { mapped, watch: yield* watch(endpoints, mapped, probeAfter) }
    })
  function compact(...args: TriggerCompact): Effect.Effect<CompactionCheckpointResponse, AIError>
  function compact(...args: EndpointCompact): Effect.Effect<CompactionResponse, AIError>
  function compact(...args: TriggerCompact | EndpointCompact) {
    if (triggers(args))
      return Effect.flatMap(routed(args[0]), (at) => guarded(at.watch, llm.compact(at.mapped, args[1])))
    return Effect.flatMap(routed(args[0]), (at) => guarded(at.watch, llm.compact(at.mapped, args[1])))
  }
  return {
    stream: (request, options) =>
      Stream.unwrap(Effect.map(routed(request), (at) => guarded(at.watch, llm.stream(at.mapped, options)))),
    generate: (request, options) =>
      Effect.flatMap(routed(request), (at) => guarded(at.watch, llm.generate(at.mapped, options))),
    compact,
  }
}

/**
 * For a CLIProxyPacer request on one of CPP's addresses, when it has another to move to: the middleware that probes
 * that address's `/healthz` while the request has no answer, every `after`, and fails the request when a probe goes
 * unanswered. A failure of the middleware is a transport failure of the request, which `PacerAnswers.outage` reads as
 * an outage.
 */
const watch = (endpoints: PacerEndpoint.Interface, request: LLMRequest, after: Duration.Input) =>
  Effect.gen(function* () {
    const healthy = endpoints.healthy
    const base = request.model.route.endpoint.baseURL
    if (String(request.model.provider) !== PacerEndpoint.id || base === undefined || !healthy || !endpoints.addresses)
      return undefined
    const addresses = yield* endpoints.addresses()
    const at = rootOf(addresses, base)
    if (!at || addresses.length < 2) return undefined
    const away = Effect.sleep(after).pipe(
      Effect.andThen(healthy(at.root)),
      Effect.repeat({ while: (answered) => answered }),
      Effect.andThen(
        Effect.fail(
          new Error(
            `CLIProxyPacer at ${at.root} sent no answer within ${Duration.format(Duration.fromInputUnsafe(after))} and did not answer /healthz: it is away`,
          ),
        ),
      ),
    )
    const middleware: RequestExecutor.HttpMiddleware = (sent, handler) => Effect.raceFirst(handler(sent), away)
    return middleware
  })

const guarded = <Self extends Effect.Effect<unknown, unknown, unknown> | Stream.Stream<unknown, unknown, unknown>>(
  watch: RequestExecutor.HttpMiddleware | undefined,
  self: Self,
): Self => (watch === undefined ? self : RequestExecutor.withMiddleware(watch)(self))

/** The longest root of `addresses` that holds `base`, should one address's path lie under another's. */
export const rootOf = (addresses: ReadonlyArray<PacerEndpoint.Address>, base: string) =>
  addresses
    .filter((address) => base === address.root || base.startsWith(`${address.root}/`))
    .reduce<
      PacerEndpoint.Address | undefined
    >((best, address) => (best && best.root.length >= address.root.length ? best : address), undefined)

/**
 * `request` with its route's base URL on the current endpoint, when it is a CLIProxyPacer request whose base URL is
 * on another of CPP's addresses; unchanged otherwise (another provider, an address CPP did not name, one address).
 */
export const current = <R extends LLMRequest>(endpoints: PacerEndpoint.Interface, request: R) =>
  Effect.gen(function* () {
    const base = request.model.route.endpoint.baseURL
    if (String(request.model.provider) !== PacerEndpoint.id || base === undefined || !endpoints.addresses)
      return request
    const now = yield* endpoints.get()
    if (!now) return request
    const from = rootOf(yield* endpoints.addresses(), base)
    if (!from || from.root === now.root) return request
    const route = request.model.route.with({ endpoint: { baseURL: now.root + base.slice(from.root.length) } })
    return { ...request, model: new LanguageModel({ ...LanguageModel.input(request.model), route }) }
  })
