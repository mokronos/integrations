import { Array as Arr, Effect, Option, Result } from "effect"
import { whenPresent } from "@integragents/contracts"
import { requiresAuthentication } from "./catalog/auth-methods.ts"
import { AuthTemplateSlug } from "./catalog/ids.ts"
import { Integrations } from "./integrations.ts"
import type { StorageError } from "./errors.ts"
import type { IntegrationOverview } from "@integragents/contracts"

export const listIntegrationOverviews = Effect.fn("Integrations.listOverviews")(function* (): Effect.fn.Return<
  ReadonlyArray<IntegrationOverview>,
  StorageError,
  Integrations
> {
  const host = yield* Integrations
  const [integrations, connections, listed, eventTypes] = yield* Effect.all(
    [
      host.listIntegrations(),
      host.listConnections(),
      Effect.result(host.offeredToolSummaries()),
      host.listEventTypes()
    ],
    { concurrency: "unbounded" }
  )
  const toolsOf = Arr.groupBy(
    Result.getOrElse(listed, () => []),
    (tool) => tool.integration
  )
  const eventTypesOf = Arr.groupBy(eventTypes, (eventType) => eventType.integration)
  const overviews = yield* Effect.forEach(integrations, (integration) =>
    Effect.gen(function* () {
      const owned = connections.filter((connection) => connection.integration === integration.slug)
      const savedOAuthClients = yield* Effect.forEach(
        integration.authMethods.filter((method) => method.kind === "oauth"),
        (method) =>
          host
            .savedOAuthClientId(integration.slug, AuthTemplateSlug.make(method.template))
            .pipe(Effect.map(Option.map((clientId) => ({ template: method.template, clientId }))))
      ).pipe(Effect.map(Arr.getSomes))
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
        tools: (toolsOf[integration.slug] ?? []).toSorted((left, right) => left.name.localeCompare(right.name)),
        eventTypes: eventTypesOf[integration.slug] ?? [],
        ...whenPresent("toolError", Result.isFailure(listed) ? listed.failure.message : undefined)
      }
    })
  )
  return overviews.toSorted((left, right) => left.name.localeCompare(right.name))
})
