import { describe, expect, test } from "bun:test"
import { ConfigOwnDenies } from "@opencode/core/config/own-denies"
import { Permission } from "@opencode/core/permission"

const rule = (action: string, resource: string, effect: Permission.Rule["effect"]): Permission.Rule => ({
  action,
  resource,
  effect,
})
const decide = (rules: Permission.Ruleset, action: string, resource: string) =>
  Permission.evaluate(action, resource, rules).effect

// A built-in agent's own rules, as `plugin/agent.ts` gives them: General's denies and Explore's allow-list.
const general = [rule("question", "*", "deny"), rule("subagent", "*", "deny")]
const explore = [
  rule("*", "*", "deny"),
  rule("shell", "*", "allow"),
  rule("read", "*", "allow"),
  rule("read", "*.env", "ask"),
  rule("subagent", "*", "deny"),
]

describe("ConfigOwnDenies.intersect", () => {
  test("a universal pattern gives the other", () => {
    expect(ConfigOwnDenies.intersect("*", "src/*")).toBe("src/*")
    expect(ConfigOwnDenies.intersect("git status", "* *")).toBe("git status")
  })

  test("a plain value is itself where the pattern matches it, nothing where it doesn't", () => {
    expect(ConfigOwnDenies.intersect("subagent", "sub*")).toBe("subagent")
    expect(ConfigOwnDenies.intersect("openforge_*", "subagent")).toBeNull()
    expect(ConfigOwnDenies.intersect("edit", "edit")).toBe("edit")
  })

  test("a pattern inside another is the narrower one", () => {
    expect(ConfigOwnDenies.intersect("*.env*", "*.env.example")).toBe("*.env.example")
    expect(ConfigOwnDenies.intersect("git status *", "git *")).toBe("git status *")
    expect(ConfigOwnDenies.intersect("git*", "git *")).toBe("git *")
    expect(ConfigOwnDenies.intersect("a?c", "a*c")).toBe("a?c")
  })

  test("no single pattern for two that overlap in part, or when the outer one has a `?`", () => {
    expect(ConfigOwnDenies.intersect("src/*", "*.ts")).toBeUndefined()
    expect(ConfigOwnDenies.intersect("a?", "?b")).toBeUndefined()
  })

  test("a value the pattern matches only without case is no exact match, except where every match ignores case", () => {
    expect(ConfigOwnDenies.intersect("SRC/a.ts", "src/*")).toBe(process.platform === "win32" ? "SRC/a.ts" : undefined)
  })
})

describe("ConfigOwnDenies.under", () => {
  test("leaves the global rules alone for an agent without denies of its own", () => {
    const global = [rule("*", "*", "allow"), rule("shell", "*", "ask")]
    expect(ConfigOwnDenies.under([rule("question", "*", "allow")], global)).toBe(global)
  })

  test("a deny kept under a global allow keeps its message; an allow takes the global effect alone", () => {
    const own = [
      { ...rule("edit", "*", "deny"), message: "Read only." },
      { ...rule("edit", "notes/*", "allow"), message: "Unused." },
    ]
    expect(ConfigOwnDenies.under(own, [rule("*", "*", "allow")])).toEqual([
      rule("*", "*", "allow"),
      own[0],
      rule("edit", "notes/*", "allow"),
    ])
  })

  test("a global allow lifts none of the agent's own denies", () => {
    const rules = [...general, ...ConfigOwnDenies.under(general, [rule("*", "*", "allow")])]
    expect(decide(rules, "subagent", "general")).toBe("deny")
    expect(decide(rules, "question", "*")).toBe("deny")
    expect(decide(rules, "edit", "src/index.ts")).toBe("allow")
  })

  test("the agent's own allows stay where the global rules allow, and take a global ask or deny", () => {
    const rules = [
      ...explore,
      ...ConfigOwnDenies.under(explore, [
        rule("*", "*", "allow"),
        rule("read", "*.pem", "deny"),
        rule("shell", "*", "ask"),
        rule("webfetch", "*", "allow"),
      ]),
    ]
    expect(decide(rules, "edit", "src/index.ts")).toBe("deny")
    expect(decide(rules, "subagent", "general")).toBe("deny")
    expect(decide(rules, "webfetch", "https://example.com")).toBe("deny")
    expect(decide(rules, "read", "src/index.ts")).toBe("allow")
    expect(decide(rules, "read", ".env")).toBe("allow")
    expect(decide(rules, "read", "key.pem")).toBe("deny")
    expect(decide(rules, "shell", "ls")).toBe("ask")
  })

  test("a global ask lifts no own deny either", () => {
    const rules = [...explore, ...ConfigOwnDenies.under(explore, [rule("*", "*", "ask")])]
    expect(decide(rules, "edit", "src/index.ts")).toBe("deny")
    expect(decide(rules, "read", "src/index.ts")).toBe("ask")
  })

  test("a narrow global allow keeps an own deny's exceptions within its reach", () => {
    const own = [rule("edit", "*", "deny"), rule("edit", "plans/*", "allow")]
    const rules = [...own, ...ConfigOwnDenies.under(own, [rule("edit", "plans/notes/*", "allow")])]
    expect(decide(rules, "edit", "plans/notes/a.md")).toBe("allow")
    expect(decide(rules, "edit", "src/index.ts")).toBe("deny")
  })

  test("where no single pattern says it, the agent is refused rather than let through", () => {
    const own = [rule("edit", "*", "deny"), rule("edit", "plans/*", "allow")]
    const rules = [...own, ...ConfigOwnDenies.under(own, [rule("edit", "*.md", "allow")])]
    expect(decide(rules, "edit", "notes.md")).toBe("deny")
    // Exactly it would be allowed, as before the global rule: its exception is dropped.
    expect(decide(rules, "edit", "plans/a.md")).toBe("deny")
  })
})
