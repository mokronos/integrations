import { AgentApi } from "@integragents/client"
import { HttpApiClient } from "effect/http-api"
import type {
  GatewayError,
  InputQuestion,
  InputResponses,
  InvocationInputRequired,
  Json
} from "@integragents/contracts"
import { exitCodes, ReportedFailure } from "../failure.ts"
import type { GatewayCallFailure, GatewayTransport } from "@integragents/client"
import { Effect, FileSystem, Option, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { IdempotencyKey, InvocationOutcome, ToolName, whenPresent, whenTrue } from "@integragents/contracts"
import type { IntegrationsCliError } from "../connection.ts"
import { cliError, thrownMessage } from "../connection.ts"
import { jsonOutput, withNext, writeStdoutLine } from "../output.ts"
import { requireSaved, resolveFileArguments, saveFiles } from "../blobs.ts"
import {
  acceptedResponses,
  answerTemplate,
  forgetQuestion,
  keepQuestion,
  QuestionId,
  questionsOf,
  readQuestion,
  refusedResponses
} from "../questions.ts"
import { nextPage, Paging } from "../pages.ts"
import { gatewayTask } from "../tasks.ts"
import type { GatewayTask } from "../tasks.ts"

export const outFlag = () =>
  Flag.String("out").pipe(
    Flag.optional,
    Flag.withDescription("Write the file a call returned to this path; several files go in it as a directory")
  )

const verboseFlag = () =>
  Flag.Boolean("verbose").pipe(
    Flag.withDefault(false),
    Flag.withAlias("v"),
    Flag.withDescription("Show complete objects, pretty-printed")
  )

const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

/** Printed as it travelled: the decoded outcome carries a Date, JSON does not. */
const encodeOutcome = Schema.encodeSync(InvocationOutcome)

const readJsonArgument = Effect.fn("Cli.readJsonArgument")(function* (
  inline_: string | undefined,
  file: string | undefined
): Effect.fn.Return<typeof Schema.Json.Type, IntegrationsCliError> {
  if (inline_ !== undefined && file !== undefined) {
    return yield* cliError("Provide JSON input or --file, not both")
  }
  const source =
    file === undefined
      ? (inline_ ?? "{}")
      : yield* Effect.tryPromise({
          try: () => Bun.file(file).text(),
          // oxlint-disable-next-line anti-slop/no-unknown-parameters
          catch: (cause: unknown) => cliError(thrownMessage(cause))
        })
  return yield* Effect.try({
    try: () => decodeJsonText(source),
    // oxlint-disable-next-line anti-slop/no-unknown-parameters
    catch: (cause: unknown) =>
      cliError(`Input is not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`)
  })
})

const looksLikeAddress = (value: string): boolean => value.startsWith("tools.")

type Settled = { readonly outcome: InvocationOutcome; readonly unsaved: ReadonlyArray<string> }

/** Files a call returned are fetched onto local disk before the agent ever sees them. */
const settleOutcome = (
  client: GatewayTransport,
  outcome: InvocationOutcome,
  out: string | undefined
): Effect.Effect<Settled, never, FileSystem.FileSystem> =>
  outcome.status === "succeeded"
    ? saveFiles(client, { result: outcome.result, attachments: outcome.attachments ?? [] }, out).pipe(
        Effect.map(({ result, attachments, unsaved }) => ({
          outcome: { ...outcome, result, ...whenTrue(attachments.length > 0, () => ({ attachments })) },
          unsaved
        }))
      )
    : Effect.succeed({ outcome, unsaved: [] })

const idempotencyKeyFlag = () =>
  Flag.String("idempotency-key").pipe(
    Flag.withSchema(IdempotencyKey),
    Flag.optional,
    Flag.withDescription(
      "Your name for this call, the same on every retry: a retry gets the first call's outcome instead of running again"
    )
  )

/** A call that ran into a failure fails the command with it; one a human denied is reported, then exits 2. */
const reportOutcome = (
  outcome: Exclude<InvocationOutcome, InvocationInputRequired>,
  verbose: boolean
): Effect.Effect<void, GatewayError | ReportedFailure> => {
  switch (outcome.status) {
    case "invalid":
      return Effect.fail(outcome.error)
    case "failed":
      if (outcome.error !== undefined) return Effect.fail(outcome.error)
      return writeStdoutLine(jsonOutput(encodeOutcome(outcome), verbose)).pipe(
        Effect.andThen(Effect.fail(new ReportedFailure({ exitCode: exitCodes.internal })))
      )
    case "denied":
      return writeStdoutLine(jsonOutput(encodeOutcome(outcome), verbose)).pipe(
        Effect.andThen(Effect.fail(new ReportedFailure({ exitCode: exitCodes.input })))
      )
    case "pending":
      return writeStdoutLine(
        jsonOutput(withNext({ ...encodeOutcome(outcome) }, `i approval ${outcome.approvalId} --wait`), verbose)
      )
    case "succeeded":
    case "authorization-required":
      return writeStdoutLine(jsonOutput(encodeOutcome(outcome), verbose))
  }
}

type Call = Parameters<typeof keepQuestion>[0]

type Prepared = Pick<Call, "alias" | "tool" | "arguments"> & {
  readonly idempotencyKey?: IdempotencyKey
  readonly answer?: { readonly inputResponses: InputResponses; readonly requestState: string }
}

const report = (
  payload: Prepared,
  { outcome, unsaved }: Settled,
  verbose: boolean
): Effect.Effect<void, GatewayError | IntegrationsCliError | ReportedFailure> =>
  outcome.status === "input-required"
    ? reportQuestions(payload, outcome, verbose)
    : Effect.andThen(reportOutcome(outcome, verbose), requireSaved(unsaved))

/** Makes a call and reports what became of it; one that asks its user something is kept for `i answer`. */
const invoke = (
  prepare: (client: GatewayTransport) => Effect.Effect<Prepared, IntegrationsCliError | GatewayCallFailure>,
  options: {
    readonly out: Option.Option<string>
    readonly verbose: boolean
    readonly pages?: { readonly paging: Paging; readonly most: number }
  }
) =>
  Effect.flatten(
    gatewayTask((client) =>
      Effect.gen(function* () {
        const execute = yield* HttpApiClient.endpoint(AgentApi, { ...client, group: "delegated", endpoint: "execute" })
        const call = (payload: Prepared) =>
          Effect.flatMap(execute({ payload }), (outcome) =>
            settleOutcome(client, outcome, Option.getOrUndefined(options.out))
          )
        let payload = yield* prepare(client)
        let settled = yield* call(payload)
        const { pages } = options
        if (pages === undefined) return report(payload, settled, options.verbose)
        let previous: Json | undefined
        for (let page = 1; settled.outcome.status === "succeeded"; page += 1) {
          const { outcome, unsaved } = settled
          const next = nextPage(pages.paging, payload.arguments, outcome.result, previous)
          if (Option.isNone(next) || unsaved.length > 0) return report(payload, settled, options.verbose)
          yield* writeStdoutLine(jsonOutput(encodeOutcome(outcome), options.verbose))
          if (page === pages.most) {
            return cliError(`Stopped after ${page} pages, and there are more. Raise --max-pages to read them.`)
          }
          previous = outcome.result
          payload = { ...payload, arguments: next.value }
          settled = yield* call(payload)
        }
        return report(payload, settled, options.verbose)
      })
    )
  )

/** Keeps what a call asked for `i answer`, and prints it for the user. */
export const reportQuestions = Effect.fn("Cli.reportQuestions")(function* (
  { alias, tool, arguments: arguments_ }: Pick<Call, "alias" | "tool" | "arguments">,
  outcome: InputQuestion,
  verbose: boolean
) {
  const { inputRequests, requestState } = outcome
  const id = yield* keepQuestion({ alias, tool, arguments: arguments_, inputRequests, requestState })
  yield* writeStdoutLine(
    jsonOutput(
      withNext(
        verbose
          ? { status: "input-required", from: alias, ...outcome }
          : { status: "input-required", from: alias, askUser: questionsOf(inputRequests) },
        `i answer ${id} '${answerTemplate(inputRequests)}'`
      ),
      verbose
    )
  )
})

export const executeCommand = Command.make(
  "execute",
  {
    alias: Argument.String("alias").pipe(Argument.withDescription("Connection alias, as listed by `i tools`")),
    tool: Argument.String("tool").pipe(Argument.withSchema(ToolName), Argument.withDescription("Tool name")),
    json: Argument.String("json").pipe(Argument.optional, Argument.withDescription("Arguments as JSON (default: {})")),
    file: Flag.String("file").pipe(Flag.optional, Flag.withDescription("Read the JSON input from a file")),
    pages: Flag.String("pages").pipe(
      Flag.withSchema(Paging),
      Flag.optional,
      Flag.withDescription(
        "Read every page, one JSON line each: <argument>=<path of the next cursor in the result>, or just <argument> " +
          "for a page number that counts up"
      )
    ),
    maxPages: Flag.Int("max-pages").pipe(
      Flag.withDefault(50),
      Flag.withDescription("With --pages: stop after this many (default: 50)")
    ),
    idempotencyKey: idempotencyKeyFlag(),
    out: outFlag(),
    verbose: verboseFlag()
  },
  ({ alias, tool, json, file, pages, maxPages, idempotencyKey, out, verbose }) =>
    invoke(
      (client) =>
        Effect.gen(function* () {
          if (Option.isSome(pages) && (Option.isSome(idempotencyKey) || Option.isSome(out))) {
            return yield* cliError("--pages makes many calls, so it takes no --idempotency-key and no --out")
          }
          const written = yield* readJsonArgument(Option.getOrUndefined(json), Option.getOrUndefined(file))
          return {
            alias,
            tool,
            arguments: yield* resolveFileArguments(client, written),
            ...whenPresent("idempotencyKey", Option.getOrUndefined(idempotencyKey))
          }
        }),
      {
        out,
        verbose,
        ...whenPresent("pages", Option.getOrUndefined(Option.map(pages, (paging) => ({ paging, most: maxPages }))))
      }
    )
).pipe(Command.withDescription("Invoke a connected tool through its alias"))

export const answerCommand = Command.make(
  "answer",
  {
    id: Argument.String("question-id").pipe(
      Argument.withSchema(QuestionId),
      Argument.withDescription("The id a call that asked something gave in `next`")
    ),
    json: Argument.String("json").pipe(
      Argument.optional,
      Argument.withDescription("What the user answered, as JSON: the fields of each question under its name")
    ),
    decline: Flag.Boolean("decline").pipe(
      Flag.withDefault(false),
      Flag.withDescription("The user does not want to answer")
    ),
    cancel: Flag.Boolean("cancel").pipe(
      Flag.withDefault(false),
      Flag.withDescription("The user dismissed the question without deciding")
    ),
    out: outFlag(),
    verbose: verboseFlag()
  },
  ({ id, json, decline, cancel, out, verbose }) =>
    invoke(
      () =>
        Effect.gen(function* () {
          if ([decline, cancel, Option.isSome(json)].filter(Boolean).length > 1) {
            return yield* cliError("Pass the user's answer, --decline, or --cancel: only one of them")
          }
          const { inputRequests, requestState, ...call } = yield* readQuestion(id)
          const inputResponses = decline
            ? refusedResponses(inputRequests, "decline")
            : cancel
              ? refusedResponses(inputRequests, "cancel")
              : yield* acceptedResponses(inputRequests, yield* readJsonArgument(Option.getOrUndefined(json), undefined))
          return { ...call, answer: { inputResponses, requestState } }
        }),
      { out, verbose }
    ).pipe(Effect.tap(() => forgetQuestion(id)))
).pipe(Command.withDescription("Finish a call that asked your user something, with what they said"))

export const validateCommand = (runGateway: GatewayTask) =>
  Command.make(
    "validate",
    {
      config: Argument.String("json-or-tool-address").pipe(Argument.optional),
      file: Flag.String("file").pipe(Flag.optional),
      structural: Flag.Boolean("structural").pipe(
        Flag.withDefault(false),
        Flag.withDescription("Check the shape only, without checking what resolves")
      ),
      verbose: verboseFlag()
    },
    ({ config, file, structural, verbose }) =>
      runGateway((client) =>
        Effect.gen(function* () {
          const configText = Option.getOrUndefined(config)
          const filePath = Option.getOrUndefined(file)
          if ((configText === undefined) === (filePath === undefined)) {
            return yield* cliError("Provide exactly one of a JSON config or --file")
          }
          const source =
            filePath === undefined
              ? looksLikeAddress(configText ?? "")
                ? JSON.stringify({ source: { kind: "tool", address: configText } })
                : (configText ?? "{}")
              : yield* Effect.tryPromise({
                  try: () => Bun.file(filePath).text(),
                  // oxlint-disable-next-line anti-slop/no-unknown-parameters
                  catch: (cause: unknown) => cliError(thrownMessage(cause))
                })
          return yield* (yield* HttpApiClient.endpoint(AgentApi, {
            ...client,
            group: "provisioning",
            endpoint: "validate"
          }))({
            payload: {
              node: decodeJsonText(source),
              live: !structural
            }
          })
        })
      ).pipe(
        Effect.flatMap((report) =>
          writeStdoutLine(jsonOutput(report, verbose)).pipe(
            Effect.flatMap(() =>
              report["ok"] === true ? Effect.void : Effect.fail(cliError("Integration validation failed"))
            )
          )
        )
      )
  ).pipe(Command.withDescription("Validate an integration alias, tool address, or node config"))
