import { expect, test } from "bun:test"
import { createAppFixture } from "./app"

// openforge: the server waited for its open connections as it stopped, so a request still held kept the fixture from
// ever closing, and the test ran into its time limit after all its checks had passed.
test("the app's fixture closes while its server still holds a request", async () => {
  const asked = Promise.withResolvers<void>()
  const setup = await createAppFixture({
    args: { sessionID: "ses_held" },
    fetch: (url) => {
      if (!url.pathname.startsWith("/api/session/ses_held")) return undefined
      asked.resolve()
      return new Promise<Response>(() => {})
    },
  })
  await setup.ready
  await asked.promise
  const closed = setup[Symbol.asyncDispose]().then(() => "closed")
  expect(await Promise.race([closed, Bun.sleep(15_000).then(() => "still open")])).toBe("closed")
})
