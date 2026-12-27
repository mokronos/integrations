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

describe("jsonSchemaIssues", () => {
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
