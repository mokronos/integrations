import { describe, expect, it } from "@effect/vitest"
import { Option } from "effect"
import {
  ConnectionName,
  IntegrationSlug,
  parseToolAddress,
  slugify,
  ToolName,
  toolAddress
} from "@integragents/contracts"

describe("tool addresses", () => {
  const parts = {
    integration: IntegrationSlug.make("gmail"),
    owner: "user:sebastian" as const,
    connection: ConnectionName.make("work"),
    tool: ToolName.make("users.messages.send")
  }

  it("round-trips an address whose tool name contains dots", () => {
    const address = toolAddress(parts)
    expect(String(address)).toBe("tools.gmail.user:sebastian.work.users.messages.send")
    expect(Option.getOrThrow(parseToolAddress(address))).toEqual(parts)
  })

  it("rejects an address that is not addressable", () => {
    for (const bad of [
      "tools.gmail.org.work",
      "gmail.org.work.send",
      "tools.gmail.admin.work.send",
      "tools..org.work.send",
      ""
    ]) {
      expect(Option.isNone(parseToolAddress(bad))).toBe(true)
    }
  })
})

describe("slugify", () => {
  it("derives an addressable slug from a human name", () => {
    expect(String(Option.getOrThrow(slugify("Swagger Petstore - OpenAPI 3.0")))).toBe("swagger_petstore_openapi_3_0")
    expect(String(Option.getOrThrow(slugify("api.example.com")))).toBe("api_example_com")
  })

  it("has nothing to offer when a name has no addressable characters", () => {
    expect(Option.isNone(slugify("---"))).toBe(true)
    expect(Option.isNone(slugify(""))).toBe(true)
  })
})
