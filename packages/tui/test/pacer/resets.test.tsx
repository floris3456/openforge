/** @jsxImportSource @opentui/solid */
import { expect, test } from "bun:test"
import type { PacerAccounts } from "@opencode/client"
import { resetLines } from "../../src/pacer/format"
import { PacerResets } from "../../src/pacer/resets"
import { accounts, NOW, pacerFake, renderPacer, status } from "./fixture"

// The workspace's spec docs/specs/usage-resets.md: the sidebar's Usage resets section.

const DAY = 86_400_000
type Account = PacerAccounts["items"][number]
type Reset = NonNullable<Account["resets"]>[number]
const WEEK = { scope: "all", seconds: 604_800 }
const FABLE = { scope: "fable", seconds: 604_800 }

function account(alias: string, left: number, resets: Reset[], scope = "all"): Account {
  const week = accounts().items[0]!.windows[1]!
  return { alias, provider: "claude", windows: [{ ...week, scope, left }], resets }
}

const said = (items: readonly Account[], soonDays = 7) =>
  resetLines({ accounts: items, now: NOW, soonDays }).map((line) => [
    line.account,
    line.refills.text,
    line.refills.out,
    line.until?.out,
  ])

async function section(items: Account[]) {
  const fake = pacerFake()
  fake.status = status("on")
  fake.accounts = { asOf: NOW, items }
  const setup = await renderPacer({
    fake,
    width: 40,
    height: 10,
    content: () => (
      <box width={37}>
        <text>top</text>
        <PacerResets />
      </box>
    ),
  })
  const ink = (words: string) =>
    setup.app
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .find((span) => span.text.includes(words))?.fg
  return { ...setup, fake, ink }
}

test("no section while no account has a reset; one that comes shows at once, and goes once it is used", async () => {
  await using setup = await section([account("max-1", 80, [])])
  await setup.frame((frame) => frame.includes("top"))
  await setup.settle()
  expect(setup.app.captureCharFrame()).not.toContain("Usage resets")
  const now = { asOf: NOW, items: [account("max-1", 80, [{ refills: [FABLE], left: 1, endsAt: NOW + 70 * DAY }])] }
  setup.emit({ type: "pacer.accounts.updated", data: { accounts: now } })
  expect(await setup.frame((frame) => frame.includes("Usage resets"))).toMatch(
    /Usage resets\s+max-1 +fable 7d · until \d+ [A-Z][a-z]{2}\s/,
  )
  setup.emit({
    type: "pacer.accounts.updated",
    data: { accounts: { asOf: NOW, items: [account("max-1", 80, [])] } },
  })
  await setup.frame((frame) => !frame.includes("Usage resets"))
})

test("one stands out that refills a week nearly used up, or that ends soon; those come first, the rest is soft", async () => {
  const later = NOW + 70 * DAY
  const items = [
    account("fable-full", 100, [{ refills: [FABLE], left: 1, endsAt: later }], "fable"),
    account("ends-soon", 90, [{ refills: [WEEK], left: 1, endsAt: NOW + 6 * DAY }]),
    account("week-low", 20, [{ refills: [WEEK], left: 2, endsAt: later }]),
  ]
  expect(said(items)).toEqual([
    ["ends-soon", "7d", false, true],
    ["week-low", "2× 7d", true, false],
    ["fable-full", "fable 7d", false, false],
  ])
  await using setup = await section(items)
  await setup.frame((frame) => frame.includes("fable-full"))
  const { base, muted, feedback } = setup.theme.text
  expect(setup.ink("ends-soon")).toEqual(base)
  expect(setup.ink("2× 7d")).toEqual(feedback.warning.base)
  expect(setup.ink("fable-full")).toEqual(muted)
  expect(setup.ink("fable 7d")).toEqual(muted)
})

test("a used-up week it doesn't refill, a short window and an old reading don't make it stand out; the days are a setting", () => {
  const reset = (refills: Reset["refills"], days: number) => [{ refills, left: 1, endsAt: NOW + days * DAY }]
  const low = account("low", 5, reset([WEEK], 70))
  expect(said([account("other", 5, reset([FABLE], 70))])).toEqual([["other", "fable 7d", false, false]])
  const short = { ...low, windows: low.windows.map((window) => ({ ...window, seconds: 18_000 })) }
  expect(said([{ ...short, resets: reset([{ scope: "all", seconds: 18_000 }], 70) }])).toEqual([
    ["low", "5h", false, false],
  ])
  const old = low.windows.map((window) => ({ ...window, stale: true }))
  expect(said([{ ...low, windows: old }])).toEqual([["low", "7d", false, false]])
  expect(said([account("soon", 90, reset([WEEK], 10))], 14)).toEqual([["soon", "7d", false, true]])
  // Without an end, and of a window CPP names anew.
  expect(said([account("new", 90, [{ refills: [{ scope: "thirty_day" }], left: 1 }])])).toEqual([
    ["new", "thirty day", false, undefined],
  ])
})

test("a long account name gives way to what it refills and until when", async () => {
  await using setup = await section([
    account("somebody.with.a.long.name@example.com", 90, [{ refills: [FABLE], left: 1, endsAt: NOW + 70 * DAY }]),
  ])
  expect(await setup.frame((frame) => frame.includes("Usage resets"))).toMatch(
    /someb\S+ fable 7d · until \d+ [A-Z][a-z]{2} /,
  )
})

test("while CLIProxyPacer doesn't answer: faint, with the time it is from", async () => {
  await using setup = await section([account("max-1", 5, [{ refills: [WEEK], left: 1, endsAt: NOW + DAY }])])
  await setup.frame((frame) => frame.includes("max-1"))
  setup.emit({ type: "pacer.status", data: { status: status("unreachable") } })
  await setup.frame((frame) => /Usage resets +as of \d\d:\d\d/.test(frame))
  expect(setup.ink("max-1")).toEqual(setup.theme.text.faint)
})
