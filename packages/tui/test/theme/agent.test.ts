import { describe, expect, test } from "bun:test"
import { RGBA } from "@opentui/core"
import { oklchToHex, parseThemeDocument, resolveThemeDocument, rgbToOklch } from "@opencode/theme/tui"
import { allThemes, parseTheme } from "../../src/theme"
import { agentColour, agentHue, agentSettings, agentTheme, SHADE_STEP } from "../../src/theme/agent"
import { hex } from "../../src/theme/custom"
import type { AgentThemePart } from "../../src/config"

// openforge (spec agent-theme): the agent theme is a base theme whose chosen parts take the agent's hue at their own
// lightness; everything else, and status, diff and code colours always, stays the base theme's exactly.

const all: AgentThemePart[] = ["background", "panels", "borders", "accents", "headings", "text"]

function colours(theme: object, prefix = ""): Record<string, string> {
  return Object.fromEntries(
    Object.entries(theme).flatMap(([key, value]): [string, string][] => {
      if (key === "hue" || key === "categorical" || typeof value === "function") return []
      if (value instanceof RGBA) return [[`${prefix}${key}`, hex(value)]]
      if (value && typeof value === "object") return Object.entries(colours(value, `${prefix}${key}.`))
      return []
    }),
  )
}

function agent(
  name: string,
  follow: AgentThemePart[],
  hue = 150,
  strength: "subtle" | "clear" | "strong" = "clear",
  shade = 0,
) {
  const base = parseTheme(allThemes()[name]!, name)
  return { base, theme: parseThemeDocument(agentTheme(base, { hue, shade }, { follow, strength }), "agent") }
}

const oklch = (color: RGBA) => rgbToOklch(color.r, color.g, color.b)

