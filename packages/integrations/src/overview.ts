import { Array as Arr, Effect, Option } from "effect"
import { whenPresent } from "@integragents/contracts"
import { requiresAuthentication } from "./catalog/auth-methods.ts"
import { AuthTemplateSlug } from "./catalog/ids.ts"
import { Integrations } from "./integrations.ts"
import type { StorageError } from "./errors.ts"
import type { IntegrationOverview, Tool } from "@integragents/contracts"

interface ConnectionTools {
  readonly tools: ReadonlyArray<Tool>
  readonly error?: string
}

export const listIntegrationOverviews = Effect.fn("Integrations.listOverviews")(function* (): Effect.fn.Return<
  ReadonlyArray<IntegrationOverview>,
  StorageError,
  Integrations
> {
  const host = yield* Integrations
  const [integrations, connections] = yield* Effect.all([host.listIntegrations(), host.listConnections()])
  const overviews = yield* Effect.forEach(integrations, (integration) =>
    Effect.gen(function* () {
      const owned = connections.filter((connection) => connection.integration === integration.slug)
      const listings = yield* Effect.forEach(owned, (connection) =>
        host
          .listTools({
            integration: integration.slug,
            // Names are unique per owner only: a person's connection may share its name with the organisation's.
            owner: connection.owner,
            connection: connection.name
          })
          .pipe(
            Effect.map((tools): ConnectionTools => ({ tools })),
            Effect.catch((failure): Effect.Effect<ConnectionTools> =>
              Effect.succeed({
                tools: [],
                error: `${connection.name}: ${failure.message}`
              })
            )
          )
      )
      const savedOAuthClients = yield* Effect.forEach(
        integration.authMethods.filter((method) => method.kind === "oauth"),
        (method) =>
          host
            .savedOAuthClientId(integration.slug, AuthTemplateSlug.make(method.template))
            .pipe(Effect.map(Option.map((clientId) => ({ template: method.template, clientId }))))
      ).pipe(Effect.map(Arr.getSomes))
      const eventTypes = yield* host.listEventTypes({ integration: integration.slug })
      const errors = listings.flatMap((listing) => (listing.error === undefined ? [] : [listing.error]))
      const tools = listings
        .flatMap((listing) => listing.tools)
        .toSorted((left, right) => left.name.localeCompare(right.name))
      return {
        slug: integration.slug,
        name: integration.name,
        description: integration.description,
        kind: integration.kind,
        ...whenPresent("displayUrl", integration.displayUrl),
        requiresAuthentication: requiresAuthentication(integration.authMethods),
        authMethods: integration.authMethods,
        savedOAuthClients,
        connections: owned,
        tools,
        eventTypes,
        ...whenPresent("toolError", errors.length === 0 ? undefined : errors.join("; "))
      }
    })
  )
  return overviews.toSorted((left, right) => left.name.localeCompare(right.name))
})
