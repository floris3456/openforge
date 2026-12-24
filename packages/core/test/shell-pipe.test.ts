import { describe, expect, test } from "bun:test"
import { existsSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { ShellPipe } from "@opencode/core/shell/pipe"
import { ShellSelect } from "@opencode/core/shell/select"
import { tmpdir } from "./fixture/tmpdir"

const parts = (command: string, program = "/bin/bash") => ShellPipe.watch(command, program)?.parts

describe("ShellPipe.watch", () => {
  test.each([
    ["npm run test | tail -5", ["npm run test", undefined]],
    [
      "cd app && timeout 60 bun test a.test.ts 2>&1 | grep -E 'pass|fail' | head -20",
      ["bun test", undefined, undefined],
    ],
    ["echo first; ./scripts/check.sh --all | tee log", ["check.sh", undefined]],
    ["cat <<EOF | git apply 2>&1 | cat\nx\nEOF", [undefined, "git apply", undefined]],
    ["python3 tools/check.py | tail", ["python3 check.py", undefined]],
    ["bash -c 'cd app && make' | tail", ["bash", undefined]],
    ["ssh host 'cd app && make' | tail", ["ssh", undefined]],
    ["sed -i s/a/b/ file | cat", ["sed", undefined]],
  ])("names what does something in the last pipe: %s", (command, expected) => {
    expect(parts(command)).toEqual(expected)
  })

  test.each([
    ["no pipe", "npm test"],
    ["the pipe isn't the last command", "npm test | tail; echo done"],
    ["only commands that look", "git -C app log --oneline | grep fix | wc -l"],
    ["a search that finds nothing", "find . -name '*.ts' | xargs grep needle | head"],
    ["a reader that stops early", "npm test | grep -m1 fail | cat"],
    ["a script that only looks", "ssh host 'cat log' | tail"],
    ["a script nobody can see into", "python3 - <<'EOF' | tail\nprint(1)\nEOF"],
    ["a group", "(npm test; npm run lint) | tail"],
    ["a name only the shell knows", '"$TOOL" test | tail'],
    ["left running", "npm test | tail &"],
    ["a trap of its own", "trap 'echo bye' EXIT; npm test | tail"],
    ["a program nobody knows that runs a command", "enter box 'cat log' | tail"],
  ])("says nothing for %s", (_, command) => {
    expect(ShellPipe.watch(command, "/bin/bash")).toBeUndefined()
  })

  test("only a shell that tells how a pipe's parts ended is asked", () => {
    expect(parts("npm test | tail", "/bin/zsh")).toEqual(["npm test", undefined])
    for (const program of ["/bin/sh", "/bin/dash", "fish", "pwsh.exe", "cmd.exe"])
      expect(parts("npm test | tail", program)).toBeUndefined()
  })
})

describe("ShellPipe.note", () => {
  const watched = ShellPipe.watch("npm test | tail", "bash")!

  test("names the command and its exit code", () => {
    expect(ShellPipe.note(watched, "3 0 ", 5)).toBe("Exit code: 0, but `npm test` in the pipe ended with 3.")
  })

  test.each([
    ["nothing failed", "0 0 "],
    ["only its reader had gone", "141 0 "],
    ["the exit code shows a failure itself", "1 1 "],
    ["the codes are another pipe's", "1 0 0 "],
    ["the note can't be read", ""],
  ])("says nothing when %s", (_, written) => {
    expect(ShellPipe.note(watched, written, 5)).toBeUndefined()
  })

  test("says of a part that ended by SIGKILL that memory may have run out", () => {
    const watched = ShellPipe.watch("npm test | tail -5", "bash")!
    expect(ShellPipe.note(watched, "137 0 ", 5)).toBe(
      "Exit code: 0, but `npm test` in the pipe ended with 137 (SIGKILL, as when memory runs out).",
    )
  })

  test("a head that got all its lines may have ended the command itself", () => {
    const cut = ShellPipe.watch("npm test | head -5", "bash")!
    expect(ShellPipe.note(cut, "1 0 ", 5)).toBeUndefined()
    expect(ShellPipe.note(cut, "1 0 ", 4)).toBe("Exit code: 0, but `npm test` in the pipe ended with 1.")
  })
})

// The command must print, and end, exactly as it does alone; `written` is what the shell notes of its last pipe.
describe.each(["bash", "zsh"] as const)("ShellPipe.wrap in %s", (shell) => {
  const program = process.platform === "win32" ? null : Bun.which(shell)

  test.skipIf(!program).each([
    ["a hidden failure", "echo out; (echo err >&2; exit 3) | cat", "3 0 "],
    ["two of them", "(exit 3) | (exit 4) | cat", "3 4 0 "],
    ["no failure", "true | cat", undefined],
    ["a failure that shows", "true | (exit 7)", undefined],
    ["a reader that is gone", "cat /dev/zero | head -c1 | wc -c", "141 0 0 "],
    ["set -e and -u", "set -eu; echo out; false | cat", "1 0 "],
    ["set -e ending it", "set -e; false; true | cat", undefined],
    ["set -x", "set -x; false | cat", "1 0 "],
    ["set -C", "set -C; false | cat", "1 0 "],
    ["pipefail", "set -o pipefail; false | cat", undefined],
    ["a changed IFS", "IFS=0; (exit 10) | cat", "10 0 "],
    ["another folder", "cd / && false | cat", "1 0 "],
    ["a heredoc", "cat <<EOF | (cat; exit 5) | cat\nin\nEOF", "0 5 0 "],
    ["several lines", "echo $LINENO\necho $LINENO; false | cat # why", "1 0 "],
    ["a closed stderr", "exec 2>&-; false | cat", "1 0 "],
    ["a missing program", "no-such-program | cat", "127 0 "],
    ["a signal", "kill -TERM $$; false | cat", undefined],
  ])("changes nothing: %s", async (_, command, written) => {
    await using tmp = await tmpdir()
    const file = path.join(tmp.path, "note.pipe")
    const run = (script: string) => {
      const ended = Bun.spawnSync([program!, ...ShellSelect.args(program!, script)], { cwd: tmp.path })
      return {
        exit: ended.exitCode,
        signal: ended.signalCode,
        stdout: ended.stdout.toString(),
        // Both sides of a pipe run at once, so what `set -x` tells of them comes in either order.
        stderr: ended.stderr.toString().split("\n").toSorted(),
      }
    }
    const alone = run(command)
    rmSync(file, { force: true })
    expect(run(ShellPipe.wrap(command, shell, file))).toEqual(alone)
    expect(existsSync(file) ? readFileSync(file, "utf8") : undefined).toBe(written)
  })
})

test("a path the shell would read as more than a name leaves the command as it is", () => {
  expect(ShellPipe.wrap("false | cat", "bash", "/tmp/it's here/note")).toBe("false | cat")
})
