import { expect, test } from "bun:test"
import type { PacerReviewItem } from "@opencode/client"
import { answersFirst, newestRead, nextFor, partsAfter, type From, type Given, type Row } from "../../src/review/onward"

// Where a review leads once he is done with it (workspace task k3az8f5vxj6k): the website's rules, CLIProxyPacer's
// `onward.test.ts`.

const row = (id: string, since: number, more: Partial<Row> = {}): Row => ({
  ...{ task: { id }, project: { id: "shop" }, since, part: "waiting" },
  ...more,
})
const goal = { id: "opening" }
const from = (row: Row, more: Partial<From> = {}): From => ({
  ...{ task: row.task.id, top: row.task.parent?.id ?? row.task.id, goal: row.goal?.id, project: row.project?.id, row },
  ...more,
})
const next = (rows: Row[], of: From, two = true) => nextFor(rows, of, two)?.task.id

test("the task's own first, then its goal's, its project's, then the other projects'", () => {
  const sign = row("sign", 50, { goal })
  const own = row("hang", 10, { task: { id: "hang", parent: { id: "sign" } } })
  const same = row("lamp", 20, { goal })
  const project = row("door", 40)
  const yard = row("gate", 60, { project: { id: "yard" } })
  expect(next([sign, own, same, project, yard], from(sign))).toBe("hang")
  expect(next([sign, same, project, yard], from(sign))).toBe("lamp")
  expect(next([sign, project, yard], from(sign))).toBe("door")
  expect(next([sign, yard], from(sign))).toBe("gate")
  expect(next([sign], from(sign))).toBeUndefined()
  expect(next([], from(sign))).toBeUndefined()
})

test("in its project the one after it in the list, the newest first; at the end the one before it", () => {
  const [a, b, c] = [row("a", 30), row("b", 5, { newest: 20 }), row("c", 10)]
  expect(next([a, b, c], from(b))).toBe("c")
  expect(next([a, b, c], from(c))).toBe("b")
  expect(next([c, a], from(b))).toBe("c")
  expect(next([a, b, c], { ...from(b), task: "x", top: "x", row: undefined })).toBe("a")
})

test("his list in two parts: one that waits for his answer, never one that was passed; from a passed one those first", () => {
  const [a, c] = [row("a", 30), row("c", 10)]
  const [done, more] = [row("done", 25, { part: "passed" }), row("more", 5, { part: "passed" })]
  expect(next([a, done, c], from(a))).toBe("c")
  expect(next([a, done], from(a))).toBeUndefined()
  expect(next([done, more, c], from(done))).toBe("more")
  expect(next([done, c], from(done))).toBe("c")
  expect(next([a, done, c], from(a), false)).toBe("done")
})

test("of a task's own parts those with what needs him, and where he answered one of the others", () => {
  const part = (task: string, his?: number[]) => ({
    task,
    title: task,
    round: 1,
    items: [1, 2],
    ...(his ? { his } : {}),
  })
  const parts = [part("s1", [1]), part("s2", []), part("s3", [2]), part("s4", [])]
  const left = (at: number, answered = new Map<string, Set<number>>()) =>
    partsAfter(parts, at, answered).map((one) => [one.task, one.his])
  expect(left(0)).toEqual([["s3", [2]]])
  expect(left(2, new Map([["s4 1", new Set([2])]]))).toEqual([
    ["s1", [1]],
    ["s4", [2]],
  ])
  expect(partsAfter([part("s1"), part("s2")], 1, new Map()).map((one) => one.task)).toEqual(["s1"])
  expect(partsAfter([part("s1"), { ...part("s2"), held: { at: 1, verdict: "pass" } }], 0, new Map())).toEqual([])
})

test("an end goes after his answers: one that got lost is given again first, and with it still lost nothing is ended", async () => {
  const given = (n: number, lost: boolean): Given => ({
    ...{ on: { n, kind: "picture", name: `${n}` } satisfies PacerReviewItem, answer: { verdict: "pass" }, lost },
  })
  const calls: string[] = []
  const again = async (one: Given) => void calls.push(`again ${one.on.n}`)
  const send = async () => (calls.push("end"), "sent")
  const all = [given(1, true), given(2, false)]
  expect(await answersFirst(all, again, send)).toBe("sent")
  expect(all.map((one) => one.lost)).toEqual([false, false])
  const still = given(3, true)
  const refuse = () => Promise.reject(new Error("no answer"))
  expect(await answersFirst([still], refuse, send).catch((error: Error) => error.message)).toBe("no answer")
  expect(still.lost).toBe(true)
  expect(calls).toEqual(["again 1", "end"])
})

test("a list read before another counts no more once that one is in", async () => {
  const take = newestRead()
  const taken: string[] = []
  const slow = Promise.withResolvers<string>()
  const first = take(slow.promise, (value) => taken.push(value))
  expect(await take(Promise.resolve("new"), (value) => taken.push(value))).toBe(true)
  slow.resolve("old")
  await first
  expect(taken).toEqual(["new"])
  expect(await take(Promise.reject(new Error("no answer")), () => undefined)).toBe(false)
})
