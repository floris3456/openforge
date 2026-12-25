import { expect, test } from "bun:test"
import { ServerAuth } from "@opencode/server/auth"
import { Context, Effect, Layer, Option } from "effect"
import { HttpEffect, HttpRouter, HttpServer, HttpServerRequest } from "effect/http"
import { createHmac } from "node:crypto"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { authorizedRequest, pairedRequest } from "../src/middleware/authorization"
import { createRoutes } from "../src/routes"

// openforge: a service signs in both user names, its own and the one clients sent before 0.0.4. Whoever holds a pairing
// link's token counts as a paired device under either, or a policy against remote access would let it through as this
// computer's own.
const config = { password: Option.some("secret"), username: ServerAuth.USERNAME }
const issued = (password: string, now?: number) => {
  const token = ServerAuth.issueSession({ ...config, password: Option.some(password) }, now)
  if (!token) throw new Error("Expected a session token")
  return token
}
const token = issued("secret")
const [stamp, mac] = token.split(".")
const day = 24 * 60 * 60 * 1000
const old = issued("secret", Date.now() - 30 * day - 1000)

const signIn = (username: string, password: string) => {
  const request = HttpServerRequest.fromWeb(
    new Request("http://127.0.0.1:4096/api/info", {
      headers: { authorization: `Basic ${btoa(`${username}:${password}`)}` },
    }),
  )
  return {
    authorized: Effect.runSync(authorizedRequest(request, config)),
    paired: Effect.runSync(pairedRequest(request, config)),
  }
}

test.each(["openforge", "opencode"])("%s signs in with the password or a pairing link's token", (username) => {
  expect(signIn(username, "secret")).toEqual({ authorized: true, paired: false })
  expect(signIn(username, token)).toEqual({ authorized: true, paired: true })
})

test.each([
  ["another password", "wrong"],
  ["no password", ""],
  ["a token whose signature was changed", `${stamp}.${mac.slice(0, -1)}${mac.endsWith("A") ? "B" : "A"}`],
  ["a token whose date was changed", `${Number(stamp) + 1}.${mac}`],
  ["a token without its signature", `${stamp}.`],
  ["a token that has run out", old],
  ["a token withdrawn by a change of the password", issued("the password before")],
])("neither name signs in with %s", (_, password) => {
  for (const username of ["openforge", "opencode"])
    expect(signIn(username, password)).toEqual({ authorized: false, paired: false })
})

test.each(["", "custom", "OpenForge", "openforge "])("the unknown name %j signs in with nothing", (username) => {
  expect(signIn(username, "secret")).toEqual({ authorized: false, paired: false })
  expect(signIn(username, token)).toEqual({ authorized: false, paired: false })
})

test("a request without a sign-in, or with the cookie of an earlier release, is nobody's", () => {
  for (const headers of [undefined, { cookie: `opencode_session_4096=${token}` }]) {
    const request = HttpServerRequest.fromWeb(new Request("http://127.0.0.1:4096/api/info", { headers }))
    expect(Effect.runSync(authorizedRequest(request, config))).toBe(false)
    expect(Effect.runSync(pairedRequest(request, config))).toBe(false)
  }
})

test("file and media download routes reject a session cookie and require Basic auth or auth_token", () => {
  for (const path of ["/api/fs/file?path=README.md", "/api/experimental/media/abc123"]) {
    const withCookie = HttpServerRequest.fromWeb(
      new Request(`http://127.0.0.1:4096${path}`, { headers: { cookie: `opencode_session_4096=${token}` } }),
    )
    expect(Effect.runSync(authorizedRequest(withCookie, config))).toBe(false)

    const withBasic = HttpServerRequest.fromWeb(
      new Request(`http://127.0.0.1:4096${path}`, {
        headers: { authorization: `Basic ${btoa(`openforge:${token}`)}` },
      }),
    )
    expect(Effect.runSync(authorizedRequest(withBasic, config))).toBe(true)
  }
})

test("a token signs in until its end, also one from before the cookie went", () => {
  expect(signIn("openforge", issued("secret", Date.now() - 30 * day + 60_000))).toEqual({
    authorized: true,
    paired: true,
  })
  // What 0.0.166 issues, and its web page keeps for the update: `<seconds>.<signature>`.
  const kept = (end: number) => {
    const seconds = String(Math.floor(end / 1000))
    const key = createHmac("sha256", "secret").update("opencode-session-v1").digest()
    return `${seconds}.${createHmac("sha256", key).update(seconds).digest("base64url")}`
  }
  expect(signIn("openforge", kept(Date.now() + 12 * day))).toEqual({ authorized: true, paired: true })
  expect(signIn("openforge", kept(Date.now() - 1000))).toEqual({ authorized: false, paired: false })
})

it.live("a token that has run out opens none of the ways in, and gets no ticket for one", () =>
  Effect.gen(function* () {
    const tmp = yield* tmpdirScoped("openforge-sign-in-")
    const context = yield* Layer.build(
      createRoutes({
        password: "secret",
        database: { path: ":memory:" },
        models: { fetch: false },
        fs: { filewatcher: false },
        config: { directory: tmp.path, project: false, content: "{}" },
      }).pipe(Layer.provide(HttpServer.layerServices)),
    )
    const handler = Context.get(context, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(HttpEffect.toWebHandlerWith(context))
    const status = (path: string, password: string, init: { method?: string; headers?: object } = {}) =>
      Effect.promise(async () => {
        const basic = btoa(`openforge:${password}`)
        const url = new URL(path, "http://127.0.0.1:4096")
        const byHeader = await handler(
          new Request(url, { method: init.method, headers: { ...init.headers, authorization: `Basic ${basic}` } }),
        )
        await byHeader.body?.cancel()
        url.searchParams.set("auth_token", basic)
        const byAddress = await handler(new Request(url, { method: init.method, headers: { ...init.headers } }))
        await byAddress.body?.cancel()
        return [byHeader.status, byAddress.status]
      })
    const upgrade = { connection: "Upgrade", upgrade: "websocket" }
    const file = new URLSearchParams({ path: "gpu:~/clip.mp4" })
    const ways: [string, { method?: string; headers?: object }?][] = [
      ["/api/info"],
      ["/api/session"],
      ["/api/event"],
      ["/api/pty/pty_none/connect", { headers: upgrade }],
      ["/api/pty/pty_none/connect-token", { method: "POST", headers: { "x-opencode-ticket": "1" } }],
      ["/api/experimental/persistent-pty/pty_none/connect", { headers: upgrade }],
      ["/api/experimental/client-mcp", { headers: upgrade }],
      [`/api/experimental/machine/file/ticket?${file}`, { method: "POST" }],
      [`/api/experimental/machine/file/read?${file}`],
      ["/api/experimental/media/none"],
    ]
    for (const [path, init] of ways) {
      expect([path, yield* status(path, old, init)]).toEqual([path, [401, 401]])
      // The way itself is there: with a token that is still good the same request gets past the sign-in.
      const [byHeader, byAddress] = yield* status(path, token, init)
      expect([path, byHeader === 401, byAddress === 401]).toEqual([path, false, false])
    }
  }),
)
