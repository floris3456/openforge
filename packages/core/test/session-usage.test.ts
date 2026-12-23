import { expect, test } from "bun:test"
import { Usage } from "@opencode/ai/effect"
import { Money } from "@opencode/schema/money"
import { SessionUsage } from "@opencode/core/session/usage"

// $1 per million fresh input tokens, so a million of them price at $1 from the catalog.
const costs = [
  {
    input: Money.USDPerMillionTokens.make(1),
    output: Money.USDPerMillionTokens.make(2),
    cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
  },
]

test("prices the tokens from the catalog when the endpoint reports no cost", () => {
  expect(SessionUsage.record(new Usage({ nonCachedInputTokens: 1_000_000 }), costs).cost).toBe(Money.USD.make(1))
})

test("keeps a reported zero cost, as for a request a subscription covered", () => {
  expect(SessionUsage.record(new Usage({ nonCachedInputTokens: 1_000_000, cost: 0 }), costs)).toEqual({
    tokens: { input: 1_000_000, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: Money.USD.zero,
  })
})

const written = (cacheWriteInputTokens: number, cacheWrite1hInputTokens?: number) =>
  new Usage({ cacheWriteInputTokens, cacheWrite1hInputTokens })
const row = (write: number, write1h?: number) => ({
  input: Money.USDPerMillionTokens.make(4),
  output: Money.USDPerMillionTokens.make(20),
  cache: {
    read: Money.USDPerMillionTokens.make(0.2),
    write: Money.USDPerMillionTokens.make(write),
    ...(write1h === undefined ? {} : { write1h: Money.USDPerMillionTokens.make(write1h) }),
  },
})

test("prices each part of the cache writes at its own lifetime's price", () => {
  const cost = (usage: Usage, prices = [row(5, 8)]) => SessionUsage.record(usage, prices).cost
  // Both, only an hour, only five minutes.
  expect(cost(written(3_000_000, 2_000_000))).toBe(Money.USD.make(21))
  expect(cost(written(3_000_000, 3_000_000))).toBe(Money.USD.make(24))
  expect(cost(written(3_000_000, 0))).toBe(Money.USD.make(15))
  // A provider that doesn't say, and a price list with one price for writes: as before.
  expect(cost(written(3_000_000))).toBe(Money.USD.make(15))
  expect(cost(written(3_000_000, 2_000_000), [row(5)])).toBe(Money.USD.make(15))
  // A part is never more than the whole.
  expect(cost(written(3_000_000, 9_000_000))).toBe(Money.USD.make(24))
  expect(cost(written(3_000_000, Number.NaN))).toBe(Money.USD.make(15))
  // A long prompt's prices are its tier's.
  const tiers = [row(5, 8), { ...row(10, 16), tier: { type: "context" as const, size: 200_000 } }]
  expect(cost(written(3_000_000, 2_000_000), tiers)).toBe(Money.USD.make(42))
  // What the endpoint says it charged still wins, and the stored tokens stay the sum.
  const recorded = SessionUsage.record(
    new Usage({ cacheWriteInputTokens: 3_000_000, cacheWrite1hInputTokens: 2_000_000, cost: 1 }),
    [row(5, 8)],
  )
  expect(recorded).toEqual({
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 3_000_000 } },
    cost: Money.USD.make(1),
  })
})
