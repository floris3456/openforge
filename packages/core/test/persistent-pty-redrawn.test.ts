import { describe, expect, test } from "bun:test"
import type { StreamEvent } from "../src/persistent-pty/daemon"
import { redrawn, type Redraw } from "../src/persistent-pty/redrawn"

const bytes = (value: string) => new TextEncoder().encode(value)
const output = (start: number, value: string): StreamEvent => ({
  type: "output",
  start,
  end: start + value.length,
  data: bytes(value),
})
const resized = (checkpoint: string, cols = 80, rows = 24): StreamEvent => ({
  type: "resized",
  cols,
  rows,
  generation: 1,
  checkpoint: bytes(checkpoint),
})
const fresh = (tail: number, checkpoint = "snapshot", cols = 80, rows = 24): Redraw => ({
  cols,
  rows,
  tail,
  checkpoint: bytes(checkpoint),
})

/** What a client is handed, one line per event, and the snapshots asked for, answered by the test. */
function client(from = 0) {
  const seen: string[] = []
  const asked: Array<(fresh: Redraw | undefined) => void> = []
  const decode = (data: Uint8Array) => new TextDecoder().decode(data)
  const events = redrawn(
    (event) =>
      seen.push(
        event.type === "output"
          ? `output ${event.start}-${event.end} ${decode(event.data)}`
          : event.type === "resized"
            ? `resized ${event.cols}x${event.rows} ${decode(event.checkpoint)}`
            : event.type,
      ),
    (done) => asked.push(done),
  )
  events.from(from)
  return { seen, asked, events }
}

describe("a terminal's events around a resize", () => {
  test("pass on as they come when nothing is resized", () => {
    const { seen, asked, events } = client()
    events.push(output(0, "ab"))
    events.push({ type: "title_changed", title: "t" })
    events.push(output(2, "cd"))
    expect(seen).toEqual(["output 0-2 ab", "title_changed", "output 2-4 cd"])
    expect(asked).toHaveLength(0)
  })

  test("with no output since the resize, the resize carries the snapshot's checkpoint, and what came meanwhile waits", () => {
    const { seen, asked, events } = client()
    events.push(output(0, "ab"))
    events.push(resized("own"))
    events.push(output(2, "cd"))
    expect(seen).toEqual(["output 0-2 ab"])
    asked[0]!(fresh(2))
    expect(seen).toEqual(["output 0-2 ab", "resized 80x24 snapshot", "output 2-4 cd"])
  })

  test("with output since the resize, every byte follows and a second resize carries the snapshot's where it was taken", () => {
    const { seen, asked, events } = client()
    events.push(output(0, "ab"))
    events.push(resized("own"))
    events.push(output(2, "cdef"))
    asked[0]!(fresh(4))
    expect(seen).toEqual([
      "output 0-2 ab",
      "resized 80x24 own",
      "output 2-4 cd",
      "resized 80x24 snapshot",
      "output 4-6 ef",
    ])
  })

  test("the second resize waits for the output the snapshot holds that is still on its way", () => {
    const { seen, asked, events } = client()
    events.push(output(0, "ab"))
    events.push(resized("own"))
    asked[0]!(fresh(6))
    expect(seen).toEqual(["output 0-2 ab", "resized 80x24 own"])
    events.push(output(2, "cd"))
    events.push(output(4, "efgh"))
    expect(seen.slice(2)).toEqual(["output 2-4 cd", "output 4-6 ef", "resized 80x24 snapshot", "output 6-8 gh"])
  })

  test("the attachment's start counts as output already there", () => {
    const { seen, asked, events } = client(10)
    events.push(resized("own"))
    asked[0]!(fresh(10))
    expect(seen).toEqual(["resized 80x24 snapshot"])
  })

  test("a resize stays as it came when its snapshot fails or has another size", () => {
    const { seen, asked, events } = client()
    events.push(resized("first"))
    asked[0]!(undefined)
    events.push(resized("second", 100, 30))
    asked[1]!(fresh(0, "snapshot", 120, 40))
    expect(seen).toEqual(["resized 80x24 first", "resized 100x30 second"])
  })

  test("a later resize or the exit drops a second resize still waiting for its output", () => {
    const { seen, asked, events } = client()
    events.push(resized("first"))
    asked[0]!(fresh(10, "stale"))
    events.push(output(0, "ab"))
    events.push(resized("second", 100, 30))
    asked[1]!(fresh(2, "snapshot", 100, 30))
    events.push(output(2, "cdefghijkl"))
    events.push({ type: "exited", finalOffset: 12 })
    expect(seen).toEqual([
      "resized 80x24 first",
      "output 0-2 ab",
      "resized 100x30 snapshot",
      "output 2-12 cdefghijkl",
      "exited",
    ])
  })

  test("nothing passes on once stopped, not even a snapshot that comes back late", () => {
    const { seen, asked, events } = client()
    events.push(resized("own"))
    events.push(output(0, "ab"))
    events.stop()
    asked[0]!(fresh(0))
    events.push(output(2, "cd"))
    expect(seen).toEqual([])
  })
})
