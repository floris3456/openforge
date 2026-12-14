import { describe, expect, test } from "bun:test"
import { SessionSnooze } from "../src/session-snooze.js"

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

describe("SessionSnooze.parse", () => {
  test("takes one whole number and a unit, in any case and with spaces around", () => {
    expect(SessionSnooze.parse("90m")).toBe(90 * minute)
    expect(SessionSnooze.parse("3h")).toBe(3 * hour)
    expect(SessionSnooze.parse("2d")).toBe(2 * day)
    expect(SessionSnooze.parse(" 3H ")).toBe(3 * hour)
    expect(SessionSnooze.parse("45 m")).toBe(45 * minute)
  })

  test("keeps to 1 minute up to 30 days", () => {
    expect(SessionSnooze.parse("1m")).toBe(minute)
    expect(SessionSnooze.parse("30d")).toBe(30 * day)
    expect(SessionSnooze.parse("720h")).toBe(30 * day)
    expect(SessionSnooze.parse("0m")).toBeUndefined()
    expect(SessionSnooze.parse("31d")).toBeUndefined()
    expect(SessionSnooze.parse("45d")).toBeUndefined()
    expect(SessionSnooze.parse("43201m")).toBeUndefined()
  })

  test("refuses anything else", () => {
    for (const text of ["", "soon", "1.5h", "3", "h", "-1h", "1h30m", "2w", "3 hours", "1e2m"])
      expect({ text, parsed: SessionSnooze.parse(text) }).toEqual({ text, parsed: undefined })
  })
})

describe("SessionSnooze.until", () => {
  test("says the time only while it is still ahead", () => {
    const metadata = { snoozed: { "task-check": 1_000 } }
    expect(SessionSnooze.until(metadata, "task-check", 999)).toBe(1_000)
    expect(SessionSnooze.until(metadata, "task-check", 1_000)).toBeUndefined()
    expect(SessionSnooze.until(metadata, "other-check", 0)).toBeUndefined()
    expect(SessionSnooze.until({ snoozed: "garbled" }, "task-check", 0)).toBeUndefined()
    expect(SessionSnooze.until(undefined, "task-check", 0)).toBeUndefined()
  })
})

describe("SessionSnooze.snoozable", () => {
  test("names the check of a message that asks for the button", () => {
    expect(SessionSnooze.snoozable({ source: "task-check", snooze: true })).toBe("task-check")
    expect(SessionSnooze.snoozable({ source: "task-check" })).toBeUndefined()
    expect(SessionSnooze.snoozable({ snooze: true })).toBeUndefined()
    expect(SessionSnooze.snoozable(undefined)).toBeUndefined()
  })
})

describe("SessionSnooze.when", () => {
  test("says the time today, the day within the week, and the date beyond", () => {
    const now = new Date(2026, 11, 14, 10, 0).getTime()
    expect(SessionSnooze.when(new Date(2026, 11, 14, 15, 30).getTime(), now)).toBe("15:30")
    expect(SessionSnooze.when(new Date(2026, 11, 15, 9, 5).getTime(), now)).toBe("Tue 09:05")
    expect(SessionSnooze.when(new Date(2026, 11, 24, 9, 0).getTime(), now)).toBe("Dec 24 09:00")
  })
})
