import { describe, expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { Command } from "@opencode/core/command"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environments } from "@opencode/core/environment/environments"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Service as Plugins } from "@opencode/core/plugin/service"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Skill } from "@opencode/core/skill"
import { InstructionState } from "@opencode/core/session/instruction-state"
import type { SessionPlace } from "@opencode/core/session/place"
import { SessionPlaceInstructions } from "@opencode/core/session/place-instructions"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionTable } from "@opencode/core/session/sql"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "./fixture/location"
import { testEffect } from "./lib/effect"
import { readInitial, readUpdate } from "./lib/instructions"

// Workspace spec `docs/specs/enter-remote-folder.md`, section 4: inside a folder on a machine, the chat reads that
// folder's `AGENTS.md` chain, skills, agents and commands, as a chat started there would, in one instructions update,
// and one more takes them back once it is home. What the home has too is not said again.

const directory = AbsolutePath.make("/home/bliss/app-home")
const inside: SessionPlace.Inside = { machine: "devbox", folder: AbsolutePath.make("/root/app/web") }

const file = (path: string, content: string) => new InstructionDiscovery.File({ path, content })
const skill = (name: string, path: string, description?: string) =>
  ({
    id: Skill.ID.make(name),
    name: Skill.Name.make(name),
    path: AbsolutePath.make(path),
    content: "",
    description,
  }) as Skill.Info
const agent = (id: string, description: string, mode: Agent.Info["mode"] = "subagent", system?: string) =>
  ({ ...Agent.Info.default(Agent.ID.make(id)), description, mode, ...(system ? { system } : {}) }) as Agent.Info

// What both places have: the service's own global instructions, a built-in skill and agent, and a command.
const shared = {
  files: [file("/home/bliss/.config/opencode/AGENTS.md", "Be brief.")],
  skills: [skill("pilot", "/home/bliss/.config/opencode/skills/pilot/SKILL.md", "Drive a terminal.")],
  agents: [agent("explore", "Explores code.")],
  commands: [{ name: "review", description: "Review the change." }],
}

const home = {
  files: [...shared.files, file(`${directory}/AGENTS.md`, "Home rules.")],
  skills: shared.skills,
  agents: shared.agents,
  commands: shared.commands,
}

const folder = {
  files: [
    ...shared.files,
    file("devbox:/root/app/AGENTS.md", "Use pnpm."),
    file("devbox:/root/app/web/AGENTS.md", "The web app's rules."),
  ],
  skills: [...shared.skills, skill("deploy", "/root/app/.opencode/skills/deploy/SKILL.md", "Ship to staging.")],
  agents: [
    ...shared.agents,
    agent("reviewer", "Reviews a diff."),
    agent("explore", "Explores the app.", "subagent", "x"),
  ],
  commands: [...shared.commands, { name: "ship" }],
}

type Places = typeof home | typeof folder

const services = (place: Places) =>
  Context.make(
    InstructionDiscovery.Service,
    InstructionDiscovery.Service.of({
      project: true,
      global: true,
      claude: true,
      list: () => Effect.succeed([...place.files]),
      load: () => Effect.succeed(Instructions.empty),
    } as unknown as InstructionDiscovery.Interface),
  ).pipe(
    Context.add(Skill.Service, { list: () => Effect.succeed([...place.skills]) } as unknown as Skill.Interface),
    Context.add(Agent.Service, { list: () => Effect.succeed([...place.agents]) } as unknown as Agent.Interface),
    Context.add(Command.Service, { list: () => Effect.succeed([...place.commands]) } as unknown as Command.Interface),
    Context.add(Plugins, { awaitActivation: Effect.void } as unknown as Context.Service.Shape<typeof Plugins>),
  )

/** The machine: whether it is ready, and whether its folder's Location boots. */
const machine = { ready: true, boots: true, asked: [] as string[] }

