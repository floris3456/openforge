import { expect, test, type Page } from "@playwright/test"
import { fixture } from "../utils/session-fixture"
import { mockOpenCodeServer } from "../utils/mock-server"

const now = Math.floor(Date.now() / 1000)

const token = `${now + 30 * 24 * 60 * 60}.signature`

// Only a built page has its server at its own address, as a served one does.
test.skip(!process.env.CI && process.env.PLAYWRIGHT_BUILD !== "1")

test("a pairing link opened in the browser signs the page in for good and leaves no trace of its code", async ({
  page,
  baseURL,
}) => {
  await serve(page, baseURL!)
  await page.goto("/#pair=one-time")
  await signedIn(page)
  expect(page.url()).not.toContain("one-time")
  expect(await page.evaluate(() => JSON.stringify([history.state, { ...localStorage }]))).not.toContain("one-time")

  await page.goto("about:blank")
  await page.goBack()
  await signedIn(page)
  expect(page.url()).not.toContain("one-time")

  await page.goto("/")
  await signedIn(page)
})

test("a new pairing link replaces a password the server no longer takes", async ({ page, baseURL }) => {
  await serve(page, baseURL!)
  await page.addInitScript((url) => {
    if (sessionStorage.getItem("set")) return
    sessionStorage.setItem("set", "1")
    localStorage.setItem("server.v3", JSON.stringify({ list: [{ type: "http", http: { url, password: "stale" } }] }))
  }, baseURL!)
  await page.goto("/")
  await expect(page.getByLabel("Pairing link", { exact: true })).toBeVisible()
  await page.goto("about:blank")
  await page.goto("/#pair=one-time")
  await signedIn(page)
  await page.reload()
  await signedIn(page)
})

test("a used pairing link says so on the sign-in screen", async ({ page, baseURL }) => {
  await serve(page, baseURL!)
  await page.goto("/#pair=other")
  await expect(
    page.getByRole("alert").filter({ hasText: /This pairing link expired or was already used/ }),
  ).toBeVisible()
  await expect(page.getByLabel("Pairing link", { exact: true })).toBeVisible()
  expect(page.url()).not.toContain("other")
})

test("a used pairing link says so and leaves a signed-in page signed in", async ({ page, baseURL }) => {
  await serve(page, baseURL!)
  await page.goto("/#pair=one-time")
  await signedIn(page)
  await page.goto("about:blank")
  await page.goto("/#pair=one-time")
  await signedIn(page)
  await expect(page.getByText(/This pairing link expired or was already used/)).toBeVisible()
})

test("a page that was signed in by cookie goes on with the token it kept", async ({ page, baseURL }) => {
  await serve(page, baseURL!)
  await page.addInitScript((value) => {
    if (sessionStorage.getItem("set")) return
    sessionStorage.setItem("set", "1")
    localStorage.setItem("openforge.session-token", value)
  }, token)
  await page.goto("/")
  await signedIn(page)
  expect(await page.evaluate(() => localStorage.getItem("openforge.session-token"))).toBeNull()
  await page.reload()
  await signedIn(page)
})

test("a renewed token in storage replaces an older saved session token", async ({ page, baseURL }) => {
  await serve(page, baseURL!)
  const older = `${now + 10 * 24 * 60 * 60}.older`
  await page.addInitScript(
    ([url, saved, fresh]) => {
      if (sessionStorage.getItem("set")) return
      sessionStorage.setItem("set", "1")
      localStorage.setItem("server.v3", JSON.stringify({ list: [{ type: "http", http: { url, password: saved } }] }))
      localStorage.setItem("openforge.session-token", fresh!)
    },
    [baseURL!, older, token],
  )
  await page.goto("/")
  await signedIn(page)
  expect(await page.evaluate(() => localStorage.getItem("openforge.session-token"))).toBeNull()
  await page.reload()
  await signedIn(page)
})

test("a page whose token has run out says how to pair again", async ({ page, baseURL }) => {
  await serve(page, baseURL!)
  const past = `${now - 60}.signature`
  await page.addInitScript(
    ([url, password]) => {
      localStorage.setItem("openforge.session-token", password!)
      localStorage.setItem("server.v3", JSON.stringify({ list: [{ type: "http", http: { url, password } }] }))
    },
    [baseURL!, past],
  )
  await page.goto("/")
  await expect(page.getByLabel("Pairing link", { exact: true })).toBeVisible()
  await expect(page.getByText("openforge pair", { exact: true })).toBeVisible()
})

function serve(page: Page, server: string) {
  return mockOpenCodeServer(page, {
    server,
    directory: fixture.directory,
    project: fixture.project,
    sessions: fixture.sessions,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
    password: token,
    pairing: { code: "one-time", token },
  })
}

function signedIn(page: Page) {
  return expect(page.getByPlaceholder("Search sessions")).toBeVisible()
}
