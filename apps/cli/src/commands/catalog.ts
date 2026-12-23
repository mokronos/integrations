import { AgentApi } from "@integragents/client"
import { HttpApiClient } from "effect/http-api"
import {
  briefTool,
  briefTools,
  ConnectionName,
  IntegrationSlug,
  locateTool,
  NotFound,
  PositiveInt,
  whenPresent
} from "@integragents/contracts"
import { Effect, Option, Schema, Struct } from "effect"
import { Argument, Command, Flag } from "effect/cli"
import type { Page, Window } from "../output.ts"
import { jsonOutput, largeListing, page, pageFields, withNext, writeStdoutLine } from "../output.ts"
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

export const discoverCommand = (runGateway: GatewayTask) =>
  Command.make(
    "discover",
    {
      url: Argument.String("url").pipe(Argument.withDescription("MCP endpoint or OpenAPI document URL")),
      connection: connectionFlag(),
      slug: Flag.String("slug").pipe(
        Flag.optional,
        Flag.withDescription("Address it as this instead of a name derived from the URL")
      ),
      name: Flag.String("name").pipe(
        Flag.optional,
        Flag.withDescription("Show it under this name instead of the derived one")
      ),
      verbose: verboseFlag()
    },
    ({ url, connection, slug: chosenSlug, name, verbose }) =>
      runGateway((client) =>
        Effect.flatMap(
          HttpApiClient.endpoint(AgentApi, { ...client, group: "provisioning", endpoint: "discover" }),
          (discover) =>
            discover({
              payload: {
                url,
                connection,
                ...whenPresent("slug", Option.getOrUndefined(chosenSlug)),
                ...whenPresent("name", Option.getOrUndefined(name))
              }
            })
        )
      ).pipe(
        Effect.flatMap((result) => {
          const body = record(result)
          const integration = record(body["integration"])
          const tools = array(body["tools"])
          const slug = text(integration["slug"])
          return writeStdoutLine(
            jsonOutput(
              withNext(verbose ? body : { integration, toolCount: tools.length }, `i connect ${slug}`),
              verbose
            )
          )
        })
      )
  ).pipe(Command.withDescription("Detect and register an integration"))

export const searchCommand = (runGateway: GatewayTask) =>
  Command.make(
    "search",
    {
      query: Argument.String("query").pipe(Argument.withDescription("Service name, domain, or integration keyword")),
      kind: Flag.Literals("kind", ["mcp", "openapi", "graphql", "cli"]).pipe(
        Flag.optional,
        Flag.withDescription("Limit results to one integration kind")
      ),
      limit: Flag.Int("limit").pipe(
        Flag.withSchema(PositiveInt),
        Flag.withDefault(PositiveInt.make(5)),
        Flag.withDescription("How many results to ask the registry for (default: 5)")
      ),
      verbose: verboseFlag()
    },
    ({ query, kind, limit, verbose }) =>
      runGateway((client) =>
        Effect.flatMap(
          HttpApiClient.endpoint(AgentApi, { ...client, group: "provisioning", endpoint: "registrySearch" }),
          (registrySearch) =>
            registrySearch({
              query: {
                q: query,
                limit,
                ...whenPresent("kind", Option.getOrUndefined(kind))
              }
            })
        )
      ).pipe(
        Effect.flatMap((result) => {
          const body = record(result)
          const results = array(body["results"])
          return writeStdoutLine(jsonOutput(withNext({ ...body, count: results.length }, "i discover <url>"), verbose))
        })
      )
  ).pipe(Command.withDescription("Search integrations.sh for exact integration URLs"))

export const renameCommand = (runGateway: GatewayTask) =>
  Command.make(
    "rename",
    {
      integration: Argument.String("integration").pipe(Argument.withDescription("Integration slug")),
      name: Argument.String("name").pipe(Argument.withDescription("What to show it as from now on")),
      verbose: verboseFlag()
    },
    ({ integration, name, verbose }) =>
      runGateway((client) =>
        Effect.flatMap(
          HttpApiClient.endpoint(AgentApi, { ...client, group: "provisioning", endpoint: "renameIntegration" }),
          (renameIntegration) => renameIntegration({ params: { slug: integration }, payload: { name } })
        )
      ).pipe(Effect.flatMap((result) => writeStdoutLine(jsonOutput(record(result), verbose))))
  ).pipe(Command.withDescription("Change an integration's display name. Its slug does not change"))

