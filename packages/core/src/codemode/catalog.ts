export * as CodeModeCatalog from "./catalog.js"

import { Schema } from "effect"

export type Tool = {
  readonly type: "tool"
  readonly name: string
  readonly description: string
  /** Read only when the tool can still fit in the remaining inline budget or is looked up. */
  readonly signature: string
  readonly pinned?: boolean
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

const Listing = Schema.Struct({
  path: Schema.String,
  line: Schema.String,
})
export type Listing = typeof Listing.Type

const NamespaceSummary = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  /** Every tool's path, so an update can tell a new tool from one that was not shown. */
  tools: Schema.Array(Schema.String),
  entries: Schema.Array(Listing),
})
export type NamespaceSummary = typeof NamespaceSummary.Type

export const Summary = Schema.Struct({
  total: Schema.Number,
  namespaces: Schema.Array(NamespaceSummary),
})
export type Summary = typeof Summary.Type

export type Options = {
  readonly budget?: number
}

const DESCRIPTION_LIMIT = 2_000
/** The longest line a namespace takes from its only tool's description. */
const SENTENCE_LIMIT = 120
const CHARACTERS_PER_TOKEN = 4
/**
 * openforge: the most a catalog may cost, in tokens, to be listed whole (the workspace's task apwm0ahjafbz). A catalog
 * within it lists every tool's signature and needs no `search`; past it, only the pinned tools are listed and every
 * other tool by its namespace's line, its signature through `search`. 1,000 tokens on each request is about what one
 * `search` step costs a worker's chat: a step re-reads the chat's whole context, on average 110,000 to 340,000 tokens
 * for TheorySnap's agents, and a worker's chat makes 100 to 170 requests (the week to 9 Dec 2026).
 */
const INLINE_BUDGET = 1_000

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

// openforge: every namespace stays visible by its line, and every pinned tool by its listing. The other tools are
// listed only when all of them fit the inline budget beside those, so that the catalog is complete. Otherwise none of
// them is: a partial listing showed the rarely used tools whose names sort first, in full on every request (upstream
// filled the budget one namespace at a time in path order). Which tools are pinned comes from their registration,
// CLIProxyPacer's meta and the config (`codemode.pinned`), never from use, so the catalog's bytes only change when
// the tools do. Signatures are rendered only until the budget is spent. A namespace of one tool it doesn't list, with
// no description of its own, is described by that tool's first sentence, so that every rarely used tool is shown by
// its name and one line.
export function summarize(inventory: Inventory, options: Options = {}): Summary {
  const budget = options.budget ?? INLINE_BUDGET
  const flattened = flatten(inventory.tools)
  const namespaces = [...Map.groupBy(flattened.tools, (tool) => tool.path.split(".", 1)[0] ?? tool.path)]
    .sort(([left], [right]) => compareText(left, right))
    .map(([name, namespaceEntries]) => {
      const description = flattened.namespaces.get(name)?.description
      const sorted = namespaceEntries.toSorted((left, right) => compareText(left.path, right.path))
      return {
        name,
        ...(description === undefined ? {} : { description }),
        tools: sorted.map((entry) => entry.path),
        unpinned: sorted.filter((entry) => !entry.tool.pinned),
        pinned: sorted.filter((entry) => entry.tool.pinned).map(listing),
      }
    })

  const fixed =
    namespaces.reduce(
      (total, namespace) =>
        total +
        cost(
          namespaceLine({
            name: namespace.name,
            ...(namespace.description === undefined ? {} : { description: namespace.description }),
            tools: namespace.tools,
            entries: [],
          }),
        ),
      0,
    ) + namespaces.flatMap((namespace) => namespace.pinned).reduce((total, listing) => total + cost(listing.line), 0)
  const complete = fits(
    namespaces.flatMap((namespace) => namespace.unpinned),
    budget - fixed,
  )

  return {
    total: flattened.tools.length,
    namespaces: namespaces.map((namespace) => {
      const only = namespace.tools.length === 1 && !complete ? namespace.unpinned[0] : undefined
      const description = namespace.description ?? (only === undefined ? undefined : sentence(only.tool.description))
      return {
        name: namespace.name,
        ...(description === undefined ? {} : { description }),
        tools: namespace.tools,
        entries: complete
          ? [...namespace.pinned, ...namespace.unpinned.map((entry) => complete.get(entry.path)!)]
          : namespace.pinned,
      }
    }),
  }
}

