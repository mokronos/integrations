import { AgentApi } from "@integragents/client"
import { HttpApiClient } from "effect/http-api"
import type { GatewayTransport } from "@integragents/client"
import {
  ApprovalId,
  briefApproval,
  DecidedApprovalStatus,
  longestApprovalWaitSeconds,
  PendingApproval,
  whenPresent,
  whenTrue
} from "@integragents/contracts"
import { Effect, Option, Predicate, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { requireSaved, saveFiles } from "../blobs.ts"
import { cliError } from "../connection.ts"
import type { Page, Window } from "../output.ts"
import { jsonOutput, page, pageFields, withNext, writeStdoutLine } from "../output.ts"
import { controlPlaneTask, gatewayTask } from "../tasks.ts"
import { outFlag, reportQuestions } from "./invocation.ts"

const verboseFlag = () =>
  Flag.Boolean("verbose").pipe(
    Flag.withDefault(false),
    Flag.withAlias("v"),
    Flag.withDescription("Show complete objects, pretty-printed")
  )

const limitFlag = (byDefault = "all of them") =>
  Flag.Int("limit").pipe(Flag.optional, Flag.withDescription(`Return at most this many rows (default: ${byDefault})`))

const offsetFlag = () =>
  Flag.Int("offset").pipe(
    Flag.optional,
    Flag.withDescription("Skip this many rows. Listings are ordered, so a window is stable")
  )

const window = (limit: Option.Option<number>, offset: Option.Option<number>): Window => ({
  limit: Option.getOrUndefined(limit),
  offset: Option.getOrUndefined(offset)
})

const JsonObject = Schema.Record(Schema.String, Schema.Json)
const JsonArray = Schema.Array(Schema.Json)
const decodeDecidedPage = Schema.decodeUnknownEffect(
  Schema.Struct({
    approvals: Schema.Array(JsonObject),
    total: Schema.Number,
    limit: Schema.Number,
    offset: Schema.Number
  })
)

const record = <A>(value: A | undefined): Record<string, typeof Schema.Json.Type> =>
  Option.getOrElse(Schema.decodeUnknownOption(JsonObject)(value), () => ({}))

const array = <A>(value: A | undefined): ReadonlyArray<Record<string, typeof Schema.Json.Type>> =>
  Option.getOrElse(Schema.decodeUnknownOption(JsonArray)(value), () => []).map(record)

const text = (value: Schema.Json | undefined): string => (value === undefined || value === null ? "" : String(value))

const sortedBy = <A>(items: ReadonlyArray<A>, key: (item: A) => string): ReadonlyArray<A> =>
  [...items].sort((left, right) => key(left).localeCompare(key(right)))

const listing = <A>(
  result: Page<A>,
  options: {
    readonly key: string
    readonly narrowing: string
    readonly verbose: boolean
    readonly row: (item: A) => typeof Schema.Json.Type
    readonly empty: string
    readonly next?: string
    readonly extra?: Record<string, typeof Schema.Json.Type>
  }
): Effect.Effect<void> =>
  writeStdoutLine(
    jsonOutput(
      withNext(
        {
          ...options.extra,
          [options.key]: result.items.map(options.row),
          ...pageFields(result, options.narrowing)
        },
        options.next
      ),
      options.verbose
    )
  )

const waitingApprovals = Effect.fn("Cli.waitingApprovals")(function* (shown: Window, verbose: boolean) {
  const result = yield* controlPlaneTask((client) => client.request("GET", "/v1/approvals"))
  yield* listing(page(array(record(result)["approvals"]), shown), {
    key: "approvals",
    narrowing: "window with --limit/--offset",
    verbose,
    empty: "No approvals.",
    next: "ii approve <id>",
    row: (approval) => approval
  })
})

const decidedApprovals = Effect.fn("Cli.decidedApprovals")(function* (
  status: DecidedApprovalStatus | "decided",
  shown: Window,
  verbose: boolean
) {
  const parameters = new URLSearchParams(status === "decided" ? {} : { status })
  if (shown.limit !== undefined) parameters.set("limit", String(shown.limit))
  if (shown.offset !== undefined) parameters.set("offset", String(shown.offset))
  const { approvals, total, limit, offset } = yield* controlPlaneTask((client) =>
    client
      .request("GET", `/v1/approvals/decided?${parameters.toString()}`)
      .pipe(Effect.flatMap((result) => decodeDecidedPage(result)))
  )
  const read = offset + approvals.length
  yield* listing(
    { items: approvals, count: total, limit, offset },
    {
      key: "approvals",
      narrowing: "window with --limit/--offset",
      verbose,
      empty: "No approvals.",
      ...whenTrue(read < total, () => ({
        next: `ii approvals --status ${status} --limit ${limit} --offset ${read}`
      })),
      row: (approval) => approval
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

const decodeEditedArguments = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))

export const approveCommand = Command.make(
  "approve",
  {
    id: Argument.String("approval-id"),
    arguments: Flag.String("arguments").pipe(
      Flag.optional,
      Flag.withDescription("Run with these JSON arguments instead of the frozen ones; both are kept")
    ),
    verbose: verboseFlag()
  },
  ({ id, arguments: edited, verbose }) =>
    Effect.gen(function* () {
      const body = Option.isNone(edited)
        ? {}
        : {
            arguments: yield* decodeEditedArguments(edited.value).pipe(
              Effect.mapError((cause) => cliError(`--arguments is not valid JSON: ${cause.message}`))
            )
          }
      const result = yield* controlPlaneTask((client) =>
        client.request("POST", `/v1/approvals/${encodeURIComponent(id)}/approve`, body)
      )
      return yield* writeStdoutLine(jsonOutput(record(result), verbose))
    })
).pipe(Command.withDescription("Approve a frozen invocation; the gateway then performs it, with --arguments if given"))

export const denyCommand = Command.make(
  "deny",
  {
    id: Argument.String("approval-id"),
    verbose: verboseFlag()
  },
  ({ id, verbose }) =>
    controlPlaneTask((client) => client.request("POST", `/v1/approvals/${encodeURIComponent(id)}/deny`, {})).pipe(
      Effect.flatMap((result) => writeStdoutLine(jsonOutput(record(result), verbose)))
    )
).pipe(Command.withDescription("Deny a frozen invocation"))

export const auditCommand = Command.make(
  "audit",
  {
    limit: Flag.Int("limit").pipe(Flag.withDefault(50), Flag.withDescription("How many records to read (default: 50)")),
    offset: offsetFlag(),
    profile: Flag.String("profile").pipe(Flag.optional, Flag.withDescription("Only this profile id")),
    alias: Flag.String("alias").pipe(Flag.optional, Flag.withDescription("Only this alias")),
    tool: Flag.String("tool").pipe(Flag.optional, Flag.withDescription("Only this tool")),
    outcome: Flag.Literals("outcome", ["succeeded", "failed", "denied", "pending"]).pipe(
      Flag.optional,
      Flag.withDescription("Only this outcome")
    ),
    since: Flag.String("since").pipe(
      Flag.optional,
      Flag.withDescription("Only records at or after this time (ISO 8601)")
    ),
    verbose: verboseFlag()
  },
  (options) =>
    controlPlaneTask((client) => {
      const parameters = new URLSearchParams({
        limit: String(options.limit),
        offset: String(Option.getOrElse(options.offset, () => 0))
      })
      if (Option.isSome(options.profile)) parameters.set("profileId", options.profile.value)
      if (Option.isSome(options.alias)) parameters.set("alias", options.alias.value)
      if (Option.isSome(options.tool)) parameters.set("tool", options.tool.value)
      if (Option.isSome(options.outcome)) parameters.set("outcome", options.outcome.value)
      if (Option.isSome(options.since)) parameters.set("since", options.since.value)
      return client.request("GET", `/v1/audit?${parameters.toString()}`)
    }).pipe(
      Effect.flatMap((result) => {
        const body = record(result)
        const records = array(body["records"])
        const total = Predicate.isNumber(body["total"]) ? body["total"] : records.length
        const offset = Predicate.isNumber(body["offset"]) ? body["offset"] : 0
        return writeStdoutLine(jsonOutput({ records, count: total, showing: records.length, offset }, options.verbose))
      })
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
    controlPlaneTask((client) =>
      client.request(
        "POST",
        Option.isNone(integration)
          ? "/v1/drift/refresh"
          : `/v1/drift/refresh?integration=${encodeURIComponent(integration.value)}`
      )
    ).pipe(
      Effect.flatMap((result) => {
        const reports = array(record(result)["reports"])
        const baselines = reports.filter((report) => report["baseline"] === true)
        const entries = sortedBy(
          reports.flatMap((report): ReadonlyArray<Record<string, typeof Schema.Json.Type>> =>
            array(report["entries"]).map((entry) => ({ ...entry, integration: report["integration"] ?? null }))
          ),
          (entry) => `${text(entry["integration"])} ${text(entry["tool"])}`
        )
        const baselineNote =
          baselines.length === 0
            ? undefined
            : `Recorded a baseline for ${baselines
                .map((report) => text(report["integration"]))
                .join(", ")}; drift is reported from the next refresh.`
        return listing(page(entries, window(limit, offset)), {
          key: "drift",
          narrowing: "window with --limit/--offset",
          verbose,
          empty: baselineNote ?? "No drift since the last refresh.",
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
  controlPlaneTask((client) => client.request("POST", "/v1/maintenance", {})).pipe(
    Effect.flatMap((result) => {
      const body = record(result)
      return writeStdoutLine(jsonOutput(body, false))
    })
  )
).pipe(Command.withDescription("Run the sweep the gateway runs on a clock: expire frozen calls and aged-out arguments"))
