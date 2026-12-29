import { describe, expect, it } from "@effect/vitest"
import path from "node:path"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { whenPresent } from "@integragents/contracts"
import {
  AuthTemplateSlug,
  BlobStore,
  CatalogStore,
  defaultUrlPolicy,
  Egress,
  Integrations
} from "@integragents/integrations"
import { ConnectionName, gatewayCoreLayer, IntegrationSlug, libsqlLayer } from "../src/index.ts"
import type { GatewayCoreOptions } from "../src/index.ts"
import { openDatabase, temporaryDirectory, testEncryption, testServices } from "./fixtures.ts"

const coreIn = (directory: string, options: Pick<GatewayCoreOptions, "build">) =>
  gatewayCoreLayer({
    encryption: testEncryption,
    blobs: BlobStore.sqlLayer,
    maintenance: false,
    ...options
  }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(libsqlLayer(path.join(directory, "gateway.sqlite")), Egress.layer(defaultUrlPolicy))
    )
  )

describe("starting on a database that holds OpenAPI tools", () => {
  const sourceOf = (slug: string) => `https://${slug}.example.com/openapi.json`

  const specOf = (slug: string) =>
    JSON.stringify({
      openapi: "3.0.3",
      info: { title: slug, version: "1" },
      servers: [{ url: `https://${slug}.example.com` }],
      paths: { "/items": { get: { operationId: `list_${slug}`, responses: { "200": { description: "ok" } } } } }
    })

  const connect = Effect.fnUntraced(function* (slug: string) {
    const integrations = yield* Integrations
    yield* (yield* CatalogStore).putSpecDocument(sourceOf(slug), specOf(slug))
    yield* integrations.addOpenApi({ spec: sourceOf(slug), slug: IntegrationSlug.make(slug) })
    yield* integrations.createConnection({
      owner: "org",
      integration: IntegrationSlug.make(slug),
      name: ConnectionName.make("default"),
      template: AuthTemplateSlug.make("none")
    })
  })

  /** Logs every tool row written from here on, by whichever gateway opens the database. */
  const watchToolWrites = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe("CREATE TABLE written (integration TEXT NOT NULL)")
    yield* sql.unsafe(
      "CREATE TRIGGER tool_written AFTER INSERT ON tool BEGIN INSERT INTO written VALUES (new.integration); END"
    )
  })

  const takeToolWrites = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const rows = yield* sql.unsafe<{ integration: string }>("SELECT integration FROM written ORDER BY integration")
    yield* sql.unsafe("DELETE FROM written")
    return rows.map((row) => row.integration)
  })

  const writesOnStart = (directory: string, build: string | undefined) =>
    takeToolWrites.pipe(Effect.provide(coreIn(directory, whenPresent("build", build))))

  it.effect("compiles them again only when another build, or one that has no id, wrote them", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory("gateway-start-")
      yield* Effect.andThen(connect("alpha"), watchToolWrites).pipe(Effect.provide(coreIn(directory, { build: "one" })))

      const starts: Array<readonly [string | undefined, ReadonlyArray<string>]> = []
      for (const build of ["one", "two", "two", "one", undefined, undefined, "one", "one"]) {
        starts.push([build, yield* writesOnStart(directory, build)])
      }

      expect(starts).toEqual([
        ["one", []],
        ["two", ["alpha"]],
        ["two", []],
        ["one", ["alpha"]],
        [undefined, ["alpha"]],
        [undefined, ["alpha"]],
        ["one", ["alpha"]],
        ["one", []]
      ])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("tries a specification that did not compile again on every start, and only that one", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory("gateway-start-")
      const storeSpec = (slug: string, content: string) =>
        Effect.flatMap(openDatabase(directory), (sql) =>
          sql.unsafe("UPDATE spec_document SET content = ? WHERE source = ?", [content, sourceOf(slug)])
        ).pipe(Effect.scoped)
      yield* Effect.all([connect("alpha"), connect("broken"), connect("omega"), watchToolWrites]).pipe(
        Effect.provide(coreIn(directory, { build: "one" }))
      )
      yield* storeSpec("broken", "{ not a specification")

      expect(yield* writesOnStart(directory, "two")).toEqual(["alpha", "omega"])
      expect(yield* writesOnStart(directory, "two")).toEqual([])
      yield* storeSpec("broken", specOf("broken"))
      expect(yield* writesOnStart(directory, "two")).toEqual(["broken"])
      expect(yield* writesOnStart(directory, "two")).toEqual([])
    }).pipe(Effect.provide(testServices))
  )
})
