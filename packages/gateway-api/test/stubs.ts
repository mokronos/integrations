import { Context, Effect, Option } from "effect"
import { NotFound } from "@integragents/contracts"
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

export const stubIntegrations = (overrides: Partial<Integrations["Service"]> = {}): Integrations["Service"] => ({
  listIntegrations: () => Effect.succeed([]),
  findIntegration: () => Effect.succeed(Option.none()),
  addMcp: dies("addMcp"),
  addOpenApi: dies("addOpenApi"),
  renameIntegration: dies("renameIntegration"),
  removeIntegration: dies("removeIntegration"),
  createConnection: dies("createConnection"),
  savedOAuthClientId: () => Effect.succeed(Option.none()),
  listConnections: () => Effect.succeed([]),
  removeConnection: dies("removeConnection"),
  refreshConnection: dies("refreshConnection"),
  refreshDueConnections: () => Effect.succeed([]),
  recompileOpenApiTools: () => Effect.void,
  registerHostIntegration: dies("registerHostIntegration"),
  toolSummaries: () => Effect.succeed([]),
  offeredToolSummaries: () => Effect.succeed([]),
  listTools: () => Effect.succeed([]),
  describeTools: () => Effect.succeed([]),
  describeTool: (target) => Effect.fail(new NotFound({ resource: "tool", id: String(target) })),
  execute: dies("execute"),
  listResources: () => Effect.succeed([]),
  readResource: dies("readResource"),
  listSkills: () => Effect.succeed([]),
  getSkill: () => Effect.succeed(Option.none()),
  listEventTypes: () => Effect.succeed([]),
  pollEvents: dies("pollEvents"),
  subscribeEvents: dies("subscribeEvents"),
  unsubscribeEvents: dies("unsubscribeEvents"),
  ...overrides
})

const dies = (member: string) => () =>
  Effect.die(new Error(`stubIntegrations: ${member} is not stubbed for these tests`))

export const catalogStoreFake = (overrides: Partial<CatalogStore["Service"]> = {}): CatalogStore["Service"] => ({
  ...catalogStore,
  putConnection: () => Effect.void,
  findOAuthClient: () => Effect.succeed(Option.none()),
  ...overrides
})

const catalogStore: CatalogStore["Service"] = {
  revision: () => 0,
  listIntegrations: dies("CatalogStore.listIntegrations"),
  findIntegration: dies("CatalogStore.findIntegration"),
  putIntegration: dies("CatalogStore.putIntegration"),
  renameIntegration: dies("CatalogStore.renameIntegration"),
  removeIntegration: dies("CatalogStore.removeIntegration"),
  listConnections: dies("CatalogStore.listConnections"),
  putConnection: dies("CatalogStore.putConnection"),
  removeConnection: dies("CatalogStore.removeConnection"),
  requireReconnect: dies("CatalogStore.requireReconnect"),
  scheduleToolRefresh: () => Effect.void,
  connectionsDueForRefresh: () => Effect.succeed([]),
  connectionsFromOtherBuilds: () => Effect.succeed([]),
  listOAuthClients: dies("CatalogStore.listOAuthClients"),
  findOAuthClient: dies("CatalogStore.findOAuthClient"),
  putOAuthClient: dies("CatalogStore.putOAuthClient"),
  removeOAuthClient: dies("CatalogStore.removeOAuthClient"),
  requireReconnectThrough: dies("CatalogStore.requireReconnectThrough"),
  putOAuthFlow: dies("CatalogStore.putOAuthFlow"),
  takeOAuthFlow: dies("CatalogStore.takeOAuthFlow"),
  listTools: dies("CatalogStore.listTools"),
  listToolListings: dies("CatalogStore.listToolListings"),
  listOfferedToolListings: dies("CatalogStore.listOfferedToolListings"),
  findTool: dies("CatalogStore.findTool"),
  findTools: dies("CatalogStore.findTools"),
  replaceTools: dies("CatalogStore.replaceTools"),
  listEventTypes: dies("CatalogStore.listEventTypes"),
  replaceEventTypes: dies("CatalogStore.replaceEventTypes"),
  findSpecDocument: dies("CatalogStore.findSpecDocument"),
  putSpecDocument: dies("CatalogStore.putSpecDocument"),
  removeSpecDocument: dies("CatalogStore.removeSpecDocument")
}

const stubBlobStore: BlobStore["Service"] = {
  write: dies("BlobStore.write"),
  readAll: dies("BlobStore.readAll"),
  readPrefix: dies("BlobStore.readPrefix"),
  open: dies("BlobStore.open"),
  discard: dies("BlobStore.discard"),
  expire: dies("BlobStore.expire")
}

export const stubIntegrationsContext = (
  overrides: Partial<Integrations["Service"]> = {},
  reading: {
    readonly mcp?: Partial<McpClient["Service"]>
    readonly specs?: Partial<SpecCache["Service"]>
    readonly blobs?: BlobStore["Service"]
  } = {}
): Context.Context<IntegrationServices> =>
  Context.empty().pipe(
    Context.add(Integrations, stubIntegrations(overrides)),
    Context.add(BlobStore, reading.blobs ?? stubBlobStore),
    Context.add(McpClient, {
      probe: dies("McpClient.probe"),
      listTools: dies("McpClient.listTools"),
      listResources: dies("McpClient.listResources"),
      readResource: dies("McpClient.readResource"),
      listSkills: dies("McpClient.listSkills"),
      getSkill: dies("McpClient.getSkill"),
      listEvents: dies("McpClient.listEvents"),
      pollEvents: dies("McpClient.pollEvents"),
      subscribeEvents: dies("McpClient.subscribeEvents"),
      unsubscribeEvents: dies("McpClient.unsubscribeEvents"),
      callTool: dies("McpClient.callTool"),
      ...reading.mcp
    }),
    Context.add(SpecCache, {
      load: dies("SpecCache.load"),
      compileUrl: dies("SpecCache.compileUrl"),
      forget: dies("SpecCache.forget"),
      ...reading.specs
    }),
    Context.add(OpenApiInvoker, { call: dies("OpenApiInvoker.call") }),
    Context.add(OAuthFlows, {
      discover: dies("OAuthFlows.discover"),
      discoverResource: dies("OAuthFlows.discoverResource"),
      registerClient: dies("OAuthFlows.registerClient"),
      saveClient: dies("OAuthFlows.saveClient"),
      removeClient: dies("OAuthFlows.removeClient"),
      start: dies("OAuthFlows.start"),
      complete: dies("OAuthFlows.complete"),
      standing: dies("OAuthFlows.standing"),
      accessToken: dies("OAuthFlows.accessToken")
    }),
    Context.add(CatalogStore, catalogStore)
  )