const homeServices = services(home)

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, SessionPlaceInstructions.node]), [
    Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(location({ directory })))),
    Environments.node.replace(
      Layer.mock(Environments.Service, {
        availability: () =>
          Effect.succeed(machine.ready ? { _tag: "Ready" } : { _tag: "Unavailable", reason: "offline" }) as never,
      }),
    ),
    LocationServiceMap.node.replace(
      Layer.mock(LocationServiceMap.Service, {
        get: () => {
          throw new Error("only the folder's services are read in this test")
        },
        contextEffect: (ref) =>
          Effect.suspend(() => {
            machine.asked.push(ref.directory)
            return machine.boots
              ? Effect.succeed(services(folder) as never)
              : Effect.fail(new Error("unreachable") as never)
          }),
      }),
    ),
    InstructionDiscovery.node.replace(
      Layer.succeed(InstructionDiscovery.Service, Context.get(homeServices, InstructionDiscovery.Service)),
    ),
    Skill.node.replace(Layer.succeed(Skill.Service, Context.get(homeServices, Skill.Service))),
    Agent.node.replace(Layer.succeed(Agent.Service, Context.get(homeServices, Agent.Service))),
    Command.node.replace(Layer.succeed(Command.Service, Context.get(homeServices, Command.Service))),
  ]),
)

const load = (where: SessionPlace.Inside | undefined, sessionID?: SessionSchema.ID) =>
  SessionPlaceInstructions.Service.use((instructions) => instructions.load(where, sessionID))

const FOLDER = [
  "You are inside devbox:/root/app/web. What follows applies there until you leave, as it would to a chat started there; where it differs from your home's, it wins.",
  "",
  "Instructions from: devbox:/root/app/AGENTS.md",
  "Use pnpm.",
  "",
  "Instructions from: devbox:/root/app/web/AGENTS.md",
  "The web app's rules.",
  "",
  "The folder's skills, loaded by name with the skill tool:",
  "- deploy: Ship to staging.",
  "The folder's agents, started by name as subagents:",
  "- reviewer: Reviews a diff.",
  "- explore: Explores the app.",
  "The folder's commands:",
  "- /ship",
].join("\n")

describe("SessionPlaceInstructions", () => {
  it.effect("says nothing at home, and reads nothing of a machine", () =>
    Effect.gen(function* () {
      machine.asked.length = 0
      const loaded = yield* readInitial(yield* load(undefined))
      expect(loaded.values["core/place-instructions"]).toBeUndefined()
      expect(machine.asked).toEqual([])
    }),
  )

  it.effect(
    "inside, adds the folder's instruction chain, skills, agents and commands the home hasn't, as an update",
    () =>
      Effect.gen(function* () {
        machine.ready = true
        machine.boots = true
        machine.asked.length = 0
        const atHome = yield* readInitial(yield* load(undefined))
        const entered = yield* readUpdate(yield* load(inside), atHome)

        expect(entered.changed).toBe(true)
        expect(entered.text).toBe(FOLDER)
        // Read from the folder's own Location, on its machine.
        expect(machine.asked).toEqual(["devbox:/root/app/web"])

        const left = yield* readUpdate(yield* load(undefined), entered)
        expect(left.changed).toBe(true)
        expect(left.values["core/place-instructions"]).toBeUndefined()
        expect(left.text).toBe(
          "You are home again: the instructions, skills, agents and commands of the folder you left no longer apply; your home's do.",
        )
      }),
  )

  it.effect("goes on without them while the machine is down, and keeps what the chat was told", () =>
    Effect.gen(function* () {
      const db = (yield* Database.Service).db
      const sessionID = SessionSchema.ID.make("ses_place_down")
      yield* db
        .insert(ProjectTable)
        .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
        .onConflictDoNothing()
        .run()
        .pipe(Effect.orDie)
      yield* db
        .insert(SessionTable)
        .values({ id: sessionID, project_id: Project.ID.global, directory, slug: "down", version: "test" })
        .run()
        .pipe(Effect.orDie)

      // Down before anything was told: nothing, and the step goes on.
      machine.ready = false
      const first = yield* readInitial(yield* load(inside, sessionID))
      expect(first.values["core/place-instructions"]).toBeUndefined()

      machine.ready = true
      machine.boots = true
      const told = yield* load(inside, sessionID)
      const initialized = yield* readInitial(told)
      expect(initialized.text).toBe(FOLDER)
      const observed = yield* InstructionState.observe(db, told, sessionID)
      yield* InstructionState.initialize(db, sessionID, 1, observed.current)

      // Down, or its Location failing, after it was told: the chat keeps it.
      machine.ready = false
      expect(yield* readUpdate(yield* load(inside, sessionID), initialized)).toEqual({
        values: initialized.values,
        text: "",
        changed: false,
      })
      machine.ready = true
      machine.boots = false
      expect(yield* readUpdate(yield* load(inside, sessionID), initialized)).toEqual({
        values: initialized.values,
        text: "",
        changed: false,
      })
      machine.boots = true
    }),
  )
})
