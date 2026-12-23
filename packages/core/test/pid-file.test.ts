import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import path from "node:path"
import { pidIn } from "./fixture/pid-file"
import { tmpdir } from "./fixture/tmpdir"

test("a PID read for a signal is one process's, never a group's or everyone's", async () => {
  await using tmp = await tmpdir()
  const file = path.join(tmp.path, "pid")
  await writeFile(file, "4242\n")
  expect(await pidIn(file)).toBe(4242)
  for (const text of ["", "\n", "0", "1", "-1", "-4242", "12\n13", "12abc", "1.5"]) {
    await writeFile(file, text)
    await expect(pidIn(file)).rejects.toThrow("no process's PID")
  }
  await expect(pidIn(path.join(tmp.path, "none"))).rejects.toThrow("ENOENT")
})
