import { gatewayProtocolVersion, gatewayVersion, MethodNotAllowed, NotFound } from "@integragents/contracts"
import { errorResponse } from "../error-response.ts"
import { deliverArrivedEvents } from "@integragents/gateway-core"
import { Integrations } from "@integragents/integrations"
import { Effect, Result } from "effect"
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import type { WebAssets } from "../../web-assets.ts"
import { GatewayApi } from "../api.ts"
import { capture, undeclaredFailure } from "../observability.ts"
import { BackgroundScope, ControlPlaneAssets } from "../services.ts"

const withResponseHeader = (name: string, value: string) =>
  HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.succeed(HttpServerResponse.setHeader(response, name, value))
  )

export const SystemLayer = HttpApiBuilder.group(GatewayApi, "system", (handlers) =>
  handlers
    .handle("health", () => Effect.succeed({ ok: true }))
    .handle("metadata", () =>
      Effect.gen(function* () {
        yield* withResponseHeader("cache-control", "no-store")
        return { ok: true as const, protocolVersion: gatewayProtocolVersion, gatewayVersion }
      })
    )
    .handle("receiveEvents", ({ params }) =>
      Effect.gen(function* () {
        const integrations = yield* Integrations
        const request = yield* HttpServerRequest.HttpServerRequest
        const delivery = yield* HttpServerRequest.toWeb(request).pipe(Effect.orDie)
        const { response, arrived } = yield* capture(integrations.receiveEvents(params.subscription, delivery))
        if (arrived !== undefined) {
          yield* capture(deliverArrivedEvents(arrived)).pipe(
            Effect.catchCause(undeclaredFailure),
            Effect.forkIn(yield* BackgroundScope)
          )
        }
        return HttpServerResponse.fromWeb(response)
      })
    )
)

const endpointPaths = Object.values(GatewayApi.groups).flatMap((group) =>
  Object.values(group.endpoints).map((endpoint) => endpoint.path)
)

const segmentsOf = (value: string): ReadonlyArray<string> => value.split("/").filter((segment) => segment.length > 0)

const matchesPattern = (pattern: string, pathname: string): boolean => {
  const expected = segmentsOf(pattern)
  const actual = segmentsOf(pathname)
  if (expected.length !== actual.length) return false
  return expected.every((part, index) => part.startsWith(":") || part === actual[index])
}

const pathIsKnown = (pathname: string): boolean =>
  endpointPaths.some((path) => path !== "/*" && matchesPattern(path, pathname))

const unmatched = Effect.fnUntraced(function* (webAssets: WebAssets | undefined) {
  const request = yield* HttpServerRequest.HttpServerRequest
  const pathname = request.url.split("?")[0] ?? request.url
  if (webAssets !== undefined && !pathname.startsWith("/v1/")) {
    const asset = yield* Effect.result(webAssets.respond)
    if (Result.isSuccess(asset)) return asset.success
  }
  if (pathIsKnown(pathname)) return errorResponse(new MethodNotAllowed({ method: request.method, path: pathname }))
  return errorResponse(new NotFound({ resource: "route", id: `${request.method} ${pathname}` }))
})

export const FallbackLayer = HttpApiBuilder.group(GatewayApi, "fallback", (handlers) =>
  Effect.gen(function* () {
    const { assets } = yield* ControlPlaneAssets
    return handlers
      .handle("unmatchedGet", () => unmatched(assets))
      .handle("unmatchedPost", () => unmatched(undefined))
      .handle("unmatchedPut", () => unmatched(undefined))
      .handle("unmatchedPatch", () => unmatched(undefined))
      .handle("unmatchedDelete", () => unmatched(undefined))
  })
)
