import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { SessionSchema } from "../src/session/schema"
import { ShellAdmission } from "../src/shell/admission"

describe("ShellAdmission.names", () => {
  test("the chat's task is its subtask, else its task, and the track template fills in each name", () => {
    expect(
      ShellAdmission.names({
        session: "ses_a",
        chat: "Land the parser",
        project: "app",
        agent: "build",
        metadata: { memory: { task: "t1", subtask: "s1" } },
        track: "qf: {chat} ({task}, {agent} in {project})",
      }),
    ).toEqual({
      session: "ses_a",
      chat: "Land the parser",
      project: "app",
      agent: "build",
      task: "s1",
      track: "qf: Land the parser (s1, build in app)",
    })
    expect(ShellAdmission.names({ project: "app", metadata: { memory: { task: "t1" } } }).task).toBe("t1")
  })

  test("without a template no track is named; a name the chat lacks fills in empty", () => {
    expect(ShellAdmission.names({ session: "ses_a", project: "app" })).toEqual({ session: "ses_a", project: "app" })
    expect(ShellAdmission.names({ project: "app", track: "qf: {chat}{task}" }).track).toBe("qf: ")
  })
})

describe("ShellAdmission.top", () => {
  const chat = (id: string, parentID?: string) => ({ id, parentID, agent: `agent of ${id}` }) as unknown as SessionSchema.Info
  const top = (of: SessionSchema.Info, chats: ReadonlyArray<SessionSchema.Info>): string | undefined =>
    Effect.runSync(ShellAdmission.top(of, (id) => Effect.succeed(chats.find((item) => item.id === id)))).agent

  test("the chat without a parent, however deep the asking one is; a parent that is gone leaves its child the top", () => {
    const own = chat("ses_own")
    const worker = chat("ses_worker", "ses_own")
    const helper = chat("ses_helper", "ses_worker")
    expect(top(helper, [own, worker, helper])).toBe("agent of ses_own")
    expect(top(own, [own])).toBe("agent of ses_own")
    expect(top(helper, [worker, helper])).toBe("agent of ses_worker")
    const [a, b] = [chat("ses_a", "ses_b"), chat("ses_b", "ses_a")]
    expect(top(a, [a, b])).toBe("agent of ses_b")
  })

  test("the ask names it with its agent", () => {
    expect(ShellAdmission.names({ project: "app", top: { id: "ses_own", agent: "general" } })).toEqual({
      project: "app",
      top: "ses_own",
      topAgent: "general",
    })
  })
})
