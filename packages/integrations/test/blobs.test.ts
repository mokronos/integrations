import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { BlobHandle, blobHandleKey } from "@integragents/contracts"
import type { Json } from "@integragents/contracts"
import { OpenApiInvoker } from "../src/openapi/invoke.ts"
import { temporarySqlLayer } from "../src/runtime.ts"
import { SqlClient } from "effect/sql"
import { BlobStore } from "../src/storage/blobs.ts"

const stores = [
  ["files", BlobStore.temporaryLayer],
  ["the database", BlobStore.sqlLayer.pipe(Layer.provide(temporarySqlLayer))]
] as const

const decodeHandle = Schema.decodeUnknownSync(BlobHandle)

const zipBytes = new Uint8Array(200_000)
for (let index = 0; index < zipBytes.length; index += 1) {
  zipBytes[index] = (index * 7 + 13) % 256
}

const server = Effect.acquireRelease(
  Effect.sync(() =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/binary") {
          return new Response(zipBytes, {
            headers: {
              "content-type": "application/zip",
              "content-disposition": 'attachment; filename="archive.zip"'
            }
          })
        }
        if (url.pathname === "/upload") {
          return request.bytes().then(
            (received) =>
              new Response(
                JSON.stringify({
                  bytes: received.length,
                  sha256: createHash("sha256").update(received).digest("hex"),
                  contentType: request.headers.get("content-type")
                }),
                { headers: { "content-type": "application/json" } }
              )
          )
        }
        if (url.pathname === "/form") {
          return request.formData().then(async (form) =>
            Response.json(
              await Promise.all(
                [...new Set(form.keys())].flatMap((name) =>
                  form.getAll(name).map(async (value) =>
                    value instanceof File
                      ? [
                          name,
                          value.name,
                          value.type,
                          createHash("sha256")
                            .update(await value.bytes())
                            .digest("hex")
                        ]
                      : [name, value]
                  )
                )
              )
            )
          )
        }
        if (url.pathname === "/large") {
          return new Response(JSON.stringify({ rows: Array.from({ length: 4000 }, (_, i) => i) }), {
            headers: { "content-type": "application/json" }
          })
        }
        return new Response(JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" }
        })
      }
    })
  ),
  (running) => Effect.promise(() => running.stop())
)

const upload = (baseUrl: string, blobId: string) =>
  send(baseUrl, "/upload", "application/octet-stream", { [blobHandleKey]: blobId })

const send = (baseUrl: string, pathname: string, contentType: string, body: Json) =>
  Effect.flatMap(OpenApiInvoker, (invoker) =>
    invoker.call({
      integration: "Blobs",
      call: {
        kind: "http",
        method: "post",
        path: pathname,
        parameters: [],
        locations: { body: "body" },
        bodyProperty: "body",
        contentType
      },
      tool: "reference.upload",
      server: baseUrl,
      input: { body },
      credential: Option.none()
    })
  )

const invoke = (baseUrl: string, pathname: string, maxInlineBytes: number) =>
  Effect.flatMap(OpenApiInvoker, (invoker) =>
    invoker.call({
      integration: "Blobs",
      call: {
        kind: "http",
        method: "get",
        path: pathname,
        parameters: [],
        locations: {}
      },
      tool: "reference.download",
      server: baseUrl,
      input: {},
      credential: Option.none(),
      maxInlineBytes
    })
  )

