import { AgentApi } from "@integragents/client"
import type { GatewayTransport } from "@integragents/client"
import { HttpApiClient } from "effect/http-api"
import { ApprovalId, briefApproval, longestApprovalWaitSeconds, PendingApproval } from "@integragents/contracts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { requireSaved, saveFiles } from "../blobs.ts"
import { jsonOutput, withNext, writeStdoutLine } from "../output.ts"
import { gatewayTask } from "../tasks.ts"
import { outFlag, reportQuestions } from "./invocation.ts"
import { verboseFlag } from "./listing.ts"

const encodeApproval = Schema.encodeSync(PendingApproval)

const isUndecided = (approval: PendingApproval): boolean =>
  approval.status === "pending" || approval.status === "executing"

/** The approval once the call has run or was refused, or as it stands when `seconds` are over. */
const readApproval = Effect.fn("Cli.readApproval")(function* (
  client: GatewayTransport,
  id: ApprovalId,
  seconds: number
) {
  const approval = yield* HttpApiClient.endpoint(AgentApi, { ...client, group: "delegated", endpoint: "approval" })
  const read = (wait: number) => approval({ params: { id }, query: { wait } })
  let left = seconds
  let current = yield* read(Math.min(left, longestApprovalWaitSeconds))
  while (isUndecided(current) && left > longestApprovalWaitSeconds) {
    left -= longestApprovalWaitSeconds
    current = yield* read(Math.min(left, longestApprovalWaitSeconds))
  }
  return current
})

export const approvalCommand = Command.make(
  "approval",
  {
    id: Argument.String("approval-id").pipe(Argument.withSchema(ApprovalId)),
    wait: Flag.Boolean("wait").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Return once a human has decided and the call has run, instead of at once")
    ),
    timeout: Flag.Int("timeout").pipe(
      Flag.withDefault(110),
      Flag.withDescription("With --wait: after this many seconds, answer that the call is still pending (default: 110)")
    ),
    out: outFlag(),
    verbose: verboseFlag()
  },
  ({ id, wait, timeout, out, verbose }) =>
    gatewayTask((client) =>
      Effect.gen(function* () {
        const approval = yield* readApproval(client, id, wait ? timeout : 0)
        const { unsaved, ...files } = yield* saveFiles(client, approval, Option.getOrUndefined(out))
        return { approval: { ...approval, ...files }, unsaved }
      })
    ).pipe(
      Effect.flatMap(({ approval, unsaved }) => {
        if (approval.question !== null) return reportQuestions(approval, approval.question, verbose)
        return writeStdoutLine(
          jsonOutput(
            withNext(
              verbose ? encodeApproval(approval) : briefApproval(approval),
              isUndecided(approval) ? `i approval ${id} --wait` : undefined
            ),
            verbose
          )
        ).pipe(Effect.andThen(requireSaved(unsaved)))
      })
    )
).pipe(Command.withDescription("Read one frozen invocation, as the caller that proposed it"))
