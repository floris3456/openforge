import { expect, test, type Page } from "@playwright/test"
import { fixture } from "../utils/session-fixture"
import { mockOpenCodeServer } from "../utils/mock-server"

const token = `${Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60}.signature`

const kept = (page: Page) => page.evaluate(() => localStorage.getItem("openforge.session-token"))

// Only a built page has its server at its own address, as a served one does.
test.skip(!process.env.CI && process.env.PLAYWRIGHT_BUILD !== "1")

// The cookie goes with the next large update of the service. A page that is signed in by it keeps a token for then.
test("a page signed in by cookie keeps a token", async ({ page, baseURL }) => {
  await openHome(page, baseURL!)
  await expect.poll(() => kept(page)).toBe(token)
})

test("a page signed in with a password asks for no token", async ({ page, baseURL }) => {
  const asked = await openHome(page, baseURL!, `/?auth_token=${encodeURIComponent(btoa("openforge:typed"))}`)
  await expect(page.getByText(fixture.project.name ?? "", { exact: true }).first()).toBeVisible()
  expect(asked).toEqual([])
  expect(await kept(page)).toBeNull()
})

async function openHome(page: Page, server: string, path = "/") {
  const asked: string[] = []

  await mockOpenCodeServer(page, {
    server,
    directory: fixture.directory,
    project: fixture.project,
    sessions: fixture.sessions,
    provider: fixture.provider,
    pageMessages: () => ({ items: [] }),
    pairing: { code: "one-time", token },
  })
  await page.route(`${server}/api/pair`, (route) => {
    asked.push(route.request().method())

    return route.fulfill({ json: { code: "one-time", expires_in: 300 } })
  })
  await page.goto(path)

  return asked
}
