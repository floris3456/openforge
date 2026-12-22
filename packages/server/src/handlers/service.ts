import { SessionContinuity } from "@opencode/core/continuity"
import { ShellRunner } from "@opencode/core/shell/runner"
import { Effect } from "effect"
import { ServiceEnvironment } from "../service-environment"

/** `service.*` in the `server.experimental` group: the pause, status and resume a release switch drives. */
export const makeService = Effect.gen(function* () {
  const continuity = yield* SessionContinuity.Service
  const shells = yield* ShellRunner.Service
  const environment = yield* ServiceEnvironment.Service

  return {
    // The tool runners found at start are reported only here.
    status: Effect.map(Effect.all([continuity.status, shells.runners]), ([status, runners]) => ({
      data: { ...status, runners },
    })),
    environment: Effect.succeed({ data: { variables: environment.variables } }),
    pause: (input: { readonly timeout?: number; readonly version?: string }) =>
      Effect.map(continuity.pause(input), (data) => ({ data })),
    resume: Effect.map(continuity.resume, (data) => ({ data })),
  }
})
