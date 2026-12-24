import { Global } from "@opencode/util/global"
import { Product } from "@opencode/schema/product"
import { Effect } from "effect"
import { EOL } from "node:os"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ReleaseLayout } from "../../../upgrade/layout"

export default Runtime.handler(
  Commands.commands.release.commands.unkeep,
  Effect.fn("cli.release.unkeep")(function* (input) {
    const layout = ReleaseLayout.at((yield* Global.Service).data)
    const version = yield* ReleaseLayout.setKept(layout, input.version, false)
    process.stdout.write(
      `${Product.name} ${version} goes with its database copy once enough newer releases are installed.${EOL}`,
    )
  }),
)
