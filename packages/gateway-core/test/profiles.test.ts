import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, Effect, Stream } from "effect"
import { ToolAddress } from "@integragents/contracts"
import type { ConnectionOwner } from "@integragents/contracts"
import { AuthTemplateSlug } from "@integragents/integrations"
import type { CatalogStore, Integrations } from "@integragents/integrations"
import {
  Alias,
  ConnectionName,
  IntegrationSlug,
  ToolName,
  SubjectId,
  applyToolsChange,
  defaultTenantId,
  includeConnectionTools,
  listEffectiveTools,
  makeGatewayEvents,
  newProfileId,
  pruneProfileTools,
  publishingStore
} from "../src/index.ts"
import type { GatewayStore, ProfileId, ProfileToolInput } from "../src/index.ts"
import { gatewayStore, testServices } from "./fixtures.ts"

const connection = (integration: string, name: string) => ({
  owner: "org" as const,
  integration: IntegrationSlug.make(integration),
  name: ConnectionName.make(name)
})

const template = {
  owner: "user" as const,
  integration: IntegrationSlug.make("mail"),
  name: ConnectionName.make("own")
}

const summary = (integration: string, name: string, tool: string, defaultDecision: "allow" | "require_approval") => ({
  address: ToolAddress.make(`tools.${integration}.org.${name}.${tool}`),
  name: ToolName.make(tool),
  description: tool,
  integration: IntegrationSlug.make(integration),
  owner: "org" as const,
  connection: ConnectionName.make(name),
  defaultDecision,
  readOnly: defaultDecision === "allow",
  destructive: defaultDecision !== "allow",
  idempotent: defaultDecision === "allow",
  openWorld: true
})

const catalog = (
  tools: ReadonlyArray<Omit<ReturnType<typeof summary>, "owner"> & { readonly owner: ConnectionOwner }>
) =>
  ({
    toolSummaries: (scope) =>
      Effect.succeed(
        tools.filter(
          (tool) =>
            (scope?.owner === undefined || tool.owner === scope.owner) &&
            (scope?.integration === undefined || tool.integration === scope.integration) &&
            (scope?.connection === undefined || tool.connection === scope.connection)
        )
      )
  }) satisfies Pick<Integrations["Service"], "toolSummaries">

const mailAndCalendar = catalog([
  summary("mail", "primary", "readEmail", "allow"),
  summary("mail", "primary", "sendEmail", "require_approval"),
  summary("calendar", "primary", "createEvent", "require_approval"),
  ...(["user:ada", "user:grace"] as const).map((owner) => ({ ...summary("mail", "own", "readEmail", "allow"), owner }))
])

const mailAndCalendarConnections: Pick<CatalogStore["Service"], "listConnections"> = {
  listConnections: () =>
    Effect.succeed(
      ["mail", "calendar"].map((integration) => ({
        ...connection(integration, "primary"),
        template: AuthTemplateSlug.make("none"),
        provider: "local" as const,
        createdAt: 0
      }))
    )
}

const createProfile = Effect.fnUntraced(function* (
  store: GatewayStore,
  name: string,
  options: { readonly includeNewTools?: boolean; readonly tools?: ReadonlyArray<ProfileToolInput> } = {}
) {
  return yield* store.createProfile({
    id: yield* newProfileId,
    tenantId: defaultTenantId,
    name,
    capabilities: [],
    includeNewTools: options.includeNewTools ?? false,
    tools: options.tools ?? []
  })
})

const connect = (
  store: GatewayStore,
  integration: string,
  name: string,
  requestedBy?: ProfileId,
  owner: ConnectionOwner = "org"
) =>
  includeConnectionTools({
    store,
    integrations: mailAndCalendar,
    tenantId: defaultTenantId,
    owner,
    integration: IntegrationSlug.make(integration),
    connection: ConnectionName.make(name),
    requestedBy
  })

/** `mail/primary` listed what `mailAndCalendar` says and now lists `tools`. */
const relist = (store: GatewayStore, ...tools: ReadonlyArray<ReturnType<typeof summary>>) =>
  applyToolsChange(store, {
    connection: connection("mail", "primary"),
    before: [ToolName.make("readEmail"), ToolName.make("sendEmail")],
    after: tools
  })

const decisions = (store: GatewayStore, profileId: Parameters<GatewayStore["listProfileTools"]>[0]) =>
  Effect.map(store.listProfileTools(profileId), (tools) =>
    tools.map((row) => `${row.connection.integration}.${row.tool}=${row.decision}`).sort()
  )

const store = gatewayStore("gateway-profiles-")

