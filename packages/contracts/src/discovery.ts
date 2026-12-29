import { Schema } from "effect"

import { AuthMethod, Integration, McpProbe } from "./integration.ts"
import { ToolSummary } from "./tool.ts"

/** Where an integration's tools come from: an MCP server, an OpenAPI document, or the embedding host itself. */
export const IntegrationKind = Schema.Literals(["mcp", "openapi", "host"])
export type IntegrationKind = typeof IntegrationKind.Type

export const EndpointClassification = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("mcp"),
    endpoint: Schema.String,
    name: Schema.String,
    slug: Schema.String,
    probe: McpProbe
  }),
  Schema.Struct({
    kind: Schema.Literal("openapi"),
    endpoint: Schema.String,
    name: Schema.String,
    slug: Schema.String
  })
])
export type EndpointClassification = typeof EndpointClassification.Type

export const IntegrationDiscovery = Schema.Struct({
  url: Schema.String,
  classification: EndpointClassification,
  integration: Integration,
  requiresAuthentication: Schema.Boolean,
  authMethods: Schema.Array(AuthMethod),
  tools: Schema.Array(ToolSummary)
})
export type IntegrationDiscovery = typeof IntegrationDiscovery.Type

export interface DiscoverIntegrationsOptions {
  readonly slug?: string
  readonly name?: string
}
