import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, FileSystem, Layer, Scope } from "effect"
import { type CryptoServices, webCryptoLayer } from "../src/index.ts"

export const testServices: Layer.Layer<CryptoServices | FileSystem.FileSystem> = Layer.merge(
  webCryptoLayer,
  BunServices.layer
)

/** A loopback port nothing listens on any more. */
export const freePort = Effect.promise(async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = Number(server.url.port)
  await server.stop(true)
  return port
})

export const temporaryDirectory = (prefix: string): Effect.Effect<string, never, FileSystem.FileSystem | Scope.Scope> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.orDie(fs.makeTempDirectoryScoped({ prefix })))

/** Serves `fetch` on a free loopback port until the scope ends, and answers its origin. */
export const loopbackServer = (
  fetch: (request: Request) => Response | Promise<Response>
): Effect.Effect<string, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, fetch })),
    // Bun never settles this promise when a request was aborted unanswered at the wrong moment.
    (server) => Effect.sync(() => void server.stop(true))
  ).pipe(Effect.map((server) => server.url.origin))
