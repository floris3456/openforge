import { EOL } from "os"
import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ChatService } from "../../../services/chat-service"
import { ServiceConfig } from "../../../services/service-config"

export default Runtime.handler(
  Commands.commands.service.commands.get,
  Effect.fn("cli.service.get")(function* (input) {
    const key = Option.getOrUndefined(input.key)
    yield* ChatService.reads(key)
    process.stdout.write((yield* ServiceConfig.get(key, Option.getOrUndefined(input.name))) + EOL)
  }),
)
