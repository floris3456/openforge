import { dlopen, FFIType, ptr } from "bun:ffi"
import { collect } from "#sound-errors"

// Writes to stderr as a native library does, past Bun's own streams: before, inside and after `collect`.
const name = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6"
const { write } = dlopen(name, {
  write: { args: [FFIType.i32, FFIType.ptr, FFIType.u64], returns: FFIType.i64 },
}).symbols
const say = (text: string) => void write(2, ptr(Buffer.from(text)), text.length)
say("before ")
const { value, said } = collect(() => {
  say("the device ")
  say("is busy\n")
  return 7
})
say("between ")
let thrown = ""
try {
  collect(() => {
    say("lost")
    throw new Error("no device")
  })
} catch (error) {
  thrown = String(error)
}
say("after")
await Bun.write(Bun.stdout, JSON.stringify({ value, said, thrown }))
