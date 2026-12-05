import { expect, test } from "bun:test"
import { Schema } from "effect"
import { Agent } from "../src/agent.js"
import { ConfigAgent } from "../src/config/agent.js"

test("Agent.Color preserves configured colors at the public boundary", () => {
  const encode = Schema.encodeSync(Agent.Color)

  expect(encode("info")).toBe("info")
  expect(encode("custom-color")).toBe("custom-color")
})

// Workspace spec nested-agents, section 3.1: quiet notes wait at most this many minutes before they wake the chat.
test("an agent's subagents.digest takes 0 to 1,440 minutes", () => {
  const decode = Schema.decodeUnknownSync(ConfigAgent.Subagents)

  expect(decode({ digest: 15 })).toEqual({ digest: 15 })
  expect(decode({ digest: 0, max: 8 })).toEqual({ digest: 0, max: 8 })
  expect(() => decode({ digest: 1441 })).toThrow()
  expect(() => decode({ digest: -1 })).toThrow()
  expect(() => decode({ digest: 2.5 })).toThrow()
})
