import { AgentApi } from "@integragents/client"
import { HttpApiClient } from "effect/http-api"
import { Duration, Effect, Option, Schedule, Schema } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import { cliError, openBrowser } from "../connection.ts"
import {
  Connection,
  InvalidInput,
  NotFound,
  SubjectId,
  userOwner,
  whenPresent,
  whenPresentMap,
  whenTrue
} from "@integragents/contracts"
import { jsonOutput, page, withNext, writeStdoutLine } from "../output.ts"
import type { GatewayTask } from "../tasks.ts"
import { connectionFlag, limitFlag, listing, offsetFlag, sharedFlag, sortedBy, verboseFlag, window } from "./listing.ts"

const encodeConnection = Schema.encodeSync(Connection)
/** A connection as the CLI shows it: whose it is, rather than how the gateway files it. */
const connectionRow = (connection: Connection) => ({
  ...encodeConnection(connection),
  owner: connection.owner === "org" ? "shared" : connection.owner
})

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
      connection: connectionFlag("Name of the account, such as work (default: private)"),
      shared: sharedFlag("Let everyone on the gateway use the account; name it with --connection"),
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
          const integration = catalog.integrations.find(({ slug }) => slug === options.integration)
          if (integration === undefined) {
            return yield* new NotFound({ resource: "integration", id: options.integration })
          }
          const methods = integration.authMethods
          const template = Option.getOrUndefined(options.template)
          const credentialsOffered = Option.isSome(options.credentialEnv) || Option.isSome(options.credentialValues)
          const oauthMethod = methods.find(
            (method) => method.kind === "oauth" && (template === undefined || method.template === template)
          )

          if (oauthMethod !== undefined && credentialsOffered) {
            const alternatives = methods.filter((method) => method.kind !== "oauth")
            return yield* new InvalidInput({
              field: alternatives.length === 0 ? "--credential-env" : "--template",
              problem:
                alternatives.length === 0
                  ? `${options.integration} only supports OAuth, so credentials cannot be used; drop them and authorize in a browser`
                  : `${options.integration} supports OAuth and ${alternatives
                      .map((method) => method.template)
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
                shared: options.shared,
                ...whenPresent("connection", Option.getOrUndefined(options.connection)),
                ...whenPresent("template", template),
                ...whenPresent("clientId", Option.getOrUndefined(options.clientId)),
                ...whenPresentMap("clientSecret", secretName, environmentValue),
                timeoutSeconds: options.timeout
              }
            })
            const { id, state } = started
            let announced: string | undefined
            if (state.status === "pending") {
              announced = state.authorizationUrl
              console.error(`Authorize in your browser:\n${announced}`)
              if (!options.noOpen) yield* openBrowser(announced)
            }
            if (state.status === "needs-client") {
              console.error(
                `${state.guidance}\n\n` +
                  `A human has to enter the client id and secret here, so they are never handed to an agent:\n  ${state.setupUrl}\n\n` +
                  `Waiting up to ${options.setupTimeout} seconds for that to happen.`
              )
              if (!options.noOpen) yield* openBrowser(state.setupUrl)
            }
            const poll = Effect.gen(function* () {
              const session = yield* (yield* HttpApiClient.endpoint(AgentApi, {
                ...client,
                group: "provisioning",
                endpoint: "oauthSession"
              }))({
                params: { id }
              })
              if (session.state.status === "failed") {
                return yield* session.state.error ?? cliError(`Connection failed: ${session.state.message}`)
              }
              if (session.state.status === "connected") return { connection: session.state.connection, tools: [] }
              if (session.state.status === "pending" && session.state.authorizationUrl !== announced) {
                announced = session.state.authorizationUrl
                console.error(`Authorize in your browser:\n${announced}`)
              }
              return undefined
            })
            const budget = state.status === "needs-client" ? options.setupTimeout : options.timeout
            const settled = yield* poll.pipe(
              Effect.repeat({
                schedule: Schedule.spaced(Duration.seconds(2)),
                while: (connected) => connected === undefined
              }),
              Effect.timeoutOrElse({
                duration: Duration.seconds(Math.max(1, budget)),
                orElse: () => Effect.succeed(undefined)
              })
            )
            if (settled !== undefined) return settled
            return yield* cliError(
              announced === undefined && state.status === "needs-client"
                ? `No OAuth client was registered at ${state.setupUrl} within ${budget} seconds`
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
              shared: options.shared,
              ...whenPresent("connection", Option.getOrUndefined(options.connection)),
              ...whenPresent("template", template),
              values
            }
          })
        })
      ).pipe(
        Effect.flatMap(({ connection: stored, tools }) => {
          const connection = connectionRow(stored)
          return writeStdoutLine(
            jsonOutput(
              withNext(
                options.verbose
                  ? { connection, tools }
                  : { connection, ...whenTrue(tools.length > 0, () => ({ toolCount: tools.length })) },
                `i tools ${stored.integration}`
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
          const all = sortedBy(result.connections, (connection) => `${connection.integration} ${connection.name}`)
          return listing(page(all, window(limit, offset)), {
            key: "connections",
            verbose,
            row: connectionRow
          })
        })
      )
  ).pipe(Command.withDescription("List connections"))

export const disconnectCommand = (runGateway: GatewayTask) =>
  Command.make(
    "disconnect",
    {
      integration: Argument.String("integration"),
      connection: connectionFlag("Name of the account; only needed when the service has several"),
      shared: sharedFlag("Delete the account everyone shares rather than your own"),
      subject: Flag.String("subject").pipe(
        Flag.withSchema(SubjectId),
        Flag.optional,
        Flag.withDescription("Delete this person's own account instead of yours")
      )
    },
    ({ integration, connection, shared, subject }) =>
      runGateway((client) =>
        Effect.gen(function* () {
          const listConnections = yield* HttpApiClient.endpoint(AgentApi, {
            ...client,
            group: "provisioning",
            endpoint: "listConnections"
          })
          const removeConnection = yield* HttpApiClient.endpoint(AgentApi, {
            ...client,
            group: "provisioning",
            endpoint: "removeConnection"
          })
          const listed = yield* listConnections()
          const own = Option.map(
            Option.orElse(subject, () => Option.fromNullishOr(listed.subject)),
            userOwner
          )
          const reachable = listed.connections.filter(
            ({ owner, integration: service }) =>
              service === integration && (owner === "org" || Option.contains(own, owner))
          )
          const asked = reachable.filter(
            ({ owner, name }) =>
              (Option.isNone(connection) || connection.value === name) &&
              (!shared || owner === "org") &&
              (Option.isNone(subject) || owner !== "org")
          )
          const labels = (connections: ReadonlyArray<Connection>) =>
            connections.map(({ owner, name }) => (owner === "org" ? `${name} (shared)` : name))
          const [found, ...others] = asked
          if (found === undefined) {
            return yield* new NotFound({
              resource: "connection",
              id: [integration, ...Option.toArray(connection)].join("/"),
              known: labels(reachable)
            })
          }
          if (others.length > 0) {
            return yield* new InvalidInput({
              field: "--connection",
              problem: `${integration} has several accounts: ${labels(asked).join(", ")}; name one, with --shared for a shared one`
            })
          }
          return yield* removeConnection({
            params: { integration, name: found.name },
            query: { owner: found.owner }
          })
        })
      ).pipe(
        Effect.flatMap((removed) =>
          writeStdoutLine(
            jsonOutput(
              {
                disconnected: true,
                integration,
                owner: removed.owner === "org" ? "shared" : removed.owner,
                connection: removed.connection
              },
              false
            )
          )
        )
      )
  ).pipe(Command.withDescription("Delete a connection"))
