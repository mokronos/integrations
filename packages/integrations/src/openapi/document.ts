import { Duration, Effect, Option, Result } from "effect"
import { Yaml } from "effect/encoding"
import { HttpClient, HttpClientResponse } from "effect/http"
import { asJson, isJsonString, parseJsonString, property, type Json } from "@integragents/contracts"
import { describeCause, SpecError, withoutTypedCredentials } from "../errors.ts"
import { refusedDestination } from "../unreachable.ts"
import { compileDocument } from "./compile.ts"
import type { CompiledSpec } from "./compile.ts"
import { googleDiscoveryToOpenApi, isGoogleDiscovery } from "./google-discovery.ts"

/** How long a server may take to send a specification; one that never answers would hold its caller forever. */
const fetchTimeout = Duration.seconds(30)

const fetchText = (source: string) =>
  HttpClient.get(source, { headers: { accept: "application/json, application/yaml, text/yaml, */*" } }).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.mapError(
      (cause) =>
        new SpecError({
          source,
          detail: Option.match(refusedDestination(cause), {
            onSome: (refused) => refused.message,
            onNone: () => describeCause(cause.message.replaceAll(source, withoutTypedCredentials(source)))
          }),
          cause
        })
    ),
    Effect.timeoutOrElse({
      duration: fetchTimeout,
      orElse: () => Effect.fail(new SpecError({ source, detail: "the server did not answer in time" }))
    })
  )

const parse = (text: string): Json =>
  Option.getOrElse(parseJsonString(text), () => asJson(Result.getOrElse(Yaml.parse(text), () => null)))

/** Reads the OpenAPI 3 or Google Discovery document at a URL. */
export const loadSpec = Effect.fn("OpenApi.loadSpec")(function* (
  source: string
): Effect.fn.Return<CompiledSpec, SpecError, HttpClient.HttpClient> {
  const parsed = parse(yield* fetchText(source))
  return yield* Effect.try({
    try: () => {
      const document = isGoogleDiscovery(parsed) ? googleDiscoveryToOpenApi(parsed) : parsed
      const version = property(document, "openapi")
      if (!isJsonString(version) || !version.startsWith("3.")) {
        throw new Error("it is neither an OpenAPI 3 nor a Google Discovery document")
      }
      return compileDocument(document, source)
    },
    catch: (cause) => new SpecError({ source, detail: describeCause(cause), cause })
  })
})
