// A runner in a process that doesn't exit by itself once the runner has closed, as one that hosts a runner may not.
import { RunnerServer } from "../../src/server.js"

const directory = process.argv[2]
if (!directory) throw new Error("usage: hosted.ts <directory>")
const runner = await RunnerServer.serve({ directory, version: "test", admission: { answer: 30_000, placed: 30_000 } })
process.on("SIGTERM", () => void runner.shutdown())
