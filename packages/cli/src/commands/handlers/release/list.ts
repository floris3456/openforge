import { Global } from "@opencode/util/global"
import { Product } from "@opencode/schema/product"
import { Effect } from "effect"
import { EOL } from "node:os"
import path from "node:path"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { databasePath } from "../../../database-path"
import { ReleaseDatabase } from "../../../upgrade/database"
import { ReleaseLayout } from "../../../upgrade/layout"

export default Runtime.handler(
  Commands.commands.release.commands.list,
  Effect.fn("cli.release.list")(function* () {
    const global = yield* Global.Service
    const layout = ReleaseLayout.at(global.data)
    const current = yield* ReleaseLayout.current(layout)
    const database = path.basename(databasePath(global.data))
    const rows = yield* Effect.forEach(
      yield* ReleaseLayout.installed(layout),
      Effect.fnUntraced(function* (version) {
        const kept = yield* ReleaseLayout.kept(layout, version)
        const copy = yield* ReleaseDatabase.madeAt(path.join(ReleaseLayout.folder(layout, version), database))
        return [
          version,
          [...(version === current ? ["in use"] : []), ...(kept ? ["kept"] : [])].join(", "),
          copy ? `database copy of ${copy.toLocaleString()}` : "",
        ]
      }),
    )
    if (rows.length === 0) {
      process.stdout.write(`No ${Product.name} release is installed in ${layout.releases}.${EOL}`)
      return
    }
    const widths = [0, 1].map((column) => Math.max(...rows.map((row) => row[column]!.length)))
    process.stdout.write(
      rows
        .map((row) =>
          row
            .map((cell, column) => cell.padEnd(widths[column] ?? 0))
            .join("  ")
            .trimEnd(),
        )
        .join(EOL) + EOL,
    )
  }),
)
