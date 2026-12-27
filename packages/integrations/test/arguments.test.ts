import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { missingArguments, splitArguments } from "../src/openapi/arguments.ts"
import { compileHttpTools } from "./support/openapi.ts"

const document = JSON.stringify({
  openapi: "3.0.3",
  info: { title: "Example", version: "1" },
  servers: [{ url: "https://example.com" }],
  paths: {
    "/trees/{treeId}/nodes": {
      get: {
        operationId: "listNodes",
        parameters: [
          { name: "treeId", in: "path", required: true, schema: { type: "string" } },
          { name: "depth", in: "query", schema: { type: "integer" } }
        ],
        responses: { "200": { description: "ok" } }
      }
    }
  }
})

const listNodes = Effect.map(
  compileHttpTools("https://example.com/openapi.json", document),
  ({ httpTool }) => httpTool("listNodes").call
)

describe("a caller's arguments", () => {
  it.effect("reports a property the operation does not declare instead of forwarding it", () =>
    Effect.gen(function* () {
      const split = splitArguments(yield* listNodes, { treeId: "t1", invented: "x" })
      expect(split.unknown).toEqual(["invented"])
      expect(split.parameters).toEqual({ treeId: "t1" })
    })
  )

  it.effect("names what is missing, rather than building a broken request", () =>
    Effect.gen(function* () {
      const call = yield* listNodes
      expect(missingArguments(call, {})).toEqual(["treeId"])
      expect(missingArguments(call, { treeId: "t1" })).toEqual([])
    })
  )
})
