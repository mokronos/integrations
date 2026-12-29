import { Clock, Effect, Option, Schema } from "effect"
import type { Scope } from "effect"
import {
  OAuthError,
  discoverOAuth,
  findOAuthClient,
  gatewayOAuthClientSlug,
  httpsOnlyUrlPolicy,
  parseDestination,
  registerOAuthClient,
  saveOAuthClient,
  startOAuthFlow
} from "@integragents/integrations"
import type { CatalogStore, Integrations, OAuthFlows, OAuthSetup, StartedOAuthFlow } from "@integragents/integrations"
import {
  AuthMethod,
  Connection,
  ConnectionOwner,
  OAuthFailureReason,
  OAuthStage,
  webCryptoLayer,
  whenPresent
} from "@integragents/contracts"
import { sha256Hex } from "../keys.ts"
import { oauthSetupGuidance } from "./guidance.ts"

export class OAuthFlowError extends Schema.TaggedError<OAuthFlowError>()("OAuthFlowError", {
  stage: OAuthStage,
  reason: OAuthFailureReason,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect())
}) {
  override get message(): string {
    return `OAuth ${this.stage} failed: ${this.detail}`
  }
}

/** Why a step failed: the provider's answer when it gave one, otherwise the request itself. */
const reasonOf = (cause: { readonly message: string }): OAuthFailureReason =>
  cause instanceof OAuthError ? cause.reason : "request"

const failedStep =
  (stage: OAuthStage, detail: string) =>
  (cause: { readonly message: string }): OAuthFlowError =>
    new OAuthFlowError({ stage, reason: reasonOf(cause), detail: `${detail}: ${cause.message}`, cause })