export const integrationsCommand = (runGateway: GatewayTask) =>
  Command.make(
    "integrations",
    {
      limit: limitFlag(),
      offset: offsetFlag(),
      verbose: verboseFlag()
    },
    ({ limit, offset, verbose }) =>
      runGateway((client) =>
        Effect.flatMap(
          HttpApiClient.endpoint(AgentApi, { ...client, group: "provisioning", endpoint: "listIntegrations" }),
          (listIntegrations) => listIntegrations()
        )
      ).pipe(
        Effect.flatMap((result) => {
          const all = sortedBy(array(record(result)["integrations"]), (entry) => text(entry["slug"]))
          return listing(page(all, window(limit, offset)), {
            key: "integrations",
            narrowing: "window with --limit/--offset",
            verbose,
            empty: "No integrations discovered.",
            next: "i tools <integration>",
            row: (integration) =>
              verbose
                ? integration
                : {
                    slug: integration["slug"] ?? null,
                    kind: integration["kind"] ?? null,
                    name: integration["name"] ?? null,
                    connections: array(integration["connections"]).filter(
                      (connection) => text(connection["status"]) === "connected"
                    ).length,
                    reauthorizationRequired: array(integration["connections"]).filter(
                      (connection) => text(connection["status"]) === "reauthorization_required"
                    ).length
                  }
          })
        })
      )
  ).pipe(Command.withDescription("List registered integrations"))

const decodeSlug = Schema.decodeUnknownEffect(IntegrationSlug)

export const toolsCommand = (runGateway: GatewayTask) =>
  Command.make(
    "tools",
    {
      integration: Argument.String("integration"),
      filter: Flag.String("filter").pipe(
        Flag.optional,
        Flag.withDescription("Only list tools whose name or description contains this text")
      ),
      connection: Flag.String("connection").pipe(
        Flag.withSchema(ConnectionName),
        Flag.optional,
        Flag.withDescription("Only list tools available through this connection")
      ),
      limit: limitFlag(),
      offset: offsetFlag(),
      verbose: verboseFlag()
    },
    ({ integration, connection, filter, limit, offset, verbose }) =>
      runGateway((client) =>
        Effect.gen(function* () {
          const slug = yield* decodeSlug(integration).pipe(
            Effect.mapError(() => new NotFound({ resource: "integration", id: integration }))
          )
          const listTools = yield* HttpApiClient.endpoint(AgentApi, {
            ...client,
            group: "delegated",
            endpoint: "listTools"
          })
          return yield* listTools({
            query: {
              schemas: true,
              integration: slug,
              ...whenPresent("connection", Option.getOrUndefined(connection))
            }
          })
        })
      ).pipe(
        Effect.flatMap((result) => {
          const term = Option.getOrUndefined(filter)?.toLowerCase()
          const matching = result.tools.filter(
            ({ tool, description = "" }) =>
              term === undefined || tool.toLowerCase().includes(term) || description.toLowerCase().includes(term)
          )
          const visible = page(
            sortedBy(matching, ({ alias, tool }) => `${alias} ${tool}`),
            window(limit, offset)
          )
          const [first, ...others] = visible.items
          const next =
            result.tools.length === 0
              ? "i integrations"
              : first === undefined
                ? `i tools ${integration}`
                : others.length === 0
                  ? `i schema ${first.alias} ${first.tool}`
                  : "i schema <alias> <tool>"
          const summaries = visible.items.length <= largeListing
          return writeStdoutLine(
            jsonOutput(
              withNext(
                {
                  ...(verbose
                    ? { tools: visible.items.map((tool) => Struct.omit(tool, ["icons"])) }
                    : { connections: briefTools(visible.items, summaries) }),
                  ...pageFields(
                    visible,
                    "names only; --filter <text> searches names and descriptions and shows what each tool does"
                  )
                },
                next
              ),
              verbose
            )
          )
        })
      )
  ).pipe(Command.withDescription("List tool names and descriptions for an integration"))

export const schemaCommand = (runGateway: GatewayTask) =>
  Command.make(
    "schema",
    {
      alias: Argument.String("alias").pipe(Argument.withDescription("Connection alias, as listed by `i tools`")),
      tool: Argument.String("tool").pipe(Argument.withDescription("Tool name")),
      verbose: Flag.Boolean("verbose").pipe(
        Flag.withDefault(false),
        Flag.withAlias("v"),
        Flag.withDescription("Also show the full result schema, side-effect hints and metadata")
      )
    },
    ({ alias, tool, verbose }) =>
      runGateway((client) =>
        Effect.flatMap(
          HttpApiClient.endpoint(AgentApi, { ...client, group: "delegated", endpoint: "listTools" }),
          (listTools) => listTools({ query: { schemas: true } })
        )
      ).pipe(
        Effect.flatMap(({ tools }) => locateTool(tools, { alias, tool })),
        Effect.flatMap((found) => {
          const complete = Struct.omit(found, ["icons"])
          return writeStdoutLine(
            jsonOutput(
              withNext(verbose ? complete : briefTool(found), `i execute ${found.alias} ${tool} '<json>'`),
              verbose
            )
          )
        })
      )
  ).pipe(
    Command.withDescription("Show how to call one tool: its description, its arguments and the fields its result has")
  )
