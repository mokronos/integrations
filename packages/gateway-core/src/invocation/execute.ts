import { relayableInput, unrelayableInputMessage } from "@integragents/integrations"
import type { Integrations, StorageError, ToolCallContext } from "@integragents/integrations"
import { toGatewayError } from "../errors.ts"
import { connectionOwner, ToolAddress, whenPresent, whenTrue, type CryptoServices } from "@integragents/contracts"
import type { IdempotencyKey, InputAnswer, InvocationOutcome, Json } from "@integragents/contracts"
import { DateTime, Duration, Effect } from "effect"
import type { ApprovalId, AuditApproval, Authorized, CallOrigin, ConnectionRef, ToolName } from "../domain.ts"
import { sealRound } from "./input-rounds.ts"
import type { RoundApproval } from "./input-rounds.ts"
import { newAuditId } from "../keys.ts"
import { GatewayStoreError } from "../store/index.ts"
import type { AuditStore, RecordAuditInput, SealedStateStore } from "../store/index.ts"

export const boundToolAddress = (connection: ConnectionRef, tool: ToolName): ToolAddress =>
  ToolAddress.make(`tools.${connection.integration}.${connectionOwner(connection)}.${connection.name}.${tool}`)

export const auditFor = (
  authorization: Authorized,
  outcome: RecordAuditInput["outcome"],
  message: string | null,
  argumentsValue: Json,
  retentionDays: number,
  origin: CallOrigin,
  approval?: AuditApproval
): Effect.Effect<RecordAuditInput, never, CryptoServices> =>
  Effect.all([newAuditId, DateTime.now]).pipe(
    Effect.map(([id, at]): RecordAuditInput => ({
      tenantId: authorization.profile.tenantId,
      id,
      profileId: authorization.profile.id,
      caller: origin.caller,
      authorizedBySubjectId: origin.authorizedBy,
      alias: authorization.alias,
      tool: authorization.profileTool.tool,
      connection: authorization.connection,
      decision: authorization.decision,
      ...whenPresent("approval", approval),
      outcome,
      message,
      arguments: {
        value: argumentsValue,
        expiresAt: DateTime.toDateUtc(DateTime.addDuration(at, Duration.days(retentionDays)))
      }
    }))
  )

const toolRan = (outcome: InvocationOutcome): boolean =>
  outcome.status === "succeeded" ||
  (outcome.status === "failed" && outcome.error?._tag === "ToolCallFailed" && outcome.error.mayHaveWritten)

/** Marks a write that fails once the tool has run, so that nobody is told to make the call again. */
export const savingOutcome =
  (tool: ToolName, outcome: InvocationOutcome) =>
  <A, R>(write: Effect.Effect<A, GatewayStoreError, R>): Effect.Effect<A, GatewayStoreError, R> =>
    toolRan(outcome)
      ? Effect.mapError(
          write,
          ({ operation, kind, cause }) => new GatewayStoreError({ operation, kind, cause, toolRan: tool })
        )
      : write

/** Recorded for a call whose caller went away while it ran: the upstream may or may not have acted on it. */
const cancelledByCaller = "cancelled by the caller while it ran; the tool may have acted on it"

/** How a call came to run, and the round it continues. */
export interface ExecutionRound {
  /** How the call that asked got its approval; nothing for a call that runs directly. */
  readonly approved?: RoundApproval
  /** The approval it ran under, which a host tool is told about. */
  readonly approvalId?: ApprovalId
  /** The caller's key for the call, which a host tool is told about. */
  readonly idempotencyKey?: IdempotencyKey
  /** What the caller sent, when an approver runs something else: the caller answers the tool under these. */
  readonly calledWith?: Json
  /** Whether a round of input the tool asks for goes back to the caller. */
  readonly relay?: boolean
  readonly upstream?: InputAnswer
}

export const executeAuthorized = Effect.fn("Invocation.executeAuthorized")(function* (
  dependencies: {
    readonly store: AuditStore & SealedStateStore
    readonly integrations: Integrations["Service"]
    readonly retentionDays: number
  },
  authorization: Authorized,
  argumentsValue: Json,
  origin: CallOrigin,
  round: ExecutionRound = {}
): Effect.fn.Return<
  Extract<InvocationOutcome, { status: "succeeded" | "failed" | "input-required" }>,
  GatewayStoreError | StorageError,
  CryptoServices
> {
  const tool = authorization.profileTool.tool
  const address = boundToolAddress(authorization.connection, tool)
  const approved = round.approved
  const record = (outcome: "succeeded" | "failed", message: string | null) =>
    Effect.flatMap(
      auditFor(authorization, outcome, message, argumentsValue, dependencies.retentionDays, origin, approved?.approval),
      dependencies.store.recordAudit
    )
  const context: ToolCallContext = {
    tenantId: authorization.profile.tenantId,
    profileId: authorization.profile.id,
    ...whenPresent("subject", authorization.subject),
    ...whenPresent("approvalId", round.approvalId),
    ...whenPresent("idempotencyKey", round.idempotencyKey)
  }
  const invocation = yield* Effect.result(
    dependencies.integrations
      .execute(address, argumentsValue, round.upstream, context)
      .pipe(Effect.onInterrupt(() => Effect.ignore(record("failed", cancelledByCaller))))
  )
  if (invocation._tag === "Failure") {
    const failure = invocation.failure
    if (failure._tag === "StorageError") return yield* failure
    const error = toGatewayError(failure, tool)
    const failed = { status: "failed" as const, message: error.message, error }
    yield* record("failed", error.message).pipe(savingOutcome(tool, failed))
    return failed
  }
  const execution = invocation.success
  if (execution.kind === "refused") {
    const { error, reply } = execution
    const failed = { status: "failed" as const, message: error.message, error, reply }
    yield* record("failed", error.message).pipe(savingOutcome(tool, failed))
    return failed
  }
  if (execution.kind === "complete") {
    const succeeded = {
      status: "succeeded" as const,
      result: execution.result,
      ...whenTrue(execution.attachments.length > 0, () => ({ attachments: execution.attachments })),
      ...whenPresent("reply", execution.reply)
    }
    yield* record("succeeded", approved?.message ?? null).pipe(savingOutcome(tool, succeeded))
    return succeeded
  }
  const { inputRequests, requestState } = execution.round
  if (round.relay !== true || !relayableInput(inputRequests)) {
    const message = unrelayableInputMessage(inputRequests)
    yield* record("failed", message)
    return { status: "failed", message }
  }
  return {
    status: "input-required",
    inputRequests,
    requestState: yield* sealRound(
      dependencies.store,
      { profileId: authorization.profile.id, target: address, arguments: round.calledWith ?? argumentsValue },
      { approval: approved ?? null, approvalId: round.approvalId, upstream: requestState }
    )
  }
})
