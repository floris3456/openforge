import { describe, expect, test } from "bun:test"
import { CodeModeCatalog } from "@opencode/core/codemode/catalog"
import { CodeModeInstructions } from "@opencode/core/codemode/instructions"

const entry = (path: string, description: string, signature?: string, pinned = false): CodeModeCatalog.Tool => ({
  type: "tool",
  name: path,
  description,
  signature: signature ?? `tools.${path}({\n  q: string,\n}): Promise<string>`,
  pinned,
})

const lookup = entry(
  "orders.lookup",
  "Look up an order by ID",
  "tools.orders.lookup({\n  id: string,\n}): Promise<{\n  id: string,\n  status: string,\n}>",
)

const render = (tools: CodeModeCatalog.Inventory["tools"], budget?: number) =>
  CodeModeInstructions.render(CodeModeCatalog.summarize({ tools }, budget === undefined ? {} : { budget }))

const update = (
  previous: CodeModeCatalog.Inventory["tools"],
  current: CodeModeCatalog.Inventory["tools"],
  budget?: number,
) =>
  CodeModeInstructions.update(
    CodeModeCatalog.summarize({ tools: previous }, budget === undefined ? {} : { budget }),
    CodeModeCatalog.summarize({ tools: current }, budget === undefined ? {} : { budget }),
    CodeModeCatalog.lookup({ tools: current }),
  )

const shown = (catalog: CodeModeCatalog.Summary) =>
  catalog.namespaces.reduce((total, namespace) => total + namespace.entries.length, 0)

const cost = (text: string) => Math.round(text.length / 4)
const listingCost = (tool: CodeModeCatalog.Tool) => cost(`  - ${tool.signature} // ${tool.description}`)

