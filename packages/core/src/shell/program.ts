export * as ShellProgram from "./program.js"

import { CommandsProgram } from "@opencode/util/commands-program"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Layer } from "effect"

/**
 * The file commands run in place of `program`, this openforge (`CommandsProgram`), asked at each command: it is made
 * while the service runs. Undefined while it isn't there, and when they share the program.
 */
export interface Interface {
  readonly own: () => CommandsProgram.Own | undefined
}

export class Service extends Context.Service<Service, Interface>()("@openforge/ShellProgram") {}

export const node = makeGlobalNode({
  service: Service,
  layer: Layer.succeed(Service, Service.of({ own: () => undefined })),
  deps: [],
})

export const configured = (own: CommandsProgram.Own) =>
  makeGlobalNode({
    service: Service,
    layer: Layer.succeed(Service, Service.of({ own: () => (CommandsProgram.ready(own) ? own : undefined) })),
    deps: [],
  })
