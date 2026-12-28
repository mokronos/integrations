import { IntegrationSkillsResponse, NotFound } from "@integragents/contracts"
import { Effect, Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import { IntegrationError, NotImplemented, OAuthClientSubmission, OAuthSessionView } from "@integragents/contracts"
import {
  Connection,
  ConnectionName,
  ConnectionOwner,
  Integration,
  IntegrationDiscovery,
  IntegrationSearchKind,
  IntegrationSearchResponse,
  IntegrationSlug,
  IntegrationValidationReport,
  IntegrationOverview,
  PositiveInt,
  PositiveIntFromString,
  SubjectId,
  Tool,
  ToolSummary
} from "@integragents/contracts"
import { Authority } from "../middleware.ts"
import { RequiredAccess } from "../identity.ts"

const DiscoverBody = Schema.Struct({
  url: Schema.String,
  slug: Schema.optional(IntegrationSlug),
  name: Schema.optional(Schema.String)
})

const RenameIntegrationBody = Schema.Struct({ name: Schema.String })

const account = {
  /** `private` when absent; a shared account has to be named. */
  connection: Schema.optional(ConnectionName),
  /** Everyone on the gateway uses the account, rather than only the person connecting it. */
  shared: Schema.optional(Schema.Boolean)
}

const ConnectBody = Schema.Struct({
  integration: Schema.String,
  ...account,
  template: Schema.optional(Schema.String),
  values: Schema.optional(Schema.Record(Schema.String, Schema.String))
})

const OAuthStartBody = Schema.Struct({
  integration: Schema.String,
  ...account,
  template: Schema.optional(Schema.String),
  clientId: Schema.optional(Schema.String),
  clientSecret: Schema.optional(Schema.String),
  timeoutSeconds: Schema.optional(Schema.Number)
})

const ValidateBody = Schema.Struct({
  node: Schema.Json,
  live: Schema.optional(Schema.Boolean)
})

/** The gateway as an OAuth client, for authorization servers that take a client ID metadata document as the client id. */
const OAuthClientMetadataDocument = Schema.Struct({
  client_id: Schema.String,
  client_name: Schema.String,
  redirect_uris: Schema.Array(Schema.String),
  grant_types: Schema.Array(Schema.String),
  response_types: Schema.Array(Schema.String),
  token_endpoint_auth_method: Schema.Literal("none")
})

export const ProvisioningGroup = HttpApiGroup.make("provisioning")
  .add(
    HttpApiEndpoint.get("listIntegrations", "/v1/integrations", {
      success: Schema.Struct({
        integrations: Schema.Array(IntegrationOverview),
        oauthCallbackUrl: Schema.optional(Schema.String)
      })
    }).annotate(RequiredAccess, "provisioning")
  )
  .add(
    HttpApiEndpoint.post("discover", "/v1/integrations/discover", {
      payload: DiscoverBody,
      success: HttpApiSchema.status(201)(IntegrationDiscovery),
      error: IntegrationError.members
    }).annotate(RequiredAccess, "provisioning")
  )
  .add(
    HttpApiEndpoint.get("integrationTools", "/v1/integrations/:slug/tools", {
      params: { slug: Schema.String },
      success: Schema.Struct({ tools: Schema.Array(ToolSummary) }),
      error: NotFound
    }).annotate(RequiredAccess, "provisioning")
  )
  .add(
    HttpApiEndpoint.get("integrationSkills", "/v1/integrations/:slug/skills", {
      params: { slug: Schema.String },
      success: IntegrationSkillsResponse,
      error: NotFound
    }).annotate(RequiredAccess, "provisioning")
  )
  .add(
    HttpApiEndpoint.get("describeTool", "/v1/integrations/:slug/tools/:tool", {
      params: { slug: Schema.String, tool: Schema.String },
      query: { owner: Schema.optional(ConnectionOwner), connection: Schema.optional(ConnectionName) },
      success: Tool,
      error: IntegrationError.members
    }).annotate(RequiredAccess, "provisioning")
  )
  .add(
    HttpApiEndpoint.get("registrySearch", "/v1/registry/search", {
      query: {
        q: Schema.String,
        limit: PositiveIntFromString.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(PositiveInt.make(5)))),
        kind: Schema.optional(IntegrationSearchKind)
      },
      success: IntegrationSearchResponse,
      error: IntegrationError.members
    }).annotate(RequiredAccess, "provisioning")
  )
  .add(
    HttpApiEndpoint.post("validate", "/v1/validate", {
      payload: ValidateBody,
      success: IntegrationValidationReport
    }).annotate(RequiredAccess, "provisioning")
  )
  .add(
    HttpApiEndpoint.get("listConnections", "/v1/connections", {
      success: Schema.Struct({
        connections: Schema.Array(Connection),
        /** The person asking, whose own accounts are those `user:<subject>` owns. */
        subject: Schema.NullOr(SubjectId)
      })
    }).annotate(RequiredAccess, "provisioning")
  )
  .add(
    HttpApiEndpoint.post("connect", "/v1/connections", {
      payload: ConnectBody,
      success: HttpApiSchema.status(201)(
        Schema.Struct({
          connection: Connection,
          tools: Schema.Array(ToolSummary)
        })
      ),
      error: IntegrationError.members
    }).annotate(RequiredAccess, "provisioning")
  )
  .add(
    HttpApiEndpoint.post("startOAuth", "/v1/connections/oauth", {
      payload: OAuthStartBody,
      success: HttpApiSchema.status(201)(OAuthSessionView),
      error: IntegrationError.members
    }).annotate(RequiredAccess, "provisioning")
  )
  .add(
    HttpApiEndpoint.get("oauthSession", "/v1/connections/oauth/:id", {
      params: { id: Schema.String },
      success: OAuthSessionView,
      error: NotFound
    }).annotate(RequiredAccess, "provisioning")
  )
  .add(
    HttpApiEndpoint.post("provideOAuthClient", "/v1/connections/oauth/:id/client", {
      params: { id: Schema.String },
      payload: OAuthClientSubmission,
      success: OAuthSessionView,
      error: IntegrationError.members
    }).annotate(RequiredAccess, "provisioning")
  )
  .add(
    HttpApiEndpoint.get("oauthClientMetadata", "/v1/oauth/client-metadata.json", {
      success: OAuthClientMetadataDocument,
      error: [NotFound, NotImplemented]
    }).annotate(RequiredAccess, "public")
  )
  .add(
    HttpApiEndpoint.get("oauthCallback", "/v1/oauth/callback", {
      query: {
        state: Schema.optional(Schema.String),
        code: Schema.optional(Schema.String),
        error: Schema.optional(Schema.String),
        error_description: Schema.optional(Schema.String),
        error_uri: Schema.optional(Schema.String)
      },
      success: Schema.Struct({ rendered: Schema.Literal(true) })
    }).annotate(RequiredAccess, "public")
  )
  .add(
    HttpApiEndpoint.post("renameIntegration", "/v1/integrations/:slug/name", {
      params: { slug: Schema.String },
      payload: RenameIntegrationBody,
      success: Integration,
      error: NotFound
    }).annotate(RequiredAccess, "administrative")
  )
  .add(
    HttpApiEndpoint.delete("removeIntegration", "/v1/integrations/:slug", {
      params: { slug: Schema.String },
      success: Schema.Struct({
        removed: Schema.Literal(true),
        integration: Schema.String,
        connections: Schema.Array(Schema.String)
      }),
      error: NotFound
    }).annotate(RequiredAccess, "provisioning")
  )
  .add(
    HttpApiEndpoint.delete("removeConnection", "/v1/connections/:integration/:name", {
      params: { integration: Schema.String, name: Schema.String },
      query: {
        owner: ConnectionOwner
      },
      success: Schema.Struct({
        removed: Schema.Literal(true),
        owner: ConnectionOwner,
        integration: Schema.String,
        connection: Schema.String
      }),
      error: NotFound
    }).annotate(RequiredAccess, "provisioning")
  )
  .middleware(Authority)
