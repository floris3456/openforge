export * as ConfigQuestion from "./question.js"

import { Schema } from "effect"
import { optional } from "../schema.js"

// openforge: whether a chat's question holds the chat (the workspace's spec docs/specs/questions-dont-block.md).
export class Info extends Schema.Class<Info>("Config.Question")({
  wait: Schema.Literals(["background", "always"]).pipe(optional).annotate({
    description:
      'How long a chat\'s question holds the chat (default: "background"). "background": until it is answered, or until a subagent or background shell command of the chat ends; the question then stays shown and its answer reaches the chat as a message. "always": until it is answered. While CLIProxyPacer says that chats keep going (`memory.keep_going`), "background" holds the chat not at all.',
  }),
}) {}
