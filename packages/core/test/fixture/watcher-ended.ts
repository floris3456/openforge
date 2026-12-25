// A program whose watch ends while the program needs it, on Linux: `signal` by a signal to the watch's thread while
// another folder is being taken in, `descriptors` as no file can be opened when the first folder is watched. It says
// `through` once its main thread has gone on. LIBRARY=<file> tries another build of the library.
import { dlopen, FFIType } from "bun:ffi"
import { openSync, readdirSync, writeSync } from "node:fs"
import { createRequire } from "node:module"
import loadBinding from "@opencode/core/filesystem/watcher-binding"

const [way, small, large] = process.argv.slice(2) as [string, string, string]
const library = process.env.LIBRARY
const { subscribe, unsubscribe } = library ? createRequire(import.meta.url)(library) : loadBinding()
const options = { backend: "inotify", ignorePaths: [], ignoreGlobs: [] }
let errors = 0
const heard = (error: unknown) => void (error && errors++)
const told = (promise: Promise<unknown>) =>
  promise.then(
    () => "watched",
    (error: Error) => error.message,
  )

if (way === "signal") {
  process.on("SIGUSR2", () => {})
  const c = dlopen("libc.so.6", {
    syscall: { args: [FFIType.i64, FFIType.i64, FFIType.i64, FFIType.i64], returns: FFIType.i64 },
  }).symbols
  const TGKILL = process.arch === "x64" ? 234 : 131
  const SIGUSR2 = 12
  const threads = () => readdirSync("/proc/self/task").map(Number)
  const before = new Set(threads())
  await subscribe(small, heard, options)
  const own = threads().filter((id) => !before.has(id))
  const taken = told(subscribe(large, heard, options))
  // Of the threads begun with the watch one waits for changes; the signal harms none of the others.
  for (const id of own) c.syscall(TGKILL, process.pid, id, SIGUSR2)
  // Busy until the large folder is through, so that a thread the signal ended has told it before this one looks.
  const until = Date.now() + 1_500
  while (Date.now() < until);
  writeSync(1, `${await taken}, ${errors} errors\n`)
  await told(unsubscribe(small, heard, options))
  await told(unsubscribe(large, heard, options))
}
if (way === "descriptors") {
  try {
    while (true) openSync("/dev/null", "r")
  } catch {}
  writeSync(1, `${await told(subscribe(small, heard, options))}\n`)
}
await Bun.sleep(200)
writeSync(1, "through\n")
process.exit(0)
