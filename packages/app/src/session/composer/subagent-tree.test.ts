import { describe, expect, test } from "bun:test"
import { subagentRows, treeTop } from "./subagent-tree"

type Info = Parameters<typeof subagentRows>[0][number]

const info = (id: string, parentID: string | undefined, created: number, extra: Partial<Info> = {}): Info => ({
  id,
  parentID,
  title: `Task ${id} (@explore subagent)`,
  time: { created, updated: created },
  ...extra,
})

describe("subagentRows", () => {
  test("lists one level, running first then newest, with state and nested counts", () => {
    const sessions = [
      info("top", undefined, 0),
      info("a", "top", 1, { outcome: "succeeded" }),
      info("b", "top", 2, { outcome: "failed", agent: "lead" }),
      info("c", "top", 3, { outcome: "interrupted" }),
      info("d", "top", 4),
      info("a1", "a", 5),
      info("a2", "a", 6),
      info("b1", "b", 7, { time: { created: 7, updated: 7, archived: 8 } }),
      info("other", "elsewhere", 9),
    ]

    expect(subagentRows(sessions, "top", (id) => id === "a")).toEqual([
      { id: "a", agent: "explore", title: "Task a", status: "running", children: 2 },
      { id: "d", agent: "explore", title: "Task d", status: undefined, children: 0 },
      { id: "c", agent: "explore", title: "Task c", status: "interrupted", children: 0 },
      { id: "b", agent: "lead", title: "Task b", status: "failed", children: 0 },
    ])
    expect(subagentRows(sessions, "a", () => false).map((row) => row.id)).toEqual(["a2", "a1"])
    expect(subagentRows(sessions, "a1", () => false)).toEqual([])
  })
})

describe("treeTop", () => {
  const sessions = new Map([
    ["top", {}],
    ["lead", { parentID: "top" }],
    ["worker", { parentID: "lead" }],
    ["orphan", { parentID: "gone" }],
    ["loop-a", { parentID: "loop-b" }],
    ["loop-b", { parentID: "loop-a" }],
  ])
  const get = (id: string) => sessions.get(id)

  test("walks up to the chat without a parent", () => {
    expect(treeTop(get, "worker")).toEqual({ type: "top", sessionID: "top" })
    expect(treeTop(get, "top")).toEqual({ type: "top", sessionID: "top" })
  })

  test("names the first ancestor not loaded yet", () => {
    expect(treeTop(get, "orphan")).toEqual({ type: "missing", sessionID: "gone" })
  })

  test("stops on a cycle", () => {
    expect(treeTop(get, "loop-a").type).toBe("top")
  })
})
