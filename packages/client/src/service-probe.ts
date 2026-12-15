import { homedir } from "node:os"
import { join } from "node:path"
import type { DiscoverOptions, Endpoint, Info } from "./service.js"
import { defaultEnsureTiming, type EnsureTiming } from "./service-timing.js"
import { matchesVersion } from "./service-version.js"

// Shared by the Effect and Promise clients. Keep this module free of Effect so the
// Promise client never loads the Effect runtime.

export type LocalService = {
  readonly info: Info
  readonly endpoint: Endpoint
  readonly version?: string
  readonly state: "ready" | "waiting" | "failed"
  readonly compatible: boolean
}

/**
 * What `ensure()` does with a registered service that answered: return it, keep polling while
 * it starts, replace it because its version does not meet the requirement, or fail.
 */
export function decide(service: LocalService, options: DiscoverOptions) {
  if (!matchesVersion(service.version, options))
    return { _tag: "replace", pty: service.state === "ready" ? "handoff" : "clear" } as const
  if (!service.compatible)
    return fail(
      "Background service uses an incompatible health protocol. Update this client or explicitly restart the service.",
    )
  if (service.state === "ready") return { _tag: "reuse" } as const
  if (service.state === "failed") return fail("Background service failed to start")
  return { _tag: "wait" } as const
}

function fail(message: string) {
  return { _tag: "fail" as const, error: new Error(message) }
}

/** The health checks a registered service left unanswered in a row, since about when. */
export type Unanswered = { readonly info: Info; readonly count: number; readonly since: number }

/**
 * After a health check of a registered service went unanswered: whether `ensure()` stops it now, and how long it is
 * still waited for. A service that registered less than `startingLimit` ago and whose process runs is starting (see
 * service-timing.ts): it is waited for until then, and meanwhile the client starts no other. Any other is stopped
 * after three unanswered checks.
 */
export function unanswered(
  previous: Unanswered | undefined,
  info: Info,
  registeredAt: number | undefined,
  timing: EnsureTiming,
  now = Date.now(),
) {
  const since = previous !== undefined && same(previous.info, info) ? previous.since : now - timing.requestTimeout
  const state = { info, count: previous !== undefined && same(previous.info, info) ? previous.count + 1 : 1, since }
  const waiting =
    registeredAt !== undefined && running(info.pid) ? Math.max(0, registeredAt + timing.startingLimit - now) : 0
  return { state, silent: now - since, waiting, stop: state.count >= 3 && waiting === 0 }
}

/** Why `ensure()` stops a service that did not answer, for the service record. */
export function unresponsive(check: { readonly state: Unanswered; readonly silent: number }) {
  return `unresponsive, ${check.state.count} health checks unanswered over ${(check.silent / 1000).toFixed(1)} s`
}

function running(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // Another user's process runs too.
    return error instanceof Error && "code" in error && error.code === "EPERM"
  }
}

/**
 * The default registration file. An empty `XDG_STATE_HOME` means unset, matching the XDG
 * specification and `roots()` in `packages/util/src/global-roots.ts`, so the client and server
 * always resolve the same registration path.
 */
export function fallback() {
  // Product.folder, written out: the Promise client's service entry loads nothing from @opencode/schema
  // (test/import-boundaries.test.ts).
  return join(process.env["XDG_STATE_HOME"] || join(homedir(), ".local", "state"), "openforge", "service.json")
}

/** Whether two registrations describe the same service instance. */
export function same(left: Info, right: Info) {
  return left.id === right.id && left.version === right.version && left.url === right.url && left.pid === right.pid
}

/**
 * The basic-auth user of a registered service: `openforge`, but `opencode` for a service of openforge 0.0.0 to 0.0.3,
 * which accepts only that. A client meets one when it switches back to such a release.
 */
export function serviceUser(version: string | undefined) {
  return version !== undefined && /^0\.0\.[0-3]$/.test(version) ? "opencode" : "openforge"
}

/** Ask a registered owner for its health and classify the answer. */
export async function probeResult(info: Info, timeout = defaultEnsureTiming.requestTimeout) {
  const endpoint = {
    url: info.url,
    auth:
      info.password === undefined
        ? undefined
        : { type: "basic", username: serviceUser(info.version), password: info.password },
  } satisfies Endpoint
  const signal = AbortSignal.timeout(timeout)
  const result = await fetch(new URL("/api/info", info.url), { headers: headers(endpoint), signal })
    .then(async (response) => ({
      response,
      body: response.status === 404 ? undefined : ((await response.json()) as unknown),
    }))
    .catch(() => undefined)
  if (result === undefined) return { service: undefined, timedOut: signal.aborted }
  const response = result.response
  // A missing health endpoint identifies protocol incompatibility, not an older
  // version. Only an unmet version requirement lets ensure replace this owner.
  if (response.status === 404)
    return {
      service: {
        info,
        endpoint,
        version: info.version,
        state: "ready",
        compatible: false,
      } satisfies LocalService,
      timedOut: false,
    }
  const serverInfo = decodeInfo(result.body)
  if (serverInfo === undefined) return { service: undefined, timedOut: false }
  if (serverInfo.pid !== info.pid) return { service: undefined, timedOut: false }
  if (info.version !== undefined && serverInfo.version !== info.version) return { service: undefined, timedOut: false }
  return {
    service: {
      info,
      endpoint,
      version: serverInfo.version,
      state: response.ok ? "ready" : response.status === 500 ? "failed" : "waiting",
      compatible: true,
    } satisfies LocalService,
    timedOut: false,
  }
}

/** Create HTTP authentication headers for a service endpoint. */
export function headers(endpoint: Endpoint) {
  if (endpoint.auth === undefined) return undefined
  return {
    authorization: "Basic " + Buffer.from(endpoint.auth.username + ":" + endpoint.auth.password).toString("base64"),
  }
}

function decodeInfo(input: unknown) {
  if (typeof input !== "object" || input === null) return
  if (!("version" in input) || typeof input.version !== "string") return
  if (!("pid" in input) || typeof input.pid !== "number" || !Number.isInteger(input.pid) || input.pid < 0) return
  return { version: input.version, pid: input.pid }
}
