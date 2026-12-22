import { CFunction, dlopen, FFIType, type Pointer } from "bun:ffi"
import { closeSync, fstatSync, openSync, readSync, unlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

// openforge: a system's sound libraries print their errors to stderr, which is the terminal the TUI draws on: with a busy
// or missing device libasound writes several lines over the screen. While the device is opened stderr goes to a file, so
// the log gets every word. A device that fails later speaks from a thread of the library, at any moment: from then on
// libasound's error handler is one that does nothing.

const { i32, ptr, cstring } = FFIType
const LIBRARIES =
  process.platform === "darwin"
    ? ["libSystem.B.dylib"]
    : ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"]
const RTLD_NOW = 2
const STDERR = 2
const LIMIT = 4_000

const system = once(() => {
  if (process.platform === "win32") return undefined
  for (const name of LIBRARIES)
    try {
      return dlopen(name, {
        dup: { args: [i32], returns: i32 },
        dup2: { args: [i32, i32], returns: i32 },
        dlopen: { args: [cstring, i32], returns: ptr },
        dlsym: { args: [ptr, cstring], returns: ptr },
      }).symbols
    } catch {}
  return undefined
})

/** Each is looked for at the first sound, and once. */
function once<T>(make: () => T) {
  let made: { value: T } | undefined
  return () => (made ??= { value: make() }).value
}

const text = (value: string) => Buffer.from(`${value}\0`)

/** Sets libasound's error handler: `null` is its own, which prints. Undefined where there is no libasound. */
const handler = once(() => {
  const libc = system()
  if (!libc || process.platform !== "linux") return undefined
  // Kept open for good: the handler goes with the library's last user, and the audio closes its own.
  const library = libc.dlopen(text("libasound.so.2"), RTLD_NOW)
  if (!library) return undefined
  const set = libc.dlsym(library, text("snd_lib_error_set_handler"))
  // Any function that takes nothing and touches nothing will do: the caller clears the arguments it gave.
  const nothing = libc.dlsym(null, text("getpid"))
  if (!set || !nothing) return undefined
  const call = CFunction({ ptr: set, args: [ptr], returns: i32 })
  return { print: () => void call(null), silence: () => void call(nothing as Pointer) }
})

/** Runs `run`, which opens the sound device, and gives what was written to stderr meanwhile instead of the terminal. */
export function collect<T>(run: () => T): { value: T; said: string } {
  const libc = system()
  const file = libc && scratch()
  if (!libc || file === undefined) return { value: run(), said: "" }
  const terminal = libc.dup(STDERR)
  if (terminal < 0) {
    closeSync(file)
    return { value: run(), said: "" }
  }
  const alsa = handler()
  try {
    alsa?.print()
    libc.dup2(file, STDERR)
    const value = (() => {
      try {
        return run()
      } finally {
        libc.dup2(terminal, STDERR)
        alsa?.silence()
      }
    })()
    const bytes = Buffer.alloc(Math.min(fstatSync(file).size, LIMIT))
    readSync(file, bytes, 0, bytes.length, 0)
    return { value, said: bytes.toString("utf8").trim() }
  } finally {
    closeSync(terminal)
    closeSync(file)
  }
}

/** A file without a name, gone with its descriptor. */
function scratch() {
  const name = path.join(tmpdir(), `openforge-sound-${process.pid}-${crypto.randomUUID()}`)
  try {
    const file = openSync(name, "wx+", 0o600)
    unlinkSync(name)
    return file
  } catch {
    return undefined
  }
}
