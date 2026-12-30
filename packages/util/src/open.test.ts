import { describe, expect, test } from "bun:test"
import { openUrl, webAddress } from "./open.js"

describe("openUrl", () => {
  test("rejects values that are not URLs", async () => {
    await expect(openUrl("not a url")).rejects.toThrow("Only http and https links")
    await expect(openUrl("")).rejects.toThrow("Only http and https links")
  })

  test("rejects non-http schemes", async () => {
    await expect(openUrl("file:///etc/hosts")).rejects.toThrow("Only http and https links")
    await expect(openUrl("javascript:alert(1)")).rejects.toThrow("Only http and https links")
    await expect(openUrl("ms-msdt:/id PCWDiagnostic")).rejects.toThrow("Only http and https links")
    await expect(openUrl("\\\\server\\share\\file.html")).rejects.toThrow("Only http and https links")
  })
})

test("webAddress gives http and https addresses as a browser takes them, and nothing else", () => {
  expect(webAddress("https://example.com/a b?q=ü")).toBe("https://example.com/a%20b?q=%C3%BC")
  expect(webAddress("http://localhost:3000")).toBe("http://localhost:3000/")
  for (const other of ["", "not a url", "file:///etc/hosts", "javascript:alert(1)", "--version", "example.com"])
    expect(webAddress(other)).toBeUndefined()
})
