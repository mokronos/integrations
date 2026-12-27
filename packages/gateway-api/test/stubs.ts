import { Context, Effect, Layer, Option } from "effect"
import { NotFound } from "@integragents/contracts"
import type { OAuthSessions } from "@integragents/gateway-core"
import {
  BlobStore,
  CatalogStore,
  Integrations,
  McpClient,
  OAuthFlows,
  OpenApiInvoker,
  SpecCache
} from "@integragents/integrations"
import type { IntegrationServices } from "@integragents/integrations"

export const idleOAuthSessions: OAuthSessions = {
  start: () => Effect.die(new Error("not used")),
  provideClient: () => Effect.sync((): undefined => undefined),
  get: () => Effect.sync((): undefined => undefined),
  latest: () => Effect.succeed(undefined),
  authorizeByState: () => Effect.sync((): undefined => undefined),
  captureTools: (session) => Effect.succeed(session),
  completeByState: () => Effect.sync((): undefined => undefined),
  stop: () => Effect.void
}

export const stubIntegrationsContext = (
  overrides: Partial<Integrations["Service"]> = {},
  reading: {
    readonly catalog?: Partial<CatalogStore["Service"]>
    readonly mcp?: Partial<McpClient["Service"]>
    readonly specs?: Partial<SpecCache["Service"]>
    readonly flows?: Partial<OAuthFlows["Service"]>
    readonly blobs?: BlobStore["Service"]
  } = {}
): Context.Context<IntegrationServices> =>
  Layer.mergeAll(
    Layer.mock(Integrations, {
      listIntegrations: () => Effect.succeed([]),
      findIntegration: () => Effect.succeed(Option.none()),
      savedOAuthClientId: () => Effect.succeed(Option.none()),
      listConnections: () => Effect.succeed([]),
      refreshDueConnections: () => Effect.succeed([]),
      recompileOpenApiTools: () => Effect.void,
      toolSummaries: () => Effect.succeed([]),
      offeredToolSummaries: () => Effect.succeed([]),
      listTools: () => Effect.succeed([]),
      describeTools: () => Effect.succeed([]),
      describeTool: (target) => Effect.fail(new NotFound({ resource: "tool", id: String(target) })),
      listResources: () => Effect.succeed([]),
      listSkills: () => Effect.succeed([]),
      getSkill: () => Effect.succeed(Option.none()),
      listEventTypes: () => Effect.succeed([]),
      ...overrides
    }),
    Layer.mock(CatalogStore, {
      scheduleToolRefresh: () => Effect.void,
      connectionsDueForRefresh: () => Effect.succeed([]),
      connectionsFromOtherBuilds: () => Effect.succeed([]),
      ...reading.catalog
    }),
    Layer.mock(BlobStore, reading.blobs ?? {}),
    Layer.mock(McpClient, reading.mcp ?? {}),
    Layer.mock(SpecCache, reading.specs ?? {}),
    Layer.mock(OpenApiInvoker, {}),
    Layer.mock(OAuthFlows, reading.flows ?? {})
  ).pipe(Layer.build, Effect.scoped, Effect.runSync)
