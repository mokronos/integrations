import { Effect, Option, Schema } from "effect"
import { InvalidInput, whenPresent } from "@integragents/contracts"
import type { DiscoveryFailed } from "@integragents/contracts"
import { requiresAuthentication } from "./catalog/auth-methods.ts"
import { classify } from "./classify.ts"
import type { McpClient } from "./mcp/client.ts"
import type { SpecCache } from "./openapi/cache.ts"

type ClassifyServices = McpClient | SpecCache
import { Integrations } from "./integrations.ts"
import { AuthTemplateSlug } from "./catalog/ids.ts"
import type { IntegrationFailure } from "./integrations.ts"
import type { StorageError } from "./errors.ts"
import {
  ConnectionName,
  EndpointClassification,
  IntegrationSlug,
  type DiscoverIntegrationsOptions,
  type Integration,
  type IntegrationDiscovery
} from "@integragents/contracts"

export const installClassified = Effect.fn("Integrations.install")(function* (
  classification: EndpointClassification
): Effect.fn.Return<Integration, IntegrationFailure, Integrations> {
  const host = yield* Integrations
  const decoded = yield* Schema.decodeUnknownEffect(EndpointClassification)(classification).pipe(
    Effect.mapError(
      (cause) =>
        new InvalidInput({
          field: "classification",
          problem: `Could not read the endpoint classification: ${String(cause)}`
        })
    )
  )
  const slug = IntegrationSlug.make(decoded.slug)
  const existing = yield* host.findIntegration(slug)
  if (Option.isSome(existing)) {
    if (existing.value.displayUrl !== undefined && existing.value.displayUrl !== decoded.endpoint) {
      return yield* new InvalidInput({
        field: "slug",
        problem:
          `${decoded.slug} is already installed and points at ${existing.value.displayUrl}. ` +
          `Discover this URL under a different name.`
      })
    }
    return existing.value
  }

  if (decoded.kind === "mcp") {
    yield* host.addMcp({ endpoint: decoded.endpoint, name: decoded.name, slug, probe: decoded.probe })
  } else {
    yield* host.addOpenApi({ spec: decoded.endpoint, slug, name: decoded.name })
  }

  const installed = yield* host.findIntegration(slug)
  if (Option.isNone(installed)) {
    return yield* new InvalidInput({
      field: "slug",
      problem: `The catalog did not persist integration ${decoded.slug}`
    })
  }
  return installed.value
})

const named = (
  classification: EndpointClassification,
  options: DiscoverIntegrationsOptions
): EndpointClassification => ({
  ...classification,
  ...whenPresent("name", options.name),
  ...whenPresent("slug", options.slug)
})

/** The classification under its own slug, or a numbered one when another endpoint holds that. */
const underFreeSlug = Effect.fn("Integrations.underFreeSlug")(function* (
  classification: EndpointClassification
): Effect.fn.Return<EndpointClassification, StorageError, Integrations> {
  const host = yield* Integrations
  const holders = new Map((yield* host.listIntegrations()).map((held) => [String(held.slug), held.displayUrl]))
  const usable = (slug: string) =>
    !holders.has(slug) || (holders.get(slug) ?? classification.endpoint) === classification.endpoint
  if (usable(classification.slug)) return classification
  let suffix = 2
  while (!usable(`${classification.slug}_${suffix}`)) suffix += 1
  return { ...classification, slug: `${classification.slug}_${suffix}` }
})

const ensureConnection = Effect.fn("Integrations.ensureConnection")(function* (
  integration: Integration,
  connectionName: ConnectionName
): Effect.fn.Return<boolean, IntegrationFailure, Integrations> {
  const host = yield* Integrations
  const existing = yield* host.listConnections({ integration: integration.slug })
  if (existing.some((connection) => connection.name === connectionName)) return true

  const noAuth = integration.authMethods.find((method) => method.kind === "none")
  if (noAuth === undefined && integration.authMethods.length > 0) return false
  yield* host.createConnection({
    owner: "org",
    integration: integration.slug,
    name: connectionName,
    template: AuthTemplateSlug.make(noAuth?.template ?? "none"),
    value: ""
  })
  return true
})

export const provisionIntegration = Effect.fn("Integrations.provision")(function* (
  url: string,
  options: DiscoverIntegrationsOptions = {}
): Effect.fn.Return<IntegrationDiscovery, IntegrationFailure | DiscoveryFailed, Integrations | ClassifyServices> {
  const host = yield* Integrations
  const described = named(yield* classify(url), options)
  const classification = options.slug === undefined ? yield* underFreeSlug(described) : described
  const integration = yield* installClassified(classification)
  const connectionName = ConnectionName.make(options.connection ?? "default")
  const connected = yield* ensureConnection(integration, connectionName)
  return {
    url,
    classification,
    integration,
    requiresAuthentication: requiresAuthentication(integration.authMethods),
    authMethods: integration.authMethods,
    tools: connected ? yield* host.toolSummaries({ integration: integration.slug, connection: connectionName }) : []
  }
})
