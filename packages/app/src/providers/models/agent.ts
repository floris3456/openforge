import type { Agent } from "@/runtime/server/types"

export function hasCustomAgent(items: Array<{ native?: boolean }>) {
  return items.some((item) => item.native === false)
}

/**
 * openforge: a chat's agent as the folder's whole list has it, hidden ones and subagents too, or by its name alone while
 * the list lacks it: a fallback here would switch the chat to another agent with its next message.
 */
export function keptAgent(items: Agent[], name: string): Agent {
  return items.find((item) => item.name === name) ?? { name, mode: "primary", permission: [], options: {} }
}

export function resolveAgent<T extends { name: string }>(items: T[], name?: string) {
  return items.find((item) => item.name === name) ?? items.find((item) => item.name === "build") ?? items[0]
}
