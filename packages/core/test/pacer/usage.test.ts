import { describe, expect, test } from "bun:test"
import { PacerUsage } from "@opencode/core/pacer/usage"

const HOUR = 3_600_000
const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute).getTime()
const now = at(25, 15, 20)
const window = (given: Partial<PacerUsage.Window>): PacerUsage.Window => ({
  seconds: 18_000,
  left: 37.4,
  pace: 0,
  reset: at(25, 19, 5),
  out_until: null,
  runs_out: null,
  ...given,
})
const usage = (given: Partial<PacerUsage.Window>) =>
  PacerUsage.texts({ out_until: null, windows: [window(given)] }, now).usage?.[0]

describe("what an agent reads of a model's usage", () => {
  test("out until a time, with the date only when that isn't today", () => {
    const out = (until: number | null) => PacerUsage.texts({ out_until: until, windows: [] }, now).out
    expect(out(at(25, 15, 38))).toBe("OUT until 15:38")
    expect(out(at(26, 0, 0))).toBe("OUT until 26 Dec 00:00")
    expect(out(new Date(2027, 8, 3, 9, 7).getTime())).toBe("OUT until 3 Sep 09:07")
    expect(out(0)).toBe("OUT")
    expect(out(null)).toBeUndefined()
  })

  test("a model that is out says why, since when and until when, as far as the server knows", () => {
    const out = (given: Partial<PacerUsage.Usage>) => PacerUsage.texts({ out_until: 0, ...given }, now).out
    expect(out({ why: "blocked", since: at(24, 23, 34) })).toBe(
      "OUT since 24 Dec 23:34, no end known: the provider has blocked its account for its terms of service",
    )
    expect(out({ why: "refused", since: at(25, 15, 8), out_until: at(25, 15, 38) })).toBe(
      "OUT since 15:08, tried again at 15:38: the provider refuses its login",
    )
    expect(out({ why: "switched_off", since: at(25, 9, 5) })).toBe(
      "OUT since 09:05, no end known: its login is switched off on CLIProxyPacer",
    )
    expect(out({ why: "switched_off" })).toBe("OUT, no end known: its login is switched off on CLIProxyPacer")
    expect(out({ why: "used_up", since: at(25, 14, 2), out_until: at(25, 19, 5) })).toBe(
      "OUT since 14:02, until 19:05: its accounts are used up",
    )
    expect(out({ why: "used_up", out_until: at(25, 19, 5) })).toBe("OUT until 19:05: its accounts are used up")
    // A reason of a later server.
    expect(out({ why: "other", since: at(25, 9, 5) })).toBe("OUT")
    expect(PacerUsage.texts({ out_until: null, why: "blocked" }, now)).toEqual({})
  })

  test("a window at a pace says when it runs out, before or after its next reset", () => {
    expect(usage({ pace: 12, runs_out: at(25, 18, 20) })).toBe(
      "5h: 37% left, 12%/h, runs out 18:20, before the reset at 19:05",
    )
    expect(
      usage({ seconds: 604_800, left: 62.5, pace: 1.4, runs_out: at(27, 12, 0), reset: at(25, 17, 57) }),
    ).toBe("7d: 62% left, 1.4%/h, runs out 27 Dec 12:00, after the reset at 17:57")
  })

  test("a window nothing uses, and one that is out, say what is left and the reset", () => {
    expect(usage({ seconds: 604_800, left: 51, reset: at(25, 17, 57) })).toBe("7d: 51% left, resets 17:57")
    expect(usage({ left: 0, reset: at(25, 15, 38), out_until: at(25, 15, 38) })).toBe("5h: 0% left, resets 15:38")
  })

  test("a window with a label, of another length, or without a known reset", () => {
    expect(usage({ seconds: 604_800, label: "this model", reset: at(28, 8, 0) })).toBe(
      "7d this model: 37% left, resets 28 Dec 08:00",
    )
    expect(usage({ seconds: 5_400, reset: null })).toBe("90m: 37% left")
    expect(usage({ reset: null, pace: 40, runs_out: now + HOUR })).toBe(
      "5h: 37% left, 40%/h, runs out 16:20",
    )
  })

  test("a little left or a slow pace is never told as none", () => {
    expect(usage({ left: 0.4, pace: 0.02, runs_out: at(26, 11, 20) })).toBe(
      "5h: <1% left, <0.1%/h, runs out 26 Dec 11:20, after the reset at 19:05",
    )
  })

  test("a model without windows has no usage", () => {
    expect(PacerUsage.texts({ out_until: now, windows: [] }, now)).toEqual({ out: "OUT until 15:20" })
    expect(PacerUsage.texts({ out_until: null, windows: [] }, now)).toEqual({})
  })

  test("what the server leaves out is not said", () => {
    expect(PacerUsage.texts({}, now)).toEqual({})
    expect(PacerUsage.texts({ windows: [{ seconds: 18_000, left: 37 }] }, now)).toEqual({ usage: ["5h: 37% left"] })
    expect(PacerUsage.texts({ windows: [{ seconds: 18_000, left: 37, runs_out: at(25, 18, 20) }] }, now)).toEqual({
      usage: ["5h: 37% left, runs out 18:20"],
    })
    expect(
      PacerUsage.texts({ windows: [{ seconds: 18_000, left: 37, pace: null, reset: at(25, 19, 5) }] }, now),
    ).toEqual({ usage: ["5h: 37% left, resets 19:05"] })
  })
})
