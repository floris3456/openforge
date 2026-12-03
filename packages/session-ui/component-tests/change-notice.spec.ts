import { expect, story } from "../../stories/playwright/story"

// Workspace spec change-notices: the web app shows a change of the chat's prompt, a tool or an instruction file as the
// TUI does at medium, readable at a phone's width too.

const PROMPT = "Prompt changed: the agent's prompt +2 −1, tool read +2 −2, tool subagent (new)"

story(
  "a change notice opens to its changed lines, marked and readable at 1920, 1280 and 412",
  async ({ mount, page }) => {
    await page.setViewportSize({ width: 1920, height: 1080 })
    const timeline = await mount("current-session-timeline-rows--change-notices")
    const notices = timeline.locator('[data-component="change-notice"]')
    const prompt = notices.filter({ hasText: PROMPT })
    const file = notices.filter({ hasText: "packages/app/AGENTS.md changed +1 −1" })

    await expect(prompt.locator('[data-slot="change-notice-summary"]')).toHaveText(PROMPT)
    await expect(prompt.locator('[data-slot="change-notice-summary"]')).toHaveAttribute("aria-expanded", "true")
    await expect(prompt.locator('[data-slot="change-notice-heading"]')).toHaveText([
      "The agent's prompt",
      "Tool read",
      "Tool subagent · comes with the next cold point",
    ])

    const removed = prompt.locator('[data-slot="change-notice-line"][data-type="removed"]')
    const added = prompt.locator('[data-slot="change-notice-line"][data-type="added"]')
    await expect(removed.first()).toContainText("When tests fail, read the whole output before you change any code")
    await expect(removed.first().locator('[data-slot="change-notice-word"]')).toHaveText(["whole output"])
    await expect(added.first().locator('[data-slot="change-notice-word"]')).toHaveText(["first failing test"])
    // Markdown renders: bold without its asterisks, inline code, a link's text without its address.
    await expect(removed.first().locator("strong")).toHaveText("tests")
    await expect(prompt).not.toContainText("**")
    await expect(prompt.locator("code").first()).toHaveText("git push")
    await expect(prompt).toContainText("see the runbook.")
    await expect(prompt).not.toContainText("docs/runbooks")
    // The tool's description as a word diff, its input as the fields that came and went.
    await expect(prompt).toContainText("Reads a file or a directory.")
    await expect(removed.filter({ hasText: "Input field limit" })).toHaveCount(1)
    await expect(added.filter({ hasText: "Input field offset" })).toHaveCount(1)

    // No headers, fences or lines around the changes; a gap between the prompt's two changes.
    for (const text of ["@@", "```", "Rule twelve", "Rule twenty:", "While this chat's prompt cache"])
      await expect(prompt).not.toContainText(text)

    await expect(prompt.locator('[data-slot="change-notice-gap"]')).toHaveCount(1)
    // The gap says how many unchanged lines lie between the two changes.
    await expect(prompt.locator('[data-slot="change-notice-gap"]')).toHaveText("… 7 unchanged lines skipped")

    // A list item's marker shows as the view's bullet.
    const text = (locator: typeof prompt) => locator.locator('[data-slot="change-notice-text"]')
    await expect(text(removed.first())).toHaveText(/^• When tests fail/)
    await expect(text(added.filter({ hasText: "Never" }))).toHaveText(/^• Never git push/)
    await expect(prompt).not.toContainText("- Never")

    // The notice's line stands apart from its first change's heading, as the changes stand apart from each other.
    const box = (locator: typeof prompt) => locator.evaluate((element) => element.getBoundingClientRect().toJSON())
    const summary = await box(prompt.locator('[data-slot="change-notice-summary"]'))
    const headings = prompt.locator('[data-slot="change-notice-heading"]')
    const first = await box(headings.first())
    const lines = await box(prompt.locator('[data-slot="change-notice-lines"]').first())
    const second = await box(headings.nth(1))
    expect(first.top - summary.bottom).toBeGreaterThanOrEqual(12)
    expect(first.top - summary.bottom).toBe(second.top - lines.bottom)

    await expect(file.locator('[data-slot="change-notice-heading"]')).toHaveText("packages/app/AGENTS.md")
    await expect(file.locator('[data-slot="change-notice-word"]')).toHaveText(["tabs", "two spaces"])

    // The changed words stand out from their line, red from green.
    const background = (locator: typeof prompt) =>
      locator.evaluate((element) => getComputedStyle(element).backgroundColor)

    const line = { removed: await background(removed.first()), added: await background(added.first()) }

    expect(line.removed).not.toBe(line.added)
    // The signs in their red and green, bold.
    const sign = (locator: typeof prompt) =>
      locator
        .locator('[data-slot="change-notice-sign"]')
        .evaluate((element) => [getComputedStyle(element).color, getComputedStyle(element).fontWeight])
    const signs = { removed: await sign(removed.first()), added: await sign(added.first()) }
    expect(signs.removed[0]).not.toBe(signs.added[0])
    expect([signs.removed[1], signs.added[1]]).toEqual(["600", "600"])
    expect(await background(removed.first().locator('[data-slot="change-notice-word"]'))).not.toBe(line.removed)
    expect(await background(added.first().locator('[data-slot="change-notice-word"]'))).not.toBe(line.added)

    for (const width of [1920, 1280, 412]) {
      await page.setViewportSize({ width, height: 900 })
      // Long lines wrap within the timeline: nothing scrolls sideways, and the long line takes more than one row.
      await expect.poll(() => prompt.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
      const height = await removed.first().evaluate((element) => element.getBoundingClientRect().height)
      const lineHeight = await removed.first().evaluate((element) => parseFloat(getComputedStyle(element).lineHeight))

      if (width === 412) expect(height).toBeGreaterThan(lineHeight * 1.5)
    }

    // A click on the line closes it; it stays closed.
    await prompt.locator('[data-slot="change-notice-summary"]').click()
    await expect(prompt.locator('[data-slot="change-notice-summary"]')).toHaveAttribute("aria-expanded", "false")
    await expect(removed).toHaveCount(0)
    await expect(file.locator('[data-slot="change-notice-line"]')).toHaveCount(2)
  },
)
