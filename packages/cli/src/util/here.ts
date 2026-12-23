import { Service } from "@opencode/client/effect/service"
import { ClientError, isMachineNotFoundError, isServiceUnavailableError, OpenCode } from "@opencode/client/promise"
import { Effect, Result } from "effect"
import { EOL, hostname } from "node:os"
import type { ServerConnection } from "../services/server-connection"
import { PlainError } from "./error"

// openforge: the folder a command runs in, as the service it talks to names it. A CLI on one of the service's machines (a
// computer that reaches the service on another one, as TheorySnap's box reaches its service through a tunnel) names its
// folders on that machine (`devbox:/root/x`); named by their bare path, the service looked for them on its own disk
// (17 Dec 2026: `openforge cpp` in the box answered 500 on `/root/theorysnap`).
//
// Whichever shell runs it, the name comes from the record the machine's worker leaves in the user's home there
// (`WorkerRecord`), and only once the service confirms that this very worker serves the machine of that name: another
// service's record, a machine since removed, renamed or moved to another computer, never names it. A service without
// that answer (an earlier release) leaves OPENFORGE_MACHINE, which the worker gives every process it starts.
//
// Only for what the CLI sends the service; a file the CLI reads itself stays on its own disk.

export const MACHINE_VARIABLE = "OPENFORGE_MACHINE"

/** A machine's name as the service's machines take it (core's `MachinePlacePath`): never `local`. */
const NAME = /^[a-z][a-z0-9-]{1,62}$/
const ON_MACHINE = /^[a-z][a-z0-9-]{1,62}:\//

/** Whether `directory` is named on a machine (`devbox:/root/x`). */
export const onMachine = (directory: string) => ON_MACHINE.test(directory) && !directory.startsWith("local:")

type Server = Pick<ServerConnection.Resolved, "endpoint" | "service" | "standalone" | "hostname">

/** The machine OPENFORGE_MACHINE names; undefined for none or a name no machine can have. */
export function variable(env: NodeJS.ProcessEnv = process.env) {
  const name = env[MACHINE_VARIABLE]?.trim()
  return name && name !== "local" && NAME.test(name) ? name : undefined
}

/** `directory` on the machine `name`; as it is without one, or when it is already named on a machine. */
export function on(name: string | undefined, directory: string = process.cwd()) {
  if (!name || onMachine(directory) || !directory.startsWith("/")) return directory
  return `${name}:${directory}`
}

/** What `server` calls the computer this command runs on; undefined when it is none of its machines. */
export const machine = Effect.fn("cli.here.machine")(function* (server: Server) {
  const named = variable()
  // A server this computer runs opens its folders as they are. One only found through its registration may still be
  // another computer's (a shared home), so a shell a worker started asks it.
  if (server.standalone || (server.service && !named)) return undefined
  const { WorkerRecord } = yield* Effect.promise(() => import("@opencode/server/worker-record"))
  const records = WorkerRecord.read()
  if (records.length === 0) return named
  const client = OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) })
  const asked = [...new Map(records.map((record) => [`${record.service} ${record.machine}`, record])).values()]
  const answers = yield* Effect.forEach(
    asked,
    (record) =>
      Effect.tryPromise({
        try: (signal) =>
          client.experimental.machine.worker({ name: record.machine, service: record.service }, { signal }),
        catch: (cause) => cause,
      }).pipe(
        // Read again: a worker the question started has only now left its record.
        Effect.map((worker) => WorkerRecord.read().some((found) => found.instance === worker.instance)),
        Effect.result,
        Effect.map((result) => ({ machine: record.machine, result })),
      ),
    { concurrency: "unbounded" },
  )
  const found = answers.find((answer) => Result.isSuccess(answer.result) && answer.result.success)
  if (found) return found.machine
  const failures = answers.flatMap((answer) => (Result.isFailure(answer.result) ? [answer.result.failure] : []))
  const down = failures.find(isServiceUnavailableError)
  if (down) return yield* Effect.fail(new PlainError(`${place(server)} and can't open folders here: ${down.message}`))
  return failures.every(isMachineNotFoundError) ? undefined : named
})

/**
 * `directory` (by default the one the command runs in) as `server` names it. When nothing says which of its machines
 * this is and the server runs on another computer, a folder it can't open fails with one line that says so.
 */
export const here = Effect.fn("cli.here")(function* (server: Server, directory: string = process.cwd()) {
  if (on("machine", directory) === directory) return directory
  const name = yield* machine(server)
  if (name) return on(name, directory)
  if (!server.hostname || server.hostname === hostname()) return directory
  const client = OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) })
  const opened = yield* Effect.tryPromise({
    try: (signal) => client.location.get({ location: { directory } }, { signal }),
    catch: (cause) => cause,
  }).pipe(Effect.result)
  if (Result.isSuccess(opened)) {
    process.stderr.write(`Note: ${place(server)}; ${directory} is the folder there, not the one here.${EOL}`)
    return directory
  }
  // The command's own request says that the server is gone.
  if (opened.failure instanceof ClientError && opened.failure.reason === "Transport") return directory
  return yield* Effect.fail(
    new PlainError(
      `${place(server)} and can't open ${directory} there, and nothing here says which of its machines this computer is: its worker leaves that in this user's home when it first runs here.`,
    ),
  )
})

const place = (server: Server) =>
  `The server at ${server.endpoint.url} runs on ${server.hostname ?? "another computer"}`
