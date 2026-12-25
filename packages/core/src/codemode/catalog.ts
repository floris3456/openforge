export * as CodeModeCatalog from "./catalog.js"

import { searchSignature, toolExpression } from "@opencode/codemode"
import { Token } from "../util/token.js"
import { Schema, SchemaGetter } from "effect"

export type Tool = {
  readonly type: "tool"
  readonly name: string
  readonly description: string
  /** Read only for pinned tools, the only ones the catalog lists with a signature. */
  readonly signature: string
  readonly pinned?: boolean
  /** Registration order: OpenCode's own plugins register before others, so their tools come first. */
  readonly order?: number
}

export type Namespace = {
  readonly type: "namespace"
  readonly name: string
  readonly description?: string
  readonly tools: ReadonlyArray<Tool | Namespace>
}

export type Inventory = {
  readonly tools: ReadonlyArray<Tool | Namespace>
}

const Path = Schema.Array(Schema.String)
const Block = Schema.Union([
  Schema.TaggedStruct("tool", { path: Path, text: Schema.String }),
  Schema.TaggedStruct("namespace", { path: Path, text: Schema.String }),
  // A top-level tool listed without its signature, under the `other` heading.
  Schema.TaggedStruct("unlisted", { path: Path, text: Schema.String }),
  // The heading over the top-level tools listed without signatures.
  Schema.TaggedStruct("other", { text: Schema.String }),
  // Ends that list when some didn't fit.
  Schema.TaggedStruct("more", { text: Schema.String }),
])
export type Block = typeof Block.Type

const Rendered = Schema.Struct({ header: Schema.String, blocks: Schema.Array(Block) }).pipe(
  Schema.brand("CodeModeCatalog.Catalog"),
)
/**
 * Exactly the text the model was shown, so an update is a diff of two stored values. Built only by `build` or by
 * decoding a stored one. No blocks means no tools.
 */
export type Catalog = typeof Rendered.Type

/**
 * Identifies a block across catalogs: an update replaces or retracts blocks by key. A top-level tool has one key whether
 * it's listed with its signature or without, so pinning or unpinning it replaces its line.
 */
export const key = (block: Block) =>
  block._tag === "other" || block._tag === "more"
    ? block._tag
    : `${block._tag === "unlisted" ? "tool" : block._tag}:${block.path.join(".")}`

// prettier-ignore
export const header = `# Code Mode

The tools and namespaces below, and \`search\`, cannot be called directly: they only work as JavaScript inside \`execute\`. Every other tool you have is a normal tool call: call it directly, never inside \`execute\`.

Tools with signatures below are ready to call on \`tools\` with \`await\`. For any other tool (standalone tools without signatures, or tools in a namespace) call \`search(...)\` first and use the exact \`path\` and \`signature\` it returns, for example \`await tools.github.get_issue({ ... })\`. Search before saying you can't do something. Never guess names or arguments.

- ${searchSignature}`

/**
 * openforge: the most a catalog may cost, in tokens, to be listed whole (the workspace's task apwm0ahjafbz). A catalog
 * within it lists every tool with its signature and needs no `search`; past it, only the pinned tools are. 1,000 tokens
 * on each request is about what one `search` step costs a worker's chat: a step re-reads the chat's whole context, on
 * average 110,000 to 340,000 tokens for TheorySnap's agents, and a worker's chat makes 100 to 170 requests (the week to
 * 9 Dec 2026).
 */
const WHOLE_BUDGET = 1_000

export function build(inventory: Inventory, options: { readonly whole?: number } = {}): Catalog {
  return whole(inventory.tools, options.whole ?? WHOLE_BUDGET) ?? blocksOf(inventory.tools)
}

// The catalog with every tool listed, when its blocks fit the budget. Signatures are rendered only until it is spent.
function whole(tools: Inventory["tools"], budget: number) {
  let left = budget
  for (const tool of toolsOf(tools)) {
    left -= Token.estimate(listing("tool", [tool.name], tool.signature, tool.description).text)
    if (left < 0) return undefined
  }
  const catalog = blocksOf(tools.map(pin))
  return Token.estimate(catalog.blocks.map((block) => block.text).join("\n")) <= budget ? catalog : undefined
}

