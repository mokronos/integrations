import { Schema, Struct } from "effect"
import {
  ConnectionName,
  IntegrationSlug,
  ConnectionOwner,
  ToolAddress,
  ToolIcon,
  ToolMeta
} from "@integragents/contracts"
import { HttpCall } from "./openapi/index.ts"

const McpCall = Schema.Struct({ kind: Schema.Literal("mcp"), tool: Schema.String })

/** A tool the embedding host runs itself; `handler` is what its executor dispatches on. */
const HostCall = Schema.Struct({ kind: Schema.Literal("host"), handler: Schema.String })

export const ToolCall = Schema.Union([McpCall, HttpCall, HostCall])
export type ToolCall = typeof ToolCall.Type

export const Tool = Schema.Struct({
  address: ToolAddress,
  owner: ConnectionOwner,
  integration: IntegrationSlug,
  connection: ConnectionName,
  name: Schema.String,
  title: Schema.optional(Schema.String),
  description: Schema.String,
  readOnly: Schema.Boolean,
  destructive: Schema.Boolean,
  idempotent: Schema.Boolean,
  openWorld: Schema.Boolean,
  icons: Schema.optional(Schema.Array(ToolIcon)),
  meta: Schema.optional(ToolMeta),
  inputSchema: Schema.optional(Schema.Json),
  outputSchema: Schema.optional(Schema.Json),
  call: ToolCall,
  capturedAt: Schema.Number
})
export type Tool = typeof Tool.Type

/** A tool without its schemas, which can be many times larger than the rest of it. */
export const ToolListing = Tool.mapFields(Struct.omit(["inputSchema", "outputSchema"]))
export type ToolListing = typeof ToolListing.Type