describe("CodeModeCatalog.summarize", () => {
  test("retains namespace inventory without retaining tools outside the inline budget", () => {
    const catalog = CodeModeCatalog.summarize(
      { tools: Array.from({ length: 10_000 }, (_, index) => entry(`bulk.tool${index}`, `Tool ${index}`)) },
      { budget: 0 },
    )
    expect(catalog.total).toBe(10_000)
    expect(catalog.namespaces).toHaveLength(1)
    expect(catalog.namespaces[0]?.tools).toHaveLength(10_000)
    expect(catalog.namespaces[0]?.entries).toEqual([])
  })

  test("retains every namespace when no full tool listing fits", () => {
    const catalog = CodeModeCatalog.summarize(
      { tools: [entry("alpha.one", "One"), entry("beta.two", "Two"), entry("gamma.three", "Three")] },
      { budget: 0 },
    )
    expect(catalog.namespaces.map((namespace) => namespace.name)).toEqual(["alpha", "beta", "gamma"])
    expect(catalog.namespaces.every((namespace) => namespace.entries.length === 0)).toBe(true)
  })

  test("always retains pinned tools beyond the inline budget", () => {
    const pinned = [entry("alpha.first", "First", undefined, true), entry("beta.second", "Second", undefined, true)]
    const catalog = CodeModeCatalog.summarize(
      { tools: [...pinned, entry("alpha.unpinned", "Unpinned")] },
      { budget: 0 },
    )

    expect(shown(catalog)).toBe(2)
    expect(catalog.namespaces.flatMap((namespace) => namespace.entries.map((item) => item.path))).toEqual([
      "alpha.first",
      "beta.second",
    ])
  })

  test("spends the budget remaining after pinned tools on unpinned tools", () => {
    const pinned = entry("alpha.pinned", "Pinned", undefined, true)
    const unpinned = entry("beta.unpinned", "Unpinned")
    const pinCost = Math.round(`  - ${pinned.signature} // Pinned`.length / 4)
    const unpinnedCost = Math.round(`  - ${unpinned.signature} // Unpinned`.length / 4)
    const namespaceCost = [
      { name: "alpha", tools: ["alpha.pinned"], entries: [] },
      { name: "beta", tools: ["beta.unpinned"], entries: [] },
    ].reduce((total, namespace) => total + Math.round(CodeModeCatalog.namespaceLine(namespace).length / 4), 0)

    expect(
      shown(
        CodeModeCatalog.summarize({ tools: [pinned, unpinned] }, { budget: namespaceCost + pinCost + unpinnedCost }),
      ),
    ).toBe(2)
    expect(
      shown(
        CodeModeCatalog.summarize(
          { tools: [pinned, unpinned] },
          { budget: namespaceCost + pinCost + unpinnedCost - 1 },
        ),
      ),
    ).toBe(1)
  })

  test("retains only the rendered portion of inline descriptions", () => {
    const catalog = CodeModeCatalog.summarize(
      { tools: [entry("alpha.one", `Summary\n${"detail".repeat(10_000)}`)] },
      { budget: Infinity },
    )
    expect(catalog.namespaces[0]?.entries[0]?.line).toEndWith("// Summary")
  })

  test("limits inline descriptions to 2,000 characters", () => {
    const listing = CodeModeCatalog.lookup({ tools: [entry("alpha.one", "x".repeat(2_001))] })
    const description = listing("alpha.one")?.line.split(" // ")[1]
    expect(description).toHaveLength(2_000)
    expect(description).toEndWith("...")
  })

  test("shows pinned tools' full descriptions", () => {
    const tool = entry("alpha.one", `Summary  \n\n  indented ${"x".repeat(2_001)}\nLast\n`, undefined, true)
    expect(CodeModeCatalog.summarize({ tools: [tool] }, { budget: 0 }).namespaces[0]?.entries[0]?.line).toBe(
      `  - ${tool.signature} // Summary\n    //\n    //   indented ${"x".repeat(2_001)}\n    // Last`,
    )
  })

  test("always retains namespace descriptions and charges them before tool listings", () => {
    const tool = entry("alpha.one", "One")
    const listingCost = Math.round(`  - ${tool.signature} // One`.length / 4)
    const namespaceCost = Math.round(
      CodeModeCatalog.namespaceLine({ name: "alpha", tools: ["alpha.one"], entries: [] }).length / 4,
    )
    const description = "A namespace description that stays visible beyond the available tool budget"
    const namespace = { type: "namespace" as const, name: "alpha", description, tools: [tool] }

    expect(shown(CodeModeCatalog.summarize({ tools: [tool] }, { budget: namespaceCost + listingCost }))).toBe(1)
    const catalog = CodeModeCatalog.summarize({ tools: [namespace] }, { budget: namespaceCost + listingCost })
    expect(shown(catalog)).toBe(0)
    expect(catalog.namespaces[0]?.description).toBe(description)
    expect(CodeModeInstructions.render(catalog)).toContain(`- alpha (1 tool, none shown) // ${description}`)
  })

  // openforge (the workspace's task apwm0ahjafbz): a partial listing showed the tools whose names sort first, in full on
  // every request, however rarely they were used.
  test("lists no unpinned tool unless every one fits, whatever their names", () => {
    const costly = entry("alpha.a", "A", `tools.alpha.a({\n  ${"long".repeat(40)}: string,\n}): Promise<string>`)
    const cheap = entry("alpha.b", "B")
    const namespaceCost = cost(
      CodeModeCatalog.namespaceLine({ name: "alpha", tools: ["alpha.a", "alpha.b"], entries: [] }),
    )
    const both = namespaceCost + listingCost(costly) + listingCost(cheap)
    expect(shown(CodeModeCatalog.summarize({ tools: [cheap, costly] }, { budget: both }))).toBe(2)
    expect(shown(CodeModeCatalog.summarize({ tools: [cheap, costly] }, { budget: both - 1 }))).toBe(0)
  })

  // openforge (the workspace's task apwm0ahjafbz): a rarely used tool is shown by its name and one line.
  test("gives a namespace of one unlisted tool, with no description of its own, its tool's first sentence", () => {
    const cd = entry("cd", "Change this session's working directory. Plain paths resolve where it is.\nMore.")
    const pinned = entry("pinned.tool", "Pinned", undefined, true)
    const described = {
      type: "namespace" as const,
      name: "alpha",
      description: "Alpha's own",
      tools: [entry("one", "One")],
    }
    const partial = render([cd, pinned, described, entry("bulk.a", "A. B"), entry("bulk.b", "B")], 0)
    expect(partial).toContain("\n- cd (1 tool, none shown) // Change this session's working directory.\n")
    expect(partial).toContain("\n- alpha (1 tool, none shown) // Alpha's own\n")
    expect(partial).toContain("\n- bulk (2 tools, none shown)\n")
    expect(partial).toContain("\n- pinned (1 tool)\n")
    const long = entry("long", `${"word ".repeat(60)}end. Second sentence.`)
    expect(render([long], 0)).toContain(`\n- long (1 tool, none shown) // ${"word ".repeat(23).trim()}...`)
    // A complete catalog lists the tool itself, so its namespace's line doesn't repeat it.
    expect(render([cd])).toContain("\n- cd (1 tool)\n  - tools.cd(")
  })

  test("lists a catalog whole while it costs at most 1,000 tokens, and else only its pinned tools", () => {
    const tool = (index: number) => entry(`bulk.t${String(index).padStart(2, "0")}`, "Bulk tool")
    const tools = (count: number) => Array.from({ length: count }, (_, index) => tool(index))
    const catalogCost = (count: number) =>
      cost(CodeModeCatalog.namespaceLine({ name: "bulk", tools: tools(count).map((item) => item.name), entries: [] })) +
      count * listingCost(tool(0))
    // The most tools of this size that cost at most 1,000 tokens with their namespace's line.
    const most = Array.from({ length: 100 }, (_, index) => index).findLast((count) => catalogCost(count) <= 1_000)!
    expect(most).toBeGreaterThan(40)
    expect(shown(CodeModeCatalog.summarize({ tools: tools(most) }))).toBe(most)
    expect(shown(CodeModeCatalog.summarize({ tools: tools(most + 1) }))).toBe(0)
    expect(
      CodeModeCatalog.summarize({
        tools: [...tools(most + 1), entry("bulk.zpinned", "Pinned", undefined, true)],
      }).namespaces[0]?.entries.map((item) => item.path),
    ).toEqual(["bulk.zpinned"])
  })

  test("renders signatures only until the budget is spent", () => {
    const rendered = new Set<string>()
    const tools = Array.from({ length: 500 }, (_, index): CodeModeCatalog.Tool => {
      const path = `bulk.tool${String(index).padStart(3, "0")}`
      return {
        type: "tool",
        name: path,
        description: path,
        get signature() {
          rendered.add(path)
          return `tools.${path}({ q: string }): Promise<string>`
        },
      }
    })
    const catalog = CodeModeCatalog.summarize({ tools }, { budget: 100 })
    expect(shown(catalog)).toBe(0)
    expect(rendered.size).toBeGreaterThan(0)
    expect(rendered.size).toBeLessThan(10)
  })
})

