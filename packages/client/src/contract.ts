import { ClientApi as Api } from "@opencode/protocol/client"
import { EventGroup, isOpenCodeEventType, OpenCodeEvent } from "@opencode/protocol/groups/event"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"

export { clientNamespace, effectOmitEndpoints, groupNames, promiseOmitEndpoints } from "@opencode/protocol/client"

// openforge (workspace task 2eq75cc9ak9k): a newer service sends event types this client was built without. They decode
// to their type alone, so that `client.ts` can pass over them; a type it knows still has to decode in full.
const NewerEvent = Schema.Struct({
  type: Schema.String.check(
    Schema.makeFilter((type) => !isOpenCodeEventType(type), { expected: "an event type this client doesn't know" }),
  ),
})
const subscribe = EventGroup.endpoints["event.subscribe"]

/** The client's API, whose event stream also lets {@link NewerEvent} through; no generated type names it. */
export const ClientApi = Api.add(
  HttpApiGroup.make(EventGroup.identifier).add(
    HttpApiEndpoint.get(subscribe.identifier, subscribe.path, {
      query: subscribe.query,
      success: HttpApiSchema.StreamSse({ data: Schema.Union([OpenCodeEvent, NewerEvent]) }),
    }),
  ),
) as unknown as typeof Api
