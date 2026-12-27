import path from "node:path"
// Imported by subpath: the package barrel reaches BunRedis, whose `bun`
// import the Cloudflare bundler cannot resolve.
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import * as BunHttpPlatform from "@effect/platform-bun/BunHttpPlatform"
import * as BunPath from "@effect/platform-bun/BunPath"
import { Config, Effect, FileSystem, Layer, Option, Result } from "effect"
import { HttpPlatform, HttpServerError, HttpServerRequest, HttpServerResponse, HttpStaticServer } from "effect/http"
import { gzipReads } from "./http/compression.ts"

const webAssetsDirectory = (): string => path.resolve(import.meta.dirname ?? process.cwd(), "../../../apps/web/dist")

/** The gateway's own platform layer has a no-op filesystem; the static app brings Bun's. */
const platform = Layer.mergeAll(
  BunFileSystem.layer,
  BunPath.layer,
  BunHttpPlatform.layer.pipe(Layer.provide(BunFileSystem.layer))
)

export interface WebAssets {
  readonly directory: string | undefined
  /**
   * Resolves the request against the build output. Fails when nothing there
   * matches, which the caller reads as "not an asset, keep looking".
   */
  readonly respond: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    HttpServerError.HttpServerError,
    HttpServerRequest.HttpServerRequest
  >
}

const notBuiltMessage = (directory: string): string =>
  `The integrations control plane has not been built.\n` +
  `  ${directory}\n\n` +
  `Build it with: bun run --cwd apps/web build\n`

/** Serves the build in `webDirectory`; without one, that of `INTEGRATIONS_WEB_DIR` or of this checkout. */
export const createWebAssets = (webDirectory?: string): Effect.Effect<WebAssets> =>
  Effect.gen(function* () {
    const configured = yield* Config.option(Config.String("INTEGRATIONS_WEB_DIR"))
    const directory = webDirectory ?? Option.getOrUndefined(configured) ?? webAssetsDirectory()

    const fileSystem = yield* FileSystem.FileSystem
    const built = yield* Effect.result(fileSystem.stat(directory))
    if (Result.isFailure(built) || built.success.type !== "Directory") {
      return {
        directory: undefined,
        respond: Effect.succeed(HttpServerResponse.text(notBuiltMessage(directory), { status: 503 }))
      }
    }

    const files = yield* HttpStaticServer.make({
      root: directory,
      index: "index.html",
      spa: true
    })
    return {
      directory,
      respond: files.pipe(
        Effect.map(HttpServerResponse.setHeader("vary", "Accept-Encoding")),
        gzipReads(),
        Effect.provideService(HttpPlatform.HttpPlatform, yield* HttpPlatform.HttpPlatform)
      )
    }
  }).pipe(Effect.provide(platform), Effect.orDie)
