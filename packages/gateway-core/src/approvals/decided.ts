import { Effect } from "effect"
import type { InvocationOutcome } from "@integragents/contracts"
import { whenPresent, whenTrue } from "@integragents/contracts"
import { unrelayableInputMessage } from "@integragents/integrations"
import type { PendingApproval } from "../domain.ts"
import type { GatewayStore, SettledApproval } from "../store/index.ts"

/** What a decided call came to: its result, its failure, what it asks its caller first, or why it never ran. */
export type ApprovalOutcome = Extract<
  InvocationOutcome,
  { readonly status: "succeeded" | "failed" | "denied" | "input-required" }
>

/** The outcome a decided call hands its caller; nothing while it still waits or runs. */
export const approvalOutcome = (approval: PendingApproval): ApprovalOutcome | undefined => {
  switch (approval.status) {
    case "approved":
      if (approval.question !== null) return { status: "input-required", ...approval.question }
      return approval.error === null
        ? {
            status: "succeeded",
            result: approval.result,
            ...whenTrue(approval.attachments.length > 0, () => ({ attachments: approval.attachments })),
            ...whenPresent("reply", approval.reply)
          }
        : {
            status: "failed",
            message: approval.error,
            ...whenPresent("error", approval.failure ?? undefined),
            ...whenPresent("reply", approval.reply)
          }
    case "denied":
      return {
        status: "denied",
        reason:
          `approval ${approval.id} was denied` +
          (approval.decidedBy === null ? "" : ` by ${approval.decidedBy}`) +
          (approval.error === null ? "" : `: ${approval.error}`)
      }
    case "expired":
      return { status: "denied", reason: `approval ${approval.id} expired before a decision was recorded` }
    case "pending":
    case "executing":
      return undefined
  }
}

/** An outcome for a caller that may have nobody to put a tool's question to. */
export const outcomeFor = (outcome: ApprovalOutcome, caller: { readonly relay: boolean }): ApprovalOutcome =>
  outcome.status === "input-required" && !caller.relay
    ? { status: "failed", message: unrelayableInputMessage(outcome.inputRequests) }
    : outcome

/** Runs `notify` whenever calls stop waiting: every way to decide one goes through these store members. */
export const notifyingDecisions = (store: GatewayStore, notify: Effect.Effect<void>): GatewayStore => {
  // What follows from a decision is traced, also when the sweep that found it is not.
  const traced = notify.pipe(Effect.withTracerEnabled(true))
  const whenAny = (settled: ReadonlyArray<SettledApproval>) => (settled.length === 0 ? Effect.void : traced)
  return {
    ...store,
    settleApproval: (input) => Effect.tap(store.settleApproval(input), (settled) => (settled ? traced : Effect.void)),
    expireApprovals: (now) => Effect.tap(store.expireApprovals(now), whenAny),
    settleInterruptedApprovals: (claimedBefore, error) =>
      Effect.tap(store.settleInterruptedApprovals(claimedBefore, error), whenAny),
    cancelApprovalsForProfile: (profileId) => Effect.tap(store.cancelApprovalsForProfile(profileId), whenAny)
  }
}
