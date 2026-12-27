import { describe, expect, it } from "@effect/vitest"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { CatalogStore } from "../src/catalog/store.ts"
import { classify } from "../src/classify.ts"
import { Egress } from "../src/egress/egress.ts"
import { defaultUrlPolicy } from "../src/egress/url-policy.ts"
import { StorageError } from "../src/errors.ts"
import { McpClient } from "../src/mcp/client.ts"
import { SpecCache } from "../src/openapi/cache.ts"
import { temporarySqlLayer } from "../src/runtime.ts"
import { Database } from "../src/storage/database.ts"

const servicesOver = (catalog: typeof CatalogStore.layer) =>
  Layer.mergeAll(McpClient.layer, SpecCache.layer).pipe(
    Layer.provideMerge(catalog),
    Layer.provideMerge(Layer.mergeAll(Database.layer, Egress.layer(defaultUrlPolicy))),
    Layer.provide(temporarySqlLayer)
  )
const services = servicesOver(CatalogStore.layer)

const unreadableDocuments = Layer.effect(
  CatalogStore,
  Effect.map(CatalogStore, (store) => ({
    ...store,
    findSpecDocument: () => Effect.fail(new StorageError({ message: "disk I/O error" }))
  }))
).pipe(Layer.provide(CatalogStore.layer))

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

const refusal = (url: string) => Effect.flip(Effect.catchTag(classify(url), "StorageError", Effect.die))

describe("detecting an integration", () => {
  it.live("asks for the scheme a URL leaves out instead of probing it", () =>
    Effect.gen(function* () {
      const failures = yield* Effect.forEach(["tasks.example.com/mcp", "localhost:8080/mcp"], (url) => refusal(url))
      expect(failures.map((failure) => [failure.reason, failure.hint])).toEqual([
        ["no-scheme", "Did you mean https://tasks.example.com/mcp?"],
        ["no-scheme", "Did you mean https://localhost:8080/mcp?"]
      ])
    }).pipe(Effect.provide(services))
  )

  it.live("leaves a URL's credentials out of the failure", () =>
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("no", { status: 404 }) })
        ),
        (running) => Effect.sync(() => void running.stop(true))
      )
      const host = `127.0.0.1:${server.port}`
      const typed = [
        `http://${host}/mcp?api_key=hunter2`,
        "http://alice:hunter2@127.0.0.1:1/mcp",
        "https:/alice:hunter2@127.0.0.1:1/mcp",
        "alice:hunter2@tasks.example.com/@team/mcp",
        "https://alice:hunt/hunter2@tasks.example.com/mcp",
        "ftp://alice:hunter2@tasks.example.com/mcp"
      ]
      const failures = yield* Effect.forEach(typed, refusal)

      expect(failures.map(({ reason, url }) => [reason, url])).toEqual([
        ["not-recognized", `http://${host}/mcp?api_key=redacted`],
        ["unreachable", "http://127.0.0.1:1/mcp"],
        ["unreachable", "https://127.0.0.1:1/mcp"],
        ["no-scheme", "tasks.example.com/@team/mcp"],
        ["unsupported-scheme", "https://tasks.example.com/mcp"],
        ["unsupported-scheme", "ftp://tasks.example.com/mcp"]
      ])
      const reported = failures.map((failure) =>
        [failure.message, failure.hint, failure.mcp, failure.openapi].join("\n")
      )
      expect(reported.filter((text) => /alice|hunter2/.test(text))).toEqual([])
    }).pipe(Effect.provide(services))
  )

  it.live("says that the database failed rather than that the document is no specification", () =>
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("no", { status: 404 }) })
        ),
        (running) => Effect.sync(() => void running.stop(true))
      )
      const failure = yield* Effect.flip(classify(`http://127.0.0.1:${server.port}/openapi.json`))
      expect(failure._tag).toBe("StorageError")
    }).pipe(Effect.provide(servicesOver(unreadableDocuments)))
  )

  it.effect("gives up on a server that never answers once the connect timeout passes, without trying OpenAPI too", () =>
    Effect.gen(function* () {
      const silent = yield* silentServer("POST")
      const classifying = yield* Effect.forkChild(refusal(`${silent.url}/mcp`))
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

      expect(failure).toMatchObject({ _tag: "SpecError", detail: "the server did not answer in time" })
    }).pipe(Effect.provide(services))
  )
})
