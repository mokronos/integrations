import { Duration, Effect, Option, Schema, Stream } from "effect"
import type { HttpClient } from "effect/http"
import {
  Alias,
  aliasForConnection,
  connectionRefOf,
  IntegrationSlug,
  InvalidInput,
  NotFound,
  onlyAccount,
  privateAccount,
  ToolName,
  userOwner,
  whenPresent,
  whenPresentMap,
  type CryptoServices
} from "@integragents/contracts"
import type {
  ApprovalId,
  ConnectionName,
  ConnectionOwner,
  IntegrationError,
  IntegrationValidationFinding,
  Json,
  PendingApproval,
  Profile,
  ProfileId,
  SubjectId,
  TenantId
} from "@integragents/contracts"
import {
  AuthTemplateSlug,
  Integrations,
  provisionIntegration,
  validateIntegrationNode
} from "@integragents/integrations"
import type { IntegrationServices, StorageError } from "@integragents/integrations"
import {
  approvalLink,
  boundToolAddress,
  coreInvokeDependencies,
  deliverDueApprovalNotifications,
  GatewayEvents,
  GatewayStoreService,
  includeConnectionTools,
  toGatewayError
} from "@integragents/gateway-core"
import type {
  CallerFailure,
  GatewayResourceChange,
  GatewayStoreError,
  InvokeDependencies,
  OAuthSessionError,
  PasswordError
} from "@integragents/gateway-core"
import { capture, undeclaredFailure } from "./observability.ts"
import { BackgroundScope, GatewayConfig } from "./services.ts"
import { OAuthFlowSessions } from "@integragents/gateway-core"

/** Everything a gateway operation may reach for, whichever surface invoked it. */
export type GatewayOperationServices =
  | GatewayStoreService
  | GatewayEvents
  | IntegrationServices
  | OAuthFlowSessions
  | GatewayConfig
  | BackgroundScope
  | CryptoServices
  | HttpClient.HttpClient

export const requireSlug = (value: string): Effect.Effect<IntegrationSlug, NotFound> =>
  Option.match(Schema.decodeUnknownOption(IntegrationSlug)(value), {
    onNone: () => Effect.fail(new NotFound({ resource: "integration", id: value })),
    onSome: Effect.succeed
  })

export const requireIntegration = Effect.fnUntraced(function* (value: string) {
  const integrations = yield* Integrations
  const found = yield* capture(integrations.findIntegration(yield* requireSlug(value)))
  if (Option.isNone(found)) return yield* new NotFound({ resource: "integration", id: value })
  return found.value
})

/** What callers receive for a failure of the integrations they asked about; storage failures leave as a trace id. */
export const asCallerFailure = <A, R>(
  effect: Effect.Effect<A, CallerFailure | StorageError | OAuthSessionError | GatewayStoreError | PasswordError, R>,
  integration?: string
): Effect.Effect<A, IntegrationError, R> =>
  capture(effect).pipe(Effect.mapError((failure) => toGatewayError(failure, integration)))

export const invokeDependencies: Effect.Effect<
  InvokeDependencies,
  never,
  GatewayStoreService | Integrations | OAuthFlowSessions | GatewayConfig | BackgroundScope
> = Effect.gen(function* () {
  const store = yield* GatewayStoreService
  const config = yield* GatewayConfig
  const background = yield* BackgroundScope
  return yield* coreInvokeDependencies({
    argumentRetentionDays: config.retentionDays,
    approvalUrlOf: (approvalId) => approvalLink(config.dashboardUrl?.(), approvalId),
    onApprovalCreated: () =>
      capture(
        deliverDueApprovalNotifications({
          store,
          ...whenPresent("dashboardUrl", config.dashboardUrl?.())
        })
      ).pipe(Effect.catchCause(undeclaredFailure), Effect.forkIn(background), Effect.asVoid)
  })
})

type AuthMethodChoice = { readonly id: string; readonly template: string; readonly kind: string }

const selectAuthMethod = (
  methods: ReadonlyArray<AuthMethodChoice>,
  template: string | undefined
): AuthMethodChoice | undefined => {
  if (template !== undefined) {
    return methods.find((method) => method.template === template || method.id === template)
  }
  if (methods.length === 0) return { id: "none", template: "none", kind: "none" }
  return methods.find((method) => method.kind === "oauth") ?? methods[0]
}

