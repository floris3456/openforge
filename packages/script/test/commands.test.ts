import { expect, test } from "bun:test"
import { Glob } from "bun"
import path from "node:path"
import ts from "typescript"

// Upstream's texts name upstream's program. Where that is installed too, a command of theirs changes its settings and its
// service instead of ours, so every text a person or a model reads names our command and our folders. Comments don't
// count, nor does the web app: it has a test of its own.
const packages = path.resolve(import.meta.dir, "../..")
const commands = Array.from(
  (await Bun.file(path.join(packages, "cli/src/commands/commands.ts")).text()).matchAll(/Spec\.make\("([a-z-]+)"/g),
  (match) => match[1],
)
const wrong = new RegExp(
  [
    `(?<![\\w./@-])opencode(?: (?:${commands.join("|")})(?![\\w-])| --?[a-z][\\w-]*)`,
    String.raw`(?:~/\.(?:config|cache|local/share|local/state)|\$XDG_\w+_HOME)/opencode\b`,
  ].join("|"),
  "g",
)

/** What keeps upstream's name, and why. */
const KEPT: Record<string, string> = {
  "tui/src/feature-plugins/system/storybook/highlights.tsx: opencode pair": "a picture of upstream's changelog",
  "core/src/codemode/fetch.ts: opencode api":
    "no text: what a permission rule is held against, in builds we don't release",
  "schema/src/config/flag.ts: opencode api": "names that rule",
}

const read = async (pattern: string) =>
  Promise.all(
    (await Array.fromAsync(new Glob(pattern).scan({ cwd: packages })))
      .toSorted()
      .map(async (file) => ({ file, text: await Bun.file(path.join(packages, file)).text() })),
  )

/** What stands in a file's strings, templates and JSX, one text each, without its comments. */
function texts(file: string, source: string) {
  const found: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) found.push(node.text)
    else if (ts.isTemplateExpression(node))
      found.push(node.head.text + node.templateSpans.map((span) => `\${}${span.literal.text}`).join(""))
    ts.forEachChild(node, visit)
  }
  visit(
    ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      false,
      file.endsWith("x") ? ts.ScriptKind.TSX : undefined,
    ),
  )
  return found
}

const SOURCES = "{core,cli,tui,server,schema,protocol,client,util,plugin,sdk,codemode}/src/**/*"

test("no text tells anyone to run upstream's program or to look in its folders", async () => {
  const code = (await read(`${SOURCES}.{ts,tsx}`)).filter(({ text }) => text.search(wrong) >= 0)
  const prose = await read(`${SOURCES}.{md,txt}`)
  const found = [
    ...code.flatMap(({ file, text }) => texts(file, text).map((item) => ({ file, item }))),
    ...prose.map(({ file, text }) => ({ file, item: text.replaceAll(/<!--[^]*?-->/g, "") })),
  ].flatMap(({ file, item }) => Array.from(item.matchAll(wrong), (match) => `${file}: ${match[0]}`))

  expect(commands).toContain("service")
  expect(prose.map(({ file }) => file)).toContain("core/src/plugin/skill/opencode.md")
  expect(found.filter((item) => !(item in KEPT))).toEqual([])
  expect(Object.keys(KEPT).filter((item) => !found.includes(item))).toEqual([])
})
