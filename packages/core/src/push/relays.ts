export * as PushRelays from "./relays.js"

import { Context, Effect, Layer } from "effect"
import { ProjectID } from "@opencode/schema/project-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { App } from "../app.js"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { Credential } from "../credential.js"
import { EnvironmentHost } from "../environment/host.js"
import { Watcher } from "../filesystem/watcher.js"
import { Location } from "../location.js"
import { AbsolutePath } from "../schema.js"
import { WellKnown } from "../wellknown.js"

/** Anomaly's production and dev notification relays: the origins allowed when config names none. */
export const defaults = ["https://opencode-notify-relay.anomalyco.workers.dev", "https://notify.dev.opencode.ai"]

export interface Interface {
  /** The origins a phone's callback URL may be on, as config says now. */
  readonly origins: () => Effect.Effect<readonly string[]>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/PushRelays") {}

/** Origins as `URL.origin` writes them, so `https://relay.example/` matches; an entry that is no URL matches nothing. */
export const normalize = (relays: readonly string[]) =>
  relays.flatMap((relay) => {
    const origin = URL.parse(relay)?.origin
    return origin && origin !== "null" ? [origin] : []
  })

/**
 * `push.relays` from global config (system, managed, well-known and global files), never a project's: phones register
 * with the server, not with a project, and a project's config must not open the server to another relay. Like
 * PacerEndpoint, it keeps a Config at the global config folder, which reads the files again after each change.
 */
export const layer = (options?: Config.Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const global = yield* Global.Service
      const directory = AbsolutePath.make(global.config)
      const config = yield* Layer.build(
        Config.layer({ ...options, project: false, claude: false }).pipe(
          Layer.provide(
            Layer.succeed(
              Location.Service,
              Location.Service.of({ directory, project: { id: ProjectID.global, directory, canonical: directory } }),
            ),
          ),
        ),
      ).pipe(Effect.map((context) => Context.get(context, Config.Service)))
      return Service.of({
        origins: Effect.fn("PushRelays.origins")(function* () {
          return normalize(Config.latest(yield* config.entries(), "push")?.relays ?? defaults)
        }),
      })
    }),
  )

/** Fixed origins, for tests. */
export const fixed = (relays: readonly string[]) =>
  Layer.succeed(Service, Service.of({ origins: () => Effect.succeed(normalize(relays)) }))

export const configured = (options?: Config.Options) =>
  makeGlobalNode({
    service: Service,
    layer: layer(options),
    deps: [
      Watcher.node,
      Bus.node,
      FSUtil.node,
      Global.node,
      Credential.node,
      EnvironmentHost.node,
      WellKnown.node,
      AppProcess.node,
      App.node,
    ],
  })

export const node = configured()