describe("CodeModeInstructions.render", () => {
  test("lists only namespaces and pinned tools past the budget", () => {
    const pinned = entry("notes.read", "Read a note", undefined, true)
    const instructions = render([lookup, pinned, entry("notes.write", "Write a note")], 0)
    expect(instructions).toContain("- notes (2 tools, 1 shown)")
    expect(instructions).toContain(`  - ${pinned.signature} // Read a note`)
    expect(instructions).not.toContain("tools.notes.write(")
    expect(instructions).toContain("- orders (1 tool, none shown)")
    expect(instructions).not.toContain("tools.orders.lookup(")
    expect(instructions).toContain("The catalog is partial.")
    expect(instructions).toContain("- search(query: string | {")
  })

  test("treats a catalog of only pinned tools as complete by default", () => {
    const pinned = entry("notes.read", "Read a note", undefined, true)
    const instructions = render([pinned])
    expect(instructions).toContain("- notes (1 tool)\n")
    expect(instructions).toContain("The catalog is complete. Do not guess tool names.")
    expect(instructions).not.toContain("search")
  })

  test("inlines complete catalogs without search guidance", () => {
    const instructions = render([lookup], Infinity)
    expect(instructions).toContain("## Code Mode tools (call only inside `execute`)")
    expect(instructions).toContain("- orders (1 tool)")
    expect(instructions).toContain(`  - ${lookup.signature} // Look up an order by ID`)
    expect(instructions).not.toContain("search")
    expect(instructions).toContain(
      "The tools listed below cannot be called directly: they only work as JavaScript inside the `execute` tool. Every other tool you have is a normal tool call: call it directly, never inside `execute`.",
    )
    expect(instructions).toContain("The catalog is complete. Do not guess tool names.")
  })

  test("adds search guidance when the catalog exceeds the budget", () => {
    const partial = render([lookup], 0)
    expect(partial).toContain("## Code Mode tools (call only inside `execute`)")
    expect(partial).toContain("- orders (1 tool, none shown)")
    expect(partial).toContain(
      "The tools listed below, and `search`, cannot be called directly: they only work as JavaScript inside the `execute` tool.",
    )
    expect(partial).toContain(
      "The catalog is partial. Before calling a tool that is not listed below, find it with the global `search(...)` function. Do not guess tool names.",
    )
    expect(partial).toContain("- search(query: string | {")
    expect(partial).toContain("  /** @integer @exclusiveMinimum 0 */\n  limit?: number,")
    expect(partial).toContain("  /** @integer @minimum 0 */\n  offset?: number,")
    expect(partial).not.toContain("tools.orders.lookup(input:")
  })

  test("shows every namespace by its line and no unpinned signature once the catalog exceeds the budget", () => {
    const cheapAlpha = entry("alpha.cheap", "Cheap")
    const cheapBeta = entry("beta.cheap", "Cheap")
    const expensive = entry(
      "alpha.expensive",
      "Expensive",
      `tools.alpha.expensive({\n  aVeryLongParameterName: string,\n  anotherEvenLongerParameterName: number,\n  yetAnotherExtremelyVerboseParameterName: string,\n}): Promise<string>`,
    )
    // Both cheap tools fit, the expensive one does not: none is shown, so no tool rides along by its name's place.
    const namespaceCost = [
      { name: "alpha", tools: ["alpha.cheap", "alpha.expensive"], entries: [] },
      { name: "beta", tools: ["beta.cheap"], entries: [] },
    ].reduce((total, namespace) => total + Math.round(CodeModeCatalog.namespaceLine(namespace).length / 4), 0)
    const instructions = render([cheapAlpha, expensive, cheapBeta], 40 + namespaceCost)
    expect(instructions).toContain("The catalog is partial.")
    expect(instructions).toContain("- alpha (2 tools, none shown)")
    expect(instructions).toContain("- beta (1 tool, none shown)")
    expect(instructions).not.toContain("tools.alpha.cheap(")
    expect(instructions).not.toContain("tools.beta.cheap(")
    expect(instructions).not.toContain("tools.alpha.expensive(")
  })

  test("charges inline JSDoc in signatures against the catalog token budget", () => {
    const documented = entry(
      "records.lookup",
      "Look up a record",
      `tools.records.lookup({\n  /** ${"A detailed identifier description. ".repeat(20).trim()} */\n  id: string,\n}): Promise<string>`,
    )
    const instructions = render([documented], 40)
    expect(instructions).toContain("- records (1 tool, none shown)")
    expect(instructions).not.toContain("tools.records.lookup(input:")
  })

  test("renders only the no-tools notice for an empty catalog", () => {
    expect(render([])).toBe(
      "No Code Mode tools are currently available. Later Code Mode catalog updates may add or remove tools. Do not call `execute` unless there is at least one available Code Mode tool.",
    )
  })
})

