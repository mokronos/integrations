import { Clock, Effect, Option, Schema } from "effect"
import type { Integrations } from "@integragents/integrations"
import { ApprovalConflict, argumentPattern, NotFound, profileActsFor, whenPresent } from "@integragents/contracts"
import type { InvalidInput, InvocationOutcome, Json } from "@integragents/contracts"
import {
  aliasForConnection,
  ApprovalId,
  type ApprovalVerdict,
  type DecidedApproval,
  connectionSubject,
  isDelegationTemplate,
  TenantId
} from "../domain.ts"
import type { AuditApproval, Authorized, ConnectionRef, PendingApproval } from "../domain.ts"
import { invalidArguments } from "../invocation/arguments.ts"
import { boundToolAddress, executeAuthorized, savingOutcome } from "../invocation/execute.ts"
import { newApprovalRuleId } from "../keys.ts"
import type { ApprovalStore, AuditStore, GatewayStoreError, ProfileStore, SealedStateStore } from "../store/index.ts"

const ApprovalDecision = Schema.Struct({
  tenantId: TenantId,
  id: ApprovalId,
  decidedBy: Schema.NullOr(Schema.String)
})

/** The authority a frozen call was made under, if its profile could still make it. */
const frozenAuthorization = Effect.fn("Approvals.frozenAuthorization")(function* (
  store: ApprovalStore & AuditStore & ProfileStore & SealedStateStore,
  tenantId: TenantId,
  approval: PendingApproval
): Effect.fn.Return<Authorized | undefined, GatewayStoreError> {
  const profile = yield* store.findProfileById(tenantId, approval.profileId)
  if (profile === undefined || profile.revokedAt !== null) return undefined
  const profileTool = (yield* store.listProfileTools(profile.id, approval.tool)).find(
    (candidate) => aliasForConnection(candidate.connection) === approval.alias
  )
  if (profileTool === undefined) return undefined
  // On a person's own connection, the approval names its owner whoever the call was for.
  const actingFor = connectionSubject(profileTool.connection) === undefined ? approval.subject : null
  if (actingFor !== null && !profileActsFor(profile, actingFor)) return undefined
  // A delegated tool was frozen for the person the call named, and runs on their connection.
  const connection: ConnectionRef =
    isDelegationTemplate(profileTool.connection) && approval.subject !== null
      ? {
          owner: "user",
          subject: approval.subject,
          integration: profileTool.connection.integration,
          name: profileTool.connection.name
        }
      : profileTool.connection
  return {
    status: "authorized",
    profile,
    profileTool,
    alias: aliasForConnection(profileTool.connection),
    connection,
    subject: connectionSubject(connection) ?? approval.subject,
    decision: profileTool.decision
  }
})

const pendingApproval = Effect.fn("Approvals.pending")(function* (
  store: ApprovalStore & AuditStore & ProfileStore & SealedStateStore,
  input: typeof ApprovalDecision.Type
) {
  const { tenantId, id } = input
  const approval = yield* store.getApproval(tenantId, id)
  if (approval === undefined) return yield* new NotFound({ resource: "approval", id })
  if (approval.status !== "pending") {
    return yield* new ApprovalConflict({ approval: id, state: approval.status === "expired" ? "expired" : "decided" })
  }
  const now = yield* Clock.currentTimeMillis
  if (approval.expiresAt !== null && approval.expiresAt.getTime() <= now) {
    yield* store.settleApproval({
      tenantId,
      id,
      status: "expired",
      decidedBy: null,
      result: null,
      error: "expired before a decision was recorded"
    })
    return yield* new ApprovalConflict({ approval: id, state: "expired" })
  }
  return approval
})

export const denyApproval = Effect.fn("Approvals.deny")(function* (
  store: ApprovalStore & AuditStore & ProfileStore & SealedStateStore,
  input: typeof ApprovalDecision.Type & {
    /** Why, told to the caller and kept on the approval. */
    readonly reason?: string
  }
) {
  yield* pendingApproval(store, input)
  const settled = yield* store.settleApproval({
    tenantId: input.tenantId,
    id: input.id,
    decidedBy: input.decidedBy,
    status: "denied",
    result: null,
    error: input.reason ?? null
  })
  if (!settled) return yield* new ApprovalConflict({ approval: input.id, state: "decided" })
  const approval = yield* store.getApproval(input.tenantId, input.id)
  if (approval === undefined) return yield* new NotFound({ resource: "approval", id: input.id })
  return { approval }
})