/** Who connects a service: a tenant, through the app of one of its profiles unless a person does it in the dashboard. */
export interface Provisioner {
  readonly tenantId: TenantId
  readonly profileId: ProfileId | undefined
  /** The person connecting it, whose own account it is unless it is shared. */
  readonly subject: SubjectId | undefined
}

/** Registers an integration. One that needs no credential is connected already, and its tools join the profile asking for it. */
export const discoverIntegration = Effect.fn("Gateway.discover")(function* (
  { tenantId, profileId }: Provisioner,
  url: string,
  options: { readonly slug?: IntegrationSlug; readonly name?: string }
) {
  const store = yield* GatewayStoreService
  const integrations = yield* Integrations
  const before = yield* capture(integrations.listConnections({ owner: "org" }))
  const discovery = yield* provisionIntegration(url, options)
  const existed = before.some((entry) => entry.integration === discovery.integration.slug && entry.name === onlyAccount)
  if (discovery.tools.length > 0 && !existed) {
    yield* capture(
      includeConnectionTools({
        store,
        integrations,
        tenantId,
        owner: "org",
        integration: discovery.integration.slug,
        connection: onlyAccount,
        requestedBy: profileId
      })
    )
  }
  return discovery
})

export interface Account {
  readonly owner: ConnectionOwner
  readonly name: ConnectionName
}

interface RequestedAccount {
  readonly connection?: ConnectionName | undefined
  readonly shared?: boolean | undefined
}

const accountExists = Effect.fn("Gateway.accountExists")(function* (
  integration: IntegrationSlug,
  { owner, name }: Account
) {
  const integrations = yield* Integrations
  const held = yield* capture(integrations.listConnections({ integration, owner }))
  return held.some((entry) => entry.name === name)
})

/** The account a request connects: the caller's own, unless it asks for one everybody shares. */
export const accountOf = Effect.fn("Gateway.accountOf")(function* (
  integration: IntegrationSlug,
  subject: SubjectId | undefined,
  { connection, shared }: RequestedAccount
): Effect.fn.Return<Account, InvalidInput, Integrations> {
  if (shared !== true) {
    if (subject !== undefined) return { owner: userOwner(subject), name: connection ?? privateAccount }
    return yield* new InvalidInput({
      field: "shared",
      problem:
        "this credential acts for no person, so it can only connect accounts everybody shares; ask for a shared one, and name it"
    })
  }
  if (connection === undefined) {
    return yield* new InvalidInput({ field: "connection", problem: "a shared account needs a name, such as team" })
  }
  const account: Account = { owner: "org", name: connection }
  if (connection === onlyAccount && !(yield* accountExists(integration, account))) {
    return yield* new InvalidInput({
      field: "connection",
      problem: `${onlyAccount} is what the gateway calls the only account of a service without a login; name this one, such as team`
    })
  }
  return account
})

export const connectWithCredentials = Effect.fn("Gateway.connect")(function* (
  { tenantId, profileId, subject }: Provisioner,
  body: RequestedAccount & {
    readonly integration: string
    readonly template?: string | undefined
    readonly values?: Readonly<Record<string, string>> | undefined
  }
) {
  const store = yield* GatewayStoreService
  const integrations = yield* Integrations
  const integration = yield* requireIntegration(body.integration)
  const slug = integration.slug
  const method = selectAuthMethod(integration.authMethods, body.template)
  if (method === undefined) {
    return yield* new NotFound({
      resource: "auth-template",
      id: `${integration.slug}/${body.template}`,
      known: integration.authMethods.map((candidate) => candidate.template)
    })
  }
  if (method.kind === "oauth") {
    return yield* new InvalidInput({
      field: "template",
      problem: `${method.template} is an OAuth method of ${integration.slug}; start it with the OAuth flow, not with credential values`
    })
  }
  const values = body.values ?? {}
  const names = Object.keys(values)
  if (method.kind !== "none" && Object.values(values).every((value) => value.trim().length === 0)) {
    return yield* new InvalidInput({
      field: "values",
      problem: `${integration.slug} needs a credential for ${method.template}; pass it as values.token`
    })
  }
  const account: Account =
    method.kind === "none" ? { owner: "org", name: onlyAccount } : yield* accountOf(slug, subject, body)
  const { owner, name } = account
  const fresh = !(yield* accountExists(slug, account))
  const connection = yield* capture(
    integrations.createConnection({
      owner,
      integration: slug,
      name,
      template: AuthTemplateSlug.make(method.template),
      ...(names.length === 0
        ? { value: "" }
        : names.length === 1 && values["token"] !== undefined
          ? { value: values["token"] }
          : { values })
    })
  )
  if (fresh) {
    yield* capture(
      includeConnectionTools({
        store,
        integrations,
        tenantId,
        owner,
        integration: slug,
        connection: connection.name,
        requestedBy: profileId
      })
    )
  }
  const tools = yield* capture(integrations.toolSummaries({ integration: slug, owner, connection: connection.name }))
  return { connection, tools }
})

