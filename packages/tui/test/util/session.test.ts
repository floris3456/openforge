import type { JobInfo, ModelInfo, SessionMessageInfo } from "@opencode/client"
import { describe, expect, test } from "bun:test"
import { contextUsage, formatContextUsage, ownedJobs, scriptLabel } from "../../src/util/session"

describe("util.session", () => {
  // Spec compaction-threshold-per-client, section 3: a chat at the point shows 100%.
  test("counts the context against the model's compaction point when it has one, else its window", () => {
    const step = (input: number): SessionMessageInfo => ({
      id: "msg_step",
      type: "assistant",
      agent: "build",
      model: { id: "claude-test", providerID: "cliproxypacer" },
      content: [],
      tokens: { input, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: 0 },
    })
    const model = (limit: ModelInfo["limit"]): ModelInfo => ({
      id: "claude-test",
      modelID: "claude-test",
      providerID: "cliproxypacer",
      name: "Claude Test",
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      variants: [],
      time: { released: 0 },
      cost: [],
      status: "active",
      enabled: true,
      limit,
    })
    const pointed = [model({ context: 1_000_000, output: 64_000, compact: 500_000 })]
    const at = contextUsage([step(500_000)], pointed)
    expect(at).toEqual({ tokens: 500_000, percent: 100 })
    expect(formatContextUsage(500_000, at?.percent)).toBe("500.0K (100%)")
    expect(contextUsage([step(250_000)], pointed)).toEqual({ tokens: 250_000, percent: 50 })
    // Without a point, as before: the model's context window.
    expect(contextUsage([step(500_000)], [model({ context: 1_000_000, output: 64_000 })])).toEqual({
      tokens: 500_000,
      percent: 50,
    })
    expect(contextUsage([step(500_000)], [model({ context: 0, output: 0 })])).toEqual({
      tokens: 500_000,
      percent: undefined,
    })
  })
})

test("ownedJobs follows a subagent job to its child when the child's parent is not loaded", () => {
  const parents: Record<string, string> = { child: "session" }
  const jobs: JobInfo[] = [
    { kind: "codemode", id: "cm_grandchild", sessionID: "grandchild", status: "running", time: { started: 1 } },
    {
      kind: "subagent",
      id: "sub_nested",
      sessionID: "child",
      childSessionID: "grandchild",
      agent: "general",
      description: "Nested",
      status: "running",
      time: { started: 1 },
    },
  ]
  expect(ownedJobs(jobs, "child", (id) => parents[id]).map((job) => job.id)).toEqual(["sub_nested"])
  expect(ownedJobs(jobs, "session", (id) => parents[id]).map((job) => job.id)).toEqual(["sub_nested"])
  expect(ownedJobs(jobs, "grandchild", (id) => parents[id]).map((job) => job.id)).toEqual([
    "cm_grandchild",
    "sub_nested",
  ])
})

test("scriptLabel names a script by its first line of code, then its title", () => {
  const job: JobInfo = { kind: "codemode", id: "cm_1", sessionID: "session", status: "running", time: { started: 1 } }
  const messages = [
    {
      id: "msg",
      type: "assistant",
      content: [
        {
          type: "tool",
          id: "part",
          name: "execute",
          state: { status: "completed", input: { code: "\n  // Build both\nawait 1" }, metadata: { jobID: "cm_1" } },
        },
      ],
    },
  ] as unknown as SessionMessageInfo[]
  expect(scriptLabel(messages, job)).toBe("// Build both")
  expect(scriptLabel([], { ...job, title: "Build" })).toBe("Build")
  expect(scriptLabel([], job)).toBe("Script")
})
