import { ResourceTemplate } from "@modelcontextprotocol/server"
import type {
  InputRequiredResult,
  McpServer,
  ReadResourceResult,
  Resource,
  ServerContext
} from "@modelcontextprotocol/server"
import { Effect } from "effect"
import { blobResourcePrefix, connectionResourcePrefix, uiResourceScheme, whenPresent } from "@integragents/contracts"
import type { GatewayError, ResourceContents, ResourceEntry } from "@integragents/contracts"
import type { GatewayOperationServices } from "./operations.ts"
import {
  listProfileResources,
  listProfileResourceTemplates,
  profileConnections,
  readProfileResource
} from "./resources.ts"
import type { Reach } from "./resources.ts"
import { inRounds } from "./mcp-rounds.ts"

export type ResourceRun = <A>(
  effect: Effect.Effect<A, GatewayError, GatewayOperationServices>,
  context: ServerContext
) => Promise<A>

const wireResource = (resource: ResourceEntry): Resource => ({
  uri: resource.uri,
  name: resource.name,
  ...whenPresent("title", resource.title),
  ...whenPresent("description", resource.description),
  ...whenPresent("mimeType", resource.mimeType),
  ...whenPresent("size", resource.size),
  ...whenPresent("_meta", resource.meta)
})

export const wireContents = (contents: ResourceContents): ReadResourceResult["contents"][number] => {
  const shared = {
    uri: contents.uri,
    ...whenPresent("mimeType", contents.mimeType),
    ...whenPresent("_meta", contents.meta)
  }
  return "text" in contents ? { ...shared, text: contents.text } : { ...shared, blob: contents.blob }
}

const blobTemplate = `${blobResourcePrefix}{id}`
const blobsDescription = "Files and media tool results carried, kept by the gateway."

/**
 * Serves the gateway's blobs and, under each connection's alias, the
 * resources its server lists, including the `ui://` views MCP Apps render.
 */
export const serveResources = (server: McpServer, run: ResourceRun, reach: Reach): void => {
  const read = (uri: URL, context: ServerContext): Promise<ReadResourceResult | InputRequiredResult> =>
    run(
      profileConnections(reach).pipe(
        Effect.flatMap((connections) =>
          inRounds(reach, context, { method: "resources/read", params: uri.href }, (answer) =>
            Effect.map(readProfileResource(connections, uri.href, answer), (contents) => ({
              contents: contents.map(wireContents)
            }))
          )
        )
      ),
      context
    )
  server.registerResource(
    "connection-resources",
    new ResourceTemplate(`${connectionResourcePrefix}{alias}/{+uri}`, {
      list: (context) =>
        run(
          profileConnections(reach).pipe(
            Effect.flatMap(listProfileResources),
            Effect.map((resources) => ({ resources: resources.map(wireResource) }))
          ),
          context
        )
    }),
    { description: "Resources the servers of this profile's connections serve, under each connection's alias." },
    (uri, _variables, context) => read(uri, context)
  )
  server.registerResource(
    "connection-views",
    new ResourceTemplate(`${uiResourceScheme}{alias}/{+path}`, { list: undefined }),
    { description: "MCP App views the servers of this profile's connections serve." },
    (uri, _variables, context) => read(uri, context)
  )
  server.registerResource(
    "blobs",
    new ResourceTemplate(blobTemplate, { list: undefined }),
    { description: blobsDescription },
    (uri, _variables, context) => read(uri, context)
  )
  // Listed are the templates of the connections' servers, which say what they serve; the first two only route reads.
  server.server.setRequestHandler("resources/templates/list", (_request, context) =>
    run(
      profileConnections(reach).pipe(
        Effect.flatMap(listProfileResourceTemplates),
        Effect.map((templates) => ({
          resourceTemplates: [
            { name: "blobs", uriTemplate: blobTemplate, description: blobsDescription },
            ...templates.map(({ meta, ...template }) => ({ ...template, ...whenPresent("_meta", meta) }))
          ]
        }))
      ),
      context
    )
  )
}
