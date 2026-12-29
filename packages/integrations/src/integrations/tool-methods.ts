import { Clock, Effect, Option, Predicate } from "effect"
import {
  InvalidInput,
  NotFound,
  OAuthScopeRequired,
  parseToolAddress,
  ToolCallFailed,
  ToolGone,
  ToolName,
  whenPresent,
  whenPresentMap
} from "@integragents/contracts"
import type { ToolCallFailure } from "@integragents/contracts"
import type {
  Attachment,
  ConnectionName,
  ConnectionOwner,
  InputAnswer,
  InputRound,
  IntegrationSlug,
  Json,
  ToolAddress,
  ToolReply
} from "@integragents/contracts"
import { CatalogStore } from "../catalog/store.ts"
import type { ConnectionRecord, ConnectionReference, IntegrationRecord, ToolFilter } from "../catalog/store.ts"
import { InvocationError } from "../errors.ts"
import type { StorageError } from "../errors.ts"
import { HostToolError, HostTools } from "../host-tools.ts"
import type { ToolCallContext } from "../host-tools.ts"
import { McpClient } from "../mcp/client.ts"
import { normalizeToolResult } from "../mcp/result.ts"
import { declinedInputNote } from "../mcp/unrelayable-input.ts"
import { OpenApiInvoker } from "../openapi/invoke.ts"
import { BlobStore } from "../storage/blobs.ts"
import type { ResolvedCredential } from "../openapi/invoke.ts"
import { mcpCredential, requireMcpServer } from "./access.ts"
import type { ConnectionAccess, IntegrationFailure } from "./access.ts"
import { toTool, toToolSummary } from "./views.ts"

/** A tool call's outcome: its result, or a round of input the tool needs first. */
export type ToolExecution =
  | {
      readonly kind: "complete"
      readonly result: Json
      readonly attachments: ReadonlyArray<Attachment>
      readonly reply?: ToolReply
    }
  /** The tool ran and said it failed, with the answer its server gave. */
  | { readonly kind: "refused"; readonly error: InvalidInput | ToolCallFailed; readonly reply: ToolReply }
  | { readonly kind: "input-required"; readonly round: InputRound }

export interface ToolTarget {
  readonly integration: IntegrationSlug
  readonly name: string
  readonly owner?: ConnectionOwner
  readonly connection?: ConnectionName
}

const upstreamReason = (status: number | undefined): ToolCallFailure => {
  if (status === 401) return "unauthorized"
  if (status === 403) return "forbidden"
  if (status === 429) return "rate_limited"
  if (status !== undefined && status >= 500) return "unavailable"
  return "rejected"
}

/** The upstream may have acted on a request that failed this way; it did not on one it refused. */
const mayHaveActed = (reason: ToolCallFailure): boolean =>
  reason === "network" || reason === "timeout" || reason === "unavailable" || reason === "protocol"

const argumentIssues = (names: ReadonlyArray<string> | undefined, message: string) =>
  (names ?? []).map((name) => ({ path: name, message }))

/** An `InvocationError` as callers receive it, for a tool that may write unless it is `readOnly`. */
const fromInvocationError = (
  failure: InvocationError,
  tool: { readonly name: string; readonly readOnly: boolean }
): InvalidInput | ToolCallFailed => {
  switch (failure.code) {
    case "unknown_argument":
      return new InvalidInput({
        field: "arguments",
        problem: failure.detail,
        issues: argumentIssues(failure.arguments, "is not an argument of this tool")
      })
    case "missing_argument":
      return new InvalidInput({
        field: "arguments",
        problem: failure.detail,
        issues: argumentIssues(failure.arguments, "is required")
      })
    case "invalid_argument":
      return new InvalidInput({
        field: "arguments",
        problem: failure.detail,
        issues: argumentIssues(failure.arguments, "cannot be used in the path")
      })
    case "network":
    case "timeout":
    case "tool_error":
      return callFailed(tool, failure.code, failure.detail)
    case "upstream_status":
      return callFailed(tool, upstreamReason(failure.status), failure.detail, failure.status, failure.upstreamError)
  }
}

const callFailed = (
  tool: { readonly name: string; readonly readOnly: boolean },
  reason: ToolCallFailure,
  detail: string,
  status?: number,
  upstreamError?: Json
): ToolCallFailed =>
  new ToolCallFailed({
    tool: tool.name,
    reason,
    detail,
    ...whenPresent("upstreamStatus", status),
    ...whenPresent("upstreamError", upstreamError),
    mayHaveWritten: !tool.readOnly && mayHaveActed(reason)
  })

