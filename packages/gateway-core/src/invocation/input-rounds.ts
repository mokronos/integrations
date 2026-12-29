import {
  ApprovalId,
  AuditApproval,
  canonicalJson,
  ProfileId,
  whenPresent,
  type CryptoServices
} from "@integragents/contracts"
import { Clock, Duration, Effect, Option, Schema } from "effect"
import { sha256Hex } from "../keys.ts"
import type { SealedStateStore } from "../store/index.ts"
import type { Json } from "@integragents/contracts"

/** Long enough for a human to answer the form a round puts to them. */
const roundLifetime = Duration.minutes(30)

/** An approved call's caller may only come back for the question long after the decision. */
const approvedRoundLifetime = Duration.days(1)

/** How a call that needed a human's approval got it, carried so later rounds neither ask again nor forget it. */
export const RoundApproval = Schema.Struct({
  approval: AuditApproval,
  message: Schema.NullOr(Schema.String)
})
export type RoundApproval = typeof RoundApproval.Type

/**
 * What a caller hands back to continue a tool's input round. It travels
 * through the caller sealed, so the caller can neither read the upstream
 * server's state nor alter which call, arguments or approval it names.
 */
const RoundState = Schema.Struct({
  profileId: ProfileId,
  /** What was called: a tool's address, or the method of a prompt or resource request. */
  target: Schema.String,
  argumentsHash: Schema.String,
  approval: Schema.NullOr(RoundApproval),
  /** The approval the answer finishes. */
  approvalId: Schema.optional(ApprovalId),
  upstream: Schema.optional(Schema.String),
  expiresAt: Schema.Number
})
type RoundState = typeof RoundState.Type

const RoundStateJson = Schema.fromJsonString(RoundState)
const encodeRoundState = Schema.encodeSync(RoundStateJson)
const decodeRoundState = Schema.decodeUnknownOption(RoundStateJson)

/** The exact call a round belongs to. */
export interface RoundCall {
  readonly profileId: ProfileId
  readonly target: string
  readonly arguments: Json
}

const argumentsHash = (value: Json): Effect.Effect<string, never, CryptoServices> => sha256Hex(canonicalJson(value))

export const sealRound = Effect.fn("InputRounds.seal")(function* (
  store: SealedStateStore,
  call: RoundCall,
  round: {
    readonly approval: RoundApproval | null
    readonly approvalId: ApprovalId | undefined
    readonly upstream: string | undefined
  }
) {
  const state: RoundState = {
    profileId: call.profileId,
    target: call.target,
    argumentsHash: yield* argumentsHash(call.arguments),
    approval: round.approval,
    ...whenPresent("approvalId", round.approvalId),
    ...whenPresent("upstream", round.upstream),
    expiresAt:
      (yield* Clock.currentTimeMillis) +
      Duration.toMillis(round.approvalId === undefined ? roundLifetime : approvedRoundLifetime)
  }
  return yield* store.sealState(encodeRoundState(state))
})

const openState = Effect.fnUntraced(function* (store: SealedStateStore, token: string, profileId: ProfileId) {
  const state = Option.flatMap(yield* store.openState(token), decodeRoundState)
  const now = yield* Clock.currentTimeMillis
  return Option.filter(state, (opened) => opened.profileId === profileId && opened.expiresAt > now)
})

/** Whether this gateway sealed the state for this profile and it is still good, whichever call it belongs to. */
export const isRoundState = (store: SealedStateStore, token: string, profileId: ProfileId): Effect.Effect<boolean> =>
  Effect.map(openState(store, token, profileId), Option.isSome)

/** A round's state, when it is still good and names exactly this call. */
export const openRound = Effect.fn("InputRounds.open")(function* (
  store: SealedStateStore,
  token: string,
  call: RoundCall
): Effect.fn.Return<Option.Option<RoundState>, never, CryptoServices> {
  const state = yield* openState(store, token, call.profileId)
  if (Option.isNone(state)) return state
  const hash = yield* argumentsHash(call.arguments)
  return Option.filter(state, (opened) => opened.target === call.target && opened.argumentsHash === hash)
})
