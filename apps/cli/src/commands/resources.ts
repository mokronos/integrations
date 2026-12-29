import { AgentApi } from "@integragents/client"
import { HttpApiClient } from "effect/http-api"
import path from "node:path"
import { Effect, FileSystem, Option } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { Base64 } from "effect/encoding"
import { AppSessionId, whenPresent } from "@integragents/contracts"
import type { ResourceContents } from "@integragents/contracts"
import { destinations } from "../blobs.ts"
import { cliError } from "../connection.ts"
import { jsonOutput, writeStdoutLine } from "../output.ts"
import { gatewayTask } from "../tasks.ts"
import { verboseFlag } from "./listing.ts"

/** A file name for bytes read from `uri`, kept inside the directory it is written in. */
const fileNameOf = (uri: string): string =>
  (uri.split(/[/:]/).findLast((part) => part.length > 0) ?? "resource").replace(/[^\w.-]+/g, "_")

/** Bytes go to disk, where they can be opened, rather than into the agent's context as base64. */
const writeBinary = Effect.fn("Cli.writeBinary")(function* (
  contents: ReadonlyArray<ResourceContents>,
  out: string | undefined
) {
  const fs = yield* FileSystem.FileSystem
  const destinationOf = yield* destinations(out, contents.filter((entry) => "blob" in entry).length)
  return yield* Effect.forEach(contents, (entry) =>
    Effect.gen(function* () {
      if ("text" in entry) return entry
      const { uri, mimeType } = entry
      const bytes = yield* Effect.fromResult(Base64.decode(entry.blob)).pipe(
        Effect.mapError(() => cliError(`The gateway sent ${uri} as something other than base64`))
      )
      const destination = destinationOf(fileNameOf(uri))
      yield* fs.makeDirectory(path.dirname(destination), { recursive: true }).pipe(
        Effect.andThen(fs.writeFile(destination, bytes)),
        Effect.mapError((cause) => cliError(cause.message))
      )
      return { uri, ...whenPresent("mimeType", mimeType), path: destination }
    })
  )
})

export const resourcesCommand = Command.make("resources", { verbose: verboseFlag() }, ({ verbose }) =>
  gatewayTask((client) =>
    Effect.flatMap(
      HttpApiClient.endpoint(AgentApi, { ...client, group: "delegated", endpoint: "listResources" }),
      (listResources) => listResources()
    )
  ).pipe(Effect.flatMap((listed) => writeStdoutLine(jsonOutput(listed, verbose))))
).pipe(
  Command.withDescription(
    "List the resources the servers of your connections serve, and the gateway URI to read each by"
  )
)

export const resourceCommand = Command.make(
  "resource",
  {
    uri: Argument.String("uri").pipe(Argument.withDescription("The gateway URI `resources` lists")),
    out: Flag.String("out").pipe(
      Flag.optional,
      Flag.withDescription("Write binary contents to this path; several go in it as a directory")
    ),
    verbose: verboseFlag()
  },
  ({ uri, out, verbose }) =>
    gatewayTask((client) =>
      Effect.flatMap(
        HttpApiClient.endpoint(AgentApi, { ...client, group: "delegated", endpoint: "readResource" }),
        (readResource) => readResource({ query: { uri } })
      )
    ).pipe(
      Effect.flatMap(({ contents }) => writeBinary(contents, Option.getOrUndefined(out))),
      Effect.flatMap((contents) => writeStdoutLine(jsonOutput({ contents }, verbose)))
    )
).pipe(Command.withDescription("Read one resource by its gateway URI; binary contents are written to disk"))

export const skillsCommand = Command.make("skills", { verbose: verboseFlag() }, ({ verbose }) =>
  gatewayTask((client) =>
    Effect.flatMap(
      HttpApiClient.endpoint(AgentApi, { ...client, group: "delegated", endpoint: "listSkills" }),
      (listSkills) => listSkills()
    )
  ).pipe(Effect.flatMap((listed) => writeStdoutLine(jsonOutput(listed, verbose))))
).pipe(
  Command.withDescription(
    "List the skills the gateway and your connections' servers publish; read a skill's files with `resource <uri>`"
  )
)

export const appCommand = Command.make(
  "app",
  {
    session: Argument.String("session").pipe(Argument.withDescription("The app session a tool result carried")),
    verbose: verboseFlag()
  },
  ({ session, verbose }) =>
    gatewayTask((client) =>
      Effect.flatMap(HttpApiClient.endpoint(AgentApi, { ...client, group: "apps", endpoint: "appNotes" }), (appNotes) =>
        appNotes({ params: { id: AppSessionId.make(session) } })
      )
    ).pipe(Effect.flatMap((notes) => writeStdoutLine(jsonOutput(notes, verbose))))
).pipe(
  Command.withDescription(
    "Read what a tool's MCP App, opened by a person from its dashboard link, asked to tell you: its context and messages"
  )
)
