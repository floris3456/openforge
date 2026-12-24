import { describe, expect } from "bun:test"
import path from "path"
import { Effect } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Shell } from "@opencode/core/shell"
import { Identifier } from "@opencode/schema/identifier"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty"
import { withTempDir } from "./fixture/tmpdir"
import { it } from "./lib/effect"

const withStore = <A, E, R>(body: (fs: FSUtil.Interface, root: string) => Effect.Effect<A, E, R>) =>
  withTempDir((tmp) => {
    const layer = AppNodeBuilder.build(LayerNode.group([FSUtil.node, Global.node, PersistentPty.node]), [
      Global.node.replace(Global.layerWith({ data: tmp.path })),
      PersistentPty.node.replace(disabledPersistentPtyLayer),
    ])
    return Effect.gen(function* () {
      const fs = yield* FSUtil.Service
      return yield* body(fs, tmp.path)
    }).pipe(Effect.provide(layer))
  })

describe("Shell cleanup", () => {
  it.live("goes by the time in a command's id, so young files aren't looked at one by one", () =>
    withStore((fs, root) =>
      Effect.gen(function* () {
        const day = 24 * 60 * 60 * 1_000
        const file = (age: number) =>
          path.join(root, Shell.DIRECTORY, "first", `sh_${Identifier.create(false, Date.now() - age)}.exit`)
        const [old, young] = [file(8 * day), file(6 * day)]
        yield* fs.ensureDir(path.dirname(old))
        for (const name of [old, young]) {
          yield* fs.writeFileString(name, "{}")
          // Older than its id says, so only the id can keep it.
          yield* fs.utimes(name, new Date(), new Date(Date.now() - 9 * day))
        }

        yield* Shell.cleanup()

        expect(yield* fs.exists(old)).toBe(false)
        expect(yield* fs.exists(young)).toBe(true)
      }),
    ),
  )

  it.live("removes expired output files across projects", () =>
    withStore((fs, root) =>
      Effect.gen(function* () {
        const first = path.join(root, Shell.DIRECTORY, "first")
        const second = path.join(root, Shell.DIRECTORY, "second")
        const old = path.join(first, "sh_0123456789abABCDEFGHIJKLMN.out")
        const recent = path.join(second, "sh_0123456789abNOPQRSTUVWXYZ0.out")
        const unrelated = path.join(first, "notes.out")
        yield* fs.ensureDir(first)
        yield* fs.ensureDir(second)
        yield* fs.writeFileString(old, "old")
        yield* fs.writeFileString(recent, "recent")
        yield* fs.writeFileString(unrelated, "unrelated")
        const expired = new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000)
        yield* fs.utimes(old, new Date(), expired)
        yield* fs.utimes(unrelated, new Date(), expired)

        yield* Shell.cleanup()

        expect(yield* fs.exists(old)).toBe(false)
        expect(yield* fs.exists(recent)).toBe(true)
        expect(yield* fs.exists(unrelated)).toBe(true)
      }),
    ),
  )
})
