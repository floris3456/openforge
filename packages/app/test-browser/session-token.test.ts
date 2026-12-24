import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { keepSessionToken } from "../src/servers/connect/session-token"

const key = "openforge.session-token"

const now = Date.UTC(2026, 11, 24)

const token = (days: number, name = "signature") => `${now / 1000 + days * 24 * 60 * 60}.${name}`

const originalUrl = window.location.href

beforeEach(() => {
  window.location.href = "http://localhost/"
})

afterEach(() => {
  localStorage.removeItem(key)
  window.location.href = originalUrl
})

// A service as the page signed in by cookie sees it: the cookie itself is the browser's and out of a script's reach.
async function keep(input: { signedIn?: boolean; token?: string; url?: string }) {
  const asked: string[] = []

  const fetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (request: string | URL | Request, init?: RequestInit) => {
        const url = new URL(request instanceof Request ? request.url : request)
        const headers = new Headers(request instanceof Request ? request.headers : init?.headers)
        asked.push(url.pathname)

        // What a browser asks with this header gets a page and spends the code.
        if (headers.get("accept")?.includes("text/html")) throw new Error("asked for a page")

        if (url.pathname === "/api/pair" && input.signedIn !== false)
          return Response.json({ code: "one-time", expires_in: 300 })

        if (url.pathname === "/auth/connect/one-time" && input.token) return Response.json({ token: input.token })

        return Response.json({ _tag: "UnauthorizedError", message: "Authentication required" }, { status: 401 })
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  )

  try {
    await keepSessionToken(input.url ?? location.origin, now)
  } finally {
    fetch.mockRestore()
  }

  return asked
}

test("a page signed in by cookie keeps a token of its own", async () => {
  expect(await keep({ token: token(30) })).toEqual(["/api/pair", "/auth/connect/one-time"])
  expect(localStorage.getItem(key)).toBe(token(30))
})

test("a kept token stays until it has expired, so that signing in never lasts by itself", async () => {
  localStorage.setItem(key, token(1, "kept"))
  expect(await keep({ token: token(30) })).toEqual([])
  expect(localStorage.getItem(key)).toBe(token(1, "kept"))

  localStorage.setItem(key, token(-1, "old"))
  await keep({ token: token(30) })
  expect(localStorage.getItem(key)).toBe(token(30))
})

test("keeps nothing when the server refuses, has no password, or is another one than the page's", async () => {
  expect(await keep({ signedIn: false, token: token(30) })).toEqual(["/api/pair"])
  expect(await keep({})).toEqual(["/api/pair", "/auth/connect/one-time"])
  expect(await keep({ token: token(30), url: "http://127.0.0.1:1" })).toEqual([])
  expect(localStorage.getItem(key)).toBeNull()
})
