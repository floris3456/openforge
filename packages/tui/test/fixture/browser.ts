import { spyOn } from "bun:test"
import type { Attention } from "@opencode/schema/attention"
import * as Open from "@opencode/util/open"
import { json } from "./tui-client"

/**
 * Every address the app opens, whichever way: on this host, whose browser a test must not start, or through the
 * service, whose route `fetch` answers.
 */
export function openedAddresses(answer: Attention.Browser = { type: "opened", computer: "desk" }) {
  const urls: string[] = []
  const own = spyOn(Open, "openUrl").mockImplementation(async (url) => {
    urls.push(url)
    return undefined as never
  })
  return {
    urls,
    async fetch(url: URL, request: Request) {
      if (url.pathname !== "/api/experimental/attention/browser") return undefined
      urls.push((await request.json()).url)
      return json({ data: answer })
    },
    [Symbol.dispose]: () => own.mockRestore(),
  }
}
