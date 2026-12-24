export * as MachineInstructions from "./instructions.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { Context, Effect, Layer, Schema } from "effect"
import { Config } from "../config.js"
import { Environment } from "../environment/index.js"
import { Flag } from "../flag.js"
import { Instructions } from "../instructions/index.js"
import { Location } from "../location.js"
import { MachineCommand } from "./command.js"
import { Machines } from "./machines.js"
import { MachineServerAccess } from "./server-access.js"

// An online and an offline machine are one entry, so a connection that drops and returns appends nothing; a call on an
// offline machine says so. Only a machine whose worker was refused, which needs someone to act, is listed apart.
const Entry = Schema.Struct({ name: Schema.String, availability: Schema.Literals(["usable", "needs-you"]) })
type Entry = typeof Entry.Type

const NEEDS_YOU = "can't be used until someone acts on that machine or this server"

const named = (entries: ReadonlyArray<Entry>, availability: Entry["availability"]) =>
  entries.filter((entry) => entry.availability === availability).map((entry) => entry.name)

const render = (entries: ReadonlyArray<Entry>) => {
  const usable = named(entries, "usable")
  const blocked = named(entries, "needs-you")
  return [
    ...(usable.length === 0
      ? []
      : [
          `Other machines are available: ${usable.join(", ")}.`,
          `Name one in a path, as in ${usable[0]}:/work/file, for the read, write, edit and patch tools, and as the shell tool's workdir to run a command there.`,
        ]),
    ...(blocked.length === 0 ? [] : [`These machines ${NEEDS_YOU}: ${blocked.join(", ")}.`]),
  ].join("\n")
}

const REPLACED = "The available machines have changed. This list supersedes the previous available machines list."

const delta = Instructions.listUpdate<Entry>({
  key: (entry) => entry.name,
  changed: (previous, current) => previous.availability !== current.availability,
  entries: (entries) =>
    entries.map((entry) => (entry.availability === "usable" ? entry.name : `${entry.name} (${NEEDS_YOU})`)),
  render,
  text: {
    replaced: REPLACED,
    added: "New machines are available in addition to those previously listed:",
    changed:
      "The following machines have changed. Each entry replaces the previously listed machine with the same name:",
    removed: (names) => `The following machines are no longer available and must not be used: ${names}.`,
  },
})

// openforge: a chat on a machine works there as if openforge ran there, so its own machine is not one of the others.
// One told otherwise before (its list held that machine) is told so, with the whole list again, so that no delta
// reads as its own machine being gone.
const itself = (machine: string) =>
  `This session works on ${machine} itself, so ${machine} is not another machine: its paths need no machine name.`

const held = (entries: ReadonlyArray<Entry>, machine: string) => entries.some((entry) => entry.name === machine)

// A session that has had no usable machine was never told how to name one in a path, so the first usable machine
// restates the whole list.
const update = (previous: ReadonlyArray<Entry>, current: ReadonlyArray<Entry>) =>
  named(previous, "usable").length === 0 && named(current, "usable").length > 0
    ? [REPLACED, render(current)].join("\n")
    : delta(previous, current)

// openforge: what a chat on a machine leaves out of its project's config, as it can't reach the computer openforge runs
// on (`MachineServerAccess.Skipped`), so a project that relies on it isn't left guessing.
const Skipped = Schema.Struct({
  plugins: Schema.Array(Schema.String),
  providers: Schema.Array(Schema.String),
  servers: Schema.Array(Schema.String),
  references: Schema.Array(Schema.String),
  settings: Schema.Array(Schema.String),
})
type Skipped = typeof Skipped.Type

