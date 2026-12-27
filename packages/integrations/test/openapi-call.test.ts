import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import type { Json } from "@integragents/contracts"
import { OpenApiInvoker } from "../src/openapi/invoke.ts"
import { BlobStore } from "../src/storage/blobs.ts"
import type { HttpCall } from "../src/tool.ts"

const removeLabel: HttpCall = {
  kind: "http",
  method: "delete",
  path: "/items/{id}/labels/{name}",
  parameters: ["id", "name"].map((name) => ({
    argument: name,
    name,
    location: "path",
    style: "simple",
    explode: false,
    required: true
  })),
  locations: { id: "path", name: "path" }
}

const upstream = (answer: () => Response) => {
  const requested: Array<string> = []
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requested.push(request.url)
      return HttpClientResponse.fromWeb(request, answer())
    })
  )
  const call = (input: Json) =>
    Effect.flatMap(OpenApiInvoker, (invoker) =>
      invoker.call({
        integration: "Items",
        call: removeLabel,
        tool: "removeLabel",
        server: "https://items.example",
        input,
        credential: Option.none()
      })
    ).pipe(
      Effect.provide(
        OpenApiInvoker.layer.pipe(
          Layer.provide(Layer.merge(Layer.succeed(HttpClient.HttpClient, client), BlobStore.temporaryLayer))
        )
      )
    )
  return { call, requested }
}

describe("calling an OpenAPI operation", () => {
  it.effect("refuses a path value that would leave the operation's own path", () =>
    Effect.gen(function* () {
      const { call, requested } = upstream(() => new Response(null, { status: 204 }))
      for (const name of [".", "..", [".."]]) {
        expect(yield* Effect.flip(call({ id: "1", name }))).toMatchObject({
          code: "invalid_argument",
          arguments: ["name"]
        })
      }
      expect(requested).toEqual([])
    })
  )
})
