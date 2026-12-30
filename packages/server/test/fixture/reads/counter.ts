import path from "node:path"
import { Database } from "bun:sqlite"
import { dlopen, FFIType } from "bun:ffi"

/** What one statement read: `steps`, those of SQLite's own machine, at least one for each row it looks at, found or not;
 *  `pages`, of 4 KB, that it took from its cache or a file; `rows`, those it gave. */
export interface Read {
  readonly sql: string
  readonly steps: number
  readonly pages: number
  readonly rows: number
}

/** One text for a statement whatever the length of the lists it holds: that goes by how much there was to look up. */
export const statement = (sql: string) =>
  sql.replace(/\(\?(?:, ?\?)*\)/g, "(?…)").replace(/\(\?…\)(?:, ?\(\?…\))+/g, "(?…)")

export interface Counter {
  /** What the statements of every connection read while `run` runs, on whichever thread. */
  readonly during: <A>(run: () => Promise<A>) => Promise<{ readonly value: A; readonly reads: ReadonlyArray<Read> }>
}

/**
 * Counts what SQLite reads in this process, from the next connection opened on. `folder` takes the built library, which
 * stays loaded while the process runs. Linux alone: elsewhere Bun's SQLite is the system's, which loads no extension.
 */
export const startCounter = async (folder: string): Promise<Counter> => {
  const library = path.join(folder, "counter.so")
  const build = Bun.spawn(["cc", "-shared", "-fPIC", "-O1", "-o", library, path.join(import.meta.dir, "counter.c")], {
    stderr: "pipe",
  })
  const said = await new Response(build.stderr).text()
  if ((await build.exited) !== 0) throw new Error(`The counter of SQLite's reads can't be built: ${said}`)
  using loader = new Database(":memory:")
  loader.loadExtension(library, "sqlite3_extension_init")
  const { symbols } = dlopen(library, {
    reads_version: { returns: FFIType.cstring },
    reads_note: { args: [FFIType.i32], returns: FFIType.void },
    reads_noted: { returns: FFIType.cstring },
  })
  const { version } = loader.query<{ version: string }, []>("select sqlite_version() as version").get()!
  if (String(symbols.reads_version()) !== version)
    throw new Error(`The counter reads SQLite's functions wrongly: ${symbols.reads_version()}, not ${version}`)
  return {
    during: async (run) => {
      symbols.reads_note(1)
      const value = await run()
      const noted = String(symbols.reads_noted())
      symbols.reads_note(0)
      return {
        value,
        reads: noted
          .split("\x1e")
          .slice(0, -1)
          .map((line) => {
            const [steps, pages, rows, sql] = line.split("\x1f")
            return {
              sql: statement(sql!),
              steps: Number(steps),
              pages: Number(pages),
              rows: Number(rows),
            }
          }),
      }
    },
  }
}
