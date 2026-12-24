export * as SessionPlaceInstructions from "./place-instructions.js"

import { Node } from "@opencode/util/effect/app-node"
import type { LayerNode } from "@opencode/util/effect/layer-node"
import { eq } from "drizzle-orm"
import { FSUtil } from "@opencode/util/fs-util"
import { Context, Effect, Layer, Option, Schema } from "effect"
import { Agent } from "../agent.js"
import { Command } from "../command.js"
import { Database } from "../database/database.js"
import { Environments } from "../environments.js"
import { Environment } from "../environment/index.js"
import { EnvironmentPath } from "../environment/path.js"
import { InstructionDiscovery } from "../instruction-discovery.js"
import { Instructions } from "../instructions/index.js"
import { LocationServiceMap } from "../location-service-map.js"
import { MachinePlace } from "../machine/place.js"
import { Skill } from "../skill.js"
import type { SessionPlace } from "./place.js"
import { SessionPlaceFolder } from "./place-folder.js"
import type { SessionSchema } from "./schema.js"
import { InstructionStateTable } from "./sql.js"

// openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 4): what a chat inside a folder on a machine
// reads there, as a chat started there would: the folder's `AGENTS.md` chain, and the skills, agents and commands its
// own and its machine user's `.opencode` add to the home's. They come as one instructions update after the enter, and
// one that withdraws them after the leave, so the system prompt stays the home's and its prompt cache holds. They are
// read from the folder's own Location, which works them out on the machine.

const key = Instructions.Key.make("core/place-instructions")

const Named = Schema.Struct({ name: Schema.String, description: Schema.optional(Schema.String) })
type Named = typeof Named.Type

/** What the folder adds to the home's. */
const Folder = Schema.Struct({
  /** The folder as the agent writes it: `devbox:/root/app`. */
  place: Schema.String,
  files: Schema.Array(Schema.Struct({ path: Schema.String, content: Schema.String })),
  skills: Schema.Array(Named),
  agents: Schema.Array(Named),
  commands: Schema.Array(Named),
})
type Folder = typeof Folder.Type

export interface Interface {
  /** The instructions of the folder the chat is inside; they withdraw themselves once it is home. */
  readonly load: (
    inside: SessionPlace.Inside | undefined,
    sessionID?: SessionSchema.ID,
  ) => Effect.Effect<Instructions.List>
  /** The folder's agent of that name, started by its name inside; undefined at home or when the folder has none. */
  readonly agent: (inside: SessionPlace.Inside | undefined, id: string) => Effect.Effect<Agent.Info | undefined>
  /** The folder's skills and the files they are read with, for a skill loaded by its name inside. */
  readonly skills: (
    inside: SessionPlace.Inside | undefined,
  ) => Effect.Effect<{ readonly skills: Skill.Interface; readonly fs?: FSUtil.Interface } | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionPlaceInstructions") {}

const list = (items: ReadonlyArray<Named>, intro: string, prefix = "") =>
  items.length === 0
    ? []
    : [intro, ...items.map((item) => `- ${prefix}${item.name}${item.description ? `: ${item.description}` : ""}`)]

export const render = (folder: Folder) =>
  [
    `You are inside ${folder.place}. What follows applies there until you leave, as it would to a chat started there; where it differs from your home's, it wins.`,
    ...folder.files.map((file) => `\nInstructions from: ${file.path}\n${file.content}`),
    ...(folder.skills.length + folder.agents.length + folder.commands.length > 0 ? [""] : []),
    ...list(folder.skills, "The folder's skills, loaded by name with the skill tool:"),
    ...list(folder.agents, "The folder's agents, started by name as subagents:"),
    ...list(folder.commands, "The folder's commands:", "/"),
  ].join("\n")

const removed = () =>
  "You are home again: the instructions, skills, agents and commands of the folder you left no longer apply; your home's do."

const source = (read: Effect.Effect<Folder | Instructions.Unavailable | Instructions.Removed>) =>
  Instructions.make<Folder>({
    key,
    codec: Schema.toCodecJson(Folder),
    read,
    render: { initial: render, changed: (_previous, folder) => render(folder), removed },
  })

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const database = Option.getOrUndefined(yield* Effect.serviceOption(Database.Service))
    const environments = yield* Environments.Service
    const locations = yield* LocationServiceMap.Service
    const discovery = yield* InstructionDiscovery.Service
    const skills = yield* Skill.Service
    const agents = yield* Agent.Service
    const commands = yield* Command.Service
    const places = Option.getOrUndefined(yield* Effect.serviceOption(MachinePlace.Service))