/** Stores on an approval what running its call came to: a result, a failure, or a question for its caller. */
export const settleApproved = (
  store: ApprovalStore,
  decision: typeof ApprovalDecision.Type,
  outcome: Extract<InvocationOutcome, { status: "succeeded" | "failed" | "input-required" }>
) =>
  store.settleApproval({
    ...decision,
    status: "approved",
    result: outcome.status === "succeeded" ? outcome.result : null,
    ...whenPresent("attachments", outcome.status === "succeeded" ? outcome.attachments : undefined),
    error: outcome.status === "failed" ? outcome.message : null,
    ...whenPresent("failure", outcome.status === "failed" ? outcome.error : undefined),
    ...whenPresent(
      "question",
      outcome.status === "input-required"
        ? { inputRequests: outcome.inputRequests, requestState: outcome.requestState }
        : undefined
    )
  })

export const approveApproval = Effect.fn("Approvals.approve")(function* (
  dependencies: {
    readonly store: ApprovalStore & AuditStore & ProfileStore & SealedStateStore
    readonly integrations: Integrations["Service"]
    readonly retentionDays: number
  },
  input: typeof ApprovalDecision.Type & {
    /** Runs instead of the frozen arguments, once they pass the tool's input schema. Both are kept. */
    readonly arguments?: Json
    /** Why, recorded with the decision in the audit trail. */
    readonly reason?: string
  },
  approval: Extract<AuditApproval, "approved" | "approved_always"> = "approved",
  /** The caller, when it waits for this decision. Otherwise what the tool asks is kept until the caller collects it. */
  waiting?: { readonly relay: boolean }
) {
  const { store } = dependencies
  const { tenantId, id, decidedBy } = input
  const frozen = yield* pendingApproval(store, input)
  const authorization = yield* frozenAuthorization(store, tenantId, frozen)
  if (authorization === undefined) {
    yield* store.settleApproval({
      tenantId,
      id,
      status: "denied",
      decidedBy,
      result: null,
      error: "the profile lost the right to make this call while it was frozen"
    })
    return yield* new ApprovalConflict({ approval: id, state: "unauthorized" })
  }

  const edited = input.arguments
  if (edited !== undefined) {
    const described = yield* dependencies.integrations
      .describeTool(boundToolAddress(authorization.connection, authorization.profileTool.tool))
      .pipe(Effect.option)
    const invalid = Option.isSome(described)
      ? invalidArguments(described.value.inputSchema, edited, authorization.profileTool.tool)
      : undefined
    if (invalid !== undefined) return yield* invalid.error
  }

  return yield* Effect.gen(function* () {
    const claimed = yield* store.claimApproval({
      tenantId,
      id,
      decidedBy,
      ...whenPresent("editedArguments", edited)
    })
    if (!claimed) return yield* new ApprovalConflict({ approval: id, state: "decided" })
    const message =
      decidedBy === null
        ? null
        : `approved by ${decidedBy}${edited === undefined ? "" : " with edited arguments"}` +
          (input.reason === undefined ? "" : `: ${input.reason}`)
    const outcome = yield* executeAuthorized(
      dependencies,
      authorization,
      edited ?? frozen.arguments,
      { caller: frozen.caller, authorizedBy: null },
      {
        approved: { approval, message },
        approvalId: id,
        relay: waiting?.relay ?? true,
        ...whenPresent("calledWith", edited === undefined ? undefined : frozen.arguments),
        ...whenPresent("idempotencyKey", frozen.idempotencyKey)
      }
    )
    const saving = savingOutcome(authorization.profileTool.tool, outcome)
    yield* saving(settleApproved(store, { tenantId, id, decidedBy }, outcome))
    if (outcome.status === "input-required" && waiting !== undefined) yield* store.collectApproval(tenantId, id)
    const settled = yield* saving(store.getApproval(tenantId, id))
    if (settled === undefined) return yield* new NotFound({ resource: "approval", id })
    return { approval: settled, outcome }
  }).pipe(Effect.uninterruptible)
})

/**
 * Saves "always approve" for the calls being approved: what they all agree on
 * is pinned, what differs between them is left open.
 */