const leftOut = (machine: string, skipped: Skipped) => {
  const parts = [
    ...(skipped.plugins.length ? [`plugins (${skipped.plugins.join(", ")})`] : []),
    ...(skipped.providers.length ? [`providers (${skipped.providers.join(", ")})`] : []),
    ...(skipped.servers.length ? [`MCP servers (${skipped.servers.join(", ")})`] : []),
    ...(skipped.references.length ? [`git references (${skipped.references.join(", ")})`] : []),
    ...(skipped.settings.length ? [`settings (${skipped.settings.join(", ")})`] : []),
  ]
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]
  return `This project's config names ${list}, which would run on or act from the computer openforge runs on. That computer is closed to this chat on ${machine}, so they are left out. The install's config opens it with "machines": { "server_access": true }.`
}

export interface Interface {
  /**
   * Lists the machines a tool path can name, when the `machines` flag is on, and, for a chat on a machine, what it
   * leaves out of its project's config.
   */
  readonly load: () => Effect.Effect<Instructions.List>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/MachineInstructions") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const environment = yield* Environment.Service
    const flags = yield* Flag.Service
    const machines = yield* Machines.Service
    const commands = yield* MachineCommand.Service
    const location = yield* Location.Service
    const config = yield* Config.Service
    const global = yield* Global.Service
    const own = location.machine

    return Service.of({
      load: Effect.fn("MachineInstructions.load")(function* () {
        const enabled =
          (environment.id === Environment.localID || own !== undefined) && (yield* flags.enabled("machines"))
        const entries = enabled
          ? (yield* machines.list())
              // openforge: a chat is told of the machines that have worked, whether or not they are up now. One that
              // never answered since it was added is none it can use; who asks for the list sees it, with the reason.
              .filter((machine) => {
                const id = Environment.ID.make(machine.id)
                return commands.get(id) === undefined ? machine.status.type !== "unpaired" : commands.answered(id)
              })
              .map(
                (machine): Entry => ({
                  name: machine.id,
                  availability: machine.status.type === "incompatible" ? "needs-you" : "usable",
                }),
              )
              .filter((entry) => entry.name !== own)
              .toSorted((left, right) => left.name.localeCompare(right.name))
          : []
        // openforge: a home that stands for a folder on a machine leaves out what its project's config names too.
        const home =
          enabled && own === undefined
            ? MachineServerAccess.home(yield* config.entries(), global, location.directory)?.machine
            : undefined
        const closedTo = enabled ? (own ?? home) : undefined
        const skipped = closedTo !== undefined && config.machineSkipped ? yield* config.machineSkipped() : undefined
        const listed = Instructions.make<ReadonlyArray<Entry>>({
          // v2: the stored value went from names to entries, and an old one does not decode as the new.
          key: Instructions.Key.make("core/machines/v2"),
          codec: Schema.toCodecJson(Schema.Array(Entry)),
          read: Effect.succeed(entries.length > 0 ? entries : Instructions.removed),
          render: {
            initial: render,
            changed: (previous, current) =>
              own !== undefined && held(previous, own)
                ? [REPLACED, itself(own), render(current)].join("\n")
                : update(previous, current),
            removed: (previous) =>
              own !== undefined && held(previous, own)
                ? `${itself(own)} No other machines are available.`
                : "Other machines are no longer available. Do not use any previously listed machine.",
          },
        })
        if (closedTo === undefined) return listed
        return Instructions.combine([
          listed,
          Instructions.make<Skipped>({
            key: Instructions.Key.make("core/machines/skipped"),
            codec: Schema.toCodecJson(Skipped),
            read: Effect.succeed(
              skipped && Object.values(skipped).some((names) => names.length > 0)
                ? {
                    plugins: [...skipped.plugins],
                    providers: [...skipped.providers],
                    servers: [...skipped.servers],
                    references: [...skipped.references],
                    settings: [...skipped.settings],
                  }
                : Instructions.removed,
            ),
            render: {
              initial: (current) => leftOut(closedTo, current),
              changed: (_previous, current) => leftOut(closedTo, current),
              removed: () => "This project's config no longer names anything this chat leaves out.",
            },
          }),
        ])
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Config.node, Environment.node, Flag.node, Global.node, Location.node, Machines.node, MachineCommand.node],
})
