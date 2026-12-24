import { LanguageModel } from "@opencode/ai/effect"
import { ChatCompletions, Messages } from "@opencode/ai/apis"
import { OpenAICompatibleResponses } from "@opencode/ai/openforge"

interface Host {
  readonly provider?: string
  readonly baseURL?: string
}

// A model by the API it speaks, on whatever provider a test names, without a credential.

export const messagesModel = (id: string, host: Host = {}) =>
  LanguageModel.make({
    id,
    provider: host.provider ?? "anthropic",
    api: Messages.with({ baseURL: host.baseURL ?? "https://api.anthropic.com/v1", metadataKey: "anthropic" }),
  })

export const chatModel = (id: string, host: Host = {}) =>
  LanguageModel.make({
    id,
    provider: host.provider ?? "openai",
    api: ChatCompletions.with({ baseURL: host.baseURL ?? "https://api.openai.com/v1", metadataKey: "openai" }),
  })

export const responsesModel = (id: string, host: Host = {}) =>
  LanguageModel.make({
    id,
    provider: host.provider ?? "openai-compatible",
    api: OpenAICompatibleResponses.api.with({
      baseURL: host.baseURL ?? "https://responses.test/v1",
      metadataKey: host.provider ?? "openai-compatible",
    }),
  })