export const startOAuthConnection = Effect.fn("Gateway.startOAuth")(function* (
  { tenantId, profileId, subject }: Provisioner,
  body: RequestedAccount & {
    readonly integration: string
    readonly template?: string | undefined
    readonly clientId?: string | undefined
    readonly clientSecret?: string | undefined
    readonly timeoutSeconds?: number | undefined
  }
) {
  const oauth = yield* OAuthFlowSessions
  const integration = yield* requireIntegration(body.integration)
  const method = integration.authMethods.find((candidate) =>
    body.template === undefined
      ? candidate.kind === "oauth"
      : candidate.template === body.template || candidate.id === body.template
  )
  if (method === undefined || method.kind !== "oauth") {
    return yield* new NotFound({
      resource: "auth-template",
      id: `${integration.slug}/${body.template ?? "oauth"}`,
      known: integration.authMethods
        .filter((candidate) => candidate.kind === "oauth")
        .map((candidate) => candidate.template)
    })
  }
  const account = yield* accountOf(integration.slug, subject, body)
  return yield* oauth
    .start({
      integration: integration.slug,
      connection: account.name,
      authMethod: method,
      bindingTenant: tenantId,
      ...whenPresent("requestedBy", profileId),
      ...whenPresent("subject", account.owner === "org" ? undefined : subject),
      newConnection: !(yield* accountExists(integration.slug, account)),
      ...whenPresent("clientId", body.clientId),
      ...whenPresent("clientSecret", body.clientSecret),
      ...whenPresentMap("timeoutMs", body.timeoutSeconds, (seconds) => Math.max(1, seconds) * 1000)
    })
    .pipe((started) => asCallerFailure(started, integration.slug))
})

export const removeConnectionByName = Effect.fn("Gateway.removeConnection")(function* (
  tenantId: TenantId,
  requested: { readonly owner: ConnectionOwner; readonly integration: string; readonly name: string }
) {
  const store = yield* GatewayStoreService
  const integrations = yield* Integrations
  const { owner, integration, name } = requested
  const connections = (yield* capture(integrations.listConnections())).filter(
    (connection) => connection.integration === integration
  )
  const match = connections.find((connection) => connection.owner === owner && connection.name === name)
  if (match === undefined) {
    const labelled = (label: string, of: ConnectionOwner) => (of === "org" ? label : `${label} (${of})`)
    return yield* new NotFound({
      resource: "connection",
      id: labelled(`${integration}/${name}`, owner),
      known: connections.map((connection) => labelled(connection.name, connection.owner))
    })
  }
  yield* capture(
    integrations.removeConnection({
      owner: match.owner,
      integration: match.integration,
      name: match.name
    })
  )
  yield* capture(store.removeProfileConnection(tenantId, connectionRefOf(match.owner, match.integration, match.name)))
  return { removed: true as const, owner, integration, connection: match.name }
})

const GatewayNodeSource = Schema.Struct({
  source: Schema.Struct({
    kind: Schema.Literal("gateway"),
    alias: Schema.String,
    tool: Schema.String
  })
})

