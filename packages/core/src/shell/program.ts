export * as ShellProgram from "./program.js"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Layer } from "effect"

/** The file commands run in place of `program`, this openforge (`CommandsProgram`); undefined when they share it. */
export interface Interface {
  readonly own: { readonly file: string; readonly program: string } | undefined
}

export class Service extends Context.Service<Service, Interface>()("@openforge/ShellProgram") {}

export const node = makeGlobalNode({
  service: Service,
  layer: Layer.succeed(Service, Service.of({ own: undefined })),
  deps: [],
})

export const configured = (own: NonNullable<Interface["own"]>) =>
  makeGlobalNode({ service: Service, layer: Layer.succeed(Service, Service.of({ own })), deps: [] })
