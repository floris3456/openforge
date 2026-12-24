// Puts the runner's filter for signals on this process, for the numbers in argv[2], and runs the command after it.
import { installFilterOnThreads, noNewPrivileges } from "@opencode/sandbox/native.bun"
import { Seccomp } from "@opencode/sandbox/seccomp"

noNewPrivileges()
installFilterOnThreads(Seccomp.signals(process.argv[2]!.split(",").map(Number)))
const ran = Bun.spawnSync(process.argv.slice(3), { stdio: ["ignore", "inherit", "inherit"] })
process.exit(ran.exitCode)