const validateGatewayNode = Effect.fn("Gateway.validateGatewayNode")(function* (
  profileId: ProfileId | undefined,
  source: { readonly alias: string; readonly tool: string },
  live: boolean
) {
  const store = yield* GatewayStoreService
  const integrations = yield* Integrations
  const findings: Array<IntegrationValidationFinding> = []
  const aliasIsWellFormed = Schema.is(Alias)(source.alias)
  findings.push(
    aliasIsWellFormed
      ? { severity: "info", check: "structural", message: "Gateway integration reference is valid" }
      : {
          severity: "error",
          check: "structural",
          message: `Alias "${source.alias}" must be lowercase letters, digits, hyphens and underscores`
        }
  )

  if (aliasIsWellFormed && live) {
    const profileTools = profileId === undefined ? [] : yield* capture(store.listProfileTools(profileId))
    const accessTool = profileTools.find(
      (tool) => tool.tool === source.tool && aliasForConnection(tool.connection) === source.alias
    )
    if (profileId === undefined) {
      findings.push({
        severity: "error",
        check: "authorization",
        message: "Gateway aliases belong to a profile; validate this node with i and one of the profile's keys"
      })
    } else if (accessTool === undefined) {
      findings.push({
        severity: "error",
        check: "authorization",
        message: `${source.alias}.${source.tool} is not authorized for this key`
      })
    } else {
      findings.push({
        severity: "info",
        check: "authorization",
        message: `${source.alias}.${source.tool} resolves to ${accessTool.connection.integration}/${accessTool.connection.name}`
      })
      const address = boundToolAddress(accessTool.connection, ToolName.make(source.tool))
      const tools = yield* capture(integrations.toolSummaries())
      findings.push(
        tools.some((candidate) => candidate.address === address)
          ? { severity: "info", check: "catalog", message: `${source.tool} is available` }
          : {
              severity: "error",
              check: "catalog",
              message: `${source.tool} is bound but no longer in the catalog: ${address}`
            }
      )
    }
  }

  return { ok: !findings.some((finding) => finding.severity === "error"), findings }
})

export const validateReference = Effect.fn("Gateway.validate")(function* (
  profileId: ProfileId | undefined,
  node: Json,
  live: boolean
) {
  if (Schema.is(GatewayNodeSource)(node)) {
    return yield* validateGatewayNode(profileId, node.source, live)
  }
  return yield* capture(validateIntegrationNode(node, { live }))
})

/** A frozen call as its proposer may read it; other profiles' approvals do not exist for this one. */
export const findProfileApproval = Effect.fn("Gateway.findProfileApproval")(function* (
  profile: Profile,
  id: ApprovalId
) {
  const store = yield* GatewayStoreService
  const approval = yield* capture(store.getApproval(profile.tenantId, id))
  if (approval === undefined || approval.profileId !== profile.id) {
    return yield* new NotFound({ resource: "approval", id })
  }
  return approval
})

const undecided = (approval: PendingApproval): boolean =>
  approval.status === "pending" || approval.status === "executing"

/** Reads something until it is `settled`, looking again at each change that concerns it, or as it stands after `seconds`. */
export const readUntil = <A, E, R>(input: {
  readonly tenantId: TenantId
  readonly seconds: number
  readonly read: Effect.Effect<A, E, R>
  readonly concerns: (change: GatewayResourceChange) => boolean
  readonly settled: (current: A) => boolean
}): Effect.Effect<A, E, R | GatewayEvents> =>
  Effect.gen(function* () {
    const events = yield* GatewayEvents
    const changes = yield* events.subscribe(input.tenantId)
    const first = yield* input.read
    if (input.seconds === 0 || input.settled(first)) return first
    const settled = yield* changes.pipe(
      Stream.filter(input.concerns),
      Stream.mapEffect(() => input.read),
      Stream.filter(input.settled),
      Stream.runHead,
      Effect.timeoutOption(Duration.seconds(input.seconds))
    )
    return yield* Option.match(Option.flatten(settled), { onNone: () => input.read, onSome: Effect.succeed })
  }).pipe(Effect.scoped)

/** An approval once the call has run or was refused, or as it stands after `seconds`. */
export const awaitProfileApproval = (profile: Profile, id: ApprovalId, seconds: number) =>
  readUntil({
    tenantId: profile.tenantId,
    seconds,
    read: findProfileApproval(profile, id),
    concerns: ({ resource, ids }) => resource === "approvals" && (ids === undefined || ids.includes(id)),
    settled: (approval) => !undecided(approval)
  }).pipe(Effect.withSpan("Gateway.awaitProfileApproval"))
