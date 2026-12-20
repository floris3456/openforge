export * as SessionEnter from "./enter.js"

import { Global } from "@opencode/util/global"
import { Config } from "../config.js"
import { Git } from "../git.js"
import { MachineServerAccess } from "../machine/server-access.js"
import { Effect, Option } from "effect"
import { Environments } from "../environment/environments.js"
import { Environment } from "../environment/index.js"
import { EnvironmentPath } from "../environment/path.js"
import { FileAccess } from "../file-access.js"
import { MachineCommand } from "../machine/command.js"
import { Machines } from "../machine/machines.js"
import { PacerEndpoint } from "../pacer/endpoint.js"
import type { Permission } from "../permission.js"
import type { AbsolutePath } from "../schema.js"
import { EnterRefusedError, type NotFoundError } from "./error.js"
import type { SessionPlace } from "./place.js"
import { SessionPlaceProject } from "./place-project.js"

// openforge (workspace spec `docs/specs/enter-remote-folder.md`, section 2): what `enter` and `leave` check and say,
// for the agent's tools and the person's /enter and /leave alike. Nothing changes before the machine and the folder
// are checked; the caller records the place.

/** How long `enter` waits for a machine that isn't connected to answer. */
const REACH = "10 seconds"

export interface Entered {
  readonly inside: SessionPlace.Inside
  /** The folder as the agent writes it: `devbox:/root/app`. */
  readonly place: string
  readonly content: string
}

/**
 * Checks a folder to enter: `machine:/path`, `machine:~/path`, or a path relative to the folder the chat is in.
 * `authorize` approves the folder before it is probed, as the agent's tools do.
 */
export const check = Effect.fn("SessionEnter.check")(function* (input: {
  readonly folder: string
  readonly home: AbsolutePath
  readonly where: SessionPlace.Inside | undefined
  readonly authorize?: (
    target: FileAccess.Target,
  ) => Effect.Effect<void, Permission.Error | NotFoundError>
}) {
  const access = yield* FileAccess.Service
  const environments = yield* Environments.Service
  const refuse = (message: string) => new EnterRefusedError({ message })
  const still = input.where ? `you are still in ${input.where.machine}:${input.where.folder}` : "you are still home"
  const text = input.folder.trim()
  if (text === "") return yield* refuse("Name the folder: machine:/path.")
  const named = EnvironmentPath.parse(text)
  const machine = named?.environment ?? (input.where ? Environment.ID.make(input.where.machine) : Environment.localID)
  if (machine === Environment.localID)
    return yield* refuse(
      `enter takes a folder on another machine, written machine:/path. To come back to your home ${input.home}, use leave.`,
    )
  if (!(yield* environments.has(machine)))
    return yield* refuse(`${machine} isn't a machine of this service: add it with \`openforge machine add\`.`)
  const system = yield* reach(machine).pipe(
    Effect.mapError((error) => refuse(`${machine} can't be reached (${reason(error)}). Nothing changed; ${still}.`)),
  )

  const target = yield* access.resolve({ path: text, kind: "directory" })
  if (input.authorize) yield* input.authorize(target)
  const missing = refuse(`No such folder on ${machine}: ${target.absolute}.`)
  const type = yield* Environment.typeFollowing(target.environment.files, target.absolute).pipe(
    Effect.catchTag("Environment.NotFound", () => Effect.fail(missing)),
  )
  if (type !== "directory") return yield* missing

  const place = EnvironmentPath.format(machine, target.absolute)
  const refreshed = yield* refresh(input.home, place)
  // Section 5: the folder's CLIProxyPacer project, said in the result only where the service talks to CLIProxyPacer.
  const project = yield* SessionPlaceProject.resolve(machine, target.absolute)
  const endpoint = Option.getOrUndefined(yield* Effect.serviceOption(PacerEndpoint.Service))
  const pacer = endpoint !== undefined && (yield* endpoint.get()) !== undefined
  const about = [
    [systemName(system.os), system.arch && archName(system.arch)].filter(Boolean).join(" "),
    system.shell ?? target.environment.shell,
  ]
    .filter(Boolean)
    .join(", ")
  return {
    inside: { machine, folder: target.absolute, ...(project ? { project } : {}) },
    place,
    content: [
      `Entered ${place}${about ? ` (${about})` : ""}.`,
      "From your next step every tool works there: files, search, shell, background commands, terminals and Code Mode's files.",
      "Its instructions, skills and agents follow.",
      ...(pacer ? [SessionPlaceProject.said(project)] : []),
      `Each result inside starts with [${machine}].`,
      `Use leave to return home to ${input.home}.`,
      ...(refreshed ? [refreshed] : []),
    ].join(" "),
  } satisfies Entered
})

/** What `leave` says, from the folder the chat was in; undefined place when it was already home. */
export const left = (home: AbsolutePath, where: SessionPlace.Inside | undefined) =>
  where
    ? [
        `Left ${where.machine}:${where.folder}.`,
        `You are home in ${home}, with its instructions, skills and agents again.`,
        "Background commands started there keep running; their output still reaches you.",
      ].join(" ")
    : `You are already home in ${home}.`

/**
 * Spec section 9: entering the folder a home stands for fetches the home's own files (its instructions and agents)
 * again, when the home is a git checkout of that folder's repository. A fetch that fails leaves them as they were, and
 * says so; undefined when there was nothing to fetch or it went well.
 */
const refresh = Effect.fnUntraced(function* (home: AbsolutePath, place: string) {
  const config = yield* Config.Service
  const global = yield* Global.Service
  const git = yield* Git.Service
  if (MachineServerAccess.home(yield* config.entries(), global, home)?.place !== place) return undefined
  const repository = yield* git.repo.discover(home)
  if (!repository) return undefined
  const branch = yield* git.history.branch(repository)
  if (!branch) return undefined
  return yield* git.sync.fetchBranch(repository, { branch }).pipe(
    Effect.andThen(git.sync.checkoutRemoteBranch(repository, { branch })),
    Effect.as(undefined),
    Effect.timeout("30 seconds"),
    Effect.catch((error) =>
      Effect.succeed(
        `Its home's own files couldn't be fetched again (${firstLine(error)}); they stay as they were.`,
      ),
    ),
  )
})

const firstLine = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split("\n").find((line) => line.trim() !== "") ?? "failed"

interface System {
  readonly os?: string
  readonly arch?: string
  readonly shell?: string
}

// The machine's system, chip and shell, from the hello of its link: a machine that doesn't answer is refused.
const reach = Effect.fnUntraced(function* (machine: Environment.ID) {
  const machines = yield* Machines.Service
  const commands = yield* MachineCommand.Service
  return yield* Effect.gen(function* (): Effect.fn.Return<System, unknown> {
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
})

const reason = (error: unknown) => {
  if (error instanceof MachineCommand.Unreachable) return error.reason
  if (error instanceof Error) return error.message
  return String(error)
}

const systemName = (os: string | undefined) =>
  os === undefined ? undefined : (({ linux: "Linux", darwin: "macOS", win32: "Windows" }) as Record<string, string>)[os] ?? os

const archName = (arch: string) => (({ x64: "x86_64", ia32: "x86" }) as Record<string, string>)[arch] ?? arch
