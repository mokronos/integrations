import { describe, expect, it } from "@effect/vitest"
import { jsonSchemaIssues } from "../src/json-schema.ts"

const schema = {
  type: "object",
  properties: {
    number: { type: "integer" },
    filter: { type: "object", properties: { state: { type: "string" } }, additionalProperties: false }
  },
  required: ["number"],
  additionalProperties: false
}

const file = `integrations://blobs/${"a".repeat(32)}`

describe("jsonSchemaIssues", () => {
  it("lets a file stand for text whose content has to match, and only for text", () => {
    const upload = {
      type: "object",
      properties: {
        data: { anyOf: [{ type: "string", pattern: "^[A-Za-z0-9+/]*={0,2}$", maxLength: 40 }, { type: "null" }] },
        pattern: { type: "string" },
        size: { type: "integer" }
      },
      required: ["data", "size"]
    }

    expect(jsonSchemaIssues(upload, { data: "not base64!", size: 1 })).toBeDefined()
    expect(jsonSchemaIssues(upload, { data: file, size: 1, pattern: "*.pdf" })).toBeUndefined()
    expect(jsonSchemaIssues(upload, { data: file, size: file, pattern: 7 })?.map(({ path }) => path)).toEqual([
      "pattern",
      "size"
    ])
    expect(jsonSchemaIssues(upload, { data: file })).toEqual([{ path: "size", message: "is required" }])
  })

  it("names an argument the schema does not take, and the ones it does", () => {
    expect(jsonSchemaIssues(schema, { id: 2386 })).toEqual([
      { path: "number", message: "is required" },
      { path: "id", message: "is not accepted; accepted are: number, filter" }
    ])
  })

  it("names one nested in another argument by its full path", () => {
    expect(jsonSchemaIssues(schema, { number: 2386, filter: { status: "open" } })).toEqual([
      { path: "filter.status", message: "is not accepted; accepted are: state" }
    ])
  })
})
