import { Effect } from "effect"
import { HttpMiddleware, HttpServerRequest } from "effect/http"
import type { HttpPlatform, HttpServerResponse } from "effect/http"

/**
 * Gzips what a GET answers with, for clients that accept it. Writes stay plain:
 * some hand out a new secret beside text the caller chose, and the compressed
 * length of the two together would leak (BREACH).
 *
 * Only gzip: on Bun, Brotli spends half a second on the dashboard's main script.
 */
export const gzipReads = (compressible?: (contentType: string) => boolean) => {
  const gzip = HttpMiddleware.compression({ algorithms: ["gzip"], compressible })
  return <E, R>(
    httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>
  ): Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    E,
    R | HttpServerRequest.HttpServerRequest | HttpPlatform.HttpPlatform
  > =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
      request.method === "GET" ? gzip(httpEffect) : httpEffect
    )
}
