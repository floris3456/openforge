import { Effect } from "effect"
import { Api } from "../api.js"
import { httpApi, view } from "../api-internal.js"
import { statelessResponses } from "../providers/open-responses-options.js"
import type { LanguageModel, LLMRequest } from "../schema/index.js"
import type { CompactOperation } from "../route/client.js"
import { Protocol } from "../route/protocol.js"
import type { ToolUpdateEncoding } from "../tool-updates.js"
import { OpenAIFreeform } from "./openai-freeform.js"
import { OpenAIResponses } from "./openai-responses.js"
import { OpenResponses } from "./open-responses.js"
import { ProviderShared } from "./shared.js"
import { StartBinding } from "./start-binding.js"
import { ResponsesCompaction } from "./utils/responses-compaction.js"

// openforge: the Responses API as an endpoint the config names as compatible serves it (`openaiCompatible().responses`),
// CLIProxyPacer's among them: Open Responses, with tool changes where they happened and `/compact`.

// A tool added, changed or removed mid-chat goes as OpenAI's `additional_tools` item where it happened, the tools the
// chat began with staying in `tools` (`OpenAIResponses`, `toolUpdates`), for the models that take it by their version.
// Any other model's changes fold into `tools`, as Open Responses does.
const toolUpdates = {
  kinds: ["add", "remove", "replace"],
  declarable: (tool) => tool.type !== "tool" || tool.native === undefined,
  defaults: (model) => (StartBinding.maker(model.id) === "openai" ? ["add", "remove", "replace"] : []),
} satisfies ToolUpdateEncoding

// Open Responses' own adapter, as `OpenResponses.fromRequest` lowers a turn, with the tool changes of one request.
const turnAdapter = (request: LLMRequest): OpenResponses.ProviderAdapter => ({
  id: "open-responses",
  name: "Open Responses",
  lowerToolChanges: OpenAIResponses.toolChangeLowering(request.tools.length > 0, OpenAIFreeform.tools(request)),
  // A chat's next request begins with the bytes of its last one, across an update too: a call with a status or an image
  // with a detail its earlier requests lacked costs every running chat its cache, and GPT from 6.2 its reasoning.
  plainReplay: true,
})

const protocol = Protocol.make({
  ...OpenResponses.protocol,
  body: { from: (request) => OpenResponses.fromRequestWithAdapter(request, turnAdapter(request)) },
  toolUpdates,
})

export const api = Api.http({
  name: "responses",
  kind: "language",
  protocol,
  path: OpenResponses.PATH,
  transport: OpenResponses.httpTransport,
})

const lowerTools = (request: LLMRequest) =>
  OpenResponses.lowerTools(
    ProviderShared.flattenTools(request.tools),
    turnAdapter(request),
    OpenAIFreeform.tools(request),
  )
const identity = { id: "open-responses", name: "Open Responses" }
// Tool changes stay where the turn has them, so the summary's request begins with the turn's bytes.
const placed = { place: true }
const compactEndpoint = ResponsesCompaction.make(
  identity,
  lowerTools,
  undefined,
  (request) => OpenResponses.lowerConversation(request, turnAdapter(request)),
  placed,
)
const systemPartsEndpoint = ResponsesCompaction.make(
  identity,
  lowerTools,
  undefined,
  (request) => {
    // As a Messages turn has them: one system block per part with text.
    const parts = request.system.filter((part) => part.text.length > 0)
    return OpenResponses.lowerConversation({ ...request, system: [] }, turnAdapter(request)).pipe(
      Effect.map((native) =>
        parts.length === 0
          ? native
          : {
              ...native,
              input: [
                {
                  type: "message",
                  role: "system",
                  content: parts.map((part) => ({ type: "input_text", text: part.text })),
                },
                ...native.input,
              ],
            },
      ),
    )
  },
  placed,
)

/**
 * `POST <endpoint>/compact` (spec cliproxypacer-server-summaries): upstream's `ResponsesCompaction` over the lowering a
 * turn of this API gets (`OpenResponses.fromRequest`, which flattens toolsets), so its conversation, instructions and
 * tools are the turn's bytes as far as `/compact` takes them, and a warm prompt cache is read. Not on `api`, since few
 * such endpoints have it: {@link compacting} gives it to one whose endpoint does.
 */
const compact: CompactOperation = (request, api, executor, options) =>
  compactEndpoint(ProviderShared.flattenRequest(request), api, executor, options)

/**
 * {@link compact} for a turn that went out in another format, which the endpoint renders back into it (CLIProxyPacer's
 * Claude chats speak Anthropic Messages). The turn's system parts go as the first input item, a `system` message with
 * one `input_text` per part, in order, instead of joined into one developer message: CLIProxyPacer makes one system
 * block of each such part (`claude_responses.rs`), so the summary request's system blocks are the turn's, and so is the
 * prefix a cache reads. Their cache hints have no Responses form and stay out.
 */
const compactSystemParts: CompactOperation = (request, api, executor, options) =>
  systemPartsEndpoint(ProviderShared.flattenRequest(request), api, executor, options)

/**
 * `model` with a `/compact` that its address takes with its credential: the model itself where it speaks Responses, else
 * the same model behind the same address on Responses, whose requests the endpoint renders back. A model that runs its
 * requests itself (`Api.make`) has no address, and stays as it is.
 */
export const compacting = (model: LanguageModel): LanguageModel => {
  const record = httpApi(model)
  if (record === undefined) return model
  const host = { baseURL: record.baseURL, query: record.query, auth: record.auth, metadataKey: record.metadataKey }
  const over = (endpoint: CompactOperation) =>
    Api.http({
      name: "responses",
      kind: "language",
      protocol,
      path: OpenResponses.PATH,
      transport: OpenResponses.httpTransport,
      compact: { endpoint },
    }).with(host)
  if (record.protocol.id === protocol.id) return { ...model, api: view(over(compact) as Api.Language, model.id) }
  return {
    kind: "language",
    id: model.id,
    provider: model.provider,
    api: view(over(compactSystemParts) as Api.Language, model.id),
    auth: model.auth,
    options: statelessResponses,
    // The endpoint turns them back into the step's own messages, whatever the Responses protocol gives this model.
    capabilities: { tools: { updates: StartBinding.of(model)?.tools ? toolUpdates.kinds : [] } },
  }
}

export * as OpenAICompatibleResponses from "./openai-compatible-responses.js"
