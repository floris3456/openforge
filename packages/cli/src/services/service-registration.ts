export * as ServiceRegistration from "./service-registration"

import { Service, type Info } from "@opencode/client/effect/service"
import { ServiceProcess } from "@opencode/client/service-process"
import { clear, takeBack, unregister } from "@opencode/client/service-unregister"
import path from "node:path"
import { Duration, Effect, FileSystem, Schedule, Schema } from "effect"
import { HttpServer } from "effect/http"
import { NetAddress } from "effect/net"
import { OPENCODE_VERSION } from "../version"

const infoJson = Schema.fromJsonString(Service.Info)
const encodeInfo = Schema.encodeEffect(infoJson)
const decodeInfo = Schema.decodeUnknownEffect(infoJson)

export const register = Effect.fnUntraced(function* (options: {
  readonly address: NetAddress.SocketAddress
  readonly password: string
  readonly id: string
  readonly file: string
  readonly shutdown: Effect.Effect<void>
  readonly checkInterval?: Duration.Input
}) {
  const fs = yield* FileSystem.FileSystem
  const temp = options.file + "." + options.id + ".tmp"
  yield* fs.makeDirectory(path.dirname(options.file), { recursive: true })
  // openforge: a client that stops this service knows its process by it. Without it, it goes by times and by the address.
  const started = yield* Effect.promise(() => ServiceProcess.self())
  const info = {
    id: options.id,
    version: OPENCODE_VERSION,
    url: HttpServer.formatAddress(options.address),
    pid: process.pid,
    ...(started === undefined ? {} : { started }),
    password: options.password,
  }
  const encoded = yield* encodeInfo(info)
  const current = fs.readFileString(options.file).pipe(Effect.flatMap(decodeInfo))
  const owns = (found: Info) =>
    found.id === info.id &&
    found.version === info.version &&
    found.url === info.url &&
    found.pid === info.pid &&
    found.password === info.password
  yield* fs.writeFileString(temp, encoded, { mode: 0o600 }).pipe(
    // Windows rename can fail with EPERM while a contender or test polls the registration file.
    Effect.andThen(
      fs.rename(temp, options.file).pipe(Effect.retry({ times: 20, schedule: Schedule.spaced("10 millis") })),
    ),
  )
  yield* Effect.promise(() => clear(options.file)).pipe(Effect.ignoreCause)
  yield* current.pipe(
    // openforge: a client that removes the registration of the service before this one takes the file aside to read it,
    // and puts this one's back (`unregister`): one missing or cut short is gone only when it still is a second later.
    Effect.retry({ times: 4, schedule: Schedule.spaced("250 millis") }),
    // That client may have ended before it put it back.
    Effect.catch(() => Effect.promise(() => takeBack(options.file, info)).pipe(Effect.andThen(current))),
    Effect.catchCause((cause) =>
      Effect.logWarning("managed service registration check failed; shutting down", {
        cause,
        serviceID: options.id,
        servicePID: process.pid,
        registration: options.file,
      }).pipe(Effect.andThen(Effect.failCause(cause))),
    ),
    Effect.tap((found) =>
      owns(found)
        ? Effect.void
        : Effect.logWarning("managed service registration replaced; shutting down", {
            serviceID: options.id,
            servicePID: process.pid,
            registration: options.file,
            observedServiceID: found.id,
            observedServicePID: found.pid,
            observedVersion: found.version,
            observedURL: found.url,
          }),
    ),
    Effect.filterOrFail(owns),
    Effect.repeat(Schedule.spaced(options.checkInterval ?? "5 seconds")),
    Effect.ignore,
    Effect.andThen(options.shutdown),
    Effect.forkScoped,
  )
  // openforge: the port is free by then, so the next service may be registering.
  return Effect.promise(() => unregister(options.file, info)).pipe(Effect.ignoreCause)
})
