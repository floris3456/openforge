import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Effect, Option } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServerConnection } from "../../../services/server-connection"
import { errorMessage } from "../../../util/error"

// The workspace's spec session-move.md: a session moved to another service is exported here, imported there, and only
// once that service holds it archived here with where it went, so one copy runs: an archived session takes no board
// news. Anything short of that changes nothing here.
export default Runtime.handler(
  Commands.commands.session.commands.move,
  Effect.fn("cli.session.move")((input) =>
    Effect.gen(function* () {
      const server = yield* ServerConnection.resolve()
      const here = { url: server.endpoint.url, headers: Service.headers(server.endpoint) ?? {} }
      const password = process.env.OPENFORGE_TARGET_PASSWORD ?? process.env.OPENCODE_PASSWORD
      const there = {
        url: input.to,
        headers: password
          ? { authorization: "Basic " + Buffer.from("opencode:" + password).toString("base64") }
          : ({} as Record<string, string>),
      }
      const id = input.sessionID

      const flags = yield* read<{ data?: Record<string, boolean> }>(here, "/api/experimental/flag")
      if (flags.data?.session_move !== true)
        return yield* Effect.fail(new Error("session move is off on this service: turn on the flag session_move"))
      const active = yield* read<{ data?: Record<string, unknown> }>(here, "/api/session/active")
      if (active.data?.[id]) return yield* Effect.fail(new Error(`Session ${id} is at work: move it once it is idle`))
      const info = (yield* read<{ data: SessionRead }>(here, `/api/session/${id}`)).data
      if (info.time.archived)
        return yield* Effect.fail(new Error(`Session ${id} is archived here: unarchive it first if it should move`))

      const client = OpenCode.make({ baseUrl: here.url, headers: here.headers })
      const data = yield* Effect.tryPromise({
        try: () => client.experimental.session.export({ sessionID: id }),
        catch: (cause) => cause,
      })
      const directory = Option.getOrElse(input.directory, () => info.location.directory)
      const imported = yield* call(there, "POST", "/api/experimental/session/import", {
        ...data,
        location: { directory },
      })
      if (imported.status === 409)
        return yield* Effect.fail(
          new Error(`${input.to} already holds session ${id}: settle that copy first; nothing changed here`),
        )
      if (!imported.ok)
        return yield* Effect.fail(
          new Error(`${input.to} refused the import (${imported.status}); nothing changed here`),
        )
      // the target's confirmation: it reads the session back
      const held = yield* call(there, "GET", `/api/session/${id}`)
      if (!held.ok)
        return yield* Effect.fail(new Error(`${input.to} does not read session ${id} back; nothing changed here`))

      const archived = yield* call(here, "PATCH", `/api/session/${id}`, {
        archived: true,
        metadata: { ...info.metadata, moved: { to: input.to, directory, at: Date.now() } },
      })
      if (!archived.ok)
        return yield* Effect.fail(
          new Error(`Moved to ${input.to}, but archiving it here failed (${archived.status}): archive it by hand`),
        )
      process.stdout.write(`Moved session ${id} to ${input.to} (${directory}); the original here is archived.${EOL}`)
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          process.stderr.write(errorMessage(error) + EOL)
          process.exitCode = 1
        }),
      ),
    ),
  ),
)

type SessionRead = {
  time: { archived?: number }
  location: { directory: string }
  metadata?: Record<string, unknown>
}
type Side = { url: string; headers: Record<string, string> }

const call = (side: Side, method: string, route: string, body?: unknown) =>
  Effect.tryPromise({
    try: () =>
      fetch(new URL(route, side.url), {
        method,
        headers: { ...side.headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(60_000),
      }),
    catch: (cause) => new Error(`${side.url} could not be reached (${errorMessage(cause)}); nothing changed here`),
  })

const read = <T>(side: Side, route: string) =>
  Effect.gen(function* () {
    const response = yield* call(side, "GET", route)
    if (!response.ok) return yield* Effect.fail(new Error(`GET ${route}: ${response.status} ${response.statusText}`))
    return (yield* Effect.promise(() => response.json())) as T
  })
