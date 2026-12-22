export * as MachineTools from "./machine.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import { ToolFailure } from "@opencode/ai/effect"
import { Effect, Schema } from "effect"
import { Environment } from "../../environment/index.js"
import { FileAccess } from "../../file-access.js"
import { FileWrite } from "../../file-write.js"
import { Flag } from "../../flag.js"
import { MachineCommand } from "../../machine/command.js"
import { Machines } from "../../machine/machines.js"
import { MachineRelay } from "../../machine/relay.js"
import { Permission } from "../../permission.js"

const ListOutput = Schema.Struct({ machines: Schema.Array(Machines.Info) })

const FileInput = Schema.Struct({
  from: Schema.String.annotate({
    description:
      "The file, as a machine path such as `gpu:~/data.bin`; `local:/path` is on the computer openforge runs on (closed to a chat on a machine unless the install opens it), and a path without a machine name is on the chat's own computer",
  }),
  to: Schema.String.annotate({
    description:
      "Where it goes, on another computer, such as `pro:/srv/data.bin`. Its directory must exist; a file there is replaced.",
  }),
})
const FileOutput = Schema.Struct({ from: Schema.String, to: Schema.String })

const Port = Schema.Struct({
  machine: Environment.ID,
  port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 })),
})
const ForwardInput = Schema.Struct({
  from: Port.annotate({ description: "The machine and loopback port to listen on" }),
  to: Port.annotate({ description: "The machine and loopback port each connection reaches" }),
})
const ForwardOutput = Schema.Struct({ id: Schema.String })
const UnforwardInput = Schema.Struct({
  id: Schema.String.annotate({ description: "The id `machine.forward` returned" }),
})
const UnforwardOutput = Schema.Struct({ removed: Schema.Boolean })

export const Plugin = {
  id: "opencode.tool.machine",
  effect: Effect.fn("MachineTools.Plugin")(function* (ctx: Context) {
    const machines = yield* Machines.Service
    const commands = yield* MachineCommand.Service
    const access = yield* FileAccess.Service
    const fileWrite = yield* FileWrite.Service
    const permission = yield* Permission.Service
    if (!(yield* Flag.enabled("machines"))) return

    // openforge: two paired machines send the file over a peer link between their workers. This server and a machine
    // reached by a command have no peer link, so a copy with such an end passes through this service.
    const direct = (id: Environment.ID) => id !== Environment.localID && commands.get(id) === undefined

    // Copies a file between two computers with the approvals the file tools ask for: read on the source and edit on the
    // target, and for a move edit on the source too, which is removed once the copy is written. A path without a
    // machine name is on the chat's own computer, which is one end as any other.
    const transfer = (input: typeof FileInput.Type, context: FileAccess.Invocation, move: boolean) =>
      Effect.gen(function* () {
        const source = yield* access.resolve({ path: input.from, kind: "file" })
        const target = yield* access.resolve({ path: input.to, kind: "file" })
        const from = source.machine ?? source.environment.id
        const to = target.machine ?? target.environment.id
        if (from === to)
          return yield* new ToolFailure({
            message: `Both paths are on ${from === Environment.localID ? "this server" : from}: copy or move the file there with the shell.`,
          })
        yield* access.authorizeExternal([source, target], context)
        yield* permission.assert({
          action: "read",
          resources: [source.resource],
          save: [FileAccess.always(source)],
          ...Permission.invocation(context),
        })
        yield* fileWrite.authorize(target, context)
        if (move) yield* fileWrite.authorize(source, context)
        if (direct(from) && direct(to))
          yield* machines.copy({ machine: from, path: source.absolute }, { machine: to, path: target.absolute })
        else
          yield* MachineRelay.copy(
            { files: source.environment.files, path: source.absolute },
            { files: target.environment.files, path: target.absolute },
          )
        if (move) yield* source.environment.files.remove(source.absolute)
        return {
          output: { from: source.resource, to: target.resource },
          content: `${move ? "Moved" : "Copied"} ${source.resource} to ${target.resource}.`,
        }
      }).pipe(
        Effect.mapError((error) =>
          error instanceof ToolFailure
            ? error
            : new ToolFailure({ message: `Unable to ${move ? "move" : "copy"} ${input.from} to ${input.to}`, error }),
        ),
      )

    // Registered even with no machines, so adding the first one mid-session leaves the tool catalog as it was.
    yield* ctx.tool
      .transform((editor) => {
        editor.namespace({
          name: "machine",
          description:
            "The other computers this server can work on. See which machines exist and which are connected, to pick one or to run the same thing on several. Use a machine by naming it in a path, such as `gpu:~/project`, for the file tools or as the shell tool's workdir; `local:/path` is the computer openforge runs on, which a chat on a machine can't name unless the install opens it. Copy or move a file between two computers, or map a port on one machine to a port on another.",
        })
        editor.add({
          name: "list",
          description:
            "List the machines: each one's name (`id`) and `status`: `online` with its system and chip (`os`, `arch`), `offline`, `unpaired` while it is still waiting to join, or `incompatible` with the `reason` its worker was refused.",
          input: Schema.Struct({}),
          output: ListOutput,
          options: { namespace: "machine", codemode: true },
          execute: () =>
            Effect.map(machines.list(), (list) => ({
              output: { machines: list.map((info) => ({ ...info, status: MachineCommand.status(commands, info) })) },
            })),
        })
        editor.add({
          name: "copy",
          description:
            "Copy one file from one computer to another: two paired machines send it directly to each other, any other pair through openforge. Only single files, not directories.",
          input: FileInput,
          output: FileOutput,
          options: { namespace: "machine", codemode: true },
          execute: (input, context) => transfer(input, context, false),
        })
        editor.add({
          name: "move",
          description:
            "Move one file from one computer to another, as `machine.copy` does: the source is removed once the copy is written. Only single files, not directories.",
          input: FileInput,
          output: FileOutput,
          options: { namespace: "machine", codemode: true },
          execute: (input, context) => transfer(input, context, true),
        })
        editor.add({
          name: "forward",
          description:
            "Map a loopback port on one machine to a loopback port on another: each connection to `from` reaches `to`, directly between the two machines, until `machine.unforward` or either machine disconnects. Returns the forward's id.",
          input: ForwardInput,
          output: ForwardOutput,
          options: { namespace: "machine", codemode: true },
          execute: (input, context) =>
            Effect.gen(function* () {
              const from = `${input.from.machine}:${input.from.port}`
              const to = `${input.to.machine}:${input.to.port}`
              yield* permission.assert({
                action: "machine_forward",
                resources: [`${from} ${to}`],
                save: [`${from} ${to}`],
                ...Permission.invocation(context),
              })
              const id = yield* machines.forward(input.from, input.to)
              return { output: { id }, content: `Forwarding ${from} to ${to} (${id}).` }
            }).pipe(Effect.mapError((error) => new ToolFailure({ message: "Unable to forward the port", error }))),
        })
        editor.add({
          name: "unforward",
          description: "End a forward `machine.forward` started.",
          input: UnforwardInput,
          output: UnforwardOutput,
          options: { namespace: "machine", codemode: true },
          execute: (input) => Effect.map(machines.unforward(input.id), (removed) => ({ output: { removed } })),
        })
      })
      .pipe(Effect.orDie)
  }),
}
