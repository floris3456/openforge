import { describe, expect, test } from "bun:test"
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
