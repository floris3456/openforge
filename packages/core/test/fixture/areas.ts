import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"

/** TheorySnap's `.opencode/areas.json` as its main has it (`13c1a1d1ba`, 21 Dec 2026): the owner's areas. */
export const THEORYSNAP = path.join(import.meta.dir, "areas", "theorysnap.json")

/**
 * Makes `directory` a repository with TheorySnap's areas file at its root, a file in its vehicle models' area
 * (`library/cars/van.py`) and one outside every area (`tools/stage/helper.py`).
 */
export const areasRepository = (directory: string) =>
  Effect.promise(async () => {
    await fs.mkdir(path.join(directory, ".git"), { recursive: true })
    await fs.mkdir(path.join(directory, ".opencode"), { recursive: true })
    await fs.copyFile(THEORYSNAP, path.join(directory, ".opencode", "areas.json"))
    for (const file of ["library/cars/van.py", "tools/stage/helper.py"]) {
      await fs.mkdir(path.join(directory, path.dirname(file)), { recursive: true })
      await fs.writeFile(path.join(directory, file), "before\n")
    }
  })