/** A description's first sentence, at most `SENTENCE_LIMIT` characters, cut at a word; none when it is empty. */
function sentence(description: string) {
  const line = description.trim().split("\n", 1)[0]?.trim() ?? ""
  const first = line.match(/^.*?[.!?](?=\s|$)/)?.[0] ?? line
  if (first.length === 0) return undefined
  if (first.length <= SENTENCE_LIMIT) return first
  return `${first.slice(0, SENTENCE_LIMIT - 3).replace(/\s+\S*$/, "")}...`
}

/** Every entry's listing, when together they cost at most `budget`; rendered only until it is spent. */
function fits(entries: ReadonlyArray<{ readonly path: string; readonly tool: Tool }>, budget: number) {
  const listings = new Map<string, Listing>()
  let remaining = budget
  for (const entry of entries) {
    const candidate = listing(entry)
    remaining -= cost(candidate.line)
    if (remaining < 0) return undefined
    listings.set(entry.path, candidate)
  }
  return listings
}

/** Looks up any tool's listing as the catalog would show it. */
export function lookup(inventory: Inventory) {
  const tools = new Map(flatten(inventory.tools).tools.map((entry) => [entry.path, entry]))
  return (path: string) => {
    const entry = tools.get(path)
    return entry === undefined ? undefined : listing(entry)
  }
}

function listing(entry: { readonly path: string; readonly tool: Tool }) {
  if (entry.tool.pinned) {
    const [first = "", ...rest] = entry.tool.description.trim().split("\n")
    const suffix = first.length === 0 ? "" : ` // ${first.trimEnd()}`
    const continuation = rest.map((line) => `    // ${line}`.trimEnd())
    return { path: entry.path, line: [`  - ${entry.tool.signature}${suffix}`, ...continuation].join("\n") }
  }
  return { path: entry.path, line: `  - ${entry.tool.signature}${unpinnedSuffix(entry.tool.description)}` }
}

function unpinnedSuffix(description: string) {
  const firstLine = description.split("\n", 1)[0]?.trim() ?? ""
  const text = firstLine.length > DESCRIPTION_LIMIT ? firstLine.slice(0, DESCRIPTION_LIMIT - 3) + "..." : firstLine
  return text.length === 0 ? "" : ` // ${text}`
}

function flatten(entries: ReadonlyArray<Tool | Namespace>, path: ReadonlyArray<string> = []) {
  const tools: Array<{ readonly path: string; readonly tool: Tool }> = []
  const namespaces = new Map<string, Namespace>()
  for (const entry of entries) {
    if (entry.type === "tool") {
      tools.push({ path: [...path, entry.name].join("."), tool: entry })
      continue
    }
    const next = [...path, entry.name]
    namespaces.set(next.join("."), entry)
    const nested = flatten(entry.tools, next)
    tools.push(...nested.tools)
    for (const [name, namespace] of nested.namespaces) namespaces.set(name, namespace)
  }
  return { tools, namespaces }
}

export function namespaceLine(
  namespace: Pick<NamespaceSummary, "name" | "description" | "tools"> & {
    readonly entries?: NamespaceSummary["entries"]
  },
) {
  const shown = namespace.entries?.length ?? 0
  const count = namespace.tools.length === 1 ? "1 tool" : `${namespace.tools.length} tools`
  const label =
    shown === namespace.tools.length ? count : shown === 0 ? `${count}, none shown` : `${count}, ${shown} shown`
  return `- ${namespace.name} (${label})${namespace.description === undefined ? "" : ` // ${namespace.description}`}`
}

export function cost(text: string) {
  return Math.round(text.length / CHARACTERS_PER_TOKEN)
}
