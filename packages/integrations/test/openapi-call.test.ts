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

const upstream = (answer: () => Response, blobs: Layer.Layer<BlobStore> = BlobStore.temporaryLayer) => {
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
        OpenApiInvoker.layer.pipe(Layer.provide(Layer.merge(Layer.succeed(HttpClient.HttpClient, client), blobs)))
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

  for (const [described, answer] of [
    ["204", () => new Response(null, { status: 204 })],
    ["200 and an empty body of no declared type", () => new Response("", { headers: { "content-length": "0" } })]
  ] as const) {
    it.effect(`answers null when the operation succeeds with ${described}`, () =>
      Effect.gen(function* () {
        const { call, requested } = upstream(answer)
        expect(yield* call({ id: "1", name: "v1..2" })).toBeNull()
        expect(requested).toEqual(["https://items.example/items/1/labels/v1..2"])
      })
    )
  }

  it.effect("says the operation ran when the file it answered with cannot be stored", () =>
    Effect.gen(function* () {
      const { call, requested } = upstream(
        () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "application/pdf" } }),
        BlobStore.fileLayer("/dev/null")
      )
      const failure = yield* Effect.flip(call({ id: "1", name: "receipt" }))

      expect(requested).toHaveLength(1)
      expect(failure).toMatchObject({ _tag: "StorageError", toolRan: "removeLabel" })
    })
  )
})
