import { Effect, Option } from "effect"
import type { ResourceContents, ResourceEntry, SkillEntry } from "@integragents/contracts"
import type { ConnectionReference } from "../catalog/store.ts"
import { McpClient } from "../mcp/client.ts"
import type { ConnectionAccess, IntegrationFailure } from "./access.ts"

/**
 * A connection's resources, read from its MCP server with the connection's
 * own credential. Other kinds of integration serve none.
 */
export const resourceMethods = (access: ConnectionAccess) =>
  Effect.gen(function* () {
    const mcp = yield* McpClient
    const { requireIntegration, withMcpServer } = access

    const listResources = Effect.fn("Integrations.listResources")(function* (
      reference: ConnectionReference
    ): Effect.fn.Return<ReadonlyArray<ResourceEntry>, IntegrationFailure> {
      const integration = yield* requireIntegration(reference.integration)
      if (integration.kind !== "mcp") return []
      return yield* withMcpServer(integration, reference, mcp.listResources)
    })

    const readResource = Effect.fn("Integrations.readResource")(function* (
      reference: ConnectionReference,
      uri: string
    ): Effect.fn.Return<ReadonlyArray<ResourceContents>, IntegrationFailure> {
      const integration = yield* requireIntegration(reference.integration)
      return yield* withMcpServer(integration, reference, (server, credential) =>
        mcp.readResource(server, credential, uri)
      )
    })

    const listSkills = Effect.fn("Integrations.listSkills")(function* (
      reference: ConnectionReference
    ): Effect.fn.Return<ReadonlyArray<SkillEntry>, IntegrationFailure> {
      const integration = yield* requireIntegration(reference.integration)
      if (integration.kind !== "mcp") return []
      return yield* withMcpServer(integration, reference, mcp.listSkills)
    })

    const getSkill = Effect.fn("Integrations.getSkill")(function* (
      reference: ConnectionReference,
      uri: string
    ): Effect.fn.Return<Option.Option<SkillEntry>, IntegrationFailure> {
      const integration = yield* requireIntegration(reference.integration)
      if (integration.kind !== "mcp") return Option.none()
      return yield* withMcpServer(integration, reference, (server, credential) => mcp.getSkill(server, credential, uri))
    })

    return { listResources, readResource, listSkills, getSkill }
  })
