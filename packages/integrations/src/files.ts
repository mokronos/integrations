import { Effect, Option } from "effect"
import { Base64 } from "effect/encoding"
import {
  blobHandleKey,
  blobIdOf,
  blobResourceUri,
  describeBytes,
  isJsonObject,
  isJsonString
} from "@integragents/contracts"
import type { BlobHandle, BlobId, Json, NotFound } from "@integragents/contracts"
import { InvocationError } from "./errors.ts"
import { BlobStore } from "./storage/blobs.ts"
import type { StoredBlob } from "./storage/blobs.ts"

/** Of all files in one call: base64 is held in memory whole, which a Cloudflare Worker has 128 MB of. */
const maxBase64FileBytes = 16 * 1024 * 1024

/** A stored file as a result carries it. */
export const handleOf = ({ id, bytes, contentType, sha256 }: StoredBlob, note: string) =>
  ({ [blobHandleKey]: id, uri: blobResourceUri(id), bytes, contentType, sha256, note }) satisfies BlobHandle

/** The file an argument names instead of holding a value of its own. */
export const fileNamedBy = (argument: Json): Option.Option<BlobId> =>
  isJsonString(argument) ? blobIdOf(argument) : Option.none()

const held = <A, E>(tool: string, id: BlobId, reading: Effect.Effect<A, E | NotFound>) =>
  Effect.catchTag(reading, "NotFound", () =>
    Effect.fail(
      new InvocationError({
        code: "invalid_argument",
        detail: `${tool} was given the file ${blobResourceUri(id)}, which the gateway does not hold or no longer holds: send it again`
      })
    )
  )

export const readFile = Effect.fnUntraced(function* (tool: string, id: BlobId) {
  const blobs = yield* BlobStore
  const { metadata } = yield* held(tool, id, blobs.open(id))
  return new File([new Uint8Array(yield* held(tool, id, blobs.readAll(id)))], metadata.filename ?? id, {
    type: metadata.contentType
  })
})

export const filesIn = (value: Json): ReadonlyArray<BlobId> =>
  Option.match(fileNamedBy(value), {
    onSome: (id) => [id],
    onNone: () =>
      Array.isArray(value) ? value.flatMap(filesIn) : isJsonObject(value) ? Object.values(value).flatMap(filesIn) : []
  })

const withContents = (value: Json, contents: ReadonlyMap<BlobId, string>): Json =>
  Option.match(fileNamedBy(value), {
    onSome: (id) => contents.get(id) ?? value,
    onNone: () =>
      Array.isArray(value)
        ? value.map((entry: Json) => withContents(entry, contents))
        : isJsonObject(value)
          ? Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, withContents(entry, contents)]))
          : value
  })

/** The arguments with the content of every file they name in its place, in base64, for a request that is JSON or text. */
export const withFilesAsBase64 = Effect.fnUntraced(function* (tool: string, value: Json) {
  const files = filesIn(value)
  if (files.length === 0) return value
  const blobs = yield* BlobStore
  const opened = yield* Effect.forEach(files, (id) => held(tool, id, blobs.open(id)))
  const bytes = opened.reduce((total, { metadata }) => total + metadata.bytes, 0)
  if (bytes > maxBase64FileBytes) {
    return yield* new InvocationError({
      code: "invalid_argument",
      detail: `${tool} takes files inside its arguments, where at most ${describeBytes(maxBase64FileBytes)} fit, and was given ${describeBytes(bytes)}`
    })
  }
  const contents = yield* Effect.forEach(new Set(files), (id) =>
    Effect.map(held(tool, id, blobs.readAll(id)), (content) => [id, Base64.encode(content)] as const)
  )
  return withContents(value, new Map(contents))
})
