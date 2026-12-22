export * as ServiceEnvironment from "./service-environment"

import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Context, Layer } from "effect"

/** What the background service was started with, for the next service that replaces it; empty for any other server. */
export class Service extends Context.Service<Service, { readonly variables: Readonly<Record<string, string>> }>()(
  "@opencode/ServiceEnvironment",
) {}

export const configured = (variables: Readonly<Record<string, string>> = {}) =>
  makeGlobalNode({ service: Service, layer: Layer.succeed(Service, Service.of({ variables })), deps: [] })
export const node = configured()