export const oauthStep = <A, E extends { readonly message: string }, R>(
  stage: OAuthStage,
  detail: string,
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, OAuthFlowError, R> => Effect.mapError(effect, failedStep(stage, detail))

export const AuthorizationRequest = Schema.Struct({
  integration: Schema.String,
  connection: Schema.String,
  owner: Schema.optional(ConnectionOwner),
  authMethod: AuthMethod,
  clientId: Schema.optional(Schema.String),
  clientSecret: Schema.optional(Schema.String),
  timeoutMs: Schema.optional(Schema.Number)
})
export type AuthorizationRequest = typeof AuthorizationRequest.Type

export type OAuthOperations = Integrations | OAuthFlows | CatalogStore

/**
 * Runs an authorization end to end without a public callback URL: the host
 * owns the listener the provider redirects to. Only a process that can bind a
 * local port and has a human at hand can offer one.
 */
export type LocalAuthorizer = (
  input: AuthorizationRequest & { readonly onAuthorizationUrl?: (url: string) => void }
) => Effect.Effect<Connection, OAuthFlowError, Scope.Scope | OAuthOperations>

/** Where the gateway publishes its OAuth client metadata document, for servers that accept one as a client id. */
export const clientMetadataPath = "/v1/oauth/client-metadata.json"
export const oauthCallbackPath = "/v1/oauth/callback"

const trimmedOrigin = (publicUrl: string) => publicUrl.replace(/\/+$/, "")

/**
 * The client id a server that supports client ID metadata documents can use
 * without registration: only over HTTPS on a public host, and only when the
 * redirect is the callback that document lists.
 */
const metadataDocumentClientId = (
  setup: OAuthSetup,
  publicUrl: string | undefined,
  redirectUri: string
): string | undefined => {
  if (publicUrl === undefined || !setup.discovered) return undefined
  if (setup.server["client_id_metadata_document_supported"] !== true) return undefined
  const methods = setup.server.token_endpoint_auth_methods_supported
  if (methods !== undefined && !methods.includes("none")) return undefined
  const origin = trimmedOrigin(publicUrl)
  if (redirectUri !== `${origin}${oauthCallbackPath}`) return undefined
  return parseDestination(`${origin}${clientMetadataPath}`, httpsOnlyUrlPolicy)?.href
}

/**
 * A client registered for one redirect, issuer and scope set is only reused
 * for exactly those: providers match redirects exactly, and a client
 * registered for fewer scopes cannot be assumed to allow more.
 */
const registeredClientSlug = (input: {
  readonly integration: string
  readonly redirectUri: string
  readonly setup: OAuthSetup
  readonly metadataClientId: string | undefined
}) =>
  sha256Hex(
    JSON.stringify([
      input.integration,
      input.redirectUri,
      input.setup.server.issuer,
      input.metadataClientId ?? null,
      [...input.setup.scopes].sort()
    ])
  ).pipe(
    Effect.provide(webCryptoLayer),
    Effect.map((hash) => `${input.integration}-${hash.slice(0, 24)}`)
  )

export const prepareFlow = Effect.fn("OAuth.prepareFlow")(function* (
  input: AuthorizationRequest,
  redirectUri: string,
  publicUrl?: string
): Effect.fn.Return<StartedOAuthFlow, OAuthFlowError, OAuthOperations> {
  if (input.authMethod.kind !== "oauth" || input.authMethod.oauth === undefined) {
    return yield* new OAuthFlowError({
      stage: "configure",
      reason: "unsupported",
      detail: `Auth method ${input.authMethod.id} is not OAuth`
    })
  }
  const oauth = input.authMethod.oauth
  const setup = yield* oauthStep(
    "discover",
    `Could not discover how ${input.integration} authorizes`,
    discoverOAuth(oauth)
  )
  const suppliedSlug = gatewayOAuthClientSlug(input.integration, input.authMethod.template)
  const client = yield* Effect.gen(function* () {
    if (input.clientId !== undefined) {
      return yield* oauthStep(
        "register",
        `Could not record the OAuth client for ${input.integration}`,
        saveOAuthClient({
          slug: suppliedSlug,
          integration: input.integration,
          setup,
          clientId: input.clientId,
          ...whenPresent("clientSecret", input.clientSecret)
        })
      )
    }
    const supplied = yield* oauthStep(
      "register",
      `Could not read the OAuth client for ${input.integration}`,
      findOAuthClient(suppliedSlug)
    )
    if (Option.isSome(supplied)) {
      const { issuer, slug } = supplied.value
      if (!setup.discovered || issuer === undefined || issuer === setup.server.issuer) return slug
      return yield* new OAuthFlowError({
        stage: "configure",
        reason: "client_required",
        detail:
          `${input.integration} now signs in at ${setup.server.issuer}, and its OAuth client was created at ${issuer}. ` +
          `Create one at ${setup.server.issuer} with this redirect URI, and enter its client ID:\n  ${redirectUri}`
      })
    }

    const metadataClientId = metadataDocumentClientId(setup, publicUrl, redirectUri)
    const slug = yield* registeredClientSlug({ integration: input.integration, redirectUri, setup, metadataClientId })
    const saved = yield* oauthStep(
      "register",
      `Could not read the OAuth client for ${input.integration}`,
      findOAuthClient(slug)
    )
    const now = yield* Clock.currentTimeMillis
    if (Option.isSome(saved) && (saved.value.secretExpiresAt === undefined || saved.value.secretExpiresAt > now)) {
      return saved.value.slug
    }
    if (metadataClientId !== undefined) {
      return yield* oauthStep(
        "register",
        `Could not record the OAuth client for ${input.integration}`,
        saveOAuthClient({
          slug,
          integration: input.integration,
          setup,
          clientId: metadataClientId,
          tokenAuthMethod: "none"
        })
      )
    }
    const ownClientNeeded = (why: string) =>
      new OAuthFlowError({
        stage: "configure",
        reason: "client_required",
        detail: oauthSetupGuidance({ integration: input.integration, why, method: input.authMethod, redirectUri })
      })
    if (setup.server.registration_endpoint === undefined) {
      return yield* ownClientNeeded("does not support dynamic client registration")
    }
    return yield* registerOAuthClient({ slug, integration: input.integration, setup, redirectUri }).pipe(
      Effect.mapError((cause) =>
        cause instanceof OAuthError && cause.reason === "client_required"
          ? ownClientNeeded(`does not let this gateway register itself (${cause.detail})`)
          : failedStep("register", `Could not register with ${input.integration}`)(cause)
      )
    )
  })
  return yield* oauthStep(
    "start",
    `Could not start authorization for ${input.integration}`,
    startOAuthFlow({
      client,
      integration: input.integration,
      connection: input.connection,
      template: input.authMethod.template,
      redirectUri,
      scopes: setup.scopes,
      ...whenPresent("owner", input.owner)
    })
  )
})

export const startRemoteAuthorization = Effect.fn("OAuth.startRemote")(function* (
  input: AuthorizationRequest & { readonly publicUrl: string; readonly clientMetadataDocument?: boolean }
): Effect.fn.Return<StartedOAuthFlow, OAuthFlowError, OAuthOperations> {
  const origin = trimmedOrigin(input.publicUrl)
  return yield* prepareFlow(
    input,
    `${origin}${oauthCallbackPath}`,
    input.clientMetadataDocument === false ? undefined : origin
  )
})
