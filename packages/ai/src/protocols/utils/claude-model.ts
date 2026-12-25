import type { LLMRequest } from "../../schema/index.js"

export const THINKING_BINDING_BETA = "thinking-binding-controls-2026-08-01"
export const THINKING_TITLES_BETA = "thinking-display-titles-2026-12-01"

// Accept gateway namespaces, Vertex suffixes and a context window or an effort (`[1m]`, `(high)`) without treating a
// snapshot date as a minor version. `ending` is what follows the version.
export const claudeVersion = (id: string) => {
  const match = /(?:^|[./])claude-(?<family>[a-z]+)-(?<major>\d+)(?:[.-](?<minor>\d{1,2}))?(?<ending>$|[-:@[(].*)/.exec(
    id.toLowerCase(),
  )?.groups
  if (!match) return undefined
  return { family: match.family, major: Number(match.major), minor: Number(match.minor ?? 0), ending: match.ending }
}

export const claudeAtLeast = (id: string, major: number, minor = 0) => {
  const version = claudeVersion(id)
  return version !== undefined && (version.major > major || (version.major === major && version.minor >= minor))
}

export const supportsThinkingBlockBinding = (model: {
  readonly id: string
  readonly capabilities?: LLMRequest["model"]["capabilities"]
}) => model.capabilities?.reasoning?.blockBinding ?? claudeAtLeast(model.id, 5, 1)
