import type { SessionInfo } from "@opencode/client/promise"
import type { SubagentStatus } from "./subagent-bar"

export type SubagentRow = {
  id: string
  agent?: string
  title?: string
  status?: SubagentStatus
  // How many subagents of its own this client knows.
  children: number
}

// Workspace spec `docs/specs/nested-agents.md`, "The web app's tree": a chat lists its own children, one level, the
// running ones first and then the newest.
export function subagentRows(
  sessions: readonly Pick<SessionInfo, "id" | "parentID" | "agent" | "title" | "outcome" | "time">[],
  parentID: string,
  running: (sessionID: string) => boolean,
): SubagentRow[] {
  const counts = sessions.reduce((acc, item) => {
    if (item.parentID && item.time.archived === undefined) acc.set(item.parentID, (acc.get(item.parentID) ?? 0) + 1)

    return acc
  }, new Map<string, number>())

  return sessions
    .filter((item) => item.parentID === parentID && item.time.archived === undefined)
    .map((item) => ({ item, running: running(item.id) }))
    .toSorted((a, b) => Number(b.running) - Number(a.running) || b.item.time.created - a.item.time.created)
    .map(({ item, running }) => ({
      id: item.id,
      agent: item.agent ?? item.title?.match(SUBAGENT_SUFFIX)?.[1],
      title: item.title?.replace(SUBAGENT_SUFFIX, "").trim() || undefined,
      status: running ? "running" : item.outcome,
      children: counts.get(item.id) ?? 0,
    }))
}

// The task tool titles a child "<description> (@<agent> subagent)".
const SUBAGENT_SUFFIX = /\s*\(?@([\w-]+) subagent\)?/

/** The top chat of a session's tree, or the first ancestor this client has not loaded yet. */
export function treeTop(
  get: (sessionID: string) => Pick<SessionInfo, "parentID"> | undefined,
  sessionID: string,
): { type: "top"; sessionID: string } | { type: "missing"; sessionID: string } {
  const seen = new Set<string>()
  let current = sessionID

  while (!seen.has(current)) {
    seen.add(current)
    const info = get(current)

    if (!info) return { type: "missing", sessionID: current }

    if (!info.parentID) return { type: "top", sessionID: current }
    current = info.parentID
  }

  return { type: "top", sessionID: current }
}
