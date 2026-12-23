import { describe, expect, test } from "bun:test"
import { SessionSender } from "@opencode/core/session/sender"

// What the messages since a chat was last idle say about its turn; `turn-sender.test.ts` in the server package runs
// each way a turn starts through the routes.

const user = (sender: string | null, after: number | null = null, ended = false) => ({
  type: "user",
  sender,
  after,
  ended,
})
const note = (sender: string | null, after: number | null = null, ended = false) => ({
  type: "synthetic",
  sender,
  after,
  ended,
})

describe("SessionSender.fold", () => {
  test("a note openforge injects is an agent's; one with a person's answer in it is unknown", () => {
    expect(SessionSender.fold([note(null)])).toBe("agent")
    expect(SessionSender.fold([note("unknown")])).toBeUndefined()
  })

  test("what openforge adds beside a prompt changes nothing", () => {
    for (const sender of ["person", "script", "agent"])
      expect(SessionSender.fold([note(null), user(sender), note(null), note(null, 5)])).toBe(sender as never)
    expect(SessionSender.fold([user(null), note(null)])).toBeUndefined()
  })

  test("a mark no release wrote is unknown, never a person", () => {
    expect(SessionSender.fold([user("someone")])).toBeUndefined()
    expect(SessionSender.fold([note("someone")])).toBeUndefined()
  })

  test("a loop's round after the person's turn is the agent's, until the person writes", () => {
    const rounds = [user("person"), note(null, 3, true), note(null, 6, true)]
    expect(SessionSender.fold(rounds.slice(0, 1))).toBe("person")
    expect(SessionSender.fold(rounds)).toBe("agent")
    expect(SessionSender.fold([...rounds, user("person", 9)])).toBe("person")
    // It stays the person's to the turn's end, whatever arrives.
    expect(SessionSender.fold([...rounds, user("person", 9), user("agent", 12), user(null, 15)])).toBe("person")
  })

  test("a skill activated over the API, or a turn resumed without a message, can't be told", () => {
    expect(SessionSender.fold([{ type: "skill", sender: null, after: null, ended: false }])).toBeUndefined()
    expect(SessionSender.fold([])).toBeUndefined()
    expect(SessionSender.fold([note(null, 3)])).toBeUndefined()
    expect(SessionSender.fold([note(null, 3), user("person", 6)])).toBe("person")
    expect(SessionSender.fold([note(null, 3), user("agent", 6, true)])).toBe("agent")
  })
})
