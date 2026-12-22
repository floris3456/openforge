import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { join, resolve, sep } from "node:path"

const directory = resolve(import.meta.dir, "..")
const effect = realpathSync(resolve(import.meta.dir, "../node_modules/effect"))
const schema = resolve(import.meta.dir, "../../schema")
// The product's names, which the switch messages show. Plain constants that import nothing.
const product = resolve(schema, "src/product.ts")
const protocol = resolve(import.meta.dir, "../../protocol")
// How the service answers during a release switch, which the resender reads. Plain constants that import nothing.
const serviceSwitch = resolve(protocol, "src/service-switch.ts")
const core = resolve(import.meta.dir, "../../core")
const server = resolve(import.meta.dir, "../../server")

describe("public import boundaries", () => {
  test("isolates the root entrypoint", async () => {
    const root = await bundleInputs("@opencode/client", "browser")

    expect(within(root.all, effect)).toEqual([])
    expect(within(root.all, schema)).toEqual([product])
    expect(within(root.all, protocol)).toEqual([serviceSwitch])
    expect(within(root.all, core)).toEqual([])
    expect(within(root.all, server)).toEqual([])
  })

  test("isolates the effect entrypoint", async () => {
    const network = await bundleInputs("@opencode/client/effect", "browser")

    expect(within(network.eager, effect).length).toBeGreaterThan(0)
    expect(within(network.eager, schema).length).toBeGreaterThan(0)
    expect(within(network.eager, protocol).length).toBeGreaterThan(0)
    expect(within(network.all, core)).toEqual([])
    expect(within(network.all, server)).toEqual([])
  })

  test("isolates the service entrypoint", async () => {
    const promiseService = await bundleInputs("@opencode/client/service", "bun")

    expect(within(promiseService.all, effect)).toEqual([])
    expect(within(promiseService.all, schema)).toEqual([product])
    expect(within(promiseService.all, protocol)).toEqual([serviceSwitch])
    expect(within(promiseService.all, core)).toEqual([])
    expect(within(promiseService.all, server)).toEqual([])
  })

  test("isolates the effect service entrypoint", async () => {
    const effectService = await bundleInputs("@opencode/client/effect/service", "bun")

    expect(within(effectService.eager, effect).length).toBeGreaterThan(0)
    expect(within(effectService.all, core)).toEqual([])
    expect(within(effectService.all, server)).toEqual([])
  })

  test("isolates the MCP entrypoint", async () => {
    const mcp = await bundleInputs("@opencode/client/mcp", "browser")

    // The MCP entrypoint is dependency-free: only the generated entry and mcp.ts itself.
    expect(mcp.all.filter((file) => !file.endsWith("index.ts"))).toEqual([resolve(directory, "src/mcp.ts")])
  })
})

// In this process, from an entry that is no file: a `bun build` of its own for each took most of the test's time.
async function bundleInputs(specifier: string, target: "browser" | "bun") {
  const entrypoint = join(import.meta.dir, "import-boundary", "index.ts")
  const built = await Bun.build({
    entrypoints: [entrypoint],
    files: { [entrypoint]: `export * from ${JSON.stringify(specifier)}` },
    target,
    format: "esm",
    packages: "bundle",
    metafile: true,
  })
  // Its paths are relative to the folder the tests run in.
  const inputs = new Map(Object.entries(built.metafile!.inputs).map(([file, input]) => [resolve(file), input]))
  const eager = new Set<string>()
  const visit = (file: string) => {
    if (eager.has(file)) return
    eager.add(file)
    inputs
      .get(file)
      ?.imports.filter((input) => !input.external && input.kind !== "dynamic-import")
      .forEach((input) => visit(resolve(input.path)))
  }
  visit(entrypoint)
  return { all: Array.from(inputs.keys()), eager: Array.from(eager) }
}

function within(inputs: ReadonlyArray<string>, directory: string) {
  const prefix = directory.endsWith(sep) ? directory : directory + sep
  return inputs.filter((input) => input === directory || input.startsWith(prefix))
}
