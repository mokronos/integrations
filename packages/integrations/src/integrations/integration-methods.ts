import { Clock, Effect, Option } from "effect"
import { whenPresent } from "@integragents/contracts"
import type { IntegrationSlug, McpProbe } from "@integragents/contracts"
import { mcpAuthMethods, openApiAuthMethods } from "../catalog/auth-methods.ts"
import { CatalogStore } from "../catalog/store.ts"
import type { ConnectionReference } from "../catalog/store.ts"
import type { StorageError } from "../errors.ts"
import { SpecCache } from "../openapi/cache.ts"
import { resolveServer } from "../openapi/compile.ts"
import { CredentialStore, oauthClientCredentialKey } from "../storage/credentials.ts"
import { toIntegration } from "./views.ts"

export interface AddMcpOptions {
  readonly endpoint: string
  readonly name: string
  readonly slug: IntegrationSlug
  readonly probe: McpProbe
}

export interface AddOpenApiOptions {
  readonly spec: string
  readonly slug: IntegrationSlug
  readonly name?: string
}

export const integrationMethods = (
  removeConnection: (reference: ConnectionReference) => Effect.Effect<void, StorageError>
) =>
  Effect.gen(function* () {
    const store = yield* CatalogStore
    const credentials = yield* CredentialStore
    const specs = yield* SpecCache

    const addMcp = Effect.fn("Integrations.addMcp")(function* (options: AddMcpOptions) {
      const now = yield* Clock.currentTimeMillis
      yield* store.putIntegration({
        slug: options.slug,
        name: options.name,
        description: options.probe.instructions ?? "",
        kind: "mcp",
        endpoint: options.endpoint,
        ...whenPresent("mcpEra", options.probe.era ?? undefined),
        displayUrl: options.endpoint,
        authMethods: mcpAuthMethods(options.probe, options.endpoint),
        createdAt: now
      })
      return options.slug
    })

    const addOpenApi = Effect.fn("Integrations.addOpenApi")(function* (options: AddOpenApiOptions) {
      const spec = yield* specs.compileUrl(options.spec)
      const now = yield* Clock.currentTimeMillis
      const name = options.name ?? Option.getOrElse(spec.title, () => new URL(options.spec).hostname)
      yield* store.putIntegration({
        slug: options.slug,
        name,
        description: Option.getOrElse(spec.description, () => ""),
        kind: "openapi",
        specSource: options.spec,
        baseUrl: resolveServer(spec, options.spec),
        displayUrl: options.spec,
        authMethods: openApiAuthMethods(spec.securitySchemes),
        createdAt: now
      })
      return options.slug
    })

    const removeIntegration = Effect.fn("Integrations.removeIntegration")(function* (slug: IntegrationSlug) {
      const connections = yield* store.listConnections({ integration: slug })
      yield* Effect.forEach(connections, (connection) =>
        removeConnection({
          owner: connection.owner,
          integration: slug,
          name: connection.name
        })
      )
      const clients = yield* store.listOAuthClients(slug)
      yield* Effect.forEach(clients, (client) =>
        credentials.remove(oauthClientCredentialKey(client.owner, client.slug))
      )
      const removed = yield* store.findIntegration(slug)
      yield* store.removeIntegration(slug)
      const source = Option.getOrUndefined(removed)?.specSource
      if (source === undefined) return
      const remaining = yield* store.listIntegrations()
      if (remaining.every((integration) => integration.specSource !== source)) yield* specs.forget(source)
    })

    return {
      listIntegrations: Effect.fn("Integrations.listIntegrations")(function* () {
        return (yield* store.listIntegrations()).map(toIntegration)
      }),
      findIntegration: Effect.fn("Integrations.findIntegration")(function* (slug: IntegrationSlug) {
        return Option.map(yield* store.findIntegration(slug), toIntegration)
      }),
      addMcp,
      addOpenApi,
      renameIntegration: store.renameIntegration,
      removeIntegration
    }
  })
