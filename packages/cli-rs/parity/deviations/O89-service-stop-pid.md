# O89: `service stop` looks at the registered process once, not again before SIGKILL

Both clients signal a registered pid only when it is the registered process, by the same rule: on Linux the process must
have started no later than the registration file was last written (one second of slack); elsewhere, or when `/proc`
cannot be read, the URL must answer, or accept the connection and not answer in time. Otherwise they signal nothing,
leave the file and say so (`packages/client/src/service-process.ts`, `crates/service/src/stop.rs`).

**TypeScript.** When the process outlives SIGTERM, `terminate` compares when it started with what it was before SIGTERM,
and sends SIGKILL only when both are the same. The message names openforge, and says that a server that still runs stops
by itself once the file is gone.

**Rust.** `terminate` sends SIGKILL to the pid without looking again. The message names the OpenCode server and has no
such sentence.

**Reason.** Not ported yet: a pid that changes hands within the grace period of 5 s would get the SIGKILL.
