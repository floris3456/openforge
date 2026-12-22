export * as ServiceNotes from "./service-notes"

import { Service, type Endpoint } from "@opencode/client/effect/service"
import { OpenCode } from "@opencode/client/promise"
import { ServiceEnvironment } from "@opencode/client/service-environment"
import { Product } from "@opencode/schema/product"
import { Effect } from "effect"

// What `openforge service` says about the service besides its address, which scripts read from stdout: on stderr.

const say = (line: string) => process.stderr.write(`${line}\n`)

/** Names each setting of this shell that the service doesn't take from the client that starts it. */
export function settings(env: NodeJS.ProcessEnv = process.env) {
  for (const name of ServiceEnvironment.settings.filter((name) => env[name] !== undefined))
    say(
      `${name} is set in this shell and applies to this client only. For the service: ${Product.binary} service set env ${name} <value>`,
    )
}

/** Says when the service doesn't update itself, and why. Silent for a service that can't tell. */
export const updates = Effect.fnUntraced(function* (endpoint: Endpoint) {
  const status = yield* Effect.tryPromise((signal) =>
    OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) }).experimental.update.get({
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    }),
  ).pipe(Effect.orElseSucceed(() => undefined))
  if (status === undefined) return
  if (!status.enabled) say(`Automatic updates are off: "update" in the global config isn't "auto".`)
  if (status.enabled && status.unavailable) say(`Automatic updates are off: ${status.unavailable}`)
})
