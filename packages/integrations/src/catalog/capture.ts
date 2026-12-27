import { Effect, Option, Schema } from "effect"
import {
  connectionAddress,
  ConnectionName,
  IntegrationSlug,
  ConnectionOwner,
  whenPresent
} from "@integragents/contracts"
import type { ToolIcon, ToolMeta } from "@integragents/contracts"
import { StorageError } from "../errors.ts"
import type { McpToolDefinition } from "../mcp/client.ts"
import { normalizeOutputSchema } from "../mcp/result.ts"
import type { HostToolDefinition } from "../host-tools.ts"
import type { CompiledSpec } from "../openapi/compile.ts"
import { ToolListing } from "../tool.ts"
import type { Tool as IntegrationTool, ToolCall } from "../tool.ts"

export interface CaptureTarget {
  readonly owner: ConnectionOwner
  readonly integration: IntegrationSlug
  readonly connection: ConnectionName
}

const record = (
  target: CaptureTarget,
  capturedAt: number,
  tool: {
    readonly name: string
    readonly title?: string | undefined
    readonly description: string
    readonly readOnly: boolean
    readonly destructive: boolean
    readonly idempotent: boolean
    readonly openWorld: boolean
    readonly icons?: ReadonlyArray<ToolIcon> | undefined
    readonly meta?: ToolMeta | undefined
    readonly inputSchema?: typeof Schema.Json.Type
    readonly outputSchema?: typeof Schema.Json.Type
    readonly call: ToolCall
  }
): Effect.Effect<IntegrationTool, StorageError> =>
  Schema.decodeUnknownEffect(ToolListing)({
    address: `${connectionAddress(target)}.${tool.name}`,
    owner: target.owner,
    integration: target.integration,
    connection: target.connection,
    name: tool.name,
    ...whenPresent("title", tool.title),
    description: tool.description,
    readOnly: tool.readOnly,
    destructive: tool.destructive,
    idempotent: tool.idempotent,
    openWorld: tool.openWorld,
    ...whenPresent("icons", tool.icons),
    ...whenPresent("meta", tool.meta),
    call: tool.call,
    capturedAt
  }).pipe(
    Effect.map((listing) => ({
      ...listing,
      ...whenPresent("inputSchema", tool.inputSchema),
      ...whenPresent("outputSchema", tool.outputSchema)
    })),
    Effect.mapError((cause) => new StorageError({ message: `Could not capture tool ${tool.name}`, cause }))
  )

/** The tools the catalog can hold: one an upstream describes in a way it cannot costs only itself. */
const holdable = (
  captures: ReadonlyArray<Effect.Effect<IntegrationTool, StorageError>>
): Effect.Effect<ReadonlyArray<IntegrationTool>> =>
  Effect.map(
    Effect.forEach(captures, (capture) =>
      capture.pipe(
        Effect.tapError((failure) => Effect.logWarning(`Left out a tool: ${failure.message}`)),
        Effect.option
      )
    ),
    (tools) => tools.flatMap(Option.toArray)
  )

export const captureMcpTools = (
  target: CaptureTarget,
  definitions: ReadonlyArray<McpToolDefinition>,
  capturedAt: number
): Effect.Effect<ReadonlyArray<IntegrationTool>> => {
  const taken = new Set<string>()
  const captures = definitions.flatMap((definition) => {
    if (taken.has(definition.name)) return []
    taken.add(definition.name)
    const readOnly = definition.annotations?.readOnlyHint === true
    // MCP's own defaults: a tool that writes may destroy, and is not safe to repeat, unless it says otherwise.
    return record(target, capturedAt, {
      name: definition.name,
      title: definition.title ?? definition.annotations?.title,
      description: definition.description ?? "",
      readOnly,
      destructive: !readOnly && definition.annotations?.destructiveHint !== false,
      idempotent: readOnly || definition.annotations?.idempotentHint === true,
      openWorld: definition.annotations?.openWorldHint !== false,
      icons: definition.icons,
      meta: definition._meta,
      ...whenPresent("inputSchema", definition.inputSchema),
      ...whenPresent(
        "outputSchema",
        definition.outputSchema === undefined ? undefined : normalizeOutputSchema(definition.outputSchema)
      ),
      call: { kind: "mcp", tool: definition.name }
    })
  })
  return holdable(captures)
}

const idempotentMethods = new Set(["put", "delete"])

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
      ...whenPresent("inputSchema", definition.inputSchema),
      ...whenPresent("outputSchema", definition.outputSchema),
      call: { kind: "host", handler: definition.handler ?? definition.name }
    })
  })

export const captureOpenApiTools = (
  target: CaptureTarget,
  spec: CompiledSpec,
  capturedAt: number
): Effect.Effect<ReadonlyArray<IntegrationTool>> =>
  holdable(
    spec.operations.map((operation) =>
      record(target, capturedAt, {
        name: operation.name,
        title: Option.getOrUndefined(operation.summary),
        description: Option.getOrElse(operation.description, () => Option.getOrElse(operation.summary, () => "")),
        readOnly: operation.readOnly,
        // HTTP says what repeating a method does; it says nothing about what a write destroys, so every write may.
        destructive: !operation.readOnly,
        idempotent: operation.readOnly || idempotentMethods.has(operation.method),
        openWorld: true,
        inputSchema: operation.inputSchema,
        ...whenPresent("outputSchema", Option.getOrUndefined(operation.outputSchema)),
        call: {
          kind: "http",
          method: operation.method,
          path: operation.path,
          parameters: operation.parameters,
          locations: operation.locations,
          ...whenPresent("contentType", Option.getOrUndefined(operation.contentType)),
          ...whenPresent("encoding", Option.getOrUndefined(operation.encoding)),
          ...whenPresent("bodyProperty", Option.getOrUndefined(operation.bodyProperty)),
          ...whenPresent("server", Option.getOrUndefined(operation.server))
        }
      })
    )
  )
