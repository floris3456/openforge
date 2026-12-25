import { FileSystem } from "@opencode/core/filesystem"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { MachineCommand } from "@opencode/core/machine/command"
import { MachinePlace } from "@opencode/core/machine/place"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { LocationNotFoundError, LocationUnavailableError, InvalidRequestError } from "@opencode/protocol/errors"
import { Effect, Layer, Schema } from "effect"
import { HttpServerRequest } from "effect/http"
import { HttpApiMiddleware } from "effect/http-api"
import { missingSession } from "./handlers/session-error"

export type LocationServices = Layer.Success<ReturnType<(typeof LocationServiceMap.Service)["get"]>>

export class LocationMiddleware extends HttpApiMiddleware.Service<LocationMiddleware, { provides: LocationServices }>()(
  "@opencode/HttpApiLocation",
  { error: [LocationNotFoundError, LocationUnavailableError] },
) {}

/** Every route that opens a folder answers one that is missing, can't be read or can't be reached through this. */
export function locationErrors<A, E, R>(effect: Effect.Effect<A, E, R>) {
  return effect.pipe(
    Effect.catchIf(
      (error): error is Extract<E, FileSystem.DirectoryNotFoundError | Location.UnavailableError> =>
        error instanceof FileSystem.DirectoryNotFoundError || error instanceof Location.UnavailableError,
      (error) => Effect.fail(locationError(error)),
    ),
  )
}

/**
 * openforge: an open folder outlives its machine's link, so a route may still find the machine gone under it: answered
 * as a folder that can't be opened is.
 */
export const machineLost =
  (ref: Location.Ref) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchDefect((defect) => {
        const lost = MachineCommand.unreachable(defect)
        return lost ? Effect.fail(locationError(MachinePlace.unreached(ref)(lost))) : Effect.die(defect)
      }),
    )

function locationError(error: FileSystem.DirectoryNotFoundError | Location.UnavailableError) {
  if (error instanceof Location.UnavailableError)
    return new LocationUnavailableError({
      location: { directory: error.directory },
      message: error.message,
      reason: error.reason,
      ...(error.machine ? { machine: error.machine } : {}),
    })
  return new LocationNotFoundError({
    location: { directory: error.directory },
    message: `Location not found: ${error.directory}`,
  })
}

export function response<A, E, R>(data: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const location = yield* Location.Service
    return {
      // openforge: a Location on a machine answers with its paths named on the machine (`devbox:/root/x`).
      location: Location.named(location),
      data: yield* data,
    }
  })
}

const decodeSessionID = Schema.decodeUnknownEffect(Session.ID)

export const sessionInfo = Effect.fnUntraced(function* (sessions: Session.Interface, sessionID: unknown) {
  const id = yield* decodeSessionID(sessionID).pipe(
    Effect.mapError(() => new InvalidRequestError({ message: "Invalid session ID", field: "sessionID" })),
  )
  return yield* sessions.get(id).pipe(Effect.catchTag("Session.NotFoundError", missingSession))
})

export function requestRef(request: HttpServerRequest.HttpServerRequest, fallback = process.cwd()): Location.Ref {
  const query = new URL(request.url, "http://localhost").searchParams
  const directory =
    query.get("location[directory]") ||
    (request.headers["x-opencode-directory"] ? decode(request.headers["x-opencode-directory"]) : fallback)
  return Location.Ref.make({
    directory: AbsolutePath.make(directory),
  })
}

function decode(input: string) {
  try {
    return decodeURIComponent(input)
  } catch {
    return input
  }
}

export const layer = Layer.effect(
  LocationMiddleware,
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    return LocationMiddleware.of((effect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const ref = requestRef(request)
        return yield* effect.pipe(Effect.provide(locations.get(ref)), locationErrors, machineLost(ref))
      }),
    )
  }),
)
