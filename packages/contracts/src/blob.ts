import { Option, Schema } from "effect"
import { isJsonObject, type Json } from "./json.ts"

export const BlobId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)).pipe(Schema.brand("BlobId"))
export type BlobId = typeof BlobId.Type

export const blobResourcePrefix = "integrations://blobs/"

/** Names a file the gateway holds, as a resource to read and in the arguments of a call. */
export const blobResourceUri = (id: BlobId): string => `${blobResourcePrefix}${id}`

const decodeBlobId = Schema.decodeUnknownOption(BlobId)

export const blobIdOf = (uri: string): Option.Option<BlobId> =>
  uri.startsWith(blobResourcePrefix) ? decodeBlobId(uri.slice(blobResourcePrefix.length)) : Option.none()

/**
 * Distinctive enough that a real API response cannot collide with it: a plain
 * `kind: "blob"` would eventually arrive as someone's actual data.
 */
export const blobHandleKey = "@integrations/blob"

export const BlobHandle = Schema.Struct({
  [blobHandleKey]: BlobId,
  /** What the arguments of a later call name this file by; results stored before it existed lack it. */
  uri: Schema.optional(Schema.String),
  bytes: Schema.Number,
  contentType: Schema.String,
  sha256: Schema.String,
  note: Schema.String,
  filename: Schema.optional(Schema.String),
  preview: Schema.optional(Schema.String),
  /** Filled in by whichever client materialized the bytes onto local disk. */
  path: Schema.optional(Schema.String)
})
export type BlobHandle = typeof BlobHandle.Type

const decodeHandle = Schema.decodeUnknownOption(BlobHandle)

/** Every blob handle a JSON value carries, wherever it sits. */
export const handlesIn = (value: Json): ReadonlyArray<BlobHandle> =>
  Option.match(decodeHandle(value), {
    onSome: (handle) => [handle],
    onNone: () =>
      Array.isArray(value)
        ? value.flatMap(handlesIn)
        : isJsonObject(value)
          ? Object.values(value).flatMap(handlesIn)
          : []
  })

/** What an upload answers with: the `blobResourceUri` to name the file by. */
export const UploadedFile = Schema.Struct({ uri: Schema.String })

/** Names a file on the machine of the caller, which its client uploads and replaces with its `blobResourceUri`. */
export const localFileKey = "@integrations/file"

export const LocalFileRef = Schema.Struct({ [localFileKey]: Schema.String })

export const defaultMaxInlineBytes = 64 * 1024

export const maxUploadBytes = 64 * 1024 * 1024

export const isTextualContentType = (contentType: string): boolean => {
  const kind = contentType.split(";")[0]?.trim().toLowerCase() ?? ""
  return (
    kind.startsWith("text/") ||
    kind === "application/json" ||
    kind === "application/x-ndjson" ||
    kind === "application/ndjson" ||
    kind === "application/xml" ||
    /^application\/[\w.+-]+\+(?:json|xml)$/.test(kind)
  )
}

export const describeBytes = (bytes: number): string =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MB`

export const binaryNote = (contentType: string): string =>
  `${contentType} is binary and cannot be carried in JSON without corrupting it. ` +
  `The full response was written to disk; read it from "path".`

export const oversizeNote = (contentType: string, bytes: number, limit: number): string =>
  `${describeBytes(bytes)} of ${contentType} exceeds the ${describeBytes(limit)} inline limit. ` +
  `The full response was written to disk; read it from "path". ` +
  `Filter it with jq or similar rather than reading the whole file into context.`
