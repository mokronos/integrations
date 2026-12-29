import { Effect, Option, Schema } from "effect"
import { connectionAddress } from "@integragents/contracts"
import type { ConnectionName, ConnectionOwner, IntegrationSlug } from "@integragents/contracts"
import { StorageError } from "../errors.ts"
import type { McpToolDefinition } from "../mcp/client.ts"
import { normalizeOutputSchema } from "../mcp/result.ts"
import type { HostToolDefinition } from "../host-tools.ts"
import { ToolListing } from "../tool.ts"
import type { Tool as IntegrationTool } from "../tool.ts"

interface CaptureTarget {
  readonly owner: ConnectionOwner
  readonly integration: IntegrationSlug
  readonly connection: ConnectionName
}

/** What an upstream says of a tool, before a connection has it. */
export type ToolDescription = Omit<IntegrationTool, keyof CaptureTarget | "address" | "capturedAt">

const record = (
  target: CaptureTarget,
  capturedAt: number,
  tool: ToolDescription
): Effect.Effect<IntegrationTool, StorageError> =>
  Schema.decodeUnknownEffect(ToolListing)({
    ...tool,
    ...target,
    address: `${connectionAddress(target)}.${tool.name}`,
    capturedAt
  }).pipe(
    Effect.map((listing) => ({ ...listing, inputSchema: tool.inputSchema, outputSchema: tool.outputSchema })),
    Effect.mapError((cause) => new StorageError({ message: `Could not capture tool ${tool.name}`, cause }))
  )

/** The tools the catalog can hold: one an upstream describes in a way it cannot costs only itself. */
export const captureTools = (
  target: CaptureTarget,
  tools: ReadonlyArray<ToolDescription>,
  capturedAt: number
): Effect.Effect<ReadonlyArray<IntegrationTool>> =>
  Effect.map(
    Effect.forEach(tools, (tool) =>
      record(target, capturedAt, tool).pipe(
        Effect.tapError((failure) => Effect.logWarning(`Left out a tool: ${failure.message}`)),
        Effect.option
      )
    ),
    (captured) => captured.flatMap(Option.toArray)
  )

export const describeMcpTools = (definitions: ReadonlyArray<McpToolDefinition>): ReadonlyArray<ToolDescription> => {
  const taken = new Set<string>()
  return definitions.flatMap((definition) => {
    if (taken.has(definition.name)) return []
    taken.add(definition.name)
    const readOnly = definition.annotations?.readOnlyHint === true
    // MCP's own defaults: a tool that writes may destroy, and is not safe to repeat, unless it says otherwise.
    return {
      name: definition.name,
      title: definition.title ?? definition.annotations?.title,
      description: definition.description ?? "",
      readOnly,
      destructive: !readOnly && definition.annotations?.destructiveHint !== false,
      idempotent: readOnly || definition.annotations?.idempotentHint === true,
      openWorld: definition.annotations?.openWorldHint !== false,
      icons: definition.icons,
      meta: definition._meta,
      inputSchema: definition.inputSchema,
      outputSchema: definition.outputSchema === undefined ? undefined : normalizeOutputSchema(definition.outputSchema),
      call: { kind: "mcp", tool: definition.name }
    }
  })
}

export const captureHostTools = (
  target: CaptureTarget,
  definitions: ReadonlyArray<HostToolDefinition>,
  capturedAt: number
): Effect.Effect<ReadonlyArray<IntegrationTool>, StorageError> =>
  Effect.forEach(definitions, (definition) => {
    const readOnly = definition.readOnly === true
    return record(target, capturedAt, {
      name: definition.name,
      description: definition.description,
      readOnly,
      destructive: definition.destructive ?? !readOnly,
      idempotent: definition.idempotent ?? readOnly,
      openWorld: definition.openWorld ?? true,
      inputSchema: definition.inputSchema,
      outputSchema: definition.outputSchema,
      call: { kind: "host", handler: definition.handler ?? definition.name }
    })
  })
