export function canonicalToolName(name: string) {
  if (name === "bash") return "shell"
  // No `task` → `subagent`: `task` is CLIProxyPacer's task-list tool here, and the v1 migrations already rename the
  // old subagent tool's calls and permissions to `subagent`.
  if (name === "apply_patch") return "patch"
  return name
}

/**
 * The row of a call of CLIProxyPacer's `task` tool that a person reads as what it made, undefined for every other call,
 * which shows as before: a goal made (`kind: "goal"` without `id`) as "Goal: <title>", a task turned into a goal
 * (`kind: "goal"` with `id`) as "Goal from task: <title>" (the title CPP's answer gave, else the task's id), and a found
 * task (`found: true`) as "Found: <title>".
 */
export function taskCallLabel(
  tool: string,
  input: Record<string, unknown> | undefined,
  metadata?: Record<string, unknown>,
) {
  if (tool !== "task" || !input) return
  const line = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "")
  if (input.kind === "goal" && typeof input.id === "string") {
    const title = line(metadata?.title) || line(input.id)
    return title ? `Goal from task: ${title}` : "Goal from task"
  }
  if (input.kind === "goal") {
    const title = line(input.title)
    return title ? `Goal: ${title}` : "Goal"
  }
  if (input.found === true) {
    const title = line(input.title)
    return title ? `Found: ${title}` : "Found"
  }
}

export function finiteNumber(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return
  return value
}

export function primitiveInputSummary(input: Record<string, unknown>, omit: readonly string[] = []) {
  const entries = Object.entries(input).filter(([key, value]) => {
    if (omit.includes(key)) return false
    return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
  })
  if (entries.length === 0) return ""
  return `[${entries.map(([key, value]) => `${key}=${String(value)}`).join(", ")}]`
}

export type ExecuteCall = {
  tool: string
  status: "running" | "completed" | "error" | "interrupted"
  input?: Record<string, unknown>
  /** The call's metadata once it settled, as a direct call's own. */
  metadata?: Record<string, unknown>
}

export function executeCalls(value: unknown): ExecuteCall[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((call) => {
    if (!isRecord(call)) return []
    const tool = call.tool
    const status = call.status
    if (
      typeof tool !== "string" ||
      (status !== "running" && status !== "completed" && status !== "error" && status !== "interrupted")
    )
      return []
    return [
      {
        tool,
        status,
        input: isRecord(call.input) ? call.input : undefined,
        ...(isRecord(call.metadata) ? { metadata: call.metadata } : {}),
      },
    ]
  })
}

export function executeCallSummary(call: ExecuteCall) {
  const label = taskCallLabel(call.tool, call.input, call.metadata)
  if (label) return label
  const args = primitiveInputSummary(call.input ?? {}).replace(/\s+/g, " ")
  return `${call.tool}${args ? ` ${args}` : ""}`
}

export function webSearchProviderName(provider: unknown) {
  if (typeof provider !== "string" || !provider) return ""
  if (provider === "opencode") return "OpenCode"
  return `${provider[0].toUpperCase()}${provider.slice(1)}`
}

export function webSearchProviderLabel(provider: unknown) {
  const name = webSearchProviderName(provider)
  return name ? `Web Search via ${name}` : "Web Search"
}

export function toolDisplayMetadata(state: unknown): Record<string, unknown> {
  if (!state || typeof state !== "object" || Array.isArray(state)) return {}
  if (!("status" in state) || state.status === "streaming") return {}
  if (!("metadata" in state) || !state.metadata || typeof state.metadata !== "object") return {}
  if (Array.isArray(state.metadata)) return {}
  return state.metadata as Record<string, unknown>
}

export function toolDisplayContent(state: SessionMessageAssistantTool["state"]) {
  if (state.status === "streaming" || state.status === "running") return []
  return state.content ?? []
}

export function nonEmptyToolContent<T>(content: ReadonlyArray<T> | undefined): [T, ...T[]] | undefined {
  if (!content) return undefined
  const [first, ...rest] = content
  return first === undefined ? undefined : [first, ...rest]
}
import type { SessionMessageAssistantTool } from "@opencode/client/promise"
import { isRecord } from "./record"

/**
 * The machine a call ran on, while its chat was inside a folder there: the result's metadata names it, and its text
 * starts with `[machine]` for the model (workspace spec `docs/specs/enter-remote-folder.md`, section 6).
 */
export function toolPlace(state: SessionMessageAssistantTool["state"]) {
  const place = toolDisplayMetadata(state).place
  return typeof place === "string" ? place : undefined
}

/** A result's text without the `[machine]` line the model reads first; the TUI shows the machine as a tag. */
export function withoutPlaceMark(text: string, place: string | undefined) {
  if (!place) return text
  const mark = `[${place}]`
  if (text === mark) return ""
  return text.startsWith(`${mark}\n`) ? text.slice(mark.length + 1) : text
}
