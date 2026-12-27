import { loopbackServer } from "@integragents/contracts/test-fixtures"
import { Effect, Layer, Schema } from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"

const EchoBody = Schema.Struct({ message: Schema.String })
const EchoResult = Schema.Struct({
  id: Schema.String,
  search: Schema.String,
  trace: Schema.String,
  message: Schema.String
})

const ReferenceGroup = HttpApiGroup.make("reference").add(
  HttpApiEndpoint.post("echo", "/items/:id", {
    params: { id: Schema.String },
    query: { search: Schema.String },
    headers: { "x-trace": Schema.String },
    payload: EchoBody,
    success: EchoResult
  })
)

const ReferenceApi = HttpApi.make("ReferenceApi").add(ReferenceGroup)
export const referenceOpenApiDocument = JSON.stringify(OpenApi.fromApi(ReferenceApi))

const echo = HttpApiBuilder.group(ReferenceApi, "reference", (handlers) =>
  handlers.handle("echo", ({ params, query, headers, payload }) =>
    Effect.succeed({ id: params.id, search: query.search, trace: headers["x-trace"], message: payload.message })
  )
)

/** The reference API's server, stopped when the test's scope ends. */
export const referenceOpenApiServer = Effect.acquireRelease(
  Effect.sync(() =>
    HttpRouter.toWebHandler(HttpApiBuilder.layer(ReferenceApi).pipe(Layer.provide([echo, HttpServer.layerServices])))
  ),
  ({ dispose }) => Effect.promise(dispose)
).pipe(Effect.flatMap(({ handler }) => loopbackServer((request) => handler(request))))