for (const [where, store] of stores) {
  const services = OpenApiInvoker.layer.pipe(Layer.provideMerge(store), Layer.provide(FetchHttpClient.layer))

  describe(`byte-faithful responses, with blobs in ${where}`, () => {
    it.live("preserves binary content exactly instead of decoding it as text", () =>
      Effect.gen(function* () {
        const running = yield* server
        const result = yield* invoke(running.url.origin, "/binary", 64 * 1024)
        const handle = decodeHandle(result)

        expect(handle.contentType).toBe("application/zip")
        expect(handle.bytes).toBe(zipBytes.length)
        expect(handle.filename).toBe("archive.zip")

        const blobs = yield* BlobStore
        const stored = yield* blobs.readAll(handle[blobHandleKey])
        expect(stored).toEqual(zipBytes)
        expect(handle.sha256).toBe(createHash("sha256").update(zipBytes).digest("hex"))
      }).pipe(Effect.provide(services), Effect.scoped)
    )

    it.live("writes oversized text to disk rather than truncating it", () =>
      Effect.gen(function* () {
        const running = yield* server
        const result = yield* invoke(running.url.origin, "/large", 1024)
        const handle = decodeHandle(result)

        expect(handle.note).toContain("exceeds")
        expect(handle.preview).toContain("rows")

        const blobs = yield* BlobStore
        const stored = yield* blobs.readAll(handle[blobHandleKey])
        const parsed: unknown = JSON.parse(new TextDecoder().decode(stored))
        expect(
          Schema.decodeUnknownSync(Schema.Struct({ rows: Schema.Array(Schema.Number) }))(parsed).rows
        ).toHaveLength(4000)
      }).pipe(Effect.provide(services), Effect.scoped)
    )

    it.live("streams stored bytes back out as a request body", () =>
      Effect.gen(function* () {
        const running = yield* server
        const blobs = yield* BlobStore
        const stored = yield* blobs.write(
          { contentType: "application/zip", filename: "archive.zip" },
          Stream.succeed(zipBytes)
        )

        const echoed = yield* upload(running.url.origin, stored.id)
        const report = Schema.decodeUnknownSync(
          Schema.Struct({
            bytes: Schema.Number,
            sha256: Schema.String,
            contentType: Schema.String
          })
        )(echoed)

        expect(report.bytes).toBe(zipBytes.length)
        expect(report.sha256).toBe(createHash("sha256").update(zipBytes).digest("hex"))
        expect(report.contentType).toBe("application/zip")
      }).pipe(Effect.provide(services), Effect.scoped)
    )

    it.live("sends a multipart form with stored files among its fields", () =>
      Effect.gen(function* () {
        const running = yield* server
        const blobs = yield* BlobStore
        const stored = yield* blobs.write(
          { contentType: "application/zip", filename: "archive.zip" },
          Stream.succeed(zipBytes)
        )
        const received = yield* send(running.url.origin, "/form", "multipart/form-data", {
          purpose: "backup",
          tags: ["a", "b"],
          file: { [blobHandleKey]: stored.id }
        })
        expect(received).toEqual([
          ["purpose", "backup"],
          ["tags", "a"],
          ["tags", "b"],
          ["file", "archive.zip", "application/zip", stored.sha256]
        ])
      }).pipe(Effect.provide(services), Effect.scoped)
    )

    it.live("says which file is missing when an upload names one that expired", () =>
      Effect.gen(function* () {
        const running = yield* server
        const failure = yield* Effect.flip(upload(running.url.origin, "0".repeat(32)))
        expect(failure).toMatchObject({ _tag: "NotFound", resource: "blob", id: "0".repeat(32) })
      }).pipe(Effect.provide(services), Effect.scoped)
    )

    it.live("keeps small JSON inline", () =>
      Effect.gen(function* () {
        const running = yield* server
        const result = yield* invoke(running.url.origin, "/small", 64 * 1024)
        expect(result).toEqual({ ok: true })
      }).pipe(Effect.provide(services), Effect.scoped)
    )

    it.effect("keeps a blob larger than any one stored piece whole, prefix by prefix and streamed", () =>
      Effect.gen(function* () {
        const blobs = yield* BlobStore
        const large = new Uint8Array(2_500_000).map((_, index) => (index * 31 + 7) % 256)
        const pieces = [large.subarray(0, 700_000), large.subarray(700_000, 1_900_000), large.subarray(1_900_000)]
        const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")
        const stored = yield* blobs.write(
          { contentType: "application/octet-stream", filename: undefined },
          Stream.fromIterable(pieces)
        )

        expect(stored.bytes).toBe(large.length)
        expect(stored.sha256).toBe(sha256(large))
        expect(sha256(yield* blobs.readAll(stored.id))).toBe(stored.sha256)
        expect(sha256(yield* blobs.readPrefix(stored.id, 1_100_000))).toBe(sha256(large.subarray(0, 1_100_000)))

        const opened = yield* blobs.open(stored.id)
        expect(opened.metadata).toEqual({
          contentType: "application/octet-stream",
          filename: undefined,
          bytes: large.length
        })
        const streamed = yield* Stream.runCollect(opened.content)
        expect(sha256(Buffer.concat(streamed))).toBe(stored.sha256)

        const empty = yield* blobs.write({ contentType: "text/plain", filename: "empty.txt" }, Stream.empty)
        expect(yield* blobs.readAll(empty.id)).toEqual(new Uint8Array(0))

        yield* blobs.discard(stored.id)
        expect((yield* Effect.flip(blobs.readAll(stored.id)))._tag).toBe("NotFound")
        expect((yield* Effect.flip(blobs.readPrefix(stored.id, 1)))._tag).toBe("NotFound")
        expect((yield* Effect.flip(blobs.open(stored.id)))._tag).toBe("NotFound")
      }).pipe(Effect.provide(services), Effect.scoped)
    )

    it.live("expires only the blobs stored before the cutoff", () =>
      Effect.gen(function* () {
        const blobs = yield* BlobStore
        const old = yield* blobs.write(
          { contentType: "application/zip", filename: undefined },
          Stream.succeed(zipBytes)
        )
        yield* Effect.sleep("20 millis")
        const cutoff = new Date()
        yield* Effect.sleep("20 millis")
        const fresh = yield* blobs.write(
          { contentType: "application/zip", filename: undefined },
          Stream.succeed(zipBytes)
        )

        expect(yield* blobs.expire(cutoff)).toBe(1)
        expect((yield* Effect.flip(blobs.readAll(old.id)))._tag).toBe("NotFound")
        expect(yield* blobs.readAll(fresh.id)).toEqual(zipBytes)
      }).pipe(Effect.provide(services), Effect.scoped)
    )
  })
}

