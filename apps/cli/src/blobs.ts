import { AgentApi } from "@integragents/client"
import { HttpApiClient } from "effect/http-api"
import { readFileSync } from "node:fs"
import path from "node:path"
import type { GatewayCallFailure, GatewayTransport } from "@integragents/client"
import { Effect, FileSystem, Option, Schema, Stream } from "effect"
import {
  BlobHandle,
  blobHandleKey,
  blobResourceUri,
  handlesIn,
  isJsonObject,
  localFileKey,
  LocalFileRef,
  whenPresent
} from "@integragents/contracts"
import type { Attachment, Json, JsonObject } from "@integragents/contracts"
import { integrationsHome } from "@integragents/contracts/gateway-config"
import { cliError, thrownMessage, type IntegrationsCliError } from "./connection.ts"

const decodeHandle = Schema.decodeUnknownOption(BlobHandle)
const decodeLocalFile = Schema.decodeUnknownOption(LocalFileRef)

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
    catch: (cause) => cliError(thrownMessage(cause))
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

/** Rebuilds a value with every object `replace` answers for swapped for its result. */
const mapObjects = <E, R>(
  value: Json,
  replace: (object: JsonObject) => Option.Option<Effect.Effect<Json, E, R>>
): Effect.Effect<Json, E, R> => {
  if (Array.isArray(value)) return Effect.forEach(value, (item) => mapObjects(item, replace))
  if (!isJsonObject(value)) return Effect.succeed(value)
  return Option.getOrElse(replace(value), () =>
    Effect.map(
      Effect.forEach(Object.entries(value), ([key, nested]) =>
        Effect.map(mapObjects(nested, replace), (replaced) => [key, replaced] as const)
      ),
      (entries): Json => Object.fromEntries(entries)
    )
  )
}

/**
 * Local paths an agent wrote into the arguments are uploaded first, so the
 * gateway streams real bytes into the request instead of a JSON string.
 */
export const resolveFileArguments = (
  client: GatewayTransport,
  arguments_: Json
): Effect.Effect<Json, IntegrationsCliError | GatewayCallFailure> =>
  mapObjects(arguments_, (object) =>
    Option.map(decodeLocalFile(object), (local) =>
      Effect.map(uploadFile(client, local[localFileKey]), (uploaded): Json => ({
        [blobHandleKey]: uploaded[blobHandleKey]
      }))
    )
  )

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
  const fs = yield* FileSystem.FileSystem
  const content = yield* (yield* HttpApiClient.endpoint(AgentApi, { ...client, group: "delegated", endpoint: "blob" }))(
    {
      params: { id: handle[blobHandleKey] }
    }
  )
  yield* fs.makeDirectory(path.dirname(destination), { recursive: true })
  yield* Stream.run(content, fs.sink(destination))
  return destination
})

type Files = { readonly result: Json; readonly attachments: ReadonlyArray<Attachment> }

/** What a call returned, naming where each of its files went, and the files that went nowhere. */
type SavedFiles = Files & { readonly unsaved: ReadonlyArray<string> }

/**
 * Downloads every file a call returned, in its result or beside it, and names
 * the path each went to. `out` is the file to write, or a directory to write
 * in when it is one or there are several files.
 */
export const saveFiles = Effect.fn("Cli.saveFiles")(function* (
  client: GatewayTransport,
  { result, attachments }: Files,
  out: string | undefined
): Effect.fn.Return<SavedFiles, never, FileSystem.FileSystem> {
  const fs = yield* FileSystem.FileSystem
  const count = handlesIn(result).length + attachments.filter((attachment) => "blob" in attachment).length
  const intoDirectory =
    out !== undefined &&
    (count > 1 ||
      (yield* fs.stat(out).pipe(
        Effect.map(({ type }) => type === "Directory"),
        Effect.orElseSucceed(() => false)
      )))
  const destinationFor = (handle: BlobHandle): string => {
    if (out === undefined) return path.join(downloadDirectory(), fileName(handle))
    return intoDirectory ? path.join(path.resolve(out), fileName(handle)) : path.resolve(out)
  }

  const unsaved: Array<string> = []
  const save = (handle: BlobHandle): Effect.Effect<string | undefined, never, FileSystem.FileSystem> =>
    fetchBlob(client, handle, destinationFor(handle)).pipe(
      Effect.catch((cause) =>
        Effect.sync(() => {
          unsaved.push(`${blobResourceUri(handle[blobHandleKey])}: ${thrownMessage(cause)}`)
          return undefined
        })
      )
    )

  return {
    result: yield* mapObjects(result, (object) =>
      Option.map(decodeHandle(object), (handle) => {
        const { path: _claimed, ...returned } = object
        return Effect.map(save(handle), (written): Json => ({ ...returned, ...whenPresent("path", written) }))
      })
    ),
    attachments: yield* Effect.forEach(attachments, (attachment) => {
      if (!("blob" in attachment)) return Effect.succeed(attachment)
      const { path: _claimed, ...returned } = attachment.blob
      return Effect.map(save(attachment.blob), (written): Attachment => ({
        ...attachment,
        blob: { ...returned, ...whenPresent("path", written) }
      }))
    }),
    unsaved
  }
})

/** Fails a command whose call ran but left files behind; the call must not be repeated for them. */
export const requireSaved = (unsaved: ReadonlyArray<string>): Effect.Effect<void, IntegrationsCliError> =>
  unsaved.length === 0
    ? Effect.void
    : Effect.fail(
        cliError(
          `The call ran, but not every file it returned could be saved. Do not repeat it; read them with \`i resource\`. ${unsaved.join("; ")}`
        )
      )
