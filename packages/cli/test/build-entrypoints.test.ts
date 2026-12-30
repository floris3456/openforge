import path from "node:path"
import { expect, test } from "bun:test"
import { entrypoints } from "../script/entrypoints"

test("every worker of the executable lies next to its index, also with one entrypoint more", async () => {
  const files = [...entrypoints.entrypoints, "./src/cli.ts"]
  const cli = path.resolve(import.meta.dir, "..")
  const result = await Bun.build({
    entrypoints: files.map((file) => path.join(cli, file)),
    root: path.join(cli, entrypoints.root),
    splitting: true,
    format: "esm",
    plugins: [
      {
        name: "empty",
        setup(build) {
          build.onLoad({ filter: /\.ts$/ }, () => ({ loader: "js", contents: "console.log(1)" }))
        },
      },
    ],
  })
  expect(
    result.outputs
      .filter((output) => output.kind === "entry-point")
      .map((output) => output.path)
      .toSorted(),
  ).toEqual(files.map((file) => `./${path.basename(file, ".ts")}.js`).toSorted())
})
