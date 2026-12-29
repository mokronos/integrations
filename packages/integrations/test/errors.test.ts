import { describe, expect, it } from "@effect/vitest"
import { EventsRefused, SpecError } from "../src/errors.ts"

describe("a failure's message", () => {
  it("leaves out the credentials of the URL it is about", () => {
    const failures = [
      new SpecError({
        source: "https://user:hunter2@api.example.com/openapi.json?api_key=sk-live",
        detail: "HTTP 500"
      }),
      new EventsRefused({
        endpoint: "https://user:hunter2@mcp.example.com/mcp",
        method: "events/poll",
        refusal: "forbidden",
        code: -32024,
        detail: "no"
      })
    ]
    expect(failures.map((failure) => failure.message)).toEqual([
      "Could not load specification https://api.example.com/openapi.json?api_key=redacted: HTTP 500",
      "events/poll on mcp.example.com was refused (forbidden): no"
    ])
  })
})
