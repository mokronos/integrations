import { Schema } from "effect"
import { GatewayError } from "./errors.ts"
import { ConnectionName, IntegrationSlug, ConnectionOwner } from "./vocabulary.ts"

export const Connection = Schema.Struct({
  owner: ConnectionOwner,
  name: ConnectionName,
  integration: IntegrationSlug,
  template: Schema.String,
  address: Schema.String,
  provider: Schema.String,
  identityLabel: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  oauthClient: Schema.optional(Schema.NullOr(Schema.String)),
  oauthClientOwner: Schema.optional(Schema.NullOr(ConnectionOwner)),
  oauthScope: Schema.optional(Schema.NullOr(Schema.String)),
  missingOAuthScopes: Schema.optional(Schema.Array(Schema.String)),
  expiresAt: Schema.optional(Schema.NullOr(Schema.Number)),
  status: Schema.Literals(["connected", "reauthorization_required"]),
  /** Why the connection needs authorizing again, as a person reads it. */
  error: Schema.optional(Schema.String),
  /** The failure behind `error`, with its hint and fields, when it is one a caller can act on. */
  failure: Schema.optional(GatewayError)
})
export type Connection = typeof Connection.Type