const toolsOf = (entries: Inventory["tools"]): ReadonlyArray<Tool> =>
  entries.flatMap((entry) => (entry.type === "tool" ? [entry] : toolsOf(entry.tools)))

const pin = (entry: Tool | Namespace): Tool | Namespace =>
  entry.type === "namespace"
    ? { ...entry, tools: entry.tools.map(pin) }
    : {
        type: "tool",
        name: entry.name,
        description: entry.description,
        get signature() {
          return entry.signature
        },
        pinned: true,
      }

function blocksOf(inventory: Inventory["tools"]): Catalog {
  const entries = inventory.toSorted(byName)
  const tools = entries.filter((entry): entry is Tool => entry.type === "tool")
  return Rendered.make({
    header,
    blocks: [
      ...tools.flatMap((tool) => (tool.pinned ? [listing("tool", [tool.name], tool.signature, tool.description)] : [])),
      ...other(tools.filter((tool) => !tool.pinned).toSorted((left, right) => (left.order ?? 0) - (right.order ?? 0))),
      ...entries.flatMap((entry) => (entry.type === "namespace" ? namespaceBlocks(entry, []) : [])),
    ],
  })
}

function namespaceBlocks(namespace: Namespace, parent: ReadonlyArray<string>): ReadonlyArray<Block> {
  if (!hasTools(namespace)) return []
  const path = [...parent, namespace.name]
  // Nested namespaces fold into their top-level one unless they describe themselves.
  const own =
    parent.length === 0 || described(namespace)
      ? [listing("namespace", path, path.join("."), descriptionOf(namespace), more(folded(namespace)))]
      : []
  return [
    ...own,
    ...namespace.tools
      .toSorted(byName)
      .flatMap((entry) =>
        entry.type === "namespace"
          ? namespaceBlocks(entry, path)
          : entry.pinned
            ? [listing("tool", [...path, entry.name], entry.signature, entry.description)]
            : [],
      ),
  ]
}

// openforge: a namespace of one tool it doesn't list, without a description of its own, has that tool's first sentence,
// so every rarely used tool is shown by its name and one line.
function descriptionOf(namespace: Namespace) {
  if (described(namespace)) return namespace.description
  const [only, ...others] = toolsOf(namespace.tools)
  return only === undefined || others.length > 0 || only.pinned ? undefined : sentenceOf(only.description)
}

const described = (namespace: Namespace) => (namespace.description?.trim() ?? "") !== ""

function hasTools(namespace: Namespace): boolean {
  return namespace.tools.some((entry) => entry.type === "tool" || hasTools(entry))
}

// A namespace's own tools, with those of the nested namespaces that fold into it.
function folded(namespace: Namespace): ReadonlyArray<Tool> {
  return namespace.tools.flatMap((entry) => (entry.type === "tool" ? [entry] : described(entry) ? [] : folded(entry)))
}

// Marks a namespace that shows some of its tools but not all, without counting them, so it changes only when that flips.
// One that shows none needs no mark: the namespace intro already says to search.
const more = (tools: ReadonlyArray<{ readonly pinned?: boolean }>) =>
  tools.some((tool) => tool.pinned) && tools.some((tool) => !tool.pinned) ? " (more: search)" : ""

// Everything inside a namespace sits one level under it, with the description's further lines continuing under the
// first.
function listing(
  tag: "tool" | "namespace",
  path: ReadonlyArray<string>,
  head: string,
  description?: string,
  suffix = "",
): Block {
  const [first = "", ...rest] = (description ?? "").trim().split("\n")
  const text = [
    `- ${head}${first.length === 0 ? "" : ` // ${first.trimEnd()}`}${suffix}`,
    ...rest.map((line) => `  // ${line}`.trimEnd()),
  ].join("\n")
  return { _tag: tag, path, text: path.length === 1 ? text : text.replace(/^/gm, "  ") }
}

