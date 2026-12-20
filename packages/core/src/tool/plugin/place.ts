export * as PlaceTools from "./place.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Global } from "@opencode/util/global"
import { Config } from "../../config.js"
import { Context as Services, Effect, Option, Schema } from "effect"
import { Environments } from "../../environment/environments.js"
import { Git } from "../../git.js"
import { FileAccess } from "../../file-access.js"
import { Flag } from "../../flag.js"
import { MachineCommand } from "../../machine/command.js"
import { Machines } from "../../machine/machines.js"
import { MachinePlace } from "../../machine/place.js"
import { PacerEndpoint } from "../../pacer/endpoint.js"
import { Session } from "../../session.js"
import { SessionEnter } from "../../session/enter.js"
import { EnterRefusedError } from "../../session/error.js"

// openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 2): `enter` takes the chat into a folder on a
// machine, where every tool works from its next step; `leave` takes it home.

export const EnterInput = Schema.Struct({
  folder: Schema.String.annotate({
    description:
      "The folder: `machine:/absolute/path`, `machine:~/path`, or, while inside a folder, a path relative to it.",
  }),
})
const Output = Schema.Struct({ place: Schema.String })

export const Plugin = {
  id: "opencode.tool.place",
  effect: Effect.fn("PlaceTools.Plugin")(function* (ctx: Context) {
    if (!(yield* Flag.enabled("machines"))) return
    const access = yield* FileAccess.Service
    const environments = yield* Environments.Service
    const machines = yield* Machines.Service
    const commands = yield* MachineCommand.Service
    const sessions = yield* Session.Service
    const config = yield* Config.Service
    const global = yield* Global.Service
    const git = yield* Git.Service
    const places = yield* Effect.serviceOption(MachinePlace.Service)
    const endpoint = yield* Effect.serviceOption(PacerEndpoint.Service)
    const home = ctx.location.directory
    // What the folder's project is worked out with, and whether the service talks to CLIProxyPacer (spec section 5).
    const optional = Services.empty().pipe(
      (context) =>
        Option.match(places, { onNone: () => context, onSome: (value) => Services.add(context, MachinePlace.Service, value) }),
      (context) =>
        Option.match(endpoint, {
          onNone: () => context,
          onSome: (value) => Services.add(context, PacerEndpoint.Service, value),
        }),
    )

    yield* ctx.tool
      .transform((editor) => {
        editor.add({
          name: "enter",
          description: [
            "Enter a folder on another machine, as if you had started there: from your next step every tool works in it (files, search, shell, background commands, terminals and Code Mode's files), with that folder's instructions, skills and agents.",
            "You stay inside until you call leave. Entering another folder while inside goes there directly.",
          ].join(" "),
          input: EnterInput,
          output: Output,
          options: { codemode: false },
          execute: (input, context) =>
            Effect.gen(function* () {
              const entered = yield* SessionEnter.check({
                folder: input.folder,
                home,
                where: yield* sessions.place(context.sessionID),
                authorize: (target) => access.authorizeExternal([target], context, { enter: true }),
              })
              yield* sessions.setPlace({ sessionID: context.sessionID, inside: entered.inside })
              return { output: { place: entered.place }, content: entered.content }
            }).pipe(
              Effect.provideService(FileAccess.Service, access),
              Effect.provideService(Environments.Service, environments),
              Effect.provideService(Machines.Service, machines),
              Effect.provideService(MachineCommand.Service, commands),
              Effect.provideService(Config.Service, config),
              Effect.provideService(Global.Service, global),
              Effect.provideService(Git.Service, git),
              Effect.provide(optional),
              Effect.mapError((error) =>
                error instanceof ToolFailure
                  ? error
                  : error instanceof EnterRefusedError
                    ? new ToolFailure({ message: error.message })
                    : new ToolFailure({ message: `Unable to enter ${input.folder}`, error }),
              ),
            ),
        })
        editor.add({
          name: "leave",
          description:
            "Leave the folder you entered and return home, to the folder this chat started in, with its instructions, skills and agents. Background commands started inside keep running.",
          input: Schema.Struct({}),
          output: Output,
          options: { codemode: false },
          execute: (_input, context) =>
            Effect.gen(function* () {
              const where = yield* sessions.place(context.sessionID)
              if (where) yield* sessions.setPlace({ sessionID: context.sessionID, inside: undefined })
              return { output: { place: home }, content: SessionEnter.left(home, where) }
            }).pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to leave", error }))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
