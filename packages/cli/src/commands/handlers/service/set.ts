import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ChatService } from "../../../services/chat-service"
import { ServiceConfig } from "../../../services/service-config"

export default Runtime.handler(
  Commands.commands.service.commands.set,
  Effect.fn("cli.service.set")(function* (input) {
    yield* ChatService.changes(input.key)
    yield* ServiceConfig.set(input.key, input.value, Option.getOrUndefined(input.nestedValue))
  }),
)
