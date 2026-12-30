import { expect, test } from "bun:test"
import { edges, reached, slid, speed } from "../../src/review/slide"

// The website's rules (CLIProxyPacer's ui/src/app/pages/review/slide.ts): from 40 px on, faster the nearer.
test("the picture slides towards the edge the pointer is near, faster the nearer and past it, and nowhere else", () => {
  const from = reached(edges(600, 400, 1200, 800))
  const at = (x: number, y: number) => speed(edges(x, y, 1200, 800), from)
  expect(at(600, 400)).toEqual([0, 0])
  expect(at(1159, 400)).toEqual([0, 0])
  expect(at(1190, 400)).toEqual([420, 0])
  expect(at(10, 790)).toEqual([-420, 420])
  expect(at(1230, 400)[0]).toBeGreaterThan(at(1190, 400)[0])
  expect(at(5000, 400)).toEqual([1200, 0])
})

test("a press near the edge slides nothing by itself, only once the pointer goes on towards it or comes back to it", () => {
  const press = reached(edges(1185, 400, 1200, 800))
  expect(speed(edges(1185, 400, 1200, 800), press)).toEqual([0, 0])
  expect(speed(edges(1195, 400, 1200, 800), press)[0]).toBe(140)
  const back = reached(edges(1100, 400, 1200, 800), press)
  expect(speed(edges(1185, 400, 1200, 800), back)[0]).toBe(350)
})

test("it stops at the picture's end, and one that fits doesn't move", () => {
  expect(slid(0.5, 100, 2200, 1200)).toBe(0.6)
  expect(slid(0.99, 100, 2200, 1200)).toBe(1)
  expect(slid(0.5, 100, 1000, 1200)).toBe(0.5)
})
