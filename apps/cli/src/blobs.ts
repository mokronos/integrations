import { AgentApi } from "@integragents/client"
import { HttpApiClient } from "effect/http-api"
import { createWriteStream, mkdirSync, readFileSync } from "node:fs"
import path from "node:path"
import type { GatewayTransport } from "@integragents/client"
import { Effect, Schema, Stream } from "effect"
import { BlobHandle, blobHandleKey, handlesIn, localFileKey, LocalFileRef } from "@integragents/contracts"
import type { Attachment, Json } from "@integragents/contracts"
import { integrationsHome } from "@integragents/contracts/gateway-config"
import { cliError, thrownMessage, type IntegrationsCliError } from "./connection.ts"

const decodeHandle = Schema.decodeUnknownOption(BlobHandle)
const decodeLocalFile = Schema.decodeUnknownOption(LocalFileRef)
const decodeRecord = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

const contentTypes = new Map([
  [".csv", "text/csv"],
  [".json", "application/json"],
  [".pdf", "application/pdf"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".txt", "text/plain"],
  [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  [".zip", "application/zip"]
])

const contentTypeFor = (extension: string): string => contentTypes.get(extension) ?? "application/octet-stream"

const uploadFile = Effect.fn("Cli.uploadFile")(function* (client: GatewayTransport, file: string) {
  const resolved = path.resolve(file)
  const bytes = yield* Effect.try({
    try: () => new Uint8Array(readFileSync(resolved)),
    // oxlint-disable-next-line anti-slop/no-unknown-parameters
    catch: (cause: unknown) => cliError(thrownMessage(cause))
  })
  const extension = path.extname(resolved).toLowerCase()
  return yield* (yield* HttpApiClient.endpoint(AgentApi, { ...client, group: "delegated", endpoint: "uploadBlob" }))({
    headers: {
      "x-blob-content-type": contentTypeFor(extension),
      "x-blob-filename": path.basename(resolved)
    },
    payload: bytes
  })
})

/**
 * Local paths an agent wrote into the arguments are uploaded first, so the
 * gateway streams real bytes into the request instead of a JSON string.
 */
export const resolveFileArguments = (
  client: GatewayTransport,
  arguments_: Json
): Effect.Effect<Json, IntegrationsCliError> => {
  const visit = (value: Json): Effect.Effect<Json, IntegrationsCliError> => {
    if (Array.isArray(value)) return Effect.forEach(value, visit)

    const record = decodeRecord(value)
    if (record._tag === "None") return Effect.succeed(value)

    const local = decodeLocalFile(record.value)
    if (local._tag === "Some") {
      return uploadFile(client, local.value[localFileKey]).pipe(
        Effect.map((uploaded): Json => ({ [blobHandleKey]: uploaded[blobHandleKey] })),
        Effect.mapError((cause) => cliError(thrownMessage(cause)))
      )
    }

    return Effect.map(
      Effect.forEach(Object.entries(record.value), ([key, nested]) =>
        Effect.map(visit(nested), (decoded) => [key, decoded] as const)
      ),
      (entries) => Object.fromEntries(entries)
    )
  }
  return visit(arguments_)
}

const downloadDirectory = () => path.join(integrationsHome(), "downloads")

const lastSegment = (name: string): string => name.split(/[/\\]/).at(-1) ?? ""

/** A handle is only as trustworthy as the server that sent it, so its file keeps to the directory it is written in. */
const fileName = (handle: BlobHandle): string => {
  const id = handle[blobHandleKey]
  const name = lastSegment(handle.filename ?? "")
  return lastSegment(name === "" ? id : `${id}-${name}`)
}

const fetchBlob = Effect.fn("Cli.fetchBlob")(function* (
  client: GatewayTransport,
  handle: BlobHandle,
  destination: string
) {
  const content = yield* (yield* HttpApiClient.endpoint(AgentApi, { ...client, group: "delegated", endpoint: "blob" }))(
    {
      params: { id: handle[blobHandleKey] }
    }
  )
  yield* Effect.try({
    try: () => mkdirSync(path.dirname(destination), { recursive: true }),
    // oxlint-disable-next-line anti-slop/no-unknown-parameters
    catch: (cause: unknown) => cliError(thrownMessage(cause))
  })
  const file = createWriteStream(destination)
  yield* Stream.runForEach(content, (chunk: Uint8Array) =>
    Effect.callback<void>((resume) => {
      file.write(chunk, () => resume(Effect.void))
    })
  ).pipe(
    Effect.ensuring(
      Effect.callback<void>((resume) => {
        file.end(() => resume(Effect.void))
      })
    )
  )
  return destination
})

type Files = { readonly result: Json; readonly attachments: ReadonlyArray<Attachment> }

/**
 * Downloads every file a call returned, in its result or beside it, and names
 * the path each went to. `out` is the file to write, or, for several files, the
 * directory to write them in.
 */
export const saveFiles = (
  client: GatewayTransport,
  { result, attachments }: Files,
  out: string | undefined
): Effect.Effect<Files, IntegrationsCliError> => {
  const count = handlesIn(result).length + attachments.filter((attachment) => "blob" in attachment).length
  const destinationFor = (handle: BlobHandle): string => {
    if (out === undefined) return path.join(downloadDirectory(), fileName(handle))
    return count === 1 ? path.resolve(out) : path.join(path.resolve(out), fileName(handle))
  }

  const save = (handle: BlobHandle): Effect.Effect<string, IntegrationsCliError> =>
    fetchBlob(client, handle, destinationFor(handle)).pipe(Effect.mapError((cause) => cliError(thrownMessage(cause))))

  const visit = (value: Json): Effect.Effect<Json, IntegrationsCliError> => {
    if (Array.isArray(value)) return Effect.forEach(value, visit)

    const record = decodeRecord(value)
    if (record._tag === "None") return Effect.succeed(value)

    const handle = decodeHandle(record.value)
    if (handle._tag === "Some") {
      return Effect.map(save(handle.value), (written): Json => ({ ...record.value, path: written }))
    }

    return Effect.map(
      Effect.forEach(Object.entries(record.value), ([key, nested]) =>
        Effect.map(visit(nested), (decoded) => [key, decoded] as const)
      ),
      (entries) => Object.fromEntries(entries)
    )
  }

  return Effect.all({
    result: visit(result),
    attachments: Effect.forEach(attachments, (attachment): Effect.Effect<Attachment, IntegrationsCliError> =>
      "blob" in attachment
        ? Effect.map(save(attachment.blob), (written) => ({
            ...attachment,
            blob: { ...attachment.blob, path: written }
          }))
        : Effect.succeed(attachment)
    )
  })
}
