import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ChatService } from "../../../services/chat-service"
import { ServiceConfig } from "../../../services/service-config"

export default Runtime.handler(
  Commands.commands.service.commands.unset,
  Effect.fn("cli.service.unset")(function* (input) {
    yield* ChatService.changes(input.key)
    yield* ServiceConfig.unset(input.key, Option.getOrUndefined(input.name))
  }),
)
