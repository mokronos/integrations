import {
  Alias,
  AuditOutcome,
  DecidedApprovalStatus,
  ListedApproval,
  NonNegativeInt,
  PositiveInt,
  ProfileId,
  ToolName,
  whenPresent,
  whenTrue
} from "@integragents/contracts"
import { Effect, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import type { Window } from "../output.ts"
import { jsonOutput, page, writeStdoutLine } from "../output.ts"
import { controlPlaneTask } from "../control-plane.ts"
import { limitFlag, listing, offsetFlag, sortedBy, verboseFlag, window } from "./listing.ts"

const encodeListed = Schema.encodeSync(ListedApproval)

const decodePageQuery = Schema.decodeEffect(Schema.Struct({ limit: PositiveInt, offset: NonNegativeInt }))

const waitingApprovals = Effect.fn("Cli.waitingApprovals")(function* (shown: Window, verbose: boolean) {
  const { approvals } = yield* controlPlaneTask((api) => api.administrative.listApprovals())
  yield* listing(page(approvals, shown), {
    key: "approvals",
    verbose,
    next: "A person approves or denies these in the dashboard: i gateway dashboard",
    row: encodeListed
  })
})

const decidedApprovals = Effect.fn("Cli.decidedApprovals")(function* (
  status: DecidedApprovalStatus | "decided",
  shown: Window,
  verbose: boolean
) {
  const { approvals, total, limit, offset } = yield* controlPlaneTask((api) =>
    Effect.flatMap(decodePageQuery({ limit: shown.limit ?? 50, offset: shown.offset ?? 0 }), (query) =>
      api.administrative.listDecidedApprovals({
        query: { ...query, ...whenPresent("status", status === "decided" ? undefined : status) }
      })
    )
  )
  const read = offset + approvals.length
  yield* listing(
    { items: approvals, count: total, limit, offset },
    {
      key: "approvals",
      verbose,
      ...whenTrue(read < total, () => ({
        next: `i gateway approvals --status ${status} --limit ${limit} --offset ${read}`
      })),
      row: encodeListed
    }
  )
})

export const approvalsCommand = Command.make(
  "approvals",
  {
    status: Flag.Literals("status", ["pending", "decided", ...DecidedApprovalStatus.literals]).pipe(
      Flag.withDefault("pending"),
      Flag.withDescription("Which calls to list; `decided` is every one that no longer waits (default: pending)")
    ),
    limit: limitFlag("every pending call, or 50 decided ones"),
    offset: offsetFlag(),
    verbose: verboseFlag()
  },
  ({ status, limit, offset, verbose }) =>
    status === "pending"
      ? waitingApprovals(window(limit, offset), verbose)
      : decidedApprovals(status, window(limit, offset), verbose)
).pipe(Command.withDescription("List the frozen invocations that await a decision, or with --status the decided ones"))

export const auditCommand = Command.make(
  "audit",
  {
    limit: Flag.Int("limit").pipe(Flag.withDefault(50), Flag.withDescription("How many records to read (default: 50)")),
    offset: offsetFlag(),
    profile: Flag.String("profile").pipe(
      Flag.withSchema(ProfileId),
      Flag.optional,
      Flag.withDescription("Only this profile id")
    ),
    alias: Flag.String("alias").pipe(Flag.withSchema(Alias), Flag.optional, Flag.withDescription("Only this alias")),
    tool: Flag.String("tool").pipe(Flag.withSchema(ToolName), Flag.optional, Flag.withDescription("Only this tool")),
    outcome: Flag.Literals("outcome", AuditOutcome.literals).pipe(
      Flag.optional,
      Flag.withDescription("Only this outcome")
    ),
    since: Flag.String("since").pipe(
      Flag.withSchema(Schema.DateFromString),
      Flag.optional,
      Flag.withDescription("Only records at or after this time (ISO 8601)")
    ),
    verbose: verboseFlag()
  },
  (options) =>
    controlPlaneTask((api) =>
      Effect.flatMap(
        decodePageQuery({ limit: options.limit, offset: Option.getOrElse(options.offset, () => 0) }),
        (query) =>
          api.administrative.audit({
            query: {
              ...query,
              ...whenPresent("profileId", Option.getOrUndefined(options.profile)),
              ...whenPresent("alias", Option.getOrUndefined(options.alias)),
              ...whenPresent("tool", Option.getOrUndefined(options.tool)),
              ...whenPresent("outcome", Option.getOrUndefined(options.outcome)),
              ...whenPresent("since", Option.getOrUndefined(options.since))
            }
          })
      )
    ).pipe(
      Effect.flatMap(({ records, total, offset }) =>
        writeStdoutLine(jsonOutput({ records, count: total, showing: records.length, offset }, options.verbose))
      )
    )
).pipe(Command.withDescription("Read the gateway's audit trail"))

export const driftCommand = Command.make(
  "drift",
  {
    integration: Argument.String("integration").pipe(Argument.optional),
    limit: limitFlag(),
    offset: offsetFlag(),
    verbose: verboseFlag()
  },
  ({ integration, limit, offset, verbose }) =>
    controlPlaneTask((api) =>
      api.administrative.refreshDrift({ query: whenPresent("integration", Option.getOrUndefined(integration)) })
    ).pipe(
      Effect.flatMap(({ reports }) => {
        const baselines = reports.filter(({ baseline }) => baseline)
        const entries = sortedBy(
          reports.flatMap((report) => report.entries),
          (entry) => `${entry.integration} ${entry.tool}`
        )
        const baselineNote =
          baselines.length === 0
            ? undefined
            : `Recorded a baseline for ${baselines
                .map((report) => report.integration)
                .join(", ")}; drift is reported from the next refresh.`
        return listing(page(entries, window(limit, offset)), {
          key: "drift",
          verbose,
          extra: {
            checked: reports.length,
            ...whenPresent("baseline", baselineNote)
          },
          row: (entry) => entry
        })
      })
    )
).pipe(
  Command.withDescription("Re-read tools and report what a vendor added, removed, or reshaped since the last sync")
)

export const maintenanceCommand = Command.make("maintenance", {}, () =>
  controlPlaneTask((api) => api.administrative.maintenance()).pipe(
    Effect.flatMap((report) => writeStdoutLine(jsonOutput(report, false)))
  )
).pipe(Command.withDescription("Run the sweep the gateway runs on a clock: expire frozen calls and aged-out arguments"))
