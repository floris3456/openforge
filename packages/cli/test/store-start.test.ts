import { NodeFileSystem } from "@effect/platform-node"
import { expect } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { StoreStart } from "../src/store-start"

it.live("where the store opens is what the last config file with the setting says, and the usual one without", () =>
  Effect.gen(function* () {
    const { path: config } = yield* tmpdirScoped()
    const write = (name: string, text: string) => Effect.promise(() => fs.writeFile(path.join(config, name), text))
    expect(yield* StoreStart.ownThread(config)).toBe("usual")
    yield* write("opencode.json", `{ "database": { "own_thread": false } }`)
    expect(yield* StoreStart.ownThread(config)).toBe(false)
    yield* write("opencode.jsonc", `{ "database": {}, // nothing of it\n "update": "auto", }`)
    expect(yield* StoreStart.ownThread(config)).toBe(false)
    yield* write("opencode.jsonc", `{ "database": { "own_thread": true, }, }`)
    expect(yield* StoreStart.ownThread(config)).toBe(true)
    yield* write("opencode.jsonc", `{ "database": { "own_thread": "yes" } }`)
    expect(yield* StoreStart.ownThread(config)).toBe(false)
  }).pipe(Effect.scoped, Effect.provide(NodeFileSystem.layer)),
)
