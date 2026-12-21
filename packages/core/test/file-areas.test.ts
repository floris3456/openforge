import { describe, expect, test } from "bun:test"
import { FileAreas } from "@opencode/core/file-areas"

// The workspace's task 2xh3p1qj4rd6: an area's paths are gitignore-style globs from the repository's root, as
// TheorySnap's `.opencode/areas.json` writes them.
describe("FileAreas.matches", () => {
  test.each([
    ["library/cars/", "library/cars/van/body.py", true],
    ["library/cars/", "library/carsharing.py", false],
    ["library/cars/", "library/cars", false],
    ["library/_kits/carlib/**/*lamp*", "library/_kits/carlib/build/rear_lamp.py", true],
    ["library/_kits/carlib/**/*lamp*", "library/_kits/people/lamp.py", false],
    ["tools/stage/drivers.*", "tools/stage/drivers.py", true],
    ["tools/stage/drivers.*", "tools/stage/test/drivers.py", false],
    ["tools/stage/**/*seat*", "tools/stage/fit/seat_level.py", true],
    ["/tools/stage/photo_lamp_cars.py", "tools/stage/photo_lamp_cars.py", true],
    ["*.blend", "library/cars/van/van.blend", true],
    ["!library/cars/", "library/cars/van.py", false],
  ] as const)("%s and %s: %p", (pattern, file, expected) => {
    expect(FileAreas.matches(pattern, file)).toBe(expected)
  })
})
