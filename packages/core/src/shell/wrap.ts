export * as ShellWrap from "./wrap.js"

import { Sandbox } from "@opencode/sandbox"
import type { Entry } from "@opencode/schema/config"
import { TuiEvent } from "@opencode/schema/tui-event"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Context, Effect, Layer } from "effect"
import { Agent } from "../agent.js"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { Location } from "../location.js"
import { MachinePlacePath } from "../machine/place-path.js"
import { MachineServerAccess } from "../machine/server-access.js"
import { ShellProgram } from "./program.js"
import fs from "node:fs"
import path from "node:path"

/** The process a shell command runs as: what the runner executes, unchanged. */
export type Command = {
  readonly argv: readonly [string, ...string[]]
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
}

export type Wrapped = Command & {
  /** Set when the command runs in the sandbox: what the result of a failed command says about it. */
  readonly sandboxNote?: string
  /** What the sandbox keeps the command from reading, when it runs in one. */
  readonly denyRead?: readonly string[]
}

/** How an agent's commands run here; the shell tool tells the model. A workspace's commands are never confined. */
export type Confinement = Sandbox.Decision & {
  /**
   * openforge: no command leaves it (`sandbox: false`), at a home that stands for a folder on a machine (workspace spec
   * `docs/specs/enter-remote-folder.md`, section 9).
   */
  readonly sealed?: boolean
}

