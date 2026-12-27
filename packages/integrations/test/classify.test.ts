import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { CatalogStore } from "../src/catalog/store.ts"
import { classify } from "../src/classify.ts"
import { Egress } from "../src/egress/egress.ts"
import { defaultUrlPolicy } from "../src/egress/url-policy.ts"
import { McpClient } from "../src/mcp/client.ts"
import { SpecCache } from "../src/openapi/cache.ts"
import { temporarySqlLayer } from "../src/runtime.ts"
import { Database } from "../src/storage/database.ts"

const services = Layer.mergeAll(McpClient.layer, SpecCache.layer).pipe(
  Layer.provideMerge(CatalogStore.layer),
  Layer.provideMerge(Layer.mergeAll(Database.layer, Egress.layer(defaultUrlPolicy))),
  Layer.provide(temporarySqlLayer)
)

/** A server that takes every request and never answers; `arrived` completes once a request of `method` reaches it. */
const silentServer = (method: string) =>
  Effect.gen(function* () {
    const arrived = Deferred.makeUnsafe<void>()
    const server = yield* Effect.acquireRelease(
      Effect.sync(() =>
        Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          idleTimeout: 0,
          fetch: (request) => {
            if (request.method === method) Deferred.doneUnsafe(arrived, Effect.void)
            return new Promise<Response>(() => {})
          }
        })
      ),
      // Bun never settles this promise when a request was aborted unanswered at the wrong moment.
      (running) => Effect.sync(() => void running.stop(true))
    )
    return { url: `http://127.0.0.1:${server.port}`, arrived }
  })

describe("detecting an integration", () => {
  it.live("asks for the scheme a URL leaves out instead of probing it", () =>
    Effect.gen(function* () {
      const failures = yield* Effect.forEach(["tasks.example.com/mcp", "localhost:8080/mcp"], (url) =>
        Effect.flip(classify(url))
      )
      expect(failures.map((failure) => [failure.reason, failure.hint])).toEqual([
        ["no-scheme", "Did you mean https://tasks.example.com/mcp?"],
        ["no-scheme", "Did you mean https://localhost:8080/mcp?"]
      ])
    }).pipe(Effect.provide(services))
  )

  it.effect("gives up on a server that never answers once the connect timeout passes, without trying OpenAPI too", () =>
    Effect.gen(function* () {
      const silent = yield* silentServer("POST")
      const classifying = yield* Effect.forkChild(Effect.flip(classify(`${silent.url}/mcp`)))
      yield* Deferred.await(silent.arrived)

      yield* TestClock.adjust("30 seconds")
      const failure = yield* Fiber.join(classifying)

      expect([failure.reason, failure.mcp, failure.openapi]).toEqual([
        "unreachable",
        "server/discover: the server did not answer in time",
        undefined
      ])
    }).pipe(Effect.provide(services))
  )

  it.effect("gives up on an OpenAPI document that never arrives once the same timeout passes", () =>
    Effect.gen(function* () {
      const silent = yield* silentServer("GET")
      const compiling = yield* Effect.forkChild(
        Effect.flip(Effect.flatMap(SpecCache, (specs) => specs.compileUrl(`${silent.url}/openapi.json`)))
      )
      yield* Deferred.await(silent.arrived)

      yield* TestClock.adjust("30 seconds")
      const failure = yield* Fiber.join(compiling)

      expect(failure.detail).toBe("the server did not answer in time")
    }).pipe(Effect.provide(services))
  )
})
