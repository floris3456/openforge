import { expect, test } from "bun:test"
import { stepBack, stepTo } from "./steps"

const walk = (...paths: readonly string[]) => paths.reduce<readonly string[]>(stepTo, [])

test("back goes from a helper's chat to the chat it was opened from", () => {
  expect(stepBack(walk("/main", "/helper"))).toBe("/main")
})

test("back on the chat the app opened is the shell's", () => {
  expect(stepBack(walk("/main"))).toBeUndefined()
  expect(stepBack(walk("/main", "/main"))).toBeUndefined()
})

test("going up by the title leaves no step back down", () => {
  expect(walk("/main", "/helper", "/main")).toEqual(["/main"])
  expect(walk("/main", "/helper", "/inner", "/helper")).toEqual(["/main", "/helper"])
})
