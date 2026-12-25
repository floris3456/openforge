import { Glob } from "bun"
import { createRequire } from "node:module"
import path from "node:path"

/**
 * Whether the built page has the styles its source names. They are gathered from folders listed by hand in packages/ui:
 * one that drops off the list costs the page its look, and no type check and no build says so.
 *
 *     bun script/check-styles.ts [dist]      after `vite build`; exit 1 with what is missing
 */
const app = path.resolve(import.meta.dirname, "..")

// Files the page never loads. They may name what the sheet leaves out.
const unused = /(?:^|\/)(?:lab|fixtures|i18n)\/|[.-](?:test|spec|fixture|fixtures|lab|bench|generated)\.tsx?$/

/** The class names a style sheet has rules for, as they are written in source. */
export function classNames(css: string) {
  return new Set(
    Array.from(css.matchAll(/\.((?!\d)(?:\\[0-9a-f]{1,6}\s?|\\.|[\w-]|[^\x00-\x7f])+)/gi), (match) =>
      match[1]!.replace(/\\(?:([0-9a-f]{1,6})\s?|(.))/gi, (_, hex: string | undefined, char: string) =>
        hex ? String.fromCodePoint(Number.parseInt(hex, 16)) : char,
      ),
    ),
  )
}

export function missingNames(wanted: string, built: string) {
  const have = classNames(built)

  return [...classNames(wanted)].filter((name) => !have.has(name)).toSorted()
}

/** The app and the workspace packages it is made of, found through their dependencies rather than one more list. */
async function packages() {
  const found = new Map<string, string>()

  const visit = async (directory: string): Promise<void> => {
    const manifest = await Bun.file(path.join(directory, "package.json")).json()

    if (found.has(manifest.name)) return
    found.set(manifest.name, directory)
    await Promise.all(
      Object.entries({ ...manifest.dependencies, ...(directory === app ? manifest.devDependencies : {}) })
        .filter(([, version]) => String(version).startsWith("workspace:"))
        .map(([name]) => visit(path.resolve(app, "..", name.replace("@opencode/", "")))),
    )
  }

  await visit(app)

  return [...found.values()]
}

async function main(dist: string) {
  const sources = (
    await Promise.all(
      (await packages()).map((directory) =>
        Array.fromAsync(new Glob("src/**/*.tsx").scan({ cwd: directory }), (file) => path.join(directory, file)),
      ),
    )
  )
    .flat()
    .filter((file) => !unused.test(file.replaceAll("\\", "/")))

  // Tailwind's own reader and compiler, those of the Vite plugin the page is built with.
  const tailwind = createRequire(Bun.resolveSync("@tailwindcss/vite", app))
  const { Scanner } = tailwind("@tailwindcss/oxide")
  const { compile } = tailwind("@tailwindcss/node")
  const styles = path.resolve(app, "../ui/src/styles/tailwind")

  const compiler = await compile(await Bun.file(path.join(styles, "index.css")).text(), {
    base: styles,
    onDependency() {},
  })

  const names = new Scanner({}).scanFiles(
    await Promise.all(sources.map(async (file) => ({ content: await Bun.file(file).text(), extension: "tsx" }))),
  )

  const sheets = await Array.fromAsync(new Glob("**/*.css").scan({ cwd: dist }), (file) =>
    Bun.file(path.join(dist, file)).text(),
  )

  if (!sheets.length) throw new Error(`No style sheet in ${dist}: build the app first`)
  const wanted = compiler.build(names)
  const styleless = missingNames(wanted, sheets.join("\n"))

  console.log(
    `styles: ${classNames(wanted).size} names in ${sources.length} files, ${styleless.length} not in the built page`,
  )

  if (!styleless.length) return true
  console.error(`No rule for: ${styleless.join(" ")}\nIs each folder in packages/ui/src/styles/tailwind/index.css?`)

  return false
}

if (import.meta.main && !(await main(path.resolve(process.argv[2] ?? path.join(app, "dist"))))) process.exit(1)
