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
