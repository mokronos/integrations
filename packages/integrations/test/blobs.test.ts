import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Stream } from "effect"
import { temporarySqlLayer } from "../src/runtime.ts"
import { SqlClient } from "effect/sql"
import { BlobStore } from "../src/storage/blobs.ts"

const stores = [
  ["files", BlobStore.temporaryLayer],
  ["the database", BlobStore.sqlLayer.pipe(Layer.provide(temporarySqlLayer))]
] as const

const zipBytes = new Uint8Array(200_000)
for (let index = 0; index < zipBytes.length; index += 1) {
  zipBytes[index] = (index * 7 + 13) % 256
}

for (const [where, store] of stores) {
  describe(`blobs in ${where}`, () => {
    it.effect("keeps a blob larger than any one stored piece whole, read at once and streamed", () =>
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
      }).pipe(Effect.provide(store))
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
        expect((yield* Effect.flip(blobs.open(old.id)))._tag).toBe("NotFound")
        expect(yield* blobs.readAll(fresh.id)).toEqual(zipBytes)
      }).pipe(Effect.provide(store))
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
