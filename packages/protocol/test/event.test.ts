import { expect, test } from "bun:test"
import { SchemaAST } from "effect"
import { isOpenCodeEvent, isOpenCodeEventType, OpenCodeEvent, type OpenCodeEventEncoded } from "../src/groups/event.js"

type JsonShape<Value> = Value extends string | number | boolean | null
  ? Value
  : Value extends undefined
    ? never
    : Value extends ReadonlyArray<infer Item>
      ? ReadonlyArray<JsonShape<Item>>
      : Value extends object
        ? {
            readonly [Key in keyof Value as undefined extends Value[Key] ? never : Key]: JsonShape<Value[Key]>
          } & {
            readonly [Key in keyof Value as undefined extends Value[Key] ? Key : never]?: JsonShape<
              Exclude<Value[Key], undefined>
            >
          }
        : Value

// JSON.stringify omits undefined object properties, so normalize them before
// requiring every runtime event shape to fit its encoded wire contract.
const wireReady: [JsonShape<OpenCodeEvent>] extends [JsonShape<OpenCodeEventEncoded>] ? true : false = true

test("classifies public events by type", () => {
  expect(isOpenCodeEvent({ type: "server.connected" })).toBe(true)
  expect(isOpenCodeEvent({ type: "mcp.status.changed" })).toBe(true)
  expect(isOpenCodeEvent({ type: "mcp.resources.changed" })).toBe(true)
  expect(isOpenCodeEvent({ type: "mcp.tools.changed" })).toBe(false)
  expect(isOpenCodeEvent({ type: "acme.updated" })).toBe(false)
})

test("knows the type of every event the stream's schema has, and no other", () => {
  const types = OpenCodeEvent.members.map((member) => {
    const type = member.fields.type.ast
    return SchemaAST.isLiteral(type) ? String(type.literal) : "rpc.example.updated"
  })
  expect(types.length).toBeGreaterThan(100)
  expect(types.filter((type) => !isOpenCodeEventType(type))).toEqual([])
  expect(isOpenCodeEventType("tomorrow.invented")).toBe(false)
})

test("keeps public event runtime values within the encoded contract", () => {
  expect(wireReady).toBe(true)
})