describe("agent theme", () => {
  test("a chat's hue is one of the badge palette's 24, the same for the same chat, and spread over all of them", () => {
    expect(agentHue("ses_alpha")).toBe(agentHue("ses_alpha"))
    const hues = Array.from({ length: 400 }, (_, index) => agentHue(`ses_${index.toString(36)}x${index * 7919}`))
    expect(hues.every((hue) => hue % 15 === 0 && hue >= 0 && hue < 360)).toBeTrue()
    expect(new Set(hues).size).toBe(24)
  })

  test("settings default to opencode with the background and panels, clear; the agent theme can't be its own base", () => {
    expect(agentSettings(undefined)).toEqual({ base: "opencode", follow: ["background", "panels"], strength: "clear" })
    expect(agentSettings({ base: "agent", follow: [], strength: "strong" })).toEqual({
      base: "opencode",
      follow: [],
      strength: "strong",
    })
  })

  test.each(["opencode", "dracula", "github", "nord"])(
    "%s: only the background follows, in the agent's hue at its own lightness, and nothing else of the screen changes",
    (name) => {
      const { base, theme } = agent(name, ["background"])
      for (const mode of ["dark", "light"] as const) {
        const before = resolveThemeDocument(base, mode)
        const after = resolveThemeDocument(theme, mode)
        const was = oklch(before.background.base)
        const now = oklch(after.background.base)
        expect(Math.abs(now.h - 150)).toBeLessThan(4)
        expect(now.c).toBeGreaterThan(0.02)
        expect(Math.abs(now.l - was.l)).toBeLessThan(0.04)
        const a = colours(before)
        const b = colours(after)
        const changed = Object.keys(a).filter((key) => a[key] !== b[key])
        // The background, the fields and feedback drawn on it, and text drawn in its colour on a highlighted row: the
        // selection's and the current find match's text too, which upstream 2.4 derives from it.
        const onBackground = /^text\.action\.|^text\.selection$|^find\.text\.current$/
        expect(
          changed.filter((key) => !/^background\.(base|formfield|feedback)/.test(key) && !onBackground.test(key)),
        ).toEqual([])
        for (const key of changed.filter((key) => onBackground.test(key)))
          expect(b[key]).toBe(hex(after.background.base))
        expect(after.text.base.equals(before.text.base)).toBeTrue()
        expect(after.background.raised.base.equals(before.background.raised.base)).toBeTrue()
      }
    },
  )

  test.each(["opencode", "dracula", "solarized"])(
    "%s: with every part following, status, diff and code colours stay the base theme's, on the screen and in dialogs",
    (name) => {
      const { base, theme } = agent(name, all)
      for (const mode of ["dark", "light"] as const) {
        for (const surface of [undefined, "dialog", "dialog.footer"] as const) {
          const before = surface ? resolveThemeDocument(base, mode).surface(surface) : resolveThemeDocument(base, mode)
          const after = surface ? resolveThemeDocument(theme, mode).surface(surface) : resolveThemeDocument(theme, mode)
          const a = colours(before)
          const b = colours(after)
          const locked = Object.keys(a).filter((key) => /^(syntax|diff)\.|^text\.feedback\./.test(key))
          expect(locked.length).toBeGreaterThan(20)
          expect(locked.filter((key) => a[key] !== b[key])).toEqual([])
          for (const color of [after.background.base, after.background.raised.base, after.border.base, after.text.base])
            expect(Math.abs(oklch(color).h - 150)).toBeLessThan(6)
          expect(Math.abs(oklch(after.markdown.heading).h - 150)).toBeLessThan(6)
          expect(Math.abs(oklch(after.text.formfield.focused).h - 150)).toBeLessThan(6)
        }
      }
    },
  )

  test("a recoloured panel still steps up and down its scale, as the prompt and hovered rows use", () => {
    const { theme } = agent("opencode", ["background", "panels"])
    const resolved = resolveThemeDocument(theme, "dark")
    const stepped = resolved.decrease(resolved.background.raised.base)
    expect(stepped.equals(resolved.background.raised.base)).toBeFalse()
    expect(Math.abs(oklch(stepped).h - 150)).toBeLessThan(6)
  })

  test("transparent colours stay transparent, and a stronger setting gives more colour", () => {
    const subtle = resolveThemeDocument(agent("opencode", all, 30, "subtle").theme, "dark")
    const strong = resolveThemeDocument(agent("opencode", all, 30, "strong").theme, "dark")
    expect(strong.background.action.primary.base.a).toBe(0)
    expect(oklch(strong.background.raised.base).c).toBeGreaterThan(oklch(subtle.background.raised.base).c)
    expect(oklch(strong.text.base).c).toBeGreaterThan(oklch(subtle.text.base).c)
  })

  // The owner, 2026-12-13 (task n779cgda40bb): a subagent's chat in its own colour, a shade of its parent's.
  test("a badge's colour is its hue and its background's shade: lightness steps from a lead's, -1 to 4", () => {
    // The palette's six backgrounds (spec agent-badges, Appendix B), clipped to sRGB as CPP clips them, at every hue.
    for (const hue of Array.from({ length: 24 }, (_, index) => index * 15))
      expect(
        [0.3, 0.42, 0.54, 0.66, 0.78, 0.88].map((l) =>
          agentColour({ hue, background: oklchToHex({ l, c: 0.14, h: hue }) }),
        ),
      ).toEqual([-1, 0, 1, 2, 3, 4].map((shade) => ({ hue, shade })))
    // Production's: a lead and its first subagent (CPP 01eb52b7, the live check of this task), and those of CPP 236985ae.
    expect(agentColour({ hue: 165, background: "#005c41" })).toEqual({ hue: 165, shade: 0 })
    expect(agentColour({ hue: 165, background: "#6ff5c0" })).toEqual({ hue: 165, shade: 4 })
    expect(agentColour({ hue: 240, background: "#00537c" })).toEqual({ hue: 240, shade: 0 })
    expect(agentColour({ hue: 240, background: "#bde4ff" })).toEqual({ hue: 240, shade: 4 })
  })

  test.each(["opencode", "dracula", "github", "nord"])(
    "%s: a shade moves the followed surfaces and borders alike, lighter on dark and darker on light; text, status, diff and code stay",
    (name) => {
      const parts: AgentThemePart[] = ["background", "panels", "borders"]
      const lead = agent(name, parts, 165).theme
      for (const shade of [-1, 2, 4]) {
        const sub = agent(name, parts, 165, "clear", shade).theme
        for (const mode of ["dark", "light"] as const) {
          const a = resolveThemeDocument(lead, mode)
          const b = resolveThemeDocument(sub, mode)
          const toward = mode === "dark" ? 1 : -1
          for (const pick of [
            (theme: typeof a) => theme.background.base,
            (theme: typeof a) => theme.background.raised.base,
            (theme: typeof a) => theme.border.base,
          ]) {
            const moved = oklch(pick(b)).l - oklch(pick(a)).l
            // By a step a shade, but where the lead's colour is already as light or dark as a colour gets.
            const room = toward * shade > 0 ? (toward > 0 ? 1 - oklch(pick(a)).l : oklch(pick(a)).l) : Infinity
            expect(Math.abs(moved - toward * shade * SHADE_STEP)).toBeLessThan(
              Math.max(0.012, Math.abs(shade * SHADE_STEP) - room + 0.012),
            )
            expect(Math.abs(((oklch(pick(b)).h - 165 + 540) % 360) - 180)).toBeLessThan(8)
          }
          const before = colours(a)
          const after = colours(b)
          const kept = Object.keys(before).filter((key) =>
            /^(syntax|diff)\.|^text\.(feedback\.|base$|muted$)/.test(key),
          )
          expect(kept.filter((key) => before[key] !== after[key])).toEqual([])
        }
      }
    },
  )

  test("a lead's shade is the theme as it was; a stronger shade moves further", () => {
    const parts: AgentThemePart[] = ["background", "panels"]
    const lead = resolveThemeDocument(agent("opencode", parts, 240, "clear", 0).theme, "dark")
    const pale = resolveThemeDocument(agent("opencode", parts, 240, "clear", 4).theme, "dark")
    const mid = resolveThemeDocument(agent("opencode", parts, 240, "clear", 2).theme, "dark")
    expect(colours(resolveThemeDocument(agent("opencode", parts, 240).theme, "dark"))).toEqual(colours(lead))
    expect(oklch(pale.background.base).l).toBeGreaterThan(oklch(mid.background.base).l)
    expect(oklch(mid.background.base).l).toBeGreaterThan(oklch(lead.background.base).l)
  })

  test("two chats of different hues get different backgrounds; a theme with one mode keeps one mode", () => {
    const one = resolveThemeDocument(agent("dracula", ["background"], 30).theme, "dark")
    const two = resolveThemeDocument(agent("dracula", ["background"], 210).theme, "dark")
    expect(one.background.base.equals(two.background.base)).toBeFalse()
    const single = agentTheme(
      parseTheme(allThemes().vesper!, "vesper"),
      { hue: 30, shade: 0 },
      { follow: all, strength: "clear" },
    )
    expect(Object.keys(single).filter((key) => key === "dark" || key === "light")).toEqual(
      Object.keys(parseTheme(allThemes().vesper!, "vesper")).filter((key) => key === "dark" || key === "light"),
    )
  })
})
