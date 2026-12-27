import { FetchHttpClient, HttpClient } from "effect/http"
import { OtlpExporter, OtlpLogger, OtlpMetrics, OtlpSerialization, OtlpTracer } from "effect/observability"
import { Context, Effect, Layer } from "effect"

export interface OtlpOptions {
  readonly protocol: "http/protobuf" | "http/json"
  readonly resource: { readonly serviceName: string; readonly serviceVersion: string }
}

/** Gives a collector OpenTelemetry's default of ten seconds to answer an export in full, body included. */
const exportClient = Layer.effect(
  HttpClient.HttpClient,
  Effect.map(HttpClient.HttpClient, (client) =>
    client.pipe(
      HttpClient.tap((response) => Effect.ignore(response.arrayBuffer)),
      HttpClient.timeout("10 seconds")
    )
  )
).pipe(Layer.provide(FetchHttpClient.layer))

/** The tracer and loggers that export every signal the `OTEL_*` variables ask for, and what drains them. */
export const buildOtlp = ({ protocol, resource }: OtlpOptions) =>
  Layer.build(
    Layer.mergeAll(
      OtlpTracer.layerFromConfig({ resource }),
      OtlpLogger.layerFromConfig({ resource, mergeWithExisting: true }),
      OtlpMetrics.layerFromConfig({ resource })
    ).pipe(
      Layer.provide(protocol === "http/json" ? OtlpSerialization.layerJson : OtlpSerialization.layerProtobuf),
      Layer.provide(exportClient)
    )
  ).pipe(Effect.map((built) => ({ built, flush: Context.get(built, OtlpExporter.Flusher).flush })))
