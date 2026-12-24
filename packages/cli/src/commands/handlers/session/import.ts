import { isConflictError, OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Session } from "@opencode/schema/session"
import { Effect, Option, Schema } from "effect"
import { EOL } from "node:os"
import path from "node:path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServerConnection } from "../../../services/server-connection"
import { enterFolder } from "../../../session-target"
import { here, onMachine } from "../../../util/here"

export default Runtime.handler(
  Commands.commands.session.commands.import,
  Effect.fn("cli.session.import")(function* (input) {
    const text = yield* Effect.tryPromise({
      try: () =>
        input.file.startsWith("http://") || input.file.startsWith("https://")
          ? fetch(input.file).then((response) => {
              if (!response.ok) throw new Error(`Failed to fetch session data: ${response.statusText}`)
              return response.text()
            })
          : Bun.file(input.file).text(),
      catch: (cause) =>
        new Error(`Failed to read session data: ${cause instanceof Error ? cause.message : String(cause)}`),
    })
    // The server validates the transcript, including exports written by earlier releases.
    const data = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json)))(
      text,
    )
    const server = yield* ServerConnection.resolve()
    const client = OpenCode.make({
      baseUrl: server.endpoint.url,
      headers: Service.headers(server.endpoint),
    })
    const directory = yield* here(server, path.resolve(Option.getOrElse(input.directory, () => process.cwd())))
    const folder = yield* Effect.promise(() => client.location.get({ location: { directory } }))
    const enter = onMachine(folder.directory)
    // A chat is placed at the service's home and enters a folder on a machine from there (`enterFolder`).
    const location = enter ? yield* Effect.promise(() => client.location.get()) : folder
    const response = yield* Effect.promise(() =>
      fetch(new URL("/api/experimental/session/import", server.endpoint.url), {
        method: "POST",
        headers: { ...Service.headers(server.endpoint), "content-type": "application/json" },
        body: JSON.stringify({
          ...data,
          location: { directory: location.directory },
        }),
      }),
    )
    if (response.status === 409) {
      const conflict: unknown = yield* Effect.promise(() => response.json().catch(() => undefined))
      // openforge: not the session is here already but one of its messages, in another one.
      const id = Schema.is(Schema.Struct({ id: Schema.String }))(data.info) ? data.info.id : undefined
      if (isConflictError(conflict) && conflict.resource !== undefined && conflict.resource !== id)
        return yield* Effect.fail(new Error(conflict.message))
      process.stderr.write(`Session already exists${EOL}`)
      return
    }
    if (!response.ok) yield* Effect.fail(new Error(`Failed to import session: ${response.statusText}`))
    const imported = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ data: Session.Info })))(
      yield* Effect.promise(() => response.text()),
    )
    if (enter) yield* Effect.tryPromise(() => enterFolder(client, imported.data.id, folder.directory))
    process.stdout.write(`Imported session: ${imported.data.id}${EOL}`)
  }),
)
