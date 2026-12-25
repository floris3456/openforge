import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"

/** TheorySnap's `.opencode/areas.json` as its main has it (`13c1a1d1ba`, 21 Dec 2026): the owner's areas. */
export const THEORYSNAP = path.join(import.meta.dir, "areas", "theorysnap.json")

/**
 * Makes `directory` a repository with TheorySnap's areas file at its root, a file in its vehicle models' area
 * (`library/cars/van.py`, `smoke.py` and `shared.py` beside it) and one outside every area (`tools/stage/helper.py`);
 * `open`: what the file leaves open in the areas.
 */
export const areasRepository = (directory: string, open?: { paths: string[]; only?: string[] }[]) =>
  Effect.promise(async () => {
    await fs.mkdir(path.join(directory, ".git"), { recursive: true })
    await fs.mkdir(path.join(directory, ".opencode"), { recursive: true })
    await fs.writeFile(
      path.join(directory, ".opencode", "areas.json"),
      JSON.stringify({ ...JSON.parse(await fs.readFile(THEORYSNAP, "utf8")), open }),
    )
    for (const file of ["library/cars/van.py", "library/cars/smoke.py", "library/cars/shared.py", "tools/stage/helper.py"]) {
      await fs.mkdir(path.join(directory, path.dirname(file)), { recursive: true })
      await fs.writeFile(path.join(directory, file), "before\n")
    }
  })