/** A tool's own failure with something the gateway knows about it added at the end. */
const withNote = (failed: InvocationError, note: string): InvocationError =>
  new InvocationError({
    code: failed.code,
    detail: `${failed.detail}. ${note}`,
    ...whenPresentMap("reply", failed.reply, (reply) => ({
      ...reply,
      content: [...reply.content, { type: "text" as const, text: note }]
    }))
  })

/** What a call can fail with before `asCallFailure` tells it the way callers read it. */
type AttemptFailure = IntegrationFailure | InvocationError | HostToolError

/** A failure of the call itself, told the way every caller of a tool reads it. */
const asCallFailure =
  (tool: {
    readonly name: string
    readonly readOnly: boolean
    readonly integration: IntegrationSlug
    readonly connection: ConnectionName
  }) =>
  (failure: AttemptFailure): IntegrationFailure => {
    switch (failure._tag) {
      case "InvocationError":
        return fromInvocationError(failure, tool)
      case "McpError":
        return failure.requiredScopes === undefined
          ? callFailed(tool, failure.reason, failure.detail, failure.status)
          : new OAuthScopeRequired({
              integration: tool.integration,
              connection: tool.connection,
              scopes: failure.requiredScopes
            })
      case "HostToolError":
        return callFailed(tool, "tool_error", failure.message)
      default:
        return failure
    }
  }

