import { whenPresent } from "@integragents/contracts"
import { Integrations, listIntegrationOverviews, searchIntegrations } from "@integragents/integrations"
import { httpsOnlyUrlPolicy, parseDestination } from "@integragents/integrations"
import { Cause, Effect } from "effect"
import { NotFound, NotImplemented } from "@integragents/contracts"
import { HttpServerRequest } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { clientMetadataPath, pageIntegration, providerRefusalOf, GatewayStoreService } from "@integragents/gateway-core"
import type { FailurePage } from "@integragents/gateway-core"
import { GatewayApi } from "../api.ts"
import { browserPageResponse } from "../browser-page.ts"
import { listIntegrationSkills } from "../skills.ts"
import { callerProfileId, callerSubject, requireTenant } from "../identity.ts"
import { GatewayConfig } from "../services.ts"
import { OAuthFlowSessions } from "@integragents/gateway-core"
import { capture, currentTraceId, undeclaredFailure } from "../observability.ts"
import {
  asCallerFailure,
  connectWithCredentials,
  discoverIntegration,
  knownToTenant,
  removeConnectionByName,
  tenantConnections,
  requireIntegration,
  requireSlug,
  startOAuthConnection
} from "../operations.ts"

const requireProvisioner = Effect.all({ tenantId: requireTenant, profileId: callerProfileId, subject: callerSubject })

