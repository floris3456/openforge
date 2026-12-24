// openforge: what its core reads of this package beyond the public surface. Upstream keeps these inside; one door for
// them says what a change of theirs touches here.
export { applyCachePolicy } from "./cache-policy.js"
export { AnthropicMessages } from "./protocols/anthropic-messages.js"
export { BedrockConverse } from "./protocols/bedrock-converse.js"
export { OpenAICompatibleResponses } from "./protocols/openai-compatible-responses.js"
export { ProviderShared } from "./protocols/shared.js"
export { classifyProviderFailure } from "./provider-error.js"
export { StartBinding } from "./protocols/start-binding.js"
export { claudeVersion } from "./protocols/utils/claude-model.js"
export { Framing } from "./route/framing.js"
export { composeMiddleware, RequestExecutor } from "./route/executor.js"
export type {
  CheckpointRequest,
  CompactionRequest,
  EndpointCompactOptions,
  TriggerCompactOptions,
} from "./route/client.js"
export * as EventLoop from "./utils/event-loop.js"

import { internal } from "./api-internal.js"
import { LanguageModel } from "./schema/index.js"

/** The wire protocol a model's API speaks. */
export const protocolOf = (model: LanguageModel): string => internal(model.api).protocol.id

/** The base URL a model's requests go to; undefined where its API makes it from the environment or the model's ID. */
export const baseURLOf = (model: LanguageModel): string | undefined => {
  const { baseURL } = internal(model.api)
  return typeof baseURL === "string" ? baseURL : undefined
}

/** `model` at another base URL, with the same API and credential. */
export const withBaseURL = <Model extends LanguageModel>(model: Model, baseURL: string): Model =>
  LanguageModel.update(model, { api: internal(model.api).with({ baseURL }), auth: model.auth }) as Model
