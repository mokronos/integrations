import { describe, expect, it } from "vitest"
import { argumentsPreview } from "../src/arguments-preview.ts"

describe("the one-line preview of a call's arguments", () => {
  it("shows a lone argument by its value and several by their names", () => {
    expect(argumentsPreview({ code: "async () => {\n  return 1\n}" })).toBe("async () => { return 1 }")
    expect(argumentsPreview({ to: "a@b.c", options: { draft: true } })).toBe('to: a@b.c · options: {"draft":true}')
    expect(argumentsPreview({})).toBe("")
  })

  it("stays short whatever the call was given", () => {
    const body = "x".repeat(100_000)
    expect(argumentsPreview({ body }).length).toBeLessThan(300)
    expect(argumentsPreview({ first: body, second: body }).length).toBeLessThan(300)
  })
})
