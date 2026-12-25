import type { JobInfo, ModelInfo, SessionMessageInfo } from "@opencode/client"
import { describe, expect, test } from "bun:test"
import {
  contextUsage,
  formatContextUsage,
  jobLabel,
  jobProgress,
  jobsBySession,
  listedJobs,
  scriptLabel,
} from "../../src/util/session"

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
    // Since 2.6.7 the usage also says what came from the cache, which isn't this test's subject.
    expect(at).toMatchObject({ tokens: 500_000, percent: 100 })
    expect(formatContextUsage(500_000, at?.percent)).toBe("500.0K (100%)")
    expect(contextUsage([step(250_000)], pointed)).toMatchObject({ tokens: 250_000, percent: 50 })
    // Without a point, as before: the model's context window.
    expect(contextUsage([step(500_000)], [model({ context: 1_000_000, output: 64_000 })])).toMatchObject({
      tokens: 500_000,
      percent: 50,
    })
    expect(contextUsage([step(500_000)], [model({ context: 0, output: 0 })])).toMatchObject({
      tokens: 500_000,
      percent: undefined,
    })
  })
})

test("contextUsage says what share of the prompt came from the cache, and that a first one had none", () => {
  const step = (cache: { read: number; write: number }): SessionMessageInfo => ({
    id: "msg_step",
    type: "assistant",
    agent: "build",
    model: { id: "claude-test", providerID: "cliproxypacer" },
    content: [],
    tokens: { input: 100, output: 50, reasoning: 0, cache },
    time: { created: 0 },
  })
  expect(contextUsage([step({ read: 900, write: 0 })], [])).toEqual({
    tokens: 1050,
    percent: undefined,
    promptTokens: 1000,
    cacheRead: 900,
    cacheHitPercent: 90,
    coldStart: false,
  })
  expect(contextUsage([step({ read: 0, write: 900 })], [])).toMatchObject({ cacheHitPercent: 0, coldStart: true })
  // A model without a cache has no share to show.
  expect(contextUsage([step({ read: 0, write: 0 })], [])).toMatchObject({
    cacheHitPercent: undefined,
    coldStart: false,
  })
})

test("jobsBySession follows a subagent job to its child when the child's parent is not loaded", () => {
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
  const owned = jobsBySession(jobs, (id) => parents[id])
  expect(owned.get("child")?.map((job) => job.id)).toEqual(["sub_nested"])
  expect(owned.get("session")?.map((job) => job.id)).toEqual(["sub_nested"])
  expect(owned.get("grandchild")?.map((job) => job.id)).toEqual(["cm_grandchild", "sub_nested"])
  expect(owned.has("other")).toBe(false)
})

// Task 6aghfbm2zdq2: the subagent list asked every job's chain once per chat it listed, 26 x 234 x 3 parent lookups for
// a Planner's list, 4 ms of the frame after Backspace. One walk per job asks each chain once.
test("jobsBySession walks each job's chain once, however many chats ask", () => {
  const parents: Record<string, string> = {}
  const jobs: JobInfo[] = Array.from({ length: 26 }, (_, lead) => {
    parents[`lead_${lead}`] = "planner"
    return Array.from({ length: 9 }, (_, worker): JobInfo => {
      parents[`worker_${lead}_${worker}`] = `lead_${lead}`
      return {
        kind: "codemode",
        id: `cm_${lead}_${worker}`,
        sessionID: `worker_${lead}_${worker}`,
        status: "running",
        time: { started: 1 },
      }
    })
  }).flat()
  const asked = { count: 0 }
  const owned = jobsBySession(jobs, (id) => {
    asked.count++
    return parents[id]
  })
  expect(owned.get("planner")).toHaveLength(234)
  expect(owned.get("lead_3")?.map((job) => job.id)).toEqual(Array.from({ length: 9 }, (_, worker) => `cm_3_${worker}`))
  // Each chain is a worker, its lead and the Planner, whose parent is asked too.
  expect(asked.count).toBe(234 * 3)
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

test("listedJobs keeps the session's own scripts, images and videos", () => {
  const jobs: JobInfo[] = [
    { kind: "codemode", id: "cm_own", sessionID: "session", status: "running", time: { started: 1 } },
    { kind: "codemode", id: "cm_child", sessionID: "child", status: "running", time: { started: 1 } },
    {
      kind: "image",
      id: "image_own",
      sessionID: "session",
      status: "running",
      time: { started: 2 },
      path: "/work/hero",
      model: "opencode/painter",
    },
    { kind: "video", id: "video_own", sessionID: "session", status: "running", time: { started: 3 }, path: "clip.mp4" },
    { kind: "video", id: "video_child", sessionID: "child", status: "running", time: { started: 3 }, path: "b.mp4" },
    {
      kind: "shell",
      id: "sh_own",
      sessionID: "session",
      status: "running",
      time: { started: 4 },
      shellID: "sh",
      command: "bun dev",
    },
  ]
  expect(listedJobs(jobs, "session").map((job) => job.id)).toEqual(["cm_own", "image_own", "video_own"])
})

test("jobLabel names a job's kind, its output file and the model it has", () => {
  const base = { sessionID: "session", status: "running", time: { started: 1 } } as const
  expect(
    jobLabel([], { ...base, kind: "image", id: "image_1", path: "/work/out/hero", model: "opencode/painter" }),
  ).toEqual({
    kind: "Image",
    title: "hero",
    detail: "opencode/painter",
  })
  expect(jobLabel([], { ...base, kind: "video", id: "video_1", path: "C:\\work\\out\\clip.mp4" })).toEqual({
    kind: "Video",
    title: "clip.mp4",
  })
  expect(jobLabel([], { ...base, kind: "codemode", id: "cm_1", title: "Build" })).toEqual({
    kind: "Script",
    title: "Build",
  })
})

test("jobProgress shows the share done, else the step the job names", () => {
  expect(jobProgress(undefined)).toBeUndefined()
  expect(jobProgress({})).toBeUndefined()
  expect(jobProgress({ progress: 0.42, message: "Rendering" })).toBe("42%")
  expect(jobProgress({ progress: 3, total: 12 })).toBe("25%")
  expect(jobProgress({ progress: 7, total: 5 })).toBe("100%")
  expect(jobProgress({ message: "Rendering", phase: "render" })).toBe("Rendering")
  expect(jobProgress({ phase: "finalizing" })).toBe("finalizing")
})
