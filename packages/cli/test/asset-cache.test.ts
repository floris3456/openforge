import { describe, expect, test } from "bun:test"
import { readdir } from "node:fs/promises"
import path from "node:path"
import { promisify } from "node:util"
import { brotliCompress, brotliDecompress } from "node:zlib"
import { assetCache } from "../script/asset-cache"
import { tmpdir } from "./fixture/tmpdir"

const body = (text: string) => new TextEncoder().encode(text.repeat(50))

function counting() {
  const calls: string[] = []
  return {
    calls,
    compress: (name: string) => () => {
      calls.push(name)
      return promisify(brotliCompress)(body(name))
    },
  }
}

describe("asset cache", () => {
  test("a later build takes a file's compressed bytes from the cache instead of compressing it again", async () => {
    await using dir = await tmpdir()
    const first = counting()
    const built = await assetCache(dir.path).compress(body("index.js"), 11, first.compress("index.js"))
    const later = counting()
    const again = await assetCache(dir.path).compress(body("index.js"), 11, later.compress("index.js"))

    expect(first.calls).toEqual(["index.js"])
    expect(later.calls).toEqual([])
    expect(again).toEqual(new Uint8Array(built))
    expect(new Uint8Array(await promisify(brotliDecompress)(again))).toEqual(body("index.js"))
  })

  test("an entry that doesn't decompress to its file is compressed again and replaced", async () => {
    await using dir = await tmpdir()
    await assetCache(dir.path).compress(body("index.js"), 11, counting().compress("index.js"))
    const [name] = await readdir(dir.path)
    await Bun.write(path.join(dir.path, name!), await promisify(brotliCompress)(body("other.js")))
    const broken = counting()
    const repaired = await assetCache(dir.path).compress(body("index.js"), 11, broken.compress("index.js"))
    await Bun.write(path.join(dir.path, name!), "not brotli")
    const garbled = counting()
    await assetCache(dir.path).compress(body("index.js"), 11, garbled.compress("index.js"))

    expect(broken.calls).toEqual(["index.js"])
    expect(garbled.calls).toEqual(["index.js"])
    expect(new Uint8Array(await promisify(brotliDecompress)(repaired))).toEqual(body("index.js"))
    expect(await Bun.file(path.join(dir.path, name!)).bytes()).toEqual(new Uint8Array(repaired))
  })

  test("the same file twice in one build compresses once, and each quality has its own entry", async () => {
    await using dir = await tmpdir()
    const cache = assetCache(dir.path)
    const calls = counting()
    await Promise.all([
      cache.compress(body("icon.png"), 11, calls.compress("icon.png")),
      cache.compress(body("icon.png"), 11, calls.compress("icon.png")),
      cache.compress(body("icon.png"), 6, calls.compress("icon.png")),
    ])

    expect(calls.calls).toEqual(["icon.png", "icon.png"])
    expect((await readdir(dir.path)).length).toBe(2)
  })

  test("prune keeps only the entries the build used", async () => {
    await using dir = await tmpdir()
    const old = assetCache(dir.path)
    await old.compress(body("old.js"), 11, counting().compress("old.js"))
    await old.compress(body("kept.js"), 11, counting().compress("kept.js"))
    const cache = assetCache(dir.path)
    await cache.compress(body("kept.js"), 11, counting().compress("kept.js"))
    await cache.compress(body("new.js"), 11, counting().compress("new.js"))
    await cache.prune()
    const later = counting()
    const next = assetCache(dir.path)
    await next.compress(body("kept.js"), 11, later.compress("kept.js"))
    await next.compress(body("new.js"), 11, later.compress("new.js"))
    await next.compress(body("old.js"), 11, later.compress("old.js"))

    expect(later.calls).toEqual(["old.js"])
  })

  test("without a folder every file is compressed and nothing is kept", async () => {
    const calls = counting()
    const cache = assetCache(undefined)
    await cache.compress(body("index.js"), 11, calls.compress("index.js"))
    await cache.compress(body("index.js"), 11, calls.compress("index.js"))
    await cache.prune()

    expect(calls.calls).toEqual(["index.js", "index.js"])
  })
})
