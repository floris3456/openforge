import { afterEach, beforeEach, expect, jest, test } from "bun:test"
import { createSteadyFetch } from "./steady-fetch"

const messages = "http://127.0.0.1:4096/api/session/ses_a/message?limit=40&order=desc"

/** A server that treats its requests one after the other as the list says. */
function server(...answers: readonly ("hangs" | "breaks" | "answers")[]) {
  const asked: string[] = []

  const fetch = createSteadyFetch(
    Object.assign(
      async (resource: RequestInfo | URL) => {
        const request = resource instanceof Request ? resource : new Request(resource)
        const answer = answers[asked.length] ?? "answers"
        asked.push(request.method)

        if (answer === "breaks") throw new TypeError("Failed to fetch")

        if (answer === "answers") return Response.json({ asked: asked.length })

        return new Promise<Response>((_, reject) => {
          request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true })
        })
      },
      { preconnect: () => {} },
    ),
  )

  return { asked, fetch }
}

/** Lets what waits on promises alone go on, a few rounds deep. */
const settle = async () => {
  for (const _ of Array.from({ length: 30 })) await Promise.resolve()
}

const pass = async (ms: number) => {
  await settle()
  jest.advanceTimersByTime(ms)
  await settle()
}

beforeEach(() => void jest.useFakeTimers())

afterEach(() => void jest.useRealTimers())

test("a read whose answer never comes is asked again", async () => {
  const { asked, fetch } = server("hangs", "answers")
  const answer = fetch(messages)
  await pass(6_000)
  await pass(300)
  expect(await (await answer).json()).toEqual({ asked: 2 })
  expect(asked).toHaveLength(2)
})

test("a read under way when the network comes back is asked again without waiting out its time", async () => {
  const { fetch } = server("hangs", "answers")
  const answer = fetch(messages)
  await pass(1_000)
  window.dispatchEvent(new Event("online"))
  await pass(300)
  expect(await (await answer).json()).toEqual({ asked: 2 })
})

test("a read that keeps failing says so in the end", async () => {
  const { asked, fetch } = server("breaks", "breaks", "breaks")
  const answer = Promise.allSettled([fetch(messages)])
  await pass(300)
  await pass(1_500)
  expect(await answer).toMatchObject([{ status: "rejected", reason: { name: "TypeError" } }])
  expect(asked).toHaveLength(3)
})

test("what changes something is sent once", async () => {
  const { asked, fetch } = server("breaks")
  const answer = Promise.allSettled([fetch(messages, { method: "POST", body: "{}" })])
  await pass(2_000)
  expect(await answer).toMatchObject([{ status: "rejected", reason: { name: "TypeError" } }])
  expect(asked).toEqual(["POST"])
})

test("a caller that gives up is not kept waiting", async () => {
  const { asked, fetch } = server("hangs")
  const caller = new AbortController()
  const answer = Promise.allSettled([fetch(messages, { signal: caller.signal })])
  await pass(100)
  caller.abort(new DOMException("gone", "AbortError"))
  await settle()
  expect(await answer).toMatchObject([{ status: "rejected", reason: { name: "AbortError" } }])
  expect(asked).toHaveLength(1)
})
