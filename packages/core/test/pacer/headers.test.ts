import { describe, expect, test } from "bun:test"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHeaders } from "@opencode/core/pacer/headers"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import { SessionID } from "@opencode/schema/session-id"

const sessionID = SessionID.make("ses_headers_child")
const parentID = SessionID.make("ses_headers_parent")
const chat = PacerSessionID.make(sessionID)
const parent = PacerSessionID.make(parentID)

describe("PacerHeaders", () => {
  test("marks a step with the chat and the compaction asks it acts on, and no kind", () => {
    expect(PacerHeaders.make({ providerID: PacerEndpoint.id, kind: "primary", sessionID, auto: true })).toEqual({
      "X-Pacer-Session": chat,
      "X-Pacer-Compact": "auto, cold, before-cold",
    })
  })

  test("leaves auto and cold out of a step's asks while the chat does not compact automatically", () => {
    expect(PacerHeaders.make({ providerID: PacerEndpoint.id, kind: "primary", sessionID, auto: false })).toEqual({
      "X-Pacer-Session": chat,
      "X-Pacer-Compact": "before-cold",
    })
    // A chat that keeps its start until a compaction asks CPP to keep its own parts of it too.
    for (const [auto, compact] of [
      [true, "auto, cold, before-cold, start"],
      [false, "before-cold, start"],
    ] as const)
      expect(
        PacerHeaders.make({ providerID: PacerEndpoint.id, kind: "primary", sessionID, auto, start: true }),
      ).toMatchObject({ "X-Pacer-Compact": compact })
  })

  test("marks titles and one-off generations as title, summaries as compaction", () => {
    for (const auto of [true, false]) {
      const kind = (kind: PacerHeaders.Input["kind"]) =>
        PacerHeaders.make({ providerID: PacerEndpoint.id, kind, sessionID, auto })
      expect(kind("title")).toEqual({ "X-Pacer-Session": chat, "X-Pacer-Kind": "title" })
      expect(kind("generate")).toEqual({ "X-Pacer-Session": chat, "X-Pacer-Kind": "title" })
      expect(kind("compaction")).toEqual({ "X-Pacer-Session": chat, "X-Pacer-Kind": "compaction" })
    }
  })

  test("says who sent the turn's message on its steps alone, one word, and nothing when it can't be told", () => {
    const make = (
      kind: PacerHeaders.Input["kind"],
      sender?: PacerHeaders.Input["sender"],
      providerID = "cliproxypacer",
    ) => PacerHeaders.make({ providerID, kind, sessionID, auto: true, sender })
    for (const sender of ["person", "script", "agent"] as const) {
      expect(make("primary", sender)).toMatchObject({ "X-Pacer-Sender": sender })
      for (const kind of ["title", "generate", "compaction"] as const)
        expect(make(kind, sender)).not.toHaveProperty("X-Pacer-Sender")
      expect(make("primary", sender, "anthropic")).toEqual({})
    }
    expect(make("primary")).not.toHaveProperty("X-Pacer-Sender")
  })

  test("lists who sent each text on steps and summaries, beside the turn's sender, and says so with nothing to list", () => {
    const make = (kind: PacerHeaders.Input["kind"], senders?: ReadonlyArray<string>, providerID = "cliproxypacer") =>
      PacerHeaders.make({ providerID, kind, sessionID, auto: true, sender: "person", senders })
    const listed = ["person:b5013eb1c1b2db1f", "agent:91c4000000000000"]
    for (const kind of ["primary", "compaction"] as const) {
      expect(make(kind, listed)["X-Pacer-Senders"]).toBe("v1, person:b5013eb1c1b2db1f, agent:91c4000000000000")
      expect(make(kind, [])["X-Pacer-Senders"]).toBe("v1")
      expect(make(kind)).not.toHaveProperty("X-Pacer-Senders")
    }
    for (const kind of ["title", "generate"] as const) expect(make(kind, listed)).not.toHaveProperty("X-Pacer-Senders")
    expect(make("primary", listed)["X-Pacer-Sender"]).toBe("person")
    expect(make("primary", listed, "anthropic")).toEqual({})
  })

  test("names a subagent's parent on each of its requests", () => {
    for (const kind of ["primary", "title", "generate", "compaction"] as const)
      expect(PacerHeaders.make({ providerID: PacerEndpoint.id, kind, sessionID, parentID, auto: true })).toMatchObject({
        "X-Pacer-Session": chat,
        "X-Pacer-Parent-Session": parent,
      })
  })

  test("names a tool list read's or tool call's chat, and a subagent's parent, whatever the chat's provider", () => {
    expect(PacerHeaders.chat({ sessionID })).toEqual({ "X-Pacer-Session": chat })
    expect(PacerHeaders.chat({ sessionID, parentID })).toEqual({
      "X-Pacer-Session": chat,
      "X-Pacer-Parent-Session": parent,
    })
  })

  test("names the chat's agent on each kind of model request, without X-Pacer-Chat", () => {
    for (const kind of ["primary", "title", "generate", "compaction"] as const) {
      const headers = PacerHeaders.make({ providerID: PacerEndpoint.id, kind, sessionID, auto: true, agent: "explore" })
      expect(headers).toMatchObject({ "X-Pacer-Session": chat, "X-Pacer-Agent": "explore" })
      expect(headers).not.toHaveProperty("X-Pacer-Chat")
    }
    expect(
      PacerHeaders.make({ providerID: "anthropic", kind: "primary", sessionID, auto: true, agent: "explore" }),
    ).toEqual({})
  })

  // The workspace's spec docs/specs/nested-agents.md, section 9: CPP keeps it from the chat's own steps only.
  test("says on a step, and only there, that the chat's agent does not judge its subagents' rounds", () => {
    const judges = (
      kind: PacerHeaders.Input["kind"],
      judges: boolean | undefined,
      providerID: string = PacerEndpoint.id,
    ) => PacerHeaders.make({ providerID, kind, sessionID, parentID, auto: true, agent: "planner", judges })
    expect(judges("primary", false)).toEqual({
      "X-Pacer-Session": chat,
      "X-Pacer-Parent-Session": parent,
      "X-Pacer-Agent": "planner",
      "X-Pacer-Compact": "auto, cold, before-cold",
      "X-Pacer-Judges": "false",
    })
    for (const kind of ["title", "generate", "compaction"] as const)
      expect(judges(kind, false)).not.toHaveProperty("X-Pacer-Judges")
    for (const kind of ["primary", "title", "generate", "compaction"] as const) {
      expect(judges(kind, true)).not.toHaveProperty("X-Pacer-Judges")
      expect(judges(kind, undefined)).not.toHaveProperty("X-Pacer-Judges")
    }
    expect(judges("primary", false, "anthropic")).toEqual({})
  })

  test("adds nothing for another provider, its project's headers neither", () => {
    const project = PacerHeaders.project(identity, { name: "openforge" })
    for (const providerID of ["anthropic", "openai", "cliproxyapi", "CLIProxyPacer"])
      expect(PacerHeaders.make({ providerID, kind: "primary", sessionID, parentID, auto: true, project })).toEqual({})
  })

  test("names the chat's project beside the chat on each kind of request, and on tool list reads and calls", () => {
    const project = PacerHeaders.project(identity, { name: "repo", remote: "github.com/owner/repo" })
    const named = {
      "X-Pacer-Project": identity,
      "X-Pacer-Project-Name": "repo",
      "X-Pacer-Project-Remote": "github.com%2Fowner%2Frepo",
      "X-Pacer-Project-Vcs": "git",
    }
    for (const kind of ["primary", "title", "generate", "compaction"] as const)
      expect(
        PacerHeaders.make({ providerID: PacerEndpoint.id, kind, sessionID, parentID, auto: true, project }),
      ).toMatchObject({
        "X-Pacer-Session": chat,
        "X-Pacer-Parent-Session": parent,
        ...named,
      })
    expect(PacerHeaders.chat({ sessionID, project })).toEqual({ "X-Pacer-Session": chat, ...named })
  })
})

