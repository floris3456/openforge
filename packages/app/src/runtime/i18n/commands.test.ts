import { describe, expect, test } from "bun:test"
import { Glob } from "bun"
import path from "node:path"

const packages = path.resolve(import.meta.dirname, "../../../..")
const commands = Array.from(
  (await Bun.file(path.join(packages, "cli/src/commands/commands.ts")).text()).matchAll(/Spec\.make\("([a-z-]+)"/g),
  (match) => match[1],
).join("|")

// The name in a command is lowercase; "OpenCode" and its other uses are the product's.
const wrong = new RegExp(`\\bopencode (?:${commands})\\b`, "g")
const right = new RegExp(`\\bopenforge (?:${commands})\\b`, "g")

const read = async (pattern: string) =>
  Promise.all(
    (await Array.fromAsync(new Glob(pattern).scan({ cwd: packages }))).toSorted().map(async (file) => ({
      file,
      text: await Bun.file(path.join(packages, file)).text(),
    })),
  )

describe("commands a text tells somebody to run", () => {
  test("carry our command's name everywhere in the app", async () => {
    const files = await read("{app,gui-plugins,session-ui,ui}/src/**/*.{ts,tsx}")
    const found = files
      .filter(({ file }) => !/\/lab\/|\.(?:test|lab)\.tsx?$/.test(file))
      .flatMap(({ file, text }) => Array.from(text.matchAll(wrong), (match) => `${file}: ${match[0]}`))

    expect(commands).toContain("pair")
    expect(files.length).toBeGreaterThan(1000)
    expect(found).toEqual([])
  })

  test("stay as they are typed in every language", async () => {
    const files = await read("{app,ui,gui-plugins}/src/**/i18n/*.ts")
    const dictionaries = await Promise.all(
      files
        .filter(({ text }) => /\bconst dict\b|^export default/m.test(text))
        .map(async ({ file }) => {
          const module = await import(path.join(packages, file))

          return { file, dict: (module.dict ?? module.default) as Record<string, string> }
        }),
    )
    const english = new Map(
      dictionaries
        .filter(({ file }) => path.basename(file) === "en.ts")
        .map(({ file, dict }) => [path.dirname(file), dict]),
    )
    const lost = dictionaries.flatMap(({ file, dict }) =>
      Object.entries(english.get(path.dirname(file)) ?? {}).flatMap(([key, text]) =>
        (text.match(right) ?? [])
          .filter((command) => dict[key] !== undefined && !dict[key].includes(command))
          .map((command) => `${file} ${key}: ${command}`),
      ),
    )

    expect(
      Array.from(english.values()).flatMap((dict) => Object.values(dict).flatMap((text) => text.match(right) ?? []))
        .length,
    ).toBeGreaterThan(0)
    expect(lost).toEqual([])
  })
})
