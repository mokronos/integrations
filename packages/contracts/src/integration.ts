import { Schema } from "effect"
import { IntegrationSlug } from "./vocabulary.ts"

export const AuthPlacement = Schema.Struct({
  carrier: Schema.Literals(["header", "query", "env"]),
  name: Schema.String,
  prefix: Schema.String,
  variable: Schema.optional(Schema.String),
  literal: Schema.optional(Schema.String)
})
export type AuthPlacement = typeof AuthPlacement.Type

export const AuthMethod = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  kind: Schema.Literals(["oauth", "apikey", "header", "none"]),
  template: Schema.String,
  placements: Schema.optional(Schema.Array(AuthPlacement)),
  oauth: Schema.optional(
    Schema.Struct({
      discoveryUrl: Schema.optional(Schema.String),
      authorizationUrl: Schema.optional(Schema.String),
      tokenUrl: Schema.optional(Schema.String),
      resource: Schema.optional(Schema.NullOr(Schema.String)),
      scopes: Schema.optional(Schema.Array(Schema.String)),
      registrationEndpoint: Schema.optional(Schema.String),
      supportsDynamicRegistration: Schema.optional(Schema.Boolean),
      supportsClientIdMetadataDocument: Schema.optional(Schema.Boolean)
    })
  )
})
export type AuthMethod = typeof AuthMethod.Type

export const Integration = Schema.Struct({
  slug: IntegrationSlug,
  name: Schema.String,
  description: Schema.String,
  kind: Schema.String,
  canRemove: Schema.Boolean,
  canRefresh: Schema.Boolean,
  authMethods: Schema.Array(AuthMethod),
  displayUrl: Schema.optional(Schema.String)
})
export type Integration = typeof Integration.Type

export const McpEra = Schema.Literals(["modern", "legacy"])
export type McpEra = typeof McpEra.Type

export const McpProbe = Schema.Struct({
  connected: Schema.Boolean,
  requiresAuthentication: Schema.Boolean,
  requiresOAuth: Schema.Boolean,
  supportsDynamicRegistration: Schema.Boolean,
  scopes: Schema.Array(Schema.String),
  name: Schema.String,
  slug: Schema.String,
  era: Schema.NullOr(McpEra),
  serverName: Schema.NullOr(Schema.String),
  instructions: Schema.NullOr(Schema.String)
})
export type McpProbe = typeof McpProbe.Type
