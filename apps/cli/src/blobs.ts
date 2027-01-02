import { AgentApi } from "@integragents/client"
import { HttpApiClient } from "effect/http-api"
import path from "node:path"
import type { GatewayTransport } from "@integragents/client"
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

/** Uploads every local file the arguments name, and puts the URI the gateway holds it under in its place. */
export const sendFiles = (client: GatewayTransport, arguments_: Json) =>
  mapObjects(arguments_, (object) =>
    Option.map(
      decodeLocalFile(object),
      Effect.fnUntraced(function* ({ [localFileKey]: file }) {
        const fs = yield* FileSystem.FileSystem
        yield* fs
          .access(file, { readable: true })
          .pipe(Effect.mapError(() => cliError(`Could not read the file ${path.resolve(file)}`)))
        const upload = yield* HttpApiClient.endpoint(AgentApi, {
          ...client,
          group: "delegated",
          endpoint: "uploadBlob"
        })
        const { uri } = yield* upload({
          query: { filename: path.basename(file), contentType: Bun.file(file).type },
          payload: fs.stream(file)
        })
        return uri
      })
    )
  )

/**
 * Where each of `count` files goes, by its name: in the download directory, or
 * where `out` says. `out` is the file to write, or a directory to write in
 * when it is one or there are several files.
 */
export const destinations = Effect.fn("Cli.destinations")(function* (
  out: string | undefined,
  count: number
): Effect.fn.Return<(name: string) => string, never, FileSystem.FileSystem> {
  if (out === undefined) return (name) => path.join(integrationsHome(), "downloads", name)
  const fs = yield* FileSystem.FileSystem
  const directory = Effect.map(fs.stat(out), ({ type }) => type === "Directory")
  const target = path.resolve(out)
  return count > 1 || (yield* Effect.orElseSucceed(directory, () => false))
    ? (name) => path.join(target, name)
    : () => target
})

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
 * the path each went to.
 */
export const saveFiles = Effect.fn("Cli.saveFiles")(function* (
  client: GatewayTransport,
  { result, attachments }: Files,
  out: string | undefined
): Effect.fn.Return<SavedFiles, never, FileSystem.FileSystem> {
  const count = handlesIn(result).length + attachments.filter((attachment) => "blob" in attachment).length
  const destinationOf = yield* destinations(out, count)

  const unsaved: Array<string> = []
  const save = (handle: BlobHandle): Effect.Effect<string | undefined, never, FileSystem.FileSystem> =>
    fetchBlob(client, handle, destinationOf(fileName(handle))).pipe(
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
