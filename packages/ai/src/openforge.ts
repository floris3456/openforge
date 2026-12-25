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

import { httpApi, view } from "./api-internal.js"
import type { LanguageModel } from "./schema/index.js"

/** The wire protocol a model's API speaks; the API's name where it runs its requests itself (`Api.make`). */
export const protocolOf = (model: LanguageModel): string => httpApi(model)?.protocol.id ?? model.api.name

/** The base URL a model's requests go to; undefined where its API makes it from the environment or the model's ID. */
export const baseURLOf = (model: LanguageModel): string | undefined => {
  const baseURL = httpApi(model)?.baseURL
  return typeof baseURL === "string" ? baseURL : undefined
}

/** `model` at another base URL, with the same API and credential. */
export const withBaseURL = <Model extends LanguageModel>(model: Model, baseURL: string): Model => {
  const api = httpApi(model)
  return api === undefined ? model : { ...model, api: view(api.with({ baseURL }), model.id) }
}
