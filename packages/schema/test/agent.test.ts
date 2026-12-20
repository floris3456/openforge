import { expect, test } from "bun:test"
import { Schema } from "effect"
import { Agent } from "../src/agent.js"
import { ConfigAgent } from "../src/config/agent.js"

test("Agent.Color preserves configured colors at the public boundary", () => {
  const encode = Schema.encodeSync(Agent.Color)

  expect(encode("info")).toBe("info")
  expect(encode("custom-color")).toBe("custom-color")
})
  expect(decode({ digest: 0, max: 8 })).toEqual({ digest: 0, max: 8 })
  expect(() => decode({ digest: 1441 })).toThrow()
  expect(() => decode({ digest: -1 })).toThrow()
  expect(() => decode({ digest: 2.5 })).toThrow()
})
