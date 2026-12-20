export * as PlaceTools from "./place.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import { Environments } from "../../environment/environments.js"
import { Environment } from "../../environment/index.js"
import { EnvironmentPath } from "../../environment/path.js"
import { FileAccess } from "../../file-access.js"
import { Flag } from "../../flag.js"
import { MachineCommand } from "../../machine/command.js"
import { Machines } from "../../machine/machines.js"
import { Session } from "../../session.js"

// openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 2): `enter` takes the chat into a folder on a
// machine, where every tool works from its next step; `leave` takes it home. Neither changes anything before the
// machine and the folder are checked.

export const EnterInput = Schema.Struct({
  folder: Schema.String.annotate({
    description:
      "The folder: `machine:/absolute/path`, `machine:~/path`, or, while inside a folder, a path relative to it.",
  }),
})
const Output = Schema.Struct({ place: Schema.String })

/** How long `enter` waits for a machine that isn't connected to answer. */
const REACH = "10 seconds"

export const Plugin = {
  id: "opencode.tool.place",
  effect: Effect.fn("PlaceTools.Plugin")(function* (ctx: Context) {
    if (!(yield* Flag.enabled("machines"))) return
    const access = yield* FileAccess.Service
    const environments = yield* Environments.Service
    const machines = yield* Machines.Service
    const commands = yield* MachineCommand.Service
    const sessions = yield* Session.Service
    const home = ctx.location.directory

    const refuse = (message: string) => new ToolFailure({ message })

    // The machine's system, chip and shell, from the hello of its link: a machine that doesn't answer is refused.
    const reach = (machine: Environment.ID) =>
      Effect.gen(function* () {
        if (commands.get(machine)) {
          const hello = yield* commands.ready(machine)
          return { os: hello.os, arch: hello.arch, shell: hello.shell }
        }
        yield* machines.ready(machine)
        const info = (yield* machines.list()).find((item) => item.id === machine)
        return info?.status.type === "online" ? { os: info.status.os, arch: info.status.arch } : {}
      }).pipe(
        Effect.timeoutOrElse({
          duration: REACH,
          orElse: () => Effect.fail(new Error(`no answer in ${REACH}`)),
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
              const where = yield* sessions.place(context.sessionID)
              const still = where ? `you are still in ${where.machine}:${where.folder}` : "you are still home"
              const text = input.folder.trim()
              if (text === "") return yield* refuse("Name the folder: machine:/path.")
              const named = EnvironmentPath.parse(text)
              const machine = named?.environment ?? (where ? Environment.ID.make(where.machine) : Environment.localID)
              if (machine === Environment.localID)
                return yield* refuse(
                  `enter takes a folder on another machine, written machine:/path. To come back to your home ${home}, use leave.`,
                )
              if (!(yield* environments.has(machine)))
                return yield* refuse(
                  `${machine} isn't a machine of this service: add it with \`openforge machine add\`.`,
                )
              const system = yield* reach(machine).pipe(
                Effect.mapError((error) =>
                  refuse(`${machine} can't be reached (${reason(error)}). Nothing changed; ${still}.`),
                ),
              )

              const target = yield* access.resolve({ path: text, kind: "directory" })
              yield* access.authorizeExternal([target], context, { enter: true })
              const missing = refuse(`No such folder on ${machine}: ${target.absolute}.`)
              const type = yield* Environment.typeFollowing(target.environment.files, target.absolute).pipe(
                Effect.catchTag("Environment.NotFound", () => Effect.fail(missing)),
              )
              if (type !== "directory") return yield* missing

              yield* sessions.setPlace({
                sessionID: context.sessionID,
                inside: { machine, folder: target.absolute },
              })
              const place = EnvironmentPath.format(machine, target.absolute)
              const about = [
                [systemName(system.os), system.arch && archName(system.arch)].filter(Boolean).join(" "),
                system.shell ?? target.environment.shell,
              ]
                .filter(Boolean)
                .join(", ")
              return {
                output: { place },
                content: [
                  `Entered ${place}${about ? ` (${about})` : ""}.`,
                  "From your next step every tool works there: files, search, shell, background commands, terminals and Code Mode's files.",
                  "Its instructions, skills and agents follow.",
                  `Each result inside starts with [${machine}].`,
                  `Use leave to return home to ${home}.`,
                ].join(" "),
              }
            }).pipe(
              Effect.mapError((error) =>
                error instanceof ToolFailure ? error : new ToolFailure({ message: `Unable to enter ${input.folder}`, error }),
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
              if (!where) return { output: { place: home }, content: `You are already home in ${home}.` }
              yield* sessions.setPlace({ sessionID: context.sessionID, inside: undefined })
              return {
                output: { place: home },
                content: [
                  `Left ${where.machine}:${where.folder}.`,
                  `You are home in ${home}, with its instructions, skills and agents again.`,
                  "Background commands started there keep running; their output still reaches you.",
                ].join(" "),
              }
            }).pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to leave", error }))),
        })
      })
      .pipe(Effect.orDie)
  }),
}

const reason = (error: unknown) => {
  if (error instanceof MachineCommand.Unreachable) return error.reason
  if (error instanceof Error) return error.message
  return String(error)
}

const systemName = (os: string | undefined) =>
  os === undefined ? undefined : ({ linux: "Linux", darwin: "macOS", win32: "Windows" } as Record<string, string>)[os] ?? os

const archName = (arch: string) => ({ x64: "x86_64", ia32: "x86" } as Record<string, string>)[arch] ?? arch