describe("profiles", () => {
  it.effect("a new connection joins only the live profiles that include new tools, with default decisions", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const including = yield* createProfile(gateway, "including", { includeNewTools: true })
      const fixed = yield* createProfile(gateway, "fixed", {
        tools: [
          { connection: connection("calendar", "primary"), tool: ToolName.make("createEvent"), decision: "allow" }
        ]
      })
      const revoked = yield* createProfile(gateway, "revoked", { includeNewTools: true })
      yield* gateway.revokeProfile(defaultTenantId, revoked.id)

      yield* connect(gateway, "mail", "primary")

      expect(yield* decisions(gateway, including.id)).toEqual([
        "mail.readEmail=allow",
        "mail.sendEmail=require_approval"
      ])
      expect(yield* decisions(gateway, fixed.id)).toEqual(["calendar.createEvent=allow"])
      expect(yield* gateway.listProfileTools(revoked.id)).toEqual([])
    }).pipe(Effect.provide(testServices))
  )

  it.effect(
    "a tool turned off or re-decided stays that way when other connections arrive or the catalog is pruned",
    () =>
      Effect.gen(function* () {
        const gateway = yield* store
        const profile = yield* createProfile(gateway, "agent", { includeNewTools: true })
        yield* connect(gateway, "mail", "primary")
        yield* gateway.replaceProfileTools(profile.id, [
          { connection: connection("mail", "primary"), tool: ToolName.make("readEmail"), decision: "require_approval" }
        ])

        yield* connect(gateway, "calendar", "primary")
        yield* pruneProfileTools({ store: gateway, catalog: mailAndCalendarConnections, tenantId: defaultTenantId })

        expect(yield* decisions(gateway, profile.id)).toEqual([
          "calendar.createEvent=require_approval",
          "mail.readEmail=require_approval"
        ])
      }).pipe(Effect.provide(testServices))
  )

  it.effect("a tool a service adds joins the profiles that take new tools and hold it, and only those", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const readEmail = {
        connection: connection("mail", "primary"),
        tool: ToolName.make("readEmail"),
        decision: "require_approval" as const
      }
      const taking = yield* createProfile(gateway, "taking", { includeNewTools: true, tools: [readEmail] })
      const fixed = yield* createProfile(gateway, "fixed", { tools: [readEmail] })
      const without = yield* createProfile(gateway, "without", { includeNewTools: true })

      yield* relist(
        gateway,
        summary("mail", "primary", "readEmail", "allow"),
        summary("mail", "primary", "sendEmail", "require_approval"),
        summary("mail", "primary", "searchEmail", "allow"),
        summary("mail", "primary", "deleteEmail", "require_approval")
      )

      expect(yield* decisions(gateway, taking.id)).toEqual([
        "mail.deleteEmail=require_approval",
        "mail.readEmail=require_approval",
        "mail.searchEmail=allow"
      ])
      expect(yield* decisions(gateway, fixed.id)).toEqual(["mail.readEmail=require_approval"])
      expect(yield* decisions(gateway, without.id)).toEqual([])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("a tool turned off stays off when its service drops it and brings it back", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const profile = yield* createProfile(gateway, "agent", { includeNewTools: true })
      yield* connect(gateway, "mail", "primary")
      const readEmail = {
        connection: connection("mail", "primary"),
        tool: ToolName.make("readEmail"),
        decision: "allow" as const
      }
      yield* gateway.replaceProfileTools(profile.id, [readEmail])
      const read = summary("mail", "primary", "readEmail", "allow")
      const send = summary("mail", "primary", "sendEmail", "require_approval")

      yield* relist(gateway, read)
      yield* applyToolsChange(gateway, {
        connection: connection("mail", "primary"),
        before: [ToolName.make("readEmail")],
        after: [read, send]
      })
      expect(yield* decisions(gateway, profile.id)).toEqual(["mail.readEmail=allow"])

      const sendEmail = { ...readEmail, tool: ToolName.make("sendEmail") }
      yield* gateway.replaceProfileTools(profile.id, [readEmail, sendEmail])
      yield* gateway.removeProfileConnection(defaultTenantId, connection("mail", "primary"))
      yield* connect(gateway, "mail", "primary")
      expect(yield* decisions(gateway, profile.id)).toEqual(["mail.readEmail=allow", "mail.sendEmail=require_approval"])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("an account connected again brings what its service added meanwhile, not what was left out before", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const own = { ...connection("mail", "own"), owner: "user" as const }
      const mine = (tool: string) => ({ ...summary("mail", "own", tool, "allow"), owner: "user:ada" as const })
      const profile = yield* createProfile(gateway, "agent", {
        includeNewTools: true,
        tools: [{ connection: own, tool: ToolName.make("readEmail"), decision: "require_approval" }]
      })
      yield* applyToolsChange(gateway, {
        connection: { owner: "user:ada", integration: own.integration, name: own.name },
        before: [ToolName.make("readEmail"), ToolName.make("sendEmail")],
        after: []
      })

      yield* includeConnectionTools({
        store: gateway,
        integrations: catalog([mine("readEmail"), mine("sendEmail"), mine("searchEmail")]),
        tenantId: defaultTenantId,
        owner: "user:ada",
        integration: own.integration,
        connection: own.name
      })

      expect(yield* decisions(gateway, profile.id)).toEqual([
        "mail.readEmail=require_approval",
        "mail.searchEmail=allow"
      ])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("tools taken out of a profile while a service connects stay out, however the two interleave", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const calendar = connection("calendar", "primary")
      const left = yield* Effect.forEach(Arr.range(0, 40), (turns) =>
        Effect.gen(function* () {
          const profile = yield* createProfile(gateway, `agent ${turns}`, {
            tools: [{ connection: calendar, tool: ToolName.make("createEvent"), decision: "allow" }]
          })
          const remove = Effect.andThen(
            Effect.replicateEffect(
              Effect.promise(() => Promise.resolve()),
              turns,
              { discard: true }
            ),
            gateway.removeProfileConnection(defaultTenantId, calendar)
          )
          yield* Effect.all([connect(gateway, "mail", "primary", profile.id), remove], { concurrency: 2 })
          return yield* decisions(gateway, profile.id)
        })
      )

      expect(left).toEqual(left.map(() => ["mail.readEmail=allow", "mail.sendEmail=require_approval"]))
    }).pipe(Effect.provide(testServices))
  )

  it.effect("a person's own connection joins for whoever calls, and once for everybody's", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const profile = yield* createProfile(gateway, "agent", { includeNewTools: true })
      const own = { ...connection("mail", "own"), owner: "user" as const }

      yield* connect(gateway, "mail", "own", undefined, "user:ada")
      yield* gateway.replaceProfileTools(profile.id, [
        { connection: own, tool: ToolName.make("readEmail"), decision: "require_approval" }
      ])
      yield* connect(gateway, "mail", "own", undefined, "user:grace")

      expect(
        (yield* gateway.listProfileTools(profile.id)).map(({ connection, tool, decision }) => ({
          connection,
          tool,
          decision
        }))
      ).toEqual([{ connection: own, tool: "readEmail", decision: "require_approval" }])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("a shared connection's tools join beside a personal namesake", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const readEmail = ToolName.make("readEmail")
      const own = { ...connection("mail", "primary"), owner: "user" as const }
      const ada = { ...own, subject: SubjectId.make("ada") }
      const profile = yield* createProfile(gateway, "agent", {
        includeNewTools: true,
        tools: [own, ada].map((held) => ({ connection: held, tool: readEmail, decision: "require_approval" as const }))
      })

      yield* Effect.all([connect(gateway, "mail", "primary"), connect(gateway, "mail", "primary")], { concurrency: 2 })

      const tools = yield* gateway.listProfileTools(profile.id)
      expect(tools).toHaveLength(4)
      expect(tools.map(({ connection, tool, decision }) => ({ connection, tool, decision }))).toEqual(
        expect.arrayContaining([
          { connection: connection("mail", "primary"), tool: readEmail, decision: "allow" },
          { connection: connection("mail", "primary"), tool: ToolName.make("sendEmail"), decision: "require_approval" },
          { connection: own, tool: readEmail, decision: "require_approval" },
          { connection: ada, tool: readEmail, decision: "require_approval" }
        ])
      )
    }).pipe(Effect.provide(testServices))
  )

  it.effect("tools joining a profile are announced once, and nothing joins a revoked profile", () =>
    Effect.gen(function* () {
      const events = yield* makeGatewayEvents
      const gateway = publishingStore(yield* store, events)
      const live = yield* createProfile(gateway, "live")
      const revoked = yield* createProfile(gateway, "revoked")
      yield* gateway.revokeProfile(defaultTenantId, revoked.id)
      const tools = [
        { connection: connection("mail", "primary"), tool: ToolName.make("readEmail"), decision: "allow" as const }
      ]
      const changes = yield* events.subscribe(defaultTenantId)

      expect(yield* gateway.addProfileTools(live.id, tools)).toBe(1)
      expect(yield* gateway.addProfileTools(live.id, tools)).toBe(0)
      expect(yield* gateway.addProfileTools(revoked.id, tools)).toBe(0)
      yield* events.publish({ tenantId: defaultTenantId, resource: "audit" })

      expect(yield* Stream.runCollect(Stream.take(changes, 2))).toEqual([
        { resource: "profiles" },
        { resource: "audit" }
      ])
      expect(yield* gateway.listProfileTools(revoked.id)).toEqual([])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("pruning drops tools on org connections the catalog no longer has, and keeps delegated ones", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const profile = yield* createProfile(gateway, "agent", {
        tools: [
          { connection: connection("mail", "primary"), tool: ToolName.make("sendEmail"), decision: "allow" },
          { connection: connection("legacy", "default"), tool: ToolName.make("ping"), decision: "allow" },
          { connection: template, tool: ToolName.make("sendEmail"), decision: "require_approval" }
        ]
      })

      yield* pruneProfileTools({ store: gateway, catalog: mailAndCalendarConnections, tenantId: defaultTenantId })

      expect(
        (yield* gateway.listProfileTools(profile.id))
          .map((row) => [row.connection.owner, row.connection.integration, row.tool, row.decision])
          .sort()
      ).toEqual([
        ["org", "mail", "sendEmail", "allow"],
        ["user", "mail", "sendEmail", "require_approval"]
      ])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("forgetting a connection leaves its namesakes: the template and other people's", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const ada = { ...template, subject: SubjectId.make("ada") }
      const grace = { ...template, subject: SubjectId.make("grace") }
      const profile = yield* createProfile(gateway, "agent", {
        tools: [template, ada, grace].map((held) => ({
          connection: held,
          tool: ToolName.make("sendEmail"),
          decision: "allow" as const
        }))
      })

      yield* gateway.removeProfileConnection(defaultTenantId, ada)

      expect((yield* gateway.listProfileTools(profile.id)).map((row) => row.connection)).toEqual(
        expect.arrayContaining([template, grace])
      )
      expect(yield* gateway.listProfileConnections(defaultTenantId)).toHaveLength(2)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("lists a profile's tools under their aliases, delegated ones marked", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const profile = yield* createProfile(gateway, "agent", {
        tools: [
          { connection: connection("calendar", "primary"), tool: ToolName.make("createEvent"), decision: "allow" },
          { connection: template, tool: ToolName.make("sendEmail"), decision: "require_approval" }
        ]
      })

      expect(yield* listEffectiveTools(gateway, profile.id)).toEqual([
        {
          alias: Alias.make("shared__calendar__primary"),
          tool: ToolName.make("createEvent"),
          connection: connection("calendar", "primary"),
          decision: "allow",
          delegated: false
        },
        {
          alias: Alias.make("mail__own"),
          tool: ToolName.make("sendEmail"),
          connection: template,
          decision: "require_approval",
          delegated: true
        }
      ])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("tells which enabled tools only read, may destroy, or are safe to repeat", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const profile = yield* createProfile(gateway, "agent", {
        tools: [
          { connection: connection("mail", "primary"), tool: ToolName.make("readEmail"), decision: "allow" },
          { connection: template, tool: ToolName.make("archive"), decision: "require_approval" },
          { connection: connection("mail", "primary"), tool: ToolName.make("vanished"), decision: "allow" }
        ]
      })
      const host = {
        toolSummaries: () =>
          Effect.succeed([
            summary("mail", "primary", "readEmail", "allow"),
            {
              ...summary("mail", "own", "archive", "require_approval"),
              address: ToolAddress.make("tools.mail.user:alice.own.archive"),
              owner: "user:alice" as const,
              idempotent: true
            }
          ]),
        listConnections: () =>
          Effect.succeed([
            {
              owner: "user:alice" as const,
              integration: template.integration,
              name: template.name,
              template: "none",
              address: "connections.mail.user.own",
              provider: "local",
              status: "connected" as const
            }
          ]),
        describeTools: () => Effect.succeed([])
      }

      const hints = (yield* listEffectiveTools(gateway, profile.id, { integrations: host })).map((tool) => ({
        tool: tool.tool,
        readOnly: tool.readOnly,
        destructive: tool.destructive,
        idempotent: tool.idempotent
      }))

      expect(hints).toEqual([
        { tool: "archive", readOnly: false, destructive: true, idempotent: true },
        { tool: "readEmail", readOnly: true, destructive: false, idempotent: true }
      ])
      const withGone = yield* listEffectiveTools(gateway, profile.id, { integrations: host, gone: true })
      expect(withGone.map((tool) => String(tool.tool))).toEqual(["archive", "readEmail", "vanished"])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("editing one profile leaves every other profile as it was", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const mail = { connection: connection("mail", "primary"), tool: ToolName.make("sendEmail") }
      const alpha = yield* createProfile(gateway, "alpha", { tools: [{ ...mail, decision: "allow" }] })
      const beta = yield* createProfile(gateway, "beta", { tools: [{ ...mail, decision: "allow" }] })

      yield* gateway.replaceProfileTools(alpha.id, [{ ...mail, decision: "require_approval" }])

      expect(yield* decisions(gateway, alpha.id)).toEqual(["mail.sendEmail=require_approval"])
      expect(yield* decisions(gateway, beta.id)).toEqual(["mail.sendEmail=allow"])
    }).pipe(Effect.provide(testServices))
  )
})
