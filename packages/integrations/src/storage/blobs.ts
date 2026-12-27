import { createHash, randomBytes } from "node:crypto"
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  write,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { Context, Effect, Layer, Predicate, Schema, Stream } from "effect"
import { BlobId, NotFound } from "@integragents/contracts"
import { SqlClient } from "effect/sql"
import { StorageError } from "../errors.ts"
import { sqlBlobStore } from "./sql-blobs.ts"
import { describeCause } from "../errors.ts"

export interface StoredBlob {
  readonly id: BlobId
  readonly bytes: number
  readonly sha256: string
  readonly contentType: string
  readonly filename: string | undefined
}

export interface BlobMetadata {
  readonly contentType: string
  readonly filename: string | undefined
  readonly bytes: number
}

export class BlobStore extends Context.Service<
  BlobStore,
  {
    readonly write: <E, R>(
      descriptor: { readonly contentType: string; readonly filename: string | undefined },
      content: Stream.Stream<Uint8Array, E, R>
    ) => Effect.Effect<StoredBlob, StorageError | E, R>
    /** Reading a blob that was never stored, or has expired, fails with `NotFound`. */
    readonly readAll: (id: BlobId) => Effect.Effect<Uint8Array, StorageError | NotFound>
    readonly readPrefix: (id: BlobId, bytes: number) => Effect.Effect<Uint8Array, StorageError | NotFound>
    readonly open: (
      id: BlobId
    ) => Effect.Effect<
      { readonly metadata: BlobMetadata; readonly content: Stream.Stream<Uint8Array, StorageError> },
      StorageError | NotFound
    >
    readonly discard: (id: BlobId) => Effect.Effect<void>
    /** Deletes every blob stored before the cutoff and returns how many went. */
    readonly expire: (before: Date) => Effect.Effect<number, StorageError>
  }
>()("@integragents/integrations/BlobStore") {
  static readonly fileLayer = (directory: string): Layer.Layer<BlobStore> =>
    Layer.effect(
      BlobStore,
      Effect.sync(() => fileBlobStore(path.join(directory, "blobs")))
    )

  /** Blobs in the host's database, for hosts without a durable disk. */
  static readonly sqlLayer: Layer.Layer<BlobStore, never, SqlClient.SqlClient> = Layer.effect(
    BlobStore,
    Effect.map(SqlClient.SqlClient, sqlBlobStore)
  )

  static readonly temporaryLayer: Layer.Layer<BlobStore> = Layer.effect(
    BlobStore,
    Effect.sync(() => fileBlobStore(mkdtempSync(path.join(tmpdir(), "integrations-blobs-"))))
  )
}

const BlobMetadataFile = Schema.Struct({
  contentType: Schema.String,
  filename: Schema.optional(Schema.String)
})

const decodeMetadataFile = Schema.decodeUnknownSync(Schema.fromJsonString(BlobMetadataFile))

const storageFailure = (message: string) => (cause: unknown) =>
  new StorageError({ message: `${message}: ${describeCause(cause)}`, cause })

const readFailure = (id: BlobId) => (cause: unknown) =>
  Predicate.hasProperty(cause, "code") && cause.code === "ENOENT"
    ? new NotFound({ resource: "blob", id })
    : storageFailure(`Could not read blob ${id}`)(cause)

const writeSome = promisify(write)

const writeAll = async (file: number, chunk: Uint8Array): Promise<void> => {
  let written = 0
  while (written < chunk.byteLength) written += (await writeSome(file, chunk, written)).bytesWritten
}

const fileBlobStore = (directory: string): BlobStore["Service"] => {
  const contentPath = (id: BlobId) => path.join(directory, `${id}.bin`)
  const metadataPath = (id: BlobId) => path.join(directory, `${id}.json`)

  const metadataOf = (id: BlobId): Effect.Effect<BlobMetadata, StorageError | NotFound> =>
    Effect.try({
      try: (): BlobMetadata => {
        const stored = decodeMetadataFile(readFileSync(metadataPath(id), "utf8"))
        return {
          contentType: stored.contentType,
          filename: stored.filename,
          bytes: statSync(contentPath(id)).size
        }
      },
      catch: readFailure(id)
    })

  const discard = (id: BlobId) =>
    Effect.sync(() => {
      rmSync(contentPath(id), { force: true })
      rmSync(metadataPath(id), { force: true })
    })

  const writeFiles = <E, R>(
    id: BlobId,
    descriptor: Pick<BlobMetadata, "contentType" | "filename">,
    content: Stream.Stream<Uint8Array, E, R>
  ): Effect.Effect<StoredBlob, StorageError | E, R> =>
    Effect.gen(function* () {
      const failed = storageFailure(`Could not write blob ${id}`)
      const hash = createHash("sha256")
      let bytes = 0
      yield* Effect.acquireUseRelease(
        Effect.try({ try: () => openSync(contentPath(id), "wx", 0o600), catch: failed }),
        (file) =>
          Stream.runForEach(content, (chunk) => {
            hash.update(chunk)
            bytes += chunk.byteLength
            // Closing the file under a write in progress could hand its descriptor to another file.
            return Effect.uninterruptible(Effect.tryPromise({ try: () => writeAll(file, chunk), catch: failed }))
          }),
        (file) => Effect.try({ try: () => closeSync(file), catch: failed })
      )
      yield* Effect.try({
        try: () =>
          writeFileSync(
            metadataPath(id),
            JSON.stringify({ contentType: descriptor.contentType, filename: descriptor.filename }),
            { mode: 0o600 }
          ),
        catch: storageFailure(`Could not write blob metadata ${id}`)
      })
      return {
        id,
        bytes,
        sha256: hash.digest("hex"),
        contentType: descriptor.contentType,
        filename: descriptor.filename
      }
    })

  return {
    write: (descriptor, content) =>
      Effect.gen(function* () {
        const id = BlobId.make(randomBytes(16).toString("hex"))
        yield* Effect.try({
          try: () => mkdirSync(directory, { recursive: true, mode: 0o700 }),
          catch: storageFailure(`Could not create ${directory}`)
        })
        return yield* writeFiles(id, descriptor, content).pipe(Effect.onError(() => discard(id)))
      }),

    readAll: (id) =>
      Effect.try({
        try: () => new Uint8Array(readFileSync(contentPath(id))),
        catch: readFailure(id)
      }),

    readPrefix: (id, bytes) =>
      Effect.try({
        try: () => {
          const target = new Uint8Array(bytes)
          const descriptor = openSync(contentPath(id), "r")
          try {
            return target.subarray(0, readSync(descriptor, target, 0, bytes, 0))
          } finally {
            closeSync(descriptor)
          }
        },
        catch: readFailure(id)
      }),

    open: (id) =>
      Effect.map(metadataOf(id), (metadata) => ({
        metadata,
        content: Stream.suspend(() =>
          Stream.fromAsyncIterable(createReadStream(contentPath(id)), storageFailure(`Could not read blob ${id}`))
        ).pipe(Stream.map((chunk: Uint8Array) => new Uint8Array(chunk)))
      })),

    discard,

    expire: (before) =>
      Effect.try({
        try: () =>
          existsSync(directory)
            ? readdirSync(directory)
                .filter((name) => name.endsWith(".json"))
                .map((name) => BlobId.make(name.slice(0, -".json".length)))
                .filter((id) => statSync(metadataPath(id)).mtimeMs < before.getTime())
            : [],
        catch: storageFailure(`Could not list blobs in ${directory}`)
      }).pipe(
        Effect.tap(Effect.forEach(discard, { discard: true })),
        Effect.map((expired) => expired.length)
      )
  }
}
