import { describe, expect, test } from "bun:test"
import { shouldKeepSavedPassword, tokenExpiry } from "./page-sign-in"

const DAY = 24 * 60 * 60 * 1000

const NOW = 1_800_000_000_000

const tokenEndingAt = (ms: number, sig = "sig") => `${Math.floor(ms / 1000)}.${sig}`

describe("PageSignInKeeper token precedence", () => {
  test("parses session token expiry timestamps and leaves plain passwords undefined", () => {
    expect(tokenExpiry(tokenEndingAt(NOW + 10 * DAY))).toBe(Math.floor((NOW + 10 * DAY) / 1000) * 1000)
    expect(tokenExpiry("plain-typed-password")).toBeUndefined()
    expect(tokenExpiry("not-a-number.sig")).toBeUndefined()
    expect(tokenExpiry(undefined)).toBeUndefined()
  })

  test("replaces an older saved session token when a renewed token arrives from storage", () => {
    const older = tokenEndingAt(NOW + 15 * DAY, "old")
    const renewed = tokenEndingAt(NOW + 30 * DAY, "new")
    expect(shouldKeepSavedPassword({ type: "token", token: renewed, from: "cookie" }, older, NOW)).toBe(false)
  })

  test("replaces an expired saved session token when a valid token arrives from storage", () => {
    const expired = tokenEndingAt(NOW - DAY, "expired")
    const fresh = tokenEndingAt(NOW + 30 * DAY, "fresh")
    expect(shouldKeepSavedPassword({ type: "token", token: fresh, from: "cookie" }, expired, NOW)).toBe(false)
  })

  test("keeps a newer saved session token when an older token arrives from storage", () => {
    const newer = tokenEndingAt(NOW + 30 * DAY, "newer")
    const stale = tokenEndingAt(NOW + 5 * DAY, "stale")
    expect(shouldKeepSavedPassword({ type: "token", token: stale, from: "cookie" }, newer, NOW)).toBe(true)
  })

  test("keeps a manually typed plain password over a legacy storage token, while a fresh pairing link replaces it", () => {
    const fresh = tokenEndingAt(NOW + 30 * DAY, "fresh")
    expect(shouldKeepSavedPassword({ type: "token", token: fresh, from: "cookie" }, "secret-password", NOW)).toBe(true)
    expect(shouldKeepSavedPassword({ type: "token", token: fresh, from: "link" }, "secret-password", NOW)).toBe(false)
  })
})
