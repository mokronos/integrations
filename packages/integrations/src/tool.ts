import { Schema, Struct } from "effect"
import {
  ConnectionName,
  HttpMethod,
  IntegrationSlug,
  ConnectionOwner,
  ParameterLocation,
  ToolAddress,
  ToolIcon,
  ToolMeta
} from "@integragents/contracts"
export { HttpMethod, ParameterLocation } from "@integragents/contracts"

export const McpCall = Schema.Struct({ kind: Schema.Literal("mcp"), tool: Schema.String })
export type McpCall = typeof McpCall.Type

export const CallParameter = Schema.Struct({
  argument: Schema.String,
  name: Schema.String,
  location: ParameterLocation,
  style: Schema.String,
  explode: Schema.Boolean,
  required: Schema.Boolean
})
export type CallParameter = typeof CallParameter.Type

/** How a form body writes one of its fields. */
export const FieldEncoding = Schema.Struct({ style: Schema.String, explode: Schema.Boolean })
export type FieldEncoding = typeof FieldEncoding.Type

export const HttpCall = Schema.Struct({
  kind: Schema.Literal("http"),
  method: HttpMethod,
  path: Schema.String,
  parameters: Schema.Array(CallParameter),
  locations: Schema.Record(Schema.String, ParameterLocation),
  contentType: Schema.optional(Schema.String),
  /** The fields of a form body the document gives an encoding of their own. */
  encoding: Schema.optional(Schema.Record(Schema.String, FieldEncoding)),
  bodyProperty: Schema.optional(Schema.String),
  /** Overrides the integration's base URL when the document gave this operation one. */
  server: Schema.optional(Schema.String)
})
export type HttpCall = typeof HttpCall.Type

/** A tool the embedding host runs itself; `handler` is what its executor dispatches on. */
export const HostCall = Schema.Struct({ kind: Schema.Literal("host"), handler: Schema.String })
export type HostCall = typeof HostCall.Type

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
