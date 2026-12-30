import { expect, test } from "bun:test"
import { ReadAhead } from "@opencode/core/database/read-ahead"

// Which reads go with a turn's event: those that came after it more than once, for whichever chat.

const row = (id: string): ReadAhead.Read => ["select row", [id], 1]
const goal = (id: string): ReadAhead.Read => ["select kv", [`goal:${id}`], 1]

test("a read that came twice after an event goes with it, for any chat, and one naming a message never does", () => {
  const plan = ReadAhead.make()
  ReadAhead.learn(plan, "started", ["ses_a"], [row("ses_a"), goal("ses_a"), ["select message", ["msg_1"], 1]])
  expect(ReadAhead.at(plan, "started", ["ses_a"])).toEqual([])
  ReadAhead.learn(plan, "started", ["ses_b"], [row("ses_b"), goal("ses_b"), ["select message", ["msg_2"], 1]])
  expect(ReadAhead.at(plan, "started", ["ses_c"])).toEqual([row("ses_c"), goal("ses_c")])
  expect(ReadAhead.at(plan, "ended", ["ses_c"])).toEqual([])
})

test("a read nobody asks for any more goes after three turns, and one asked for now and then stays", () => {
  const plan = ReadAhead.make()
  for (const id of ["ses_a", "ses_b"]) ReadAhead.learn(plan, "started", [id], [row(id), goal(id)])
  ReadAhead.learn(plan, "started", ["ses_a"], [row("ses_a")])
  ReadAhead.learn(plan, "started", ["ses_a"], [row("ses_a")])
  expect(ReadAhead.at(plan, "started", ["ses_a"])).toHaveLength(2)
  ReadAhead.learn(plan, "started", ["ses_a"], [row("ses_a")])
  expect(ReadAhead.at(plan, "started", ["ses_a"])).toEqual([row("ses_a")])
})

test("a chat's unit goes once it came twice alike, for that chat alone, and stops with the first time nobody asks", () => {
  const plan = ReadAhead.make()
  const history = (id: string, through?: number): ReadAhead.Read => ["unit:history", [JSON.stringify([id, through])], 0]
  const at = (id: string) => ReadAhead.at(plan, "delivered", [id])
  ReadAhead.learn(plan, "delivered", ["ses_a"], [history("ses_a")])
  // One that names how far the chat had got never comes again.
  ReadAhead.learn(plan, "delivered", ["ses_a"], [history("ses_a", 7)])
  ReadAhead.learn(plan, "delivered", ["ses_b"], [history("ses_b")])
  expect([at("ses_a"), at("ses_b")]).toEqual([[], []])
  ReadAhead.learn(plan, "delivered", ["ses_a"], [history("ses_a")])
  expect([at("ses_a"), at("ses_b"), at("ses_c")]).toEqual([[history("ses_a")], [], []])
  ReadAhead.learn(plan, "delivered", ["ses_a"], [])
  expect(at("ses_a")).toEqual([])
})

test("a read from a number on goes only for the chat that asked for it, and one with a limit or an exact number for any", () => {
  const plan = ReadAhead.make()
  const since = (id: string, seq: number): ReadAhead.Read => [
    "select … where s = ? and seq >= ? limit ?",
    [id, seq, 1],
    1,
  ]
  const within = (id: string, seq: number): ReadAhead.Read => ["select … where s = ? and seq > max(a, ?)", [id, seq], 1]
  const newest = (id: string): ReadAhead.Read => [
    "select … where s = ? and removed = ? order by seq limit ?",
    [id, 0, 20],
    1,
  ]
  // Two new chats ask from the same number on: it's no other chat's place all the same.
  for (const id of ["ses_a", "ses_b", "ses_a"])
    ReadAhead.learn(plan, "started", [id], [since(id, 7), within(id, 7), newest(id)])
  const at = (id: string) => ReadAhead.at(plan, "started", [id])
  expect(at("ses_c")).toEqual([newest("ses_c")])
  expect(at("ses_b")).toEqual([newest("ses_b")])
  expect(at("ses_a")).toEqual([newest("ses_a"), since("ses_a", 7), within("ses_a", 7)])
  ReadAhead.learn(plan, "started", ["ses_a"], [since("ses_a", 9), newest("ses_a")])
  expect(at("ses_a")).toEqual([newest("ses_a")])
})

test("a read of all of a chat's messages goes only for the chat that asked for it, and one held to some of them for any", () => {
  const plan = ReadAhead.make()
  const from = `select "data" from "session_message" where "session_message"."session_id" = ?`
  const all = (id: string): ReadAhead.Read => [
    `${from} and "session_message"."type" = ? order by "session_message"."seq" desc`,
    [id, "synthetic"],
    1,
  ]
  const some = (id: string): ReadonlyArray<ReadAhead.Read> => [
    [`${from} order by "session_message"."seq" desc limit 1`, [id], 1],
    [`${from} and "session_message"."seq" > (select max("before"."seq") from "session_message" as "before")`, [id], 1],
    [`select "id" from "session_inbox" where "session_inbox"."session_id" = ?`, [id], 1],
  ]
  for (const id of ["ses_a", "ses_b", "ses_a"]) ReadAhead.learn(plan, "started", [id], [all(id), ...some(id)])
  const at = (id: string) => ReadAhead.at(plan, "started", [id])
  expect(at("ses_c")).toEqual([...some("ses_c")])
  expect(at("ses_a")).toEqual([...some("ses_a"), all("ses_a")])
})

test("a read that comes after its place was learned counts as asked for", () => {
  const plan = ReadAhead.make()
  for (const id of ["ses_a", "ses_b", "ses_a", "ses_b", "ses_a"]) {
    ReadAhead.learn(plan, "ended", [id], [])
    ReadAhead.late(plan, "ended", [id], row(id))
  }
  expect(ReadAhead.at(plan, "ended", ["ses_c"])).toEqual([row("ses_c")])
})

test("a request's reads are learned with every name it is about", () => {
  const plan = ReadAhead.make()
  const message = (chat: string, id: string): ReadAhead.Read => ["select message", [id, chat], 1]
  ReadAhead.learn(plan, "prompt", ["ses_a", "msg_1"], [message("ses_a", "msg_1")])
  ReadAhead.learn(plan, "prompt", ["ses_b", "msg_2"], [message("ses_b", "msg_2")])
  expect(ReadAhead.at(plan, "prompt", ["ses_c", "msg_3"])).toEqual([message("ses_c", "msg_3")])
})