const identity = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"

describe("PacerHeaders.project", () => {
  test("percent-encodes the name and the remote as UTF-8, a non-ASCII folder name included, and marks it git", () => {
    expect(PacerHeaders.project(identity, { name: "Café ü 東京 🚀" })).toEqual({
      "X-Pacer-Project": identity,
      "X-Pacer-Project-Name": "Caf%C3%A9%20%C3%BC%20%E6%9D%B1%E4%BA%AC%20%F0%9F%9A%80",
      "X-Pacer-Project-Vcs": "git",
    })
    expect(
      decodeURIComponent(PacerHeaders.project(identity, { name: "Café ü 東京 🚀" })["X-Pacer-Project-Name"]!),
    ).toBe("Café ü 東京 🚀")
    expect(
      PacerHeaders.project(identity, { name: "gitlab.com/group/sub group", remote: "gitlab.com/group/sub group" }),
    ).toEqual({
      "X-Pacer-Project": identity,
      "X-Pacer-Project-Name": "gitlab.com%2Fgroup%2Fsub%20group",
      "X-Pacer-Project-Remote": "gitlab.com%2Fgroup%2Fsub%20group",
      "X-Pacer-Project-Vcs": "git",
    })
  })

  test("keeps at most 200 characters of the name, counted decoded, a character outside the BMP as one", () => {
    const name = PacerHeaders.project(identity, { name: "🚀".repeat(250) })["X-Pacer-Project-Name"]!
    expect([...decodeURIComponent(name)]).toHaveLength(200)
    expect(decodeURIComponent(PacerHeaders.project(identity, { name: "a".repeat(200) })["X-Pacer-Project-Name"]!)).toBe(
      "a".repeat(200),
    )
  })

  test("names no project for an identity outside memory's rule", () => {
    for (const bad of ["", "has space", "slash/inside", "café", "p".repeat(129)])
      expect(PacerHeaders.project(bad, { name: "openforge", remote: "github.com/owner/repo" })).toEqual({})
    expect(PacerHeaders.project("p".repeat(128), { name: "x" })["X-Pacer-Project"]).toBe("p".repeat(128))
  })
})