const rememberApproval = Effect.fn("Approvals.remember")(function* (
  store: ApprovalStore & AuditStore & ProfileStore & SealedStateStore,
  input: { readonly tenantId: TenantId; readonly ids: ReadonlyArray<ApprovalId>; readonly decidedBy: string | null }
) {
  const approvals: Array<PendingApproval> = []
  for (const id of input.ids) {
    const approval = yield* store.getApproval(input.tenantId, id)
    if (approval?.status === "pending") approvals.push(approval)
  }
  const [first] = approvals
  if (first === undefined) return yield* new ApprovalConflict({ state: "none-waiting" })
  if (
    approvals.some(
      (approval) =>
        approval.profileId !== first.profileId || approval.alias !== first.alias || approval.tool !== first.tool
    )
  ) {
    return yield* new ApprovalConflict({ state: "mixed" })
  }
  const authorization = yield* frozenAuthorization(store, input.tenantId, first)
  if (authorization === undefined) return yield* new ApprovalConflict({ approval: first.id, state: "unauthorized" })
  return yield* store.createApprovalRule({
    id: yield* newApprovalRuleId,
    profileId: authorization.profile.id,
    connection: authorization.profileTool.connection,
    tool: authorization.profileTool.tool,
    pattern: argumentPattern(approvals.map((approval) => approval.arguments)),
    createdBy: input.decidedBy
  })
})

/**
 * A decision by the human the call is waiting on, recorded the way the
 * dashboard records one. An approved call runs here; when it asks for input
 * the caller can relay, the round comes back for the caller at once.
 */
export const decideWaitingApproval = Effect.fn("Approvals.decideWaiting")(function* (
  dependencies: Parameters<typeof approveApproval>[0],
  input: {
    readonly tenantId: TenantId
    readonly id: ApprovalId
    readonly verdict: ApprovalVerdict
    readonly decidedBy: string | null
    readonly remember: boolean
    readonly relay: boolean
  }
) {
  const decision = { tenantId: input.tenantId, id: input.id, decidedBy: input.decidedBy }
  if (input.verdict === "deny") {
    yield* denyApproval(dependencies.store, decision)
    return undefined
  }
  const rule = input.remember
    ? yield* rememberApproval(dependencies.store, {
        tenantId: input.tenantId,
        ids: [input.id],
        decidedBy: input.decidedBy
      })
    : undefined
  const { outcome } = yield* approveApproval(
    dependencies,
    decision,
    rule === undefined ? "approved" : "approved_always",
    { relay: input.relay }
  )
  return outcome
})

const refusedDecision = (id: ApprovalId, failure: ApprovalConflict | InvalidInput | NotFound): DecidedApproval => ({
  id,
  status: "refused",
  error: failure.message,
  failure
})

/** One decision applied to many calls; a call that cannot be decided is reported, not fatal. */
export const decideApprovals = Effect.fn("Approvals.decideMany")(function* (
  dependencies: Parameters<typeof approveApproval>[0],
  input: {
    readonly tenantId: TenantId
    readonly ids: ReadonlyArray<ApprovalId>
    readonly verdict: ApprovalVerdict
    readonly decidedBy: string | null
    readonly remember: boolean
  }
) {
  const rule =
    input.remember && input.verdict === "approve" ? yield* rememberApproval(dependencies.store, input) : undefined
  const results = yield* Effect.forEach(
    new Set(input.ids),
    (id) => {
      const decision = { tenantId: input.tenantId, id, decidedBy: input.decidedBy }
      const decided =
        input.verdict === "approve"
          ? Effect.map(
              approveApproval(dependencies, decision, rule === undefined ? "approved" : "approved_always"),
              ({ approval }) => approval
            )
          : Effect.map(denyApproval(dependencies.store, decision), ({ approval }) => approval)
      return decided.pipe(
        Effect.map((approval): DecidedApproval => ({ id, status: "decided", approval })),
        Effect.catchTags({
          NotFound: (failure) => Effect.succeed(refusedDecision(id, failure)),
          ApprovalConflict: (failure) => Effect.succeed(refusedDecision(id, failure)),
          InvalidInput: (failure) => Effect.succeed(refusedDecision(id, failure))
        })
      )
    },
    { concurrency: 4 }
  )
  return { results, ...whenPresent("rule", rule) }
})
