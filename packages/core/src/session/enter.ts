export * as SessionEnter from "./enter.js"

import { Effect, Option, Schema } from "effect"
import { Environments } from "../environments.js"
import { Environment } from "../environment/index.js"
import { EnvironmentPath } from "../environment/path.js"
import { FileAccess } from "../file-access.js"
import { MachineCommand } from "../machine/command.js"
import { Machines } from "../machine/machines.js"
import { PacerEndpoint } from "../pacer/endpoint.js"
import type { Permission } from "../permission.js"
import type { AbsolutePath } from "../schema.js"
import { EnterRefusedError, type NotFoundError } from "./error.js"
import { SessionHomeRefresh } from "./home-refresh.js"
import type { SessionPlace } from "./place.js"
import { SessionPlaceProject } from "./place-project.js"
import type { SessionSchema } from "./schema.js"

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
  readonly sessionID: SessionSchema.ID
  readonly folder: string
  readonly home: AbsolutePath
  readonly where: SessionPlace.Inside | undefined
  readonly authorize?: (
    target: FileAccess.Target,
  ) => Effect.Effect<void, Environment.Failed | Permission.Error | NotFoundError>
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
    Effect.mapError((error) =>
      refuse(
        error instanceof Unanswered
          ? `${machine} hasn't answered yet (${REACH}). Nothing changed; ${still}. Try again in a moment.`
          : `${machine} can't be reached (${reason(error)}). Nothing changed; ${still}.`,
      ),
    ),
  )

  const target = yield* access.resolve({ path: text, kind: "directory" })
  if (input.authorize) yield* input.authorize(target)
  const missing = refuse(`No such folder on ${machine}: ${target.absolute}.`)
  const type = yield* Environment.typeFollowing(target.environment.files, target.absolute).pipe(
    Effect.catchTag("Environment.NotFound", () => Effect.fail(missing)),
  )
  if (type !== "directory") return yield* missing

  const place = EnvironmentPath.format(machine, target.absolute)
  const homes = yield* SessionHomeRefresh.Service
  const refreshed = yield* homes.enter(machine, input.sessionID)
  // Section 5: the folder's CLIProxyPacer project, said in the result only where the service talks to CLIProxyPacer.
  const project = yield* SessionPlaceProject.resolve(machine, target.absolute)
  const endpoint = Option.getOrUndefined(yield* Effect.serviceOption(PacerEndpoint.Service))
  const pacer = endpoint !== undefined && (yield* endpoint.get()) !== undefined
  const about = [
    [systemName(system.os), system.arch && archName(system.arch)].filter(Boolean).join(" "),
    system.shell ?? (yield* Environment.shell(target.environment).pipe(Effect.orElseSucceed(() => undefined))),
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

interface System {
  readonly os?: string
  readonly arch?: string
  readonly shell?: string
}

/** The machine neither answered nor refused in time: its first try still runs, and goes on behind the refusal. */
class Unanswered extends Schema.TaggedError<Unanswered>()("SessionEnter.Unanswered", {}) {}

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
      orElse: (): Effect.Effect<never, unknown> => {
        const state = commands.state(machine)
        return Effect.fail(state?._tag === "Reconnecting" ? new Error(state.reason) : new Unanswered())
      },
    }),
  )
})

const reason = (error: unknown) => {
  if (error instanceof MachineCommand.Unreachable) return error.reason
  if (error instanceof Error) return error.message
  return String(error)
}

const systemName = (os: string | undefined) =>
  os === undefined
    ? undefined
    : (({ linux: "Linux", darwin: "macOS", win32: "Windows" } as Record<string, string>)[os] ?? os)

const archName = (arch: string) => (({ x64: "x86_64", ia32: "x86" }) as Record<string, string>)[arch] ?? arch
