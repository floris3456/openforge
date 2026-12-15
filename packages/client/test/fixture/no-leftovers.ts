import { afterAll, expect } from "bun:test"
import { leftovers } from "./service-fixture"

// Preloaded for the whole suite: once every test file ran, no fixture service may still run. One that does is stopped
// here, and the suite fails with its pid.
afterAll(async () => {
  const left = await leftovers()
  for (const pid of left) process.kill(pid, "SIGKILL")
  expect(left).toEqual([])
})
