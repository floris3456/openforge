// Finds the folders of a repository that openforge looks at for .env files, as its walk does, and keeps them where a
// service finds them at its next start (`EnvKnown`), so that the first start of a release that knows such a list has one:
// without it the first request in that repository waits for the whole walk. Paths only. The service may run meanwhile.
//   XDG_STATE_HOME=<the service's> ionice -c3 nice -n19 bun run script/env-folders.ts <repository root>...
import path from "node:path"
import { EnvFolders } from "../src/pacer/env-folders"
import { EnvKnown } from "../src/pacer/env-known"

const roots = process.argv.slice(2)
if (roots.length === 0) throw new Error("Name a repository's root folder")
for (const root of roots) {
  const real = await EnvFolders.pooled.real(root)
  if (real === undefined) throw new Error(`${root} is no folder that can be read`)
  const mounts = await EnvFolders.mountsBelow(root, real)
  const began = performance.now()
  const found = await EnvFolders.walk(EnvFolders.held, root, root, new Set(mounts))
  const folders = found.folders.map(([folder]) => folder)
  const holding = new Set(found.files.map((file) => path.dirname(file.file)))
  await EnvKnown.keep(root, { folders, holding: [...holding] })
  if (!(await EnvKnown.of(root))) throw new Error(`could not write ${EnvKnown.file()}`)
  console.log(
    `${root}: ${found.folders.length} folders in ${EnvKnown.file()} after ${((performance.now() - began) / 1000).toFixed(0)} s` +
      (mounts.length ? `; left to the service: ${mounts.join(", ")}` : ""),
  )
}