    const hasStoredInstructions = (sessionID: SessionSchema.ID | undefined) => {
      if (!database || !sessionID) return Effect.succeed(false)
      return database.db
        .select({ values: InstructionStateTable.current_values })
        .from(InstructionStateTable)
        .where(eq(InstructionStateTable.session_id, sessionID))
        .get()
        .pipe(
          Effect.orDie,
          Effect.map((row) => row !== undefined && Object.hasOwn(row.values, key)),
        )
    }

    // A read that failed for now, such as a machine that dropped, keeps what the chat was told; before anything was,
    // it tells nothing, so a machine that is down never holds up a step.
    const unavailable = (sessionID: SessionSchema.ID | undefined) =>
      hasStoredInstructions(sessionID).pipe(
        Effect.map((stored) => (stored ? Instructions.unavailable : Instructions.removed)),
      )

    const read = (inside: SessionPlace.Inside, sessionID: SessionSchema.ID | undefined) =>
      Effect.gen(function* () {
        const services = yield* SessionPlaceFolder.services(locations, inside)
        if (!services) return yield* unavailable(sessionID)
        const [files, ownFiles, folderSkills, ownSkills, folderAgents, ownAgents, folderCommands, ownCommands] =
          yield* Effect.all(
            [
              Context.get(services, InstructionDiscovery.Service).list(),
              discovery.list(),
              Context.get(services, Skill.Service).list(),
              skills.list(),
              Context.get(services, Agent.Service).list(),
              agents.list(),
              Context.get(services, Command.Service).list(),
              commands.list(),
            ],
            { concurrency: "unbounded" },
          )
        if (!Array.isArray(files)) return yield* unavailable(sessionID)
        const homeFiles = new Set(
          Array.isArray(ownFiles) ? ownFiles.map((file) => `${file.path}\0${file.content}`) : [],
        )
        const homeSkills = new Set(ownSkills.map((skill) => `${skill.id}\0${skill.path}`))
        const agentKey = (agent: Agent.Info) => JSON.stringify([agent.id, agent.description, agent.mode])
        const homeAgents = new Set(ownAgents.map(agentKey))
        const homeCommands = new Set(ownCommands.map((command) => `${command.name}\0${command.description ?? ""}`))
        const machine = Environment.ID.make(inside.machine)
        return {
          place: EnvironmentPath.format(machine, inside.folder),
          files: files
            .filter((file) => !homeFiles.has(`${file.path}\0${file.content}`))
            // Named as the agent writes the machine's paths; a path of this computer's stays as it is.
            .map((file) => ({
              path: EnvironmentPath.parse(file.path) ? file.path : EnvironmentPath.format(machine, file.path),
              content: file.content.trimEnd(),
            })),
          skills: folderSkills
            .filter((skill) => !homeSkills.has(`${skill.id}\0${skill.path}`))
            .map((skill) => named(skill.name, skill.description)),
          agents: folderAgents
            .filter((agent) => !agent.hidden && !homeAgents.has(agentKey(agent)))
            .map((agent) => named(agent.id, agent.description)),
          commands: folderCommands
            .filter((command) => !homeCommands.has(`${command.name}\0${command.description ?? ""}`))
            .map((command) => named(command.name, command.description)),
        } satisfies Folder
      })

    return Service.of({
      agent: (inside, id) => SessionPlaceFolder.agent(locations, inside, id),
      skills: Effect.fnUntraced(function* (inside) {
        const there = yield* SessionPlaceFolder.services(locations, inside)
        if (!there || !inside) return undefined
        // The machine's files, which the folder's skills are on.
        const machine =
          places &&
          (yield* places
            .services(Environment.ID.make(inside.machine))
            .pipe(Effect.option, Effect.map(Option.getOrUndefined)))
        return {
          skills: Context.get(there, Skill.Service),
          ...(machine ? { fs: Context.get(machine, FSUtil.Service) } : {}),
        }
      }),
      load: Effect.fn("SessionPlaceInstructions.load")(function* (
        inside: SessionPlace.Inside | undefined,
        sessionID?: SessionSchema.ID,
      ) {
        if (!inside) return source(Effect.succeed(Instructions.removed))
        // Do not wake a cold or lazy machine just to read its instructions before the model calls a tool.
        if ((yield* environments.availability(Environment.ID.make(inside.machine)))._tag !== "Ready")
          return source(unavailable(sessionID))
        return source(read(inside, sessionID))
      }),
    })
  }),
)

const named = (name: string, description: string | undefined): Named =>
  description === undefined ? { name } : { name, description }

// Typed, as Session.node is, to break a type cycle: the folder's Location's services hold this one.
export const node: LayerNode.Provider<Service, never, typeof Node.tags.values.location> = Node.makeLocationNode({
  service: Service,
  layer,
  deps: [
    Agent.node,
    Command.node,
    Database.node,
    Environments.node,
    InstructionDiscovery.node,
    LocationServiceMap.node,
    Skill.node,
  ],
})