export const toolMethods = (
  access: ConnectionAccess,
  refreshStaleTools: (references: ReadonlyArray<ConnectionReference>) => Effect.Effect<void, StorageError>
) =>
  Effect.gen(function* () {
    const store = yield* CatalogStore
    const mcp = yield* McpClient
    const invoker = yield* OpenApiInvoker
    const blobs = yield* BlobStore
    const hostTools = yield* Effect.serviceOption(HostTools)
    const { requireIntegration, requireConnection, withCredential } = access

    const listTools = Effect.fn("Integrations.listTools")(function* (filter: ToolFilter = {}) {
      const records = yield* store.listTools(filter)
      return records.map(toTool)
    })

    const toolSummaries = Effect.fn("Integrations.toolSummaries")(function* (filter: ToolFilter = {}) {
      const records = yield* store.listToolListings(filter)
      return records.map(toToolSummary)
    })

    const offeredToolSummaries = Effect.fn("Integrations.offeredToolSummaries")(function* () {
      const records = yield* store.listOfferedToolListings()
      return records.map(toToolSummary)
    })

    const describeTools = Effect.fn("Integrations.describeTools")(function* (addresses: ReadonlyArray<ToolAddress>) {
      const records = yield* store.findTools(addresses)
      return records.map(toTool)
    })

    const addressOf = Effect.fnUntraced(function* (target: ToolTarget) {
      const candidates = yield* store.listToolListings({
        integration: target.integration,
        ...whenPresent("owner", target.owner),
        ...whenPresent("connection", target.connection)
      })
      const match = candidates.find((candidate) => candidate.name === target.name)
      if (match !== undefined) return match.address
      return yield* new NotFound({ resource: "tool", id: `${target.integration}/${target.name}` })
    })

    /** Why the catalog has no such tool: the connection's server dropped it, or there never was one. */
    const missingTool = Effect.fn("Integrations.missingTool")(function* (address: ToolAddress) {
      const parsed = Option.getOrUndefined(parseToolAddress(address))
      const siblings = parsed === undefined ? [] : yield* store.listTools(parsed)
      return parsed === undefined || siblings.length === 0
        ? new NotFound({ resource: "tool", id: address })
        : new ToolGone({
            integration: parsed.integration,
            tool: parsed.tool,
            offered: siblings.map((sibling) => sibling.name)
          })
    })

    const describeTool = Effect.fn("Integrations.describeTool")(function* (target: ToolAddress | ToolTarget) {
      const address = Predicate.isString(target) ? target : yield* addressOf(target)
      const found = yield* store.findTool(address)
      if (Option.isNone(found)) return yield* Effect.flatMap(missingTool(address), Effect.fail)
      return toTool(found.value)
    })

    /** Servers word an unknown tool as they like, so a refusal naming the tool is checked against their list. */
    const orGone = Effect.fn("Integrations.orGone")(function* (
      failed: InvocationError,
      tool: string,
      integration: IntegrationRecord,
      connection: ConnectionRecord,
      credential: Option.Option<ResolvedCredential>
    ) {
      if (failed.code !== "tool_error" || !failed.detail.includes(tool)) return failed
      const listed = yield* Effect.option(
        mcp.listTools(yield* requireMcpServer(integration), mcpCredential(credential))
      )
      if (Option.isNone(listed) || listed.value.tools.some(({ name }) => name === tool)) return failed
      yield* store.scheduleToolRefresh(connection, yield* Clock.currentTimeMillis)
      return new ToolGone({
        integration: integration.slug,
        tool,
        offered: listed.value.tools.map(({ name }) => name)
      })
    })

    const execute = Effect.fn("Integrations.execute")(function* (
      address: ToolAddress,
      input: Json,
      answer?: InputAnswer,
      context: ToolCallContext = {}
    ): Effect.fn.Return<ToolExecution, IntegrationFailure> {
      const found = yield* store.findTool(address)
      if (Option.isNone(found)) return yield* Effect.flatMap(missingTool(address), Effect.fail)
      const tool = found.value
      const call = tool.call
      return yield* Effect.gen(function* (): Effect.fn.Return<ToolExecution, AttemptFailure> {
        if (call.kind === "host") {
          if (Option.isNone(hostTools)) {
            return yield* new HostToolError({
              handler: call.handler,
              detail: `${tool.integration} is run by its host, and no executor for host tools is installed`
            })
          }
          const result = yield* hostTools.value.execute({
            address,
            integration: tool.integration,
            connection: tool.connection,
            tool: ToolName.make(tool.name),
            handler: call.handler,
            arguments: input,
            context
          })
          return { kind: "complete", result, attachments: [] }
        }
        const integration = yield* requireIntegration(tool.integration)
        const connection = yield* requireConnection({
          owner: tool.owner,
          integration: tool.integration,
          name: tool.connection
        })
        const run = (credential: Option.Option<ResolvedCredential>) =>
          Effect.gen(function* (): Effect.fn.Return<ToolExecution, IntegrationFailure | InvocationError> {
            if (call.kind === "mcp") {
              const called = yield* mcp.callTool(
                yield* requireMcpServer(integration),
                mcpCredential(credential),
                { name: call.tool, inputSchema: tool.inputSchema },
                input,
                answer
              )
              if (called.toolsChanged) yield* store.scheduleToolRefresh(connection, yield* Clock.currentTimeMillis)
              if (called.kind === "input-required") return { kind: called.kind, round: called.round }
              const normalized = yield* normalizeToolResult(tool.name, called.result).pipe(
                Effect.provideService(BlobStore, blobs),
                Effect.mapError((failed) =>
                  called.declined.length === 0 || failed._tag !== "InvocationError"
                    ? failed
                    : withNote(failed, declinedInputNote(called.declined))
                ),
                Effect.catchTag("InvocationError", (failed) =>
                  Effect.flatMap(orGone(failed, call.tool, integration, connection, credential), Effect.fail)
                )
              )
              return { kind: "complete", ...normalized }
            }

            // The document may base a single operation somewhere other than the
            // integration, so what it declared for this one wins.
            const server = call.server ?? integration.baseUrl
            if (server === undefined) {
              return yield* new InvalidInput({
                field: "integration",
                problem: `${integration.slug} records no server to call`
              })
            }
            const result = yield* invoker.call({
              integration: integration.name,
              call,
              tool: tool.name,
              server,
              input,
              credential
            })
            return { kind: "complete", result, attachments: [] }
          })

        const running = withCredential(integration, connection, run)
        if (call.kind !== "mcp") return yield* running
        // A session that lists once and then calls for hours still hears of changes this way.
        return yield* Effect.ensuring(running, Effect.ignore(refreshStaleTools([connection]), { log: "Warn" }))
      }).pipe(
        Effect.catchTag("InvocationError", (failed) =>
          failed.reply === undefined
            ? Effect.fail(failed)
            : Effect.succeed<ToolExecution>({
                kind: "refused",
                error: fromInvocationError(failed, tool),
                reply: failed.reply
              })
        ),
        Effect.mapError(asCallFailure(tool))
      )
    })

    return { toolSummaries, offeredToolSummaries, listTools, describeTool, describeTools, execute }
  })