describe("a blob that cannot be written", () => {
  const directory = Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(path.join(tmpdir(), "unwritable-blobs-"))),
    (made) => Effect.sync(() => rmSync(made, { recursive: true, force: true }))
  )
  const written = Effect.flatMap(BlobStore, (blobs) =>
    blobs.write({ contentType: "application/zip", filename: undefined }, Stream.succeed(zipBytes))
  )

  it.live("fails the write alone when its file cannot be opened", () =>
    Effect.gen(function* () {
      const made = yield* directory
      mkdirSync(path.join(made, "blobs"), { mode: 0o500 })
      const failure = yield* Effect.flip(written.pipe(Effect.provide(BlobStore.fileLayer(made))))
      expect(failure._tag).toBe("StorageError")
      yield* Effect.sleep("20 millis")
    }).pipe(Effect.scoped)
  )

  it.effect("keeps none of its rows when the last of them is refused", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TRIGGER refuse_last BEFORE INSERT ON blob_chunk WHEN NEW.seq = 1
        BEGIN SELECT RAISE(ABORT, 'refused'); END`
      const blobs = yield* BlobStore
      const failure = yield* Effect.flip(
        blobs.write({ contentType: "application/zip", filename: undefined }, Stream.succeed(new Uint8Array(1_500_000)))
      )
      expect(failure._tag).toBe("StorageError")
      expect(yield* sql`SELECT blob FROM blob_chunk`).toEqual([])
    }).pipe(Effect.provide(BlobStore.sqlLayer.pipe(Layer.provideMerge(temporarySqlLayer))))
  )
})
