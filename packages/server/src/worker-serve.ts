// openforge: a machine's worker daemon (`openforge worker serve`), for the CLI's dispatch, which reaches Core only through
// the server. Nothing else loads here, so the daemon stays small.
export { WorkerServe } from "@opencode/core/machine/worker/serve"
