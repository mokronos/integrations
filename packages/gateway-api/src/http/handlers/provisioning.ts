import { whenPresent, whenPresentMap } from "@integragents/contracts"
import { Integrations, listIntegrationOverviews, searchIntegrations } from "@integragents/integrations"
import { httpsOnlyUrlPolicy, parseDestination } from "@integragents/integrations"
import type { IntegrationServices } from "@integragents/integrations"
import { Cause, Effect, Option } from "effect"
import { GatewayFailure, NotFound, NotImplemented } from "@integragents/contracts"
import type { GatewayError } from "@integragents/contracts"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { ConnectionName } from "@integragents/contracts"
import {
  clientMetadataPath,
  connectionRefOf,
  forgetConnection,
  oauthBrowserPage,
  pageIntegration,
  providerRefusalOf,
  GatewayStoreService
} from "@integragents/gateway-core"
import type { BrowserPage, PageIntegration } from "@integragents/gateway-core"
import { GatewayApi } from "../api.ts"
import { listIntegrationSkills } from "../skills.ts"
import { callerProfileId, requireTenant } from "../authority.ts"
import { GatewayConfig } from "../services.ts"
import { OAuthFlowSessions } from "@integragents/gateway-core"
import { capture, currentTraceId, traceIdFor } from "../observability.ts"
import {
  asCallerFailure,
  connectWithCredentials,
  discoverIntegration,
  removeConnectionByName,
  requireSlug,
  startOAuthConnection,
  validateReference
} from "../operations.ts"

const page = (status: number, content: BrowserPage): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(oauthBrowserPage(content), {
    status,
    contentType: "text/html; charset=utf-8",
    headers: { "cache-control": "no-store" }
  })

const requireProvisioner = Effect.all({ tenantId: requireTenant, profileId: callerProfileId })

export const ProvisioningLayer = HttpApiBuilder.group(GatewayApi, "provisioning", (handlers) =>
  Effect.gen(function* () {
    const store = yield* GatewayStoreService
    const integrations = yield* Integrations
    const integrationServices = yield* Effect.context<IntegrationServices>()
    const oauth = yield* OAuthFlowSessions
    const config = yield* GatewayConfig
    return handlers
      .handle("listIntegrations", () =>
        Effect.gen(function* () {
          const integrations = yield* capture(listIntegrationOverviews().pipe(Effect.provide(integrationServices)))
          return {
            integrations,
            ...whenPresentMap("oauthCallbackUrl", config.oauthCallbackUrl?.(), (url) => url)
          }
        })
      )
      .handle("discover", (request) =>
        Effect.gen(function* () {
          const provisioner = yield* requireProvisioner
          return yield* asCallerFailure(
            discoverIntegration(provisioner, request.payload.url, {
              ...whenPresent("connection", request.payload.connection),
              ...whenPresent("slug", request.payload.slug),
              ...whenPresent("name", request.payload.name)
            }).pipe(Effect.provide(integrationServices))
          )
        })
      )
      .handle("renameIntegration", (request) =>
        Effect.gen(function* () {
          const slug = yield* requireSlug(request.params["slug"])
          const found = yield* capture(integrations.findIntegration(slug))
          if (Option.isNone(found)) return yield* new NotFound({ resource: "integration", id: slug })
          yield* capture(integrations.renameIntegration(slug, request.payload.name))
          const renamed = yield* capture(integrations.findIntegration(slug))
          if (Option.isNone(renamed)) return yield* new NotFound({ resource: "integration", id: slug })
          return renamed.value
        })
      )
      .handle("integrationTools", (request) =>
        Effect.gen(function* () {
          const slug = yield* requireSlug(request.params["slug"])
          return { tools: yield* capture(integrations.toolSummaries({ integration: slug })) }
        })
      )
      .handle("integrationSkills", (request) =>
        Effect.flatMap(requireSlug(request.params["slug"]), listIntegrationSkills)
      )
      .handle("describeTool", (request) =>
        Effect.gen(function* () {
          const slug = yield* requireSlug(request.params["slug"])
          return yield* asCallerFailure(
            integrations.describeTool({
              integration: slug,
              name: request.params["tool"],
              ...whenPresent("owner", request.query["owner"]),
              ...whenPresentMap("connection", request.query["connection"], (c) => ConnectionName.make(c))
            })
          )
        })
      )
      .handle("registrySearch", (request) =>
        asCallerFailure(
          searchIntegrations(
            {
              q: request.query["q"],
              limit: request.query["limit"],
              ...whenPresentMap("kind", request.query["kind"], (k) => k)
            },
            whenPresent("registryUrl", config.registryUrl)
          )
        )
      )
      .handle("validate", (request) =>
        Effect.gen(function* () {
          return yield* validateReference(yield* callerProfileId, request.payload.node, request.payload.live ?? true)
        })
      )
      .handle("listConnections", () =>
        Effect.map(capture(integrations.listConnections()), (connections) => ({ connections }))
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
          return yield* asCallerFailure(startOAuthConnection(provisioner, request.payload), request.payload.integration)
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
            content: {
              readonly title: string
              readonly message: string
              readonly flow?: string
              readonly error?: GatewayError
              readonly integration?: PageIntegration
            }
          ) =>
            page(status, {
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
              error: new GatewayFailure({ traceId: yield* traceIdFor(Cause.fail(completed.failure)) })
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
          const integration = yield* pageIntegration(session.integration).pipe(
            Effect.provideService(Integrations, integrations)
          )
          if (session.state.status === "failed") {
            return failed(400, {
              integration,
              title: provider === undefined ? "Authorization failed" : "Authorization refused",
              message: provider?.description ?? provider?.error ?? session.state.message,
              flow: `Connecting ${session.integration} (connection "${session.connection}") with OAuth`,
              ...whenPresent("error", session.state.error)
            })
          }
          return page(200, {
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
          const slug = yield* requireSlug(request.params["slug"])
          const found = yield* capture(integrations.findIntegration(slug))
          if (Option.isNone(found)) return yield* new NotFound({ resource: "integration", id: slug })
          const connections = yield* capture(integrations.listConnections())
          const owned = connections.filter((connection) => connection.integration === slug)
          yield* Effect.forEach(owned, (connection) =>
            forgetConnection({
              store,
              tenantId,
              connection: connectionRefOf(connection.owner, slug, connection.name)
            }).pipe(capture)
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
