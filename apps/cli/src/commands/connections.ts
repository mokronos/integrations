import { AgentApi } from "@integragents/client"
import { HttpApiClient } from "effect/http-api"
import { Duration, Effect, Option, Schedule, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { cliError, openBrowser } from "../connection.ts"
import { InvalidInput, NotFound, whenPresent, whenPresentMap, whenTrue } from "@integragents/contracts"
import type { Page, Window } from "../output.ts"
import { jsonOutput, page, pageFields, withNext, writeStdoutLine } from "../output.ts"
import type { GatewayTask } from "../tasks.ts"

const verboseFlag = () =>
  Flag.Boolean("verbose").pipe(
    Flag.withDefault(false),
    Flag.withAlias("v"),
    Flag.withDescription("Show complete objects, pretty-printed")
  )

const limitFlag = () =>
  Flag.Int("limit").pipe(Flag.optional, Flag.withDescription("Return at most this many rows (default: all of them)"))

const offsetFlag = () =>
  Flag.Int("offset").pipe(
    Flag.optional,
    Flag.withDescription("Skip this many rows. Listings are ordered, so a window is stable")
  )

const connectionFlag = () =>
  Flag.String("connection").pipe(
    Flag.withDefault("default"),
    Flag.withDescription("Connection name (default: default)")
  )

const window = (limit: Option.Option<number>, offset: Option.Option<number>): Window => ({
  limit: Option.getOrUndefined(limit),
  offset: Option.getOrUndefined(offset)
})

const JsonObject = Schema.Record(Schema.String, Schema.Json)
const JsonArray = Schema.Array(Schema.Json)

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

const environmentValue = (name: string): string => {
  const value = process.env[name]
  if (value === undefined) throw cliError(`Environment variable ${name} is not set`)
  return value
}

const credentialValues = (
  credentialEnv: string | undefined,
  credentialValuesFlag: string | undefined
): Record<string, string> => {
  if (credentialValuesFlag !== undefined) {
    return Object.fromEntries(
      credentialValuesFlag.split(",").map((pair) => {
        const [variable, name] = pair.split("=")
        if (variable === undefined || name === undefined) {
          throw cliError(`--credential-values expects VARIABLE=ENV_NAME pairs, got "${pair}"`)
        }
        return [variable.trim(), environmentValue(name.trim())]
      })
    )
  }
  return credentialEnv === undefined ? {} : { token: environmentValue(credentialEnv) }
}

export const connectCommand = (runGateway: GatewayTask) =>
  Command.make(
    "connect",
    {
      integration: Argument.String("integration"),
      connection: connectionFlag(),
      template: Flag.String("template").pipe(Flag.optional),
      credentialEnv: Flag.String("credential-env").pipe(
        Flag.optional,
        Flag.withDescription("Environment variable containing an API key or bearer token")
      ),
      credentialValues: Flag.String("credential-values").pipe(
        Flag.optional,
        Flag.withDescription("Comma-separated VARIABLE=ENV_NAME mappings for multi-value auth")
      ),
      clientId: Flag.String("client-id").pipe(Flag.optional),
      clientSecretEnv: Flag.String("client-secret-env").pipe(Flag.optional),
      noOpen: Flag.Boolean("no-open").pipe(Flag.withDefault(false)),
      timeout: Flag.Int("timeout").pipe(Flag.withDefault(300)),
      setupTimeout: Flag.Int("setup-timeout").pipe(
        Flag.withDefault(1800),
        Flag.withDescription("Seconds to wait for a human to register an OAuth client in the dashboard")
      ),
      verbose: verboseFlag()
    },
    (options) =>
      runGateway((client) =>
        Effect.gen(function* () {
          const catalog = yield* (yield* HttpApiClient.endpoint(AgentApi, {
            ...client,
            group: "provisioning",
            endpoint: "listIntegrations"
          }))()
          const integration = array(catalog["integrations"]).find(
            (candidate) => text(candidate["slug"]) === options.integration
          )
          if (integration === undefined) {
            return yield* new NotFound({ resource: "integration", id: options.integration })
          }
          const methods = array(integration["authMethods"])
          const template = Option.getOrUndefined(options.template)
          const credentialsOffered = Option.isSome(options.credentialEnv) || Option.isSome(options.credentialValues)
          const oauthMethod = methods.find(
            (method) =>
              text(method["kind"]) === "oauth" && (template === undefined || text(method["template"]) === template)
          )

          if (oauthMethod !== undefined && credentialsOffered && template === undefined) {
            const alternatives = methods.filter((method) => text(method["kind"]) !== "oauth")
            return yield* new InvalidInput({
              field: alternatives.length === 0 ? "--credential-env" : "--template",
              problem:
                alternatives.length === 0
                  ? `${options.integration} only supports OAuth, so credentials cannot be used; drop them and authorize in a browser`
                  : `${options.integration} supports OAuth and ${alternatives
                      .map((method) => text(method["template"]))
                      .join(", ")}; name the one you mean with --template`
            })
          }

          if (oauthMethod !== undefined) {
            const secretName = Option.getOrUndefined(options.clientSecretEnv)
            const started = yield* (yield* HttpApiClient.endpoint(AgentApi, {
              ...client,
              group: "provisioning",
              endpoint: "startOAuth"
            }))({
              payload: {
                integration: options.integration,
                connection: options.connection,
                ...whenPresent("template", template),
                ...Option.match(options.clientId, {
                  onNone: () => ({}),
                  onSome: (value) => ({ clientId: value })
                }),
                ...whenPresentMap("clientSecret", secretName, environmentValue),
                timeoutSeconds: options.timeout
              }
            })
            const sessionId = text(started["id"])
            const state = record(started["state"])
            const authorizationUrl = text(state["authorizationUrl"])
            const setupUrl = text(state["setupUrl"])
            const needsClient = text(state["status"]) === "needs-client"
            if (text(state["status"]) === "pending" && authorizationUrl.length > 0) {
              console.error(`Authorize in your browser:\n${authorizationUrl}`)
              if (!options.noOpen) yield* openBrowser(authorizationUrl)
            }
            if (needsClient) {
              console.error(
                `${text(state["guidance"])}\n\n` +
                  `A human has to enter the client id and secret here, so they are never handed to an agent:\n  ${setupUrl}\n\n` +
                  `Waiting up to ${options.setupTimeout} seconds for that to happen.`
              )
              if (!options.noOpen) yield* openBrowser(setupUrl)
            }
            let announced = authorizationUrl
            const poll = Effect.gen(function* () {
              const session = yield* (yield* HttpApiClient.endpoint(AgentApi, {
                ...client,
                group: "provisioning",
                endpoint: "oauthSession"
              }))({
                params: { id: sessionId }
              })
              if (session.state.status === "failed") {
                return yield* session.state.error ?? cliError(`Connection failed: ${session.state.message}`)
              }
              const current = record(session["state"])
              if (text(current["status"]) === "connected") return record(current["connection"])
              const url = text(current["authorizationUrl"])
              if (url.length > 0 && url !== announced) {
                announced = url
                console.error(`Authorize in your browser:\n${url}`)
              }
              return undefined
            })
            const budget = needsClient ? options.setupTimeout : options.timeout
            const settled = yield* poll.pipe(
              Effect.repeat({
                schedule: Schedule.spaced(Duration.seconds(2)),
                while: (connection) => connection === undefined
              }),
              Effect.timeoutOrElse({
                duration: Duration.seconds(Math.max(1, budget)),
                orElse: () => Effect.succeed(undefined)
              })
            )
            if (settled !== undefined) return settled
            return yield* cliError(
              needsClient
                ? `No OAuth client was registered at ${setupUrl} within ${budget} seconds`
                : `OAuth authorization timed out after ${budget} seconds`
            )
          }

          const values = credentialValues(
            Option.getOrUndefined(options.credentialEnv),
            Option.getOrUndefined(options.credentialValues)
          )
          return yield* (yield* HttpApiClient.endpoint(AgentApi, {
            ...client,
            group: "provisioning",
            endpoint: "connect"
          }))({
            payload: {
              integration: options.integration,
              connection: options.connection,
              ...whenPresent("template", template),
              values
            }
          })
        })
      ).pipe(
        Effect.flatMap((result) => {
          const connection = record(result["connection"] ?? result)
          const tools = array(result["tools"])
          const storedName = text(connection["name"])
          if (storedName.length > 0 && storedName !== options.connection) {
            console.error(
              `Note: connection stored as "${storedName}", not "${options.connection}". Use that name from here on.`
            )
          }
          return writeStdoutLine(
            jsonOutput(
              withNext(
                options.verbose
                  ? { connection, tools }
                  : { connection, ...whenTrue(tools.length > 0, () => ({ toolCount: tools.length })) },
                `i tools ${text(connection["integration"])}`
              ),
              options.verbose
            )
          )
        })
      )
  ).pipe(Command.withDescription("Authorize an integration"))

export const connectionsCommand = (runGateway: GatewayTask) =>
  Command.make(
    "connections",
    { limit: limitFlag(), offset: offsetFlag(), verbose: verboseFlag() },
    ({ limit, offset, verbose }) =>
      runGateway((client) =>
        Effect.flatMap(
          HttpApiClient.endpoint(AgentApi, { ...client, group: "provisioning", endpoint: "listConnections" }),
          (listConnections) => listConnections()
        )
      ).pipe(
        Effect.flatMap((result) => {
          const all = sortedBy(
            array(record(result)["connections"]),
            (connection) => `${text(connection["integration"])} ${text(connection["name"])}`
          )
          return listing(page(all, window(limit, offset)), {
            key: "connections",
            narrowing: "window with --limit/--offset",
            verbose,
            empty: "No connected integrations.",
            row: (connection) => connection
          })
        })
      )
  ).pipe(Command.withDescription("List connections"))

export const disconnectCommand = (runGateway: GatewayTask) =>
  Command.make(
    "disconnect",
    { integration: Argument.String("integration"), connection: connectionFlag() },
    ({ integration, connection }) =>
      runGateway((client) =>
        Effect.flatMap(
          HttpApiClient.endpoint(AgentApi, { ...client, group: "provisioning", endpoint: "removeConnection" }),
          (removeConnection) => removeConnection({ params: { integration, name: connection } })
        )
      ).pipe(
        Effect.flatMap((result) => {
          const removed = text(record(result)["connection"] ?? connection)
          return writeStdoutLine(jsonOutput({ disconnected: true, integration, connection: removed }, false))
        })
      )
  ).pipe(Command.withDescription("Delete a connection"))
