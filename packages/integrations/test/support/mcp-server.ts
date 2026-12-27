import { Effect, Layer, Option, Schema } from "effect"
import type { Json } from "@integragents/contracts"
import { Egress } from "../../src/egress/egress.ts"
import { defaultUrlPolicy } from "../../src/egress/url-policy.ts"
import { McpClient } from "../../src/mcp/client.ts"

const JsonRpcRequest = Schema.Struct({
  id: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
  method: Schema.String,
  params: Schema.optional(Schema.Json)
})
export type JsonRpcRequest = typeof JsonRpcRequest.Type
export const decodeRequest = Schema.decodeUnknownOption(Schema.fromJsonString(JsonRpcRequest))

export const complete = { resultType: "complete", ttlMs: 0, cacheScope: "private" }

/** The answer of a 2026-07-28 server to `server/discover`. */
export const discovered = (id: JsonRpcRequest["id"], name: string, capabilities: Json) =>
  Response.json({
    jsonrpc: "2.0",
    id,
    result: {
      ...complete,
      supportedVersions: ["2026-07-28"],
      capabilities,
      _meta: { "io.modelcontextprotocol/serverInfo": { name, version: "1" } }
    }
  })

export const services = McpClient.layer.pipe(Layer.provide(Egress.layer(defaultUrlPolicy)))

export const server = (endpoint: string) => ({ endpoint, era: Option.none() })

export const listTools = (endpoint: string) =>
  Effect.flatMap(McpClient, (mcp) => mcp.listTools(server(endpoint), Option.none()))

export const probe = (endpoint: string) => Effect.flatMap(McpClient, (mcp) => mcp.probe(endpoint))
