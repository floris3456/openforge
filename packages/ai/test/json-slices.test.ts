import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { HttpClientRequest } from "effect/http"
import { ProviderShared } from "../src/protocols/shared.js"
import * as EventLoop from "../src/utils/event-loop.js"
import { it } from "./lib/effect.js"

// A long chat's request is encoded and sent in slices, so the event loop gets turns meanwhile (task 6aghfbm2zdq2):
// the text and the bytes must be those of the one-call versions. A short one, every request of a small chat, is not:
// slicing costs about twice the CPU, and a turn costs the fiber its place behind every other ready one.

class Point {
  constructor(
    readonly x: number,
    readonly y: number,
  ) {}
}

const values: ReadonlyArray<readonly [string, unknown]> = [
  ["scalars", [null, true, false, 0, -0, 1.5, NaN, Infinity, -Infinity, "", "text"]],
  ["strings JSON escapes", { quote: '"', slash: "\\", newline: "a\nb", control: "\u0001", lone: "\ud800", pair: "😀" }],
  ["members JSON.stringify leaves out", { a: undefined, b: () => 1, c: Symbol("c"), d: 1 }],
  ["array items JSON.stringify writes as null", [undefined, () => 1, Symbol("s"), 2]],
  // oxlint-disable-next-line no-sparse-arrays
  ["holes", [1, , 3]],
  [
    "toJSON members",
    { at: new Date(0), gone: { toJSON: () => undefined }, list: [new Date(1), { toJSON: () => "x" }] },
  ],
  ["class instances", { point: new Point(1, 2), items: [new Point(3, 4)] }],
  ["integer keys first", { b: 1, 2: "two", a: 3, 1: "one" }],
  [
    "a null prototype",
    Object.assign(Object.create(null), { a: 1, nested: Object.assign(Object.create(null), { b: 2 }) }),
  ],
  ["empty", { object: {}, array: [], nested: [[], {}] }],
  [
    "deeper than the split",
    {
      messages: [
        { role: "user", content: [{ type: "text", text: "hi", deep: { deeper: [{ deepest: [1, { a: 2 }] }] } }] },
      ],
    },
  ],
  ["a top-level array", [{ a: [1, [2, [3, [4, [5]]]]] }, "b"]],
  ["a top-level string", "just text"],
]

describe("ProviderShared.encodeJsonInSlices", () => {
  for (const [name, value] of values)
    it.live(`writes JSON.stringify's text: ${name}`, () =>
      Effect.gen(function* () {
        expect(yield* ProviderShared.encodeJsonInSlices(value)).toBe(JSON.stringify(value))
      }),
    )

  it.live("gives the event loop turns while it encodes a long request", () =>
    Effect.gen(function* () {
      const body = {
        model: "fixture",
        messages: Array.from({ length: 2_000 }, (_, index) => ({
          role: index % 2 ? "assistant" : "user",
          content: [{ type: "text", text: `${index} — ${"words of a long chat ".repeat(400)}` }],
        })),
      }
      const turns = { count: 0 }
      const timer = setInterval(() => turns.count++, 0)
      const text = yield* ProviderShared.encodeJsonInSlices(body).pipe(
        Effect.ensuring(Effect.sync(() => clearInterval(timer))),
      )
      expect(text).toBe(JSON.stringify(body))
      // At least the turns before and after it, and one for each slice of `SLICE_MS` in between.
      expect(turns.count).toBeGreaterThanOrEqual(2)
    }),
  )
})

describe("ProviderShared.encodeJsonFor", () => {
  const body = { model: "fixture", messages: [{ role: "user", content: [{ type: "text", text: "hi — there" }] }] }

  it.live("encodes a short request's body in one call, without a turn", () =>
    Effect.gen(function* () {
      const calls = EventLoop.counts.calls
      expect(yield* ProviderShared.encodeJsonFor(body, EventLoop.SLICE_CHARS - 1)).toBe(JSON.stringify(body))
      expect(EventLoop.counts.calls).toBe(calls)
    }),
  )

  it.live("encodes a long request's body in slices", () =>
    Effect.gen(function* () {
      const calls = EventLoop.counts.calls
      expect(yield* ProviderShared.encodeJsonFor(body, EventLoop.SLICE_CHARS)).toBe(JSON.stringify(body))
      expect(EventLoop.counts.calls).toBeGreaterThan(calls)
    }),
  )
})

describe("ProviderShared.jsonPostEffect", () => {
  const bytesSent = (body: string) =>
    Effect.gen(function* () {
      const request = yield* ProviderShared.jsonPostEffect({ url: "https://api.test/v1/chat", body })
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie)
      return {
        type: web.headers.get("content-type"),
        bytes: new Uint8Array(yield* Effect.promise(() => web.arrayBuffer())),
      }
    })

  it.live("sends a long body's UTF-8 bytes, a surrogate pair at the edge of a chunk included", () =>
    Effect.gen(function* () {
      // Long enough to go in chunks, and the first chunk would end between the emoji's two halves.
      const body = JSON.stringify({ text: `${"a".repeat(2 ** 21 - 10)}😀${"é".repeat(EventLoop.SLICE_CHARS)}😀` })
      expect(body.charCodeAt(2 ** 21 - 1)).toBeGreaterThanOrEqual(0xd800)
      const sent = yield* bytesSent(body)
      expect(sent.type).toBe("application/json")
      expect(sent.bytes).toEqual(new TextEncoder().encode(body))
    }),
  )

  it.live("sends a short body as text, as before", () =>
    Effect.gen(function* () {
      const body = JSON.stringify({ text: "short 😀" })
      expect((yield* bytesSent(body)).bytes).toEqual(new TextEncoder().encode(body))
    }),
  )
})
