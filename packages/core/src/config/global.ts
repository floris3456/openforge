export * as ConfigGlobal from "./global.js"

import { ProjectID } from "@opencode/schema/project-id"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Context, Effect, Layer } from "effect"
import { App } from "../app.js"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { Credential } from "../credential.js"
import { EnvironmentHost } from "../environment/host.js"
import { Watcher } from "../filesystem/watcher.js"
import { Location } from "../location.js"
import { AbsolutePath } from "../schema.js"
import { WellKnown } from "../wellknown.js"

/**
 * Process-wide base configuration (system, managed, well-known, global config, plus an explicit file or content),
 * loaded outside any project so process-global services and handlers read base settings and flags without booting a
 * full Location graph in `LocationServiceMap`.
 */
export class Service extends Context.Service<Service, Config.Interface>()("@opencode/ConfigGlobal") {}

export function layer(options?: Config.Options) {
  return Layer.effect(
    Service,
    Effect.gen(function* () {
      const global = yield* Global.Service
      const directory = AbsolutePath.make(global.config)
      return yield* Layer.build(
        Config.layer({ ...options, project: false, claude: false }).pipe(
          Layer.provide(
            Layer.succeed(
              Location.Service,
              Location.Service.of({
                directory,
                project: { id: ProjectID.global, directory, canonical: directory },
              }),
            ),
          ),
        ),
      ).pipe(Effect.map((context) => Context.get(context, Config.Service)))
    }),
  )
}

export function configured(options?: Config.Options) {
  return makeGlobalNode({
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
}

export const node = configured()
