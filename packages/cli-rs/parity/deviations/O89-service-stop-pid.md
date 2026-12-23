# O89: `service stop` in Rust doesn't know the start a service registered, and looks at the process only once

Both clients signal a registered pid only when they take it for the registered process; otherwise they signal nothing,
leave the file and say so (`packages/client/src/service-process.ts`, `crates/service/src/stop.rs`).

**TypeScript.** A service on Linux registers `started`: its boot's id, its pid namespace and its start in clock ticks since
that boot. Only the process with exactly that start is the service, whatever the clock or the file's time say, and a client
in another pid namespace signals nothing and keeps the file, also when nobody has the pid there. Without the field, a
process that started no later than the file was last written is the service (one second of slack), and a younger one only
when the URL answers `/api/info` with the registered pid. Where the times can't be told, the URL must answer, or accept
the connection and not answer in time. Before SIGKILL, `terminate` compares when the process started with what it was
before SIGTERM. The message names openforge, and says that a server that still runs stops by itself once the file is gone.

**Rust.** `Registration` ignores `started`, so the times alone decide on Linux. A service whose clock was set forward since
is refused, also when it answers. From a container that shares the home but not the pids, a stranger older than the file is
signalled, and when nobody has the pid there, the file is removed, which ends the service. `terminate` sends SIGKILL without looking again: a pid that changes hands within the grace period of
5 s gets it. The message names the OpenCode server and lacks the last sentence.

**Reason.** Not ported yet.
