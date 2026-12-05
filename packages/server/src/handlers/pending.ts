import { Form } from "@opencode/core/form"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Permission } from "@opencode/core/permission"
import { Context, Effect } from "effect"

/**
 * `permission.request.list` and `form.list` in the `server.experimental` group: what waits on the person in every
 * instance the service holds, a Location's default one and its sessions' own alike, in one read each. Nothing is built:
 * a permission request waits only in a running instance, and a stored open question is shown again where its session
 * is, which builds that Location.
 */
export const makePending = Effect.gen(function* () {
  const locations = yield* LocationServiceMap.Service
  const held = Effect.flatMap(locations.keys, (refs) =>
    Effect.forEach(refs, (ref) => locations.cachedContexts(ref), { concurrency: "unbounded" }),
  ).pipe(Effect.map((contexts) => contexts.flat()))

  return {
    permissions: Effect.gen(function* () {
      const lists = yield* Effect.forEach(yield* held, (context) => Context.get(context, Permission.Service).list(), {
        concurrency: "unbounded",
      })
      return { data: lists.flat() }
    }).pipe(Effect.scoped),
    forms: Effect.gen(function* () {
      const lists = yield* Effect.forEach(yield* held, (context) => Context.get(context, Form.Service).list(), {
        concurrency: "unbounded",
      })
      return { data: lists.flat().filter((form) => form.sessionID !== "global") }
    }).pipe(Effect.scoped),
  }
})