// Listed in registration order, so OpenCode's own come first, until the next line would pass the budget; shown sorted by
// name so a change in load order alone changes nothing. Each line has the first sentence of the tool's description,
// which is what gets models to use it instead of working around it. Past the budget one fixed line says more exist,
// with no count, so adding or removing a tool that doesn't fit changes nothing.
const BUDGET = 2_000

function other(
  unpinned: ReadonlyArray<{ readonly name: string; readonly description?: string }>,
): ReadonlyArray<Block> {
  if (unpinned.length === 0) return []
  const shown: Array<{ readonly name: string; readonly text: string }> = []
  let total = 0
  for (const tool of unpinned) {
    const sentence = sentenceOf(tool.description ?? "")
    const text = `- ${toolExpression(tool.name)}${sentence === "" ? "" : ` // ${sentence}`}`
    total += Token.estimate(text)
    if (total > BUDGET) break
    shown.push({ name: tool.name, text })
  }
  return [
    { _tag: "other", text: "Other tools (look up the signature with `search(...)` before calling):" },
    ...shown.toSorted(byName).map((line): Block => ({ _tag: "unlisted", path: [line.name], text: line.text })),
    ...(shown.length === unpinned.length
      ? []
      : [{ _tag: "more" as const, text: "More tools aren't listed here: find them with `search(...)`." }]),
  ]
}

function sentenceOf(description: string) {
  const first = description.trim().split("\n")[0]?.trim() ?? ""
  return /^.*?[.!?](?=\s|$)/.exec(first)?.[0] ?? first
}

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name < right.name ? -1 : left.name > right.name ? 1 : 0

// Catalogs stored before blocks: namespaces were first path segments with counts, and a one-tool namespace named
// after its tool was a top-level tool.
const LegacyNamespace = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  tools: Schema.Array(Schema.String),
  entries: Schema.Array(Schema.Struct({ path: Schema.String, line: Schema.String })),
})
const Legacy = Schema.Struct({ total: Schema.Number, namespaces: Schema.Array(LegacyNamespace) })

function fromLegacy(legacy: typeof Legacy.Type): Catalog {
  if (legacy.total === 0) return Rendered.make({ header, blocks: [] })
  const single = (namespace: typeof LegacyNamespace.Type) =>
    namespace.tools.length === 1 && namespace.tools[0] === namespace.name
  return Rendered.make({
    header,
    blocks: [
      // Signature lines keep their indentation; only the listing and its description continue one level up.
      ...legacy.namespaces
        .filter(single)
        .flatMap((namespace) => namespace.entries)
        .map(
          (entry): Block => ({
            _tag: "tool",
            path: [entry.path],
            text: entry.line.replace(/^ {2}(-| {2}\/\/)/gm, "$1"),
          }),
        ),
      ...other(
        legacy.namespaces
          .filter((namespace) => single(namespace) && namespace.entries.length === 0)
          .map((namespace) => ({ name: namespace.name, description: namespace.description })),
      ),
      ...legacy.namespaces
        .filter((namespace) => !single(namespace))
        .flatMap((namespace) => [
          listing(
            "namespace",
            [namespace.name],
            namespace.name,
            namespace.description,
            more(namespace.tools.map((tool) => ({ pinned: namespace.entries.some((entry) => entry.path === tool) }))),
          ),
          // Signature lines move under the listing; its description lines already are.
          ...namespace.entries.map(
            (entry): Block => ({
              _tag: "tool",
              path: entry.path.split("."),
              text: entry.line.replace(/\n(?! {4}\/\/)/g, "\n  "),
            }),
          ),
        ]),
    ],
  })
}

export const Catalog = Schema.Union([
  Rendered,
  Legacy.pipe(
    Schema.decodeTo(Schema.toType(Rendered), {
      decode: SchemaGetter.transform(fromLegacy),
      encode: SchemaGetter.forbidden(() => "Legacy Code Mode catalogs are read-only"),
    }),
  ),
])
