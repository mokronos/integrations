import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import { eventDeliveriesPath, GatewayMetadata } from "@integragents/contracts"
import { Authority } from "../middleware.ts"
import { RequiredAccess, Unmetered } from "../identity.ts"

export const SystemGroup = HttpApiGroup.make("system")
  .add(
    HttpApiEndpoint.get("health", "/v1/health", {
      success: Schema.Struct({ ok: Schema.Literal(true) })
    })
      .annotate(Unmetered, true)
      .annotate(RequiredAccess, "public")
  )
  .add(
    HttpApiEndpoint.get("metadata", "/v1/metadata", {
      success: GatewayMetadata
    })
      .annotate(Unmetered, true)
      .annotate(RequiredAccess, "public")
  )
  .add(
    HttpApiEndpoint.post("receiveEvents", `${eventDeliveriesPath}/:subscription`, {
      params: { subscription: Schema.String },
      success: HttpApiSchema.NoContent
    })
      .annotate(Unmetered, true)
      .annotate(RequiredAccess, "public")
  )
  .middleware(Authority)

const unmatched = { success: Schema.Never.pipe(HttpApiSchema.status(404)) }

export const FallbackGroup = HttpApiGroup.make("fallback")
  .add(HttpApiEndpoint.get("unmatchedGet", "/*", unmatched))
  .add(HttpApiEndpoint.post("unmatchedPost", "/*", unmatched))
  .add(HttpApiEndpoint.put("unmatchedPut", "/*", unmatched))
  .add(HttpApiEndpoint.patch("unmatchedPatch", "/*", unmatched))
  .add(HttpApiEndpoint.delete("unmatchedDelete", "/*", unmatched))
  .annotateEndpoints(Unmetered, true)
  .annotateEndpoints(RequiredAccess, "public")
  .middleware(Authority)
