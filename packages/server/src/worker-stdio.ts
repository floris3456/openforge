// openforge: a machine's worker link (`openforge worker stdio`), for the CLI's dispatch, which reaches Core only through
// the server. Nothing else loads here, so the link's process stays small.
export { WorkerStdio } from "@opencode/core/machine/worker/stdio"
