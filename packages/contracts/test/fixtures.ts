import * as BunServices from "@effect/platform-bun/BunServices"
import { Effect, FileSystem, Layer, Scope } from "effect"
import { type CryptoServices, webCryptoLayer } from "../src/index.ts"

export const testServices: Layer.Layer<CryptoServices | FileSystem.FileSystem> = Layer.merge(
  webCryptoLayer,
  BunServices.layer
)

export const temporaryDirectory = (prefix: string): Effect.Effect<string, never, FileSystem.FileSystem | Scope.Scope> =>
  Effect.flatMap(FileSystem.FileSystem, (fs) => Effect.orDie(fs.makeTempDirectoryScoped({ prefix })))
