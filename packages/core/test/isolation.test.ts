import { expect, test } from "bun:test"
import path from "node:path"
import { TestIsolation } from "./isolation"

test("runs in homes of their own share what Bun made of the sources", () => {
  const [one, other] = ["/tmp/one", "/tmp/other"].map((home) => TestIsolation.environment(home, {}))
  const cache = one?.BUN_RUNTIME_TRANSPILER_CACHE_PATH
  expect(cache).toStartWith(path.resolve(import.meta.dir, "..") + path.sep)
  expect(other?.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe(cache)
  // This run reads it too.
  expect(process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH).toBe(cache)
})
