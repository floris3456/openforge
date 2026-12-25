export * as ConfigPush from "./push.js"

import { Schema } from "effect"
import { optional } from "../schema.js"

export class Info extends Schema.Class<Info>("Config.Push")({
  relays: Schema.String.pipe(Schema.Array, optional).annotate({
    description:
      "The notification relays a phone's callback URL may be on, as HTTPS origins such as https://relay.example.ts.net; replaces the default, Anomaly's production and dev relays. Read from global config only",
  }),
}) {}
