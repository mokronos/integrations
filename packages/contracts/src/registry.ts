import { Schema } from "effect"

export const IntegrationSearchQuery = Schema.Struct({
  q: Schema.String.check(Schema.isTrimmed()),
  limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })))
})
export type IntegrationSearchQuery = typeof IntegrationSearchQuery.Type

/** An MCP server a registry entry lists. */
export const IntegrationSearchServer = Schema.Struct({
  slug: Schema.String,
  url: Schema.String
})
export type IntegrationSearchServer = typeof IntegrationSearchServer.Type

export const IntegrationSearchMatch = Schema.Struct({
  domain: Schema.String,
  name: Schema.String,
  description: Schema.String,
  servers: Schema.Array(IntegrationSearchServer)
})
export type IntegrationSearchMatch = typeof IntegrationSearchMatch.Type

export const IntegrationSearchResponse = Schema.Struct({
  query: Schema.String,
  results: Schema.Array(IntegrationSearchMatch)
})
export type IntegrationSearchResponse = typeof IntegrationSearchResponse.Type