describe("CodeModeInstructions.update", () => {
  const echo = entry("notes.echo", "Echo text")

  test("renders additions, changes, and removals as a compact semantic delta", () => {
    const changed = { ...echo, signature: "tools.notes.echo({\n  text: string,\n}): Promise<string>" }
    const added = entry("notes.list", "List notes")
    const unchanged = Array.from({ length: 5 }, (_, index) => entry(`stable.tool${index}`, `Stable ${index}`))
    const text = update([echo, lookup, ...unchanged], [changed, added, ...unchanged], Infinity)
    expect(text).toBe(
      [
        "The Code Mode tool catalog has changed.",
        `New tools are available in addition to those previously listed:\n  - ${added.signature} // List notes`,
        `Changed tool listings supersede the previously listed ones:\n  - ${changed.signature} // Echo text`,
        "The following tool namespaces are no longer available and must not be used: `orders`.",
      ].join("\n\n"),
    )
  })

  test("names removed tools with exact callable expressions including bracket notation", () => {
    const dashed = entry("context7.resolve-library-id", "Resolve a library ID")
    const kept = entry("context7.query-docs", "Query docs")
    expect(update([echo, dashed, kept], [echo, kept])).toContain(
      'The following tools are no longer available and must not be called: tools.context7["resolve-library-id"].',
    )
  })

  test("restates a namespace whose description changed", () => {
    const text = update(
      [{ type: "namespace", name: "notes", description: "Old description", tools: [echo] }],
      [{ type: "namespace", name: "notes", description: "New description", tools: [echo] }],
      Infinity,
    )
    expect(text).toContain("New tools are available:\n- notes (1 tool) // New description")
    expect(text).not.toContain("Old description")
  })

  test("says nothing when a new namespace leaves room for fewer listings", () => {
    const alpha = Array.from({ length: 20 }, (_, index) => entry(`alpha.tool${index}`, `Tool ${index}`))
    const text = update(alpha, [...alpha, entry("beta.one", "One")], 120)
    expect(text).toStartWith("The Code Mode tool catalog has changed.\n\nNew tools are available:\n- beta (1 tool")
    expect(text).not.toContain("alpha")
  })

  test("uses the summary selection for new namespaces without adding signatures or a search hint", () => {
    const stable = entry("stable.keep", "Keep")
    const added = Array.from({ length: 5 }, (_, index) => entry(`browser.tool${index}`, `Tool ${index}`))
    const current = [stable, ...added]
    const summary = CodeModeCatalog.summarize({ tools: current }, { budget: 0 })
    expect(summary.namespaces.every((namespace) => namespace.entries.length === 0)).toBe(true)

    const text = update([stable], current, 0)
    expect(text).toBe(
      ["The Code Mode tool catalog has changed.", "New tools are available:\n- browser (5 tools, none shown)"].join(
        "\n\n",
      ),
    )
  })

  test("includes pinned entries for new namespaces beyond the update budget", () => {
    const stable = entry("stable.keep", "Keep")
    const pinned = entry(
      "notes.pinned",
      "Pinned",
      `tools.notes.pinned({\n  ${"long".repeat(2_000)}: string,\n}): Promise<string>`,
      true,
    )

    const text = update([stable], [stable, pinned], 0)
    expect(text).toContain("- notes (1 tool)")
    expect(text).toContain(`  - ${pinned.signature} // Pinned`)
    expect(text).not.toContain("none shown")
  })

  // openforge (the workspace's task apwm0ahjafbz): an update lists a new tool as a fresh catalog would.
  test("lists a new tool as the catalog does: its signature through search while the catalog is partial", () => {
    const alpha = Array.from({ length: 10 }, (_, index) => entry(`alpha.tool${index}`, `Tool ${index}`))
    const text = update(alpha, [...alpha, entry("alpha.tool10", "Tool 10")], 0)
    expect(text).toContain(
      "New tools are available in addition to those previously listed:\n  - 1 more; search for them",
    )
    expect(text).not.toContain("tools.alpha.tool10(")
    const pinned = entry("alpha.tool10", "Tool 10", undefined, true)
    expect(update(alpha, [...alpha, pinned], 0)).toContain(
      `New tools are available in addition to those previously listed:\n  - ${pinned.signature} // Tool 10`,
    )
  })

  test("counts the new tools of a partial catalog and lists a new namespace by its line", () => {
    const bulk = Array.from({ length: 300 }, (_, index) => entry(`bulk.tool${index}`, `Tool ${index}`))
    const text = update([bulk[0]!], bulk)!
    expect(text).toContain(
      "New tools are available in addition to those previously listed:\n  - 299 more; search for them",
    )
    expect(text).not.toContain("tools.bulk.tool1(")
    const arrived = update(
      [echo],
      [echo, ...bulk.map((tool) => ({ ...tool, name: tool.name.replace("bulk", "more") }))],
    )!
    expect(arrived).toContain("New tools are available:\n- more (300 tools, none shown)\n")
    expect(arrived).not.toContain("tools.more.")
  })

  test("shows a changed signature the model was shown even when the tool is no longer shown", () => {
    const before = Array.from({ length: 5 }, (_, index) => entry(`ns.tool${index}`, "Tool"))
    expect(shown(CodeModeCatalog.summarize({ tools: before }))).toBe(5)
    const signature = "tools.ns.tool4({\n  key: string,\n}): Promise<string>"
    // Arriving tools make the catalog partial in the same step the signature changes.
    const arriving = Array.from({ length: 200 }, (_, index) => entry(`aa.tool${index}`, "Tool"))
    const after = [...arriving, ...before.map((tool) => (tool.name === "ns.tool4" ? { ...tool, signature } : tool))]
    expect(shown(CodeModeCatalog.summarize({ tools: after }))).toBe(0)
    expect(update(before, after)).toContain(
      `Changed tool listings supersede the previously listed ones:\n  - ${signature} // Tool`,
    )
  })

  test("shows every new tool, without pointing to search, while the catalog lists every tool", () => {
    const wide = Array.from({ length: 3 }, (_, index) => entry(`wide.tool${index}`, `Tool ${index}`))
    const text = update([echo], [echo, ...wide])!
    expect(text).toContain(
      `- wide (3 tools)\n${wide.map((tool) => `  - ${tool.signature} // ${tool.description}`).join("\n")}`,
    )
    expect(text).not.toContain("search")
  })

  test("introduces search once, when the catalog stops listing every tool", () => {
    const wide = Array.from({ length: 200 }, (_, index) => entry(`bulk.tool${index}`, `Tool ${index}`))
    const text = update([echo], [echo, ...wide], 2_000)
    expect(text).toStartWith("The Code Mode tool catalog has changed.\n\nNew tools are available:\n- bulk (200 tools")
    expect(text).toContain("You can also look up tools that aren't listed with the global `search(...)` function")
    expect(text).toContain("- search(query: string | {")
    expect(update([echo, ...wide], [echo, ...wide, entry("bulk.more", "More")], 2_000)).not.toContain("search(")
    expect(update([echo, ...wide], [echo], 2_000)).not.toContain("search(")
  })

  test("falls back to full replacement when the delta is larger than the catalog", () => {
    const removed = Array.from({ length: 200 }, (_, index) => entry(`a_long_removed_namespace_${index}.tool`, "Tool"))
    const text = update([...removed, echo], [echo])
    expect(text).toContain("This catalog supersedes the previous Code Mode tool catalog.")
    expect(text).toContain("## Code Mode tools (call only inside `execute`)")
  })
})
