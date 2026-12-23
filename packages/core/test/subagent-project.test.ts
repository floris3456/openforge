import { describe, expect } from "bun:test"
import { App } from "@opencode/core/app"
import { PacerProject } from "@opencode/core/pacer/project"
import { PacerTools } from "@opencode/core/pacer/tools"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { SubagentProject } from "@opencode/core/session/execution/subagent-project"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionSchema } from "@opencode/core/session/schema"
import { Effect, Layer } from "effect"
import { testEffect } from "./lib/effect"

// Workspace spec `docs/specs/replies-to-parent.md`: a reply's header decides what reaches the parent only in a project,
// which a chat is in when the tools CLIProxyPacer lists for it hold the board's task tool.

const it = testEffect(SubagentProject.layer)
const inside = SessionSchema.ID.make("ses_inside")
const outside = SessionSchema.ID.make("ses_outside")

describe("SubagentProject", () => {
  it.effect("takes every chat as in a project until the model request registers how to tell", () =>
    Effect.gen(function* () {
      const project = yield* SubagentProject.Service
      expect([project.holds(inside), project.holds(outside)]).toEqual([true, true])
      expect(project.recalls(inside)).toBe(false)

      // Only the services the model request reads as it is built; none is used here.
      const unused = <S>(service: Parameters<typeof Layer.succeed>[0]) =>
        // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
        Layer.succeed(service, {} as never) as unknown as Layer.Layer<S>
      const tools = Layer.succeed(
        PacerTools.Service,
        // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
        {
          holds: (sessionID: SessionSchema.ID, name: string) =>
            sessionID === inside && (name === "task" || name === "recall"),
        } as never,
      )
      yield* Effect.scoped(
        Layer.build(
          SessionModelRequest.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                tools,
                unused(PluginHooks.Service),
                unused(SessionModelTransport.Service),
                unused(App.Service),
                unused(PacerProject.Service),
                Layer.succeed(SubagentProject.Service, project),
              ),
            ),
          ),
        ),
      )
      expect([project.holds(inside), project.holds(outside)]).toEqual([true, false])
      expect([project.recalls(inside), project.recalls(outside)]).toEqual([true, false])
    }),
  )
})