export const ProvisioningLayer = HttpApiBuilder.group(GatewayApi, "provisioning", (handlers) =>
  Effect.gen(function* () {
    const store = yield* GatewayStoreService
    const integrations = yield* Integrations
    const oauth = yield* OAuthFlowSessions
    const config = yield* GatewayConfig
    return handlers
      .handle("listIntegrations", () =>
        Effect.gen(function* () {
          const overviews = yield* capture(listIntegrationOverviews())
          const known = yield* knownToTenant(
            yield* requireTenant,
            overviews.flatMap(({ connections }) => connections)
          )
          return {
            integrations: overviews.map((overview) => ({
              ...overview,
              connections: overview.connections.filter(known)
            })),
            ...whenPresent("oauthCallbackUrl", config.oauthCallbackUrl?.())
          }
        })
      )
      .handle("discover", (request) =>
        Effect.gen(function* () {
          const provisioner = yield* requireProvisioner
          return yield* asCallerFailure(
            discoverIntegration(provisioner, request.payload.url, {
              ...whenPresent("slug", request.payload.slug),
              ...whenPresent("name", request.payload.name)
            })
          )
        })
      )
      .handle("renameIntegration", (request) =>
        Effect.gen(function* () {
          const integration = yield* requireIntegration(request.params["slug"])
          const { name } = request.payload
          yield* capture(integrations.renameIntegration(integration.slug, name))
          return { ...integration, name }
        })
      )
      .handle("integrationTools", (request) =>
        Effect.gen(function* () {
          const slug = yield* requireSlug(request.params["slug"])
          return { tools: yield* capture(integrations.toolSummaries({ integration: slug })) }
        })
      )
      .handle("integrationSkills", (request) => listIntegrationSkills(request.params["slug"]))
      .handle("describeTool", (request) =>
        Effect.gen(function* () {
          const slug = yield* requireSlug(request.params["slug"])
          return yield* asCallerFailure(
            integrations.describeTool({
              integration: slug,
              name: request.params["tool"],
              ...whenPresent("owner", request.query["owner"]),
              ...whenPresent("connection", request.query["connection"])
            })
          )
        })
      )
      .handle("registrySearch", (request) =>
        asCallerFailure(
          searchIntegrations(
            {
              q: request.query["q"],
              limit: request.query["limit"]
            },
            whenPresent("registryUrl", config.registryUrl)
          )
        )
      )
      .handle("listConnections", () =>
        Effect.gen(function* () {
          const subject = (yield* callerSubject) ?? null
          return { connections: yield* tenantConnections(yield* requireTenant), subject }
        })
      )
      .handle("connect", (request) =>
        Effect.gen(function* () {
          const provisioner = yield* requireProvisioner
          return yield* asCallerFailure(
            connectWithCredentials(provisioner, request.payload),
            request.payload.integration
          )
        })
      )
      .handle("startOAuth", (request) =>
        Effect.gen(function* () {
          const provisioner = yield* requireProvisioner
          return yield* startOAuthConnection(provisioner, request.payload)
        })
      )
      .handle("oauthSession", (request) =>
        Effect.gen(function* () {
          const session = yield* capture(oauth.get(request.params["id"]))
          if (session === undefined) return yield* new NotFound({ resource: "oauth-session", id: request.params["id"] })
          return session
        })
      )
      .handle("provideOAuthClient", (request) =>
        Effect.gen(function* () {
          const secret = request.payload.clientSecret?.trim()
          const resumed = yield* asCallerFailure(
            oauth.provideClient(request.params["id"], {
              clientId: request.payload.clientId.trim(),
              ...whenPresent("clientSecret", secret === undefined || secret.length === 0 ? undefined : secret)
            })
          )
          if (resumed === undefined) return yield* new NotFound({ resource: "oauth-session", id: request.params["id"] })
          return resumed
        })
      )
      .handle("oauthClientMetadata", () =>
        Effect.gen(function* () {
          const callback = config.oauthCallbackUrl?.()
          const origin = callback === undefined ? undefined : URL.parse(callback)?.origin
          const clientId =
            origin === undefined
              ? undefined
              : parseDestination(`${origin}${clientMetadataPath}`, httpsOnlyUrlPolicy)?.href
          if (clientId === undefined || callback === undefined) {
            return yield* new NotImplemented({
              feature: "OAuth client metadata (the gateway has no public HTTPS address)"
            })
          }
          return {
            client_id: clientId,
            client_name: "integrations gateway",
            redirect_uris: [callback],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none" as const
          }
        })
      )
      .handle("oauthCallback", (request) =>
        Effect.gen(function* () {
          const traceId = yield* currentTraceId
          const provider = providerRefusalOf(request.query)
          const failed = (
            status: number,
            content: Omit<FailurePage, "outcome" | "flow" | "traceId" | "provider"> & { readonly flow?: string }
          ) =>
            browserPageResponse(status, {
              outcome: "failure",
              flow: "Connecting an integration with OAuth",
              traceId,
              provider,
              ...content
            })
          const state = request.query["state"]
          if (state === undefined) {
            return failed(400, {
              title: "Authorization failed",
              message:
                provider?.description ?? provider?.error ?? "The provider did not return a usable authorization code."
            })
          }
          const raw = yield* HttpServerRequest.HttpServerRequest
          const completed = yield* Effect.result(
            oauth.completeByState(state, new URL(raw.url, "http://callback").searchParams)
          )
          if (completed._tag === "Failure") {
            return failed(500, {
              title: "Authorization failed",
              message: "The gateway could not record the authorization.",
              error: yield* undeclaredFailure(Cause.fail(completed.failure))
            })
          }
          const session = completed.success
          if (session === undefined) {
            return failed(
              400,
              provider === undefined
                ? {
                    title: "Unknown authorization",
                    message:
                      "This callback does not match any authorization in progress. Return to the terminal or dashboard and start again."
                  }
                : { title: "Authorization refused", message: provider.description ?? provider.error }
            )
          }
          const integration = yield* pageIntegration(session.integration)
          if (session.state.status === "failed") {
            return failed(400, {
              integration,
              title: provider === undefined ? "Authorization failed" : "Authorization refused",
              message: provider?.description ?? provider?.error ?? session.state.message,
              flow: `Connecting ${session.integration} (connection "${session.connection}") with OAuth`,
              ...whenPresent("error", session.state.error)
            })
          }
          return browserPageResponse(200, {
            outcome: "success",
            integration,
            title: `${integration.name} connected`,
            message: "You can close this window and return to the terminal or dashboard."
          })
        })
      )
      .handle("removeIntegration", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const { slug } = yield* requireIntegration(request.params["slug"])
          const owned = yield* capture(integrations.listConnections({ integration: slug }))
          const held = yield* capture(store.listProfileConnections(tenantId))
          yield* Effect.forEach(
            held.filter((connection) => connection.integration === slug),
            (connection) => capture(store.removeProfileConnection(tenantId, connection))
          )
          yield* capture(integrations.removeIntegration(slug))
          return {
            removed: true as const,
            integration: slug,
            connections: owned.map((connection) => connection.name)
          }
        })
      )
      .handle("removeConnection", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          return yield* removeConnectionByName(tenantId, {
            owner: request.query["owner"],
            integration: request.params["integration"],
            name: request.params["name"]
          })
        })
      )
  })
)