export interface Interface {
  /** How the commands of `agent` are confined, worked out once per change of the config or the agent. */
  readonly confinement: (agent: Agent.ID) => Effect.Effect<Confinement>
  /**
   * Turns a shell command into the process that runs it, for example the sandbox command around it. Failing refuses
   * the command. Only an agent's commands are confined, and not those the user allowed out (`unsandboxed`).
   */
  readonly wrap: (
    command: Command,
    context: { readonly agent?: Agent.ID; readonly unsandboxed?: boolean },
  ) => Effect.Effect<Wrapped, AppProcess.AppProcessError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ShellWrap") {}

const unconfined: Confinement = { type: "none" }

export const node = makeLocationNode({
  service: Service,
  layer: Layer.succeed(
    Service,
    Service.of({ confinement: () => Effect.succeed(unconfined), wrap: (command) => Effect.succeed(command) }),
  ),
  deps: [],
})

export type Options = {
  /** Starts this openforge, whose hidden `sandbox-exec` command confines a command on Linux. */
  readonly self: Sandbox.Argv
  /** The live database, when it isn't `<data>/opencode.db`. */
  readonly database?: string
  /** Whether this machine can sandbox, instead of its own answer; tests act out a machine that can't. */
  readonly machine?: Sandbox.Availability
}

/**
 * Confines the commands an agent runs, unless the shell tool asked the user to let one out (`unsandboxed`). Commands
 * the user runs (`!`, the shell API) and those of a workspace's own environment run as they are. The policy layers
 * the config's `sandbox` settings, then the agent's.
 */
const sandboxed = (options: Options) =>
  Layer.effect(
    Service,
    Effect.gen(function* () {
      const config = yield* Config.Service
      const agents = yield* Agent.Service
      const location = yield* Location.Service
      const global = yield* Global.Service
      const bus = yield* Bus.Service
      const program = yield* ShellProgram.Service
      const ref = Location.ref(location)
      // openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 9): at a home that stands for a folder on
      // a machine, the install's own sandbox settings alone hold, no command leaves the sandbox, none runs where it
      // can't be sandboxed, and openforge's own folders and the rest of the user's home folder can't be read.
      const context = (env?: Command["env"]) => ({
        directory: location.directory,
        worktree: location.project.directory,
        home: global.home,
        data: global.data,
        state: global.state,
        config: global.config,
        ...(options.database ? { database: options.database } : {}),
        ...(env ? { env } : {}),
      })
      const standsFor = (entries: readonly Entry[]) =>
        location.machine !== undefined || MachineServerAccess.open(entries, global)
          ? undefined
          : MachineServerAccess.home(entries, global, location.directory)
      const resolve = (entries: readonly Entry[], agent: Agent.Info | undefined, env?: Command["env"]) => {
        const home = standsFor(entries)
        const folders = MachineServerAccess.installed(global)
        const settings = home ? entries.filter((entry) => MachineServerAccess.own(entry, folders)) : entries
        const merged = Sandbox.merge(
          ...settings.flatMap((entry) => (entry.type === "document" ? [entry.info.sandbox] : [])),
          home ? undefined : agent?.sandbox,
        )
        if (!home) return Sandbox.resolve(merged, context(env))
        const policy = Sandbox.resolve(
          { ...merged, mode: merged?.mode === "read" ? "read" : "write", required: true },
          context(env),
        )
        return {
          ...policy,
          denyRead: [...new Set([...policy.denyRead, ...closed(global, [location.directory, ...policy.write])])],
        }
      }
      // The config's documents and an agent are new objects after a change, so a confinement worked out from the
      // same ones still holds.
      const confined = new Map<
        Agent.ID,
        {
          readonly entries: readonly Entry[]
          readonly agent: Agent.Info | undefined
          readonly confinement: Confinement
        }
      >()

      return Service.of({
        confinement: Effect.fn("ShellWrap.confinement")(function* (id) {
          if (location.workspaceID !== undefined) return unconfined
          const entries = yield* config.entries()
          const agent = yield* agents.get(id)
          const known = confined.get(id)
          if (known?.entries === entries && known.agent === agent) return known.confinement
          const decision = Sandbox.decide(resolve(entries, agent), options.machine)
          const confinement = standsFor(entries) ? { ...decision, sealed: true } : decision
          confined.set(id, { entries, agent, confinement })
          return confinement
        }),
        wrap: Effect.fn("ShellWrap.wrap")(function* (command, context) {
          if (context.agent === undefined || location.workspaceID !== undefined) return command
          const entries = yield* config.entries()
          if (context.unsandboxed && !standsFor(entries)) return command
          const agent = yield* agents.get(context.agent)
          const policy = resolve(entries, agent, command.env)
          const own = program.own()
          const [first, ...rest] = options.self
          const self: Sandbox.Argv = [own && own.program === first ? own.file : first, ...rest]
          const wrapped = Sandbox.wrap(policy, command.argv, self, options.machine)
          if (wrapped.type === "refuse")
            return yield* new AppProcess.AppProcessError({
              command: command.argv.join(" "),
              cause: new Error(wrapped.reason),
            })
          if (wrapped.warning) {
            yield* Effect.logWarning(wrapped.warning)
            yield* bus.publish(
              TuiEvent.ToastShow,
              { title: "Sandbox", message: wrapped.warning, variant: "warning", duration: 10_000 },
              { location: ref },
            )
          }
          if (!wrapped.sandboxed) return command
          const sandboxNote = Sandbox.note(policy)
          return { ...command, argv: wrapped.argv, denyRead: policy.denyRead, ...(sandboxNote ? { sandboxNote } : {}) }
        }),
      })
    }),
  )

/**
 * What a command at a home that stands for a folder on a machine may not read: openforge's own folders, and everything
 * in the user's home folder but the folders on the way to `keep` (the home itself, the temp and cache folders).
 */
const closed = (global: Global.Interface, keep: readonly string[]) => {
  const kept = keep.map((folder) => path.resolve(folder))
  const leads = (folder: string) => kept.some((item) => item === folder || item.startsWith(folder + path.sep))
  const visit = (folder: string): string[] =>
    readdir(folder).flatMap((name) => {
      const full = path.join(folder, name)
      if (kept.includes(full)) return []
      return leads(full) ? visit(full) : [full]
    })
  const own = MachinePlacePath.roots(global).filter((root) => !leads(path.resolve(root)))
  return [...own, ...(leads(path.resolve(global.home)) ? visit(path.resolve(global.home)) : [global.home])]
}

const readdir = (folder: string) => {
  const found = fs.statSync(folder, { throwIfNoEntry: false })
  return found?.isDirectory() ? fs.readdirSync(folder) : []
}

export const configured = (options: Options) =>
  makeLocationNode({
    service: Service,
    layer: sandboxed(options),
    deps: [Config.node, Agent.node, Location.node, Global.node, Bus.node, ShellProgram.node],
  })
