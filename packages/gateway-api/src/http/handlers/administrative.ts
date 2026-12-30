import {
  AlreadyExists,
  InvalidInput,
  NotFound,
  profileActsFor,
  ProfileRevoked,
  whenPresent,
  withoutReply
} from "@integragents/contracts"
import {
  NonNegativeInt,
  patternProblem,
  PositiveInt,
  whenPresentMap,
  type ApprovalRuleId
} from "@integragents/contracts"
import { BlobStore, httpsOnlyUrlPolicy, Integrations, parseDestination } from "@integragents/integrations"
import { Duration, Effect, Stream } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import {
  connectionRefKey,
  type PendingApproval,
  type ProfileId,
  type ProfileToolInput,
  type TenantId
} from "@integragents/contracts"
import type { DriftReport } from "@integragents/gateway-core"
import { refreshIntegrationSnapshot } from "@integragents/gateway-core"
import {
  approveApproval,
  catalogProfileTools,
  decideApprovals,
  defaultTenantId,
  denyApproval,
  listEffectiveTools,
  refreshProfileTools
} from "@integragents/gateway-core"
import {
  generateApiKey,
  generateApprovalSigningSecret,
  newApprovalDestinationId,
  newProfileId,
  newSubjectId
} from "@integragents/gateway-core"
import { runMaintenance } from "@integragents/gateway-core"
import { deliverDueApprovalNotifications } from "@integragents/gateway-core"
import { GatewayEvents, GatewayStoreService } from "@integragents/gateway-core"
import type { GatewayResource, GatewayResourceChange } from "@integragents/gateway-core"
import { GatewayApi } from "../api.ts"
import { callerSubject, decidedBy, requireTenant } from "../identity.ts"
import { GatewayConfig } from "../services.ts"
import { capture } from "../observability.ts"
import { tenantConnections } from "../operations.ts"

/** Under Bun's ten-second idle timeout, and often enough for a client to notice a dead stream. */
const heartbeatInterval = Duration.seconds(5)

/** One invocation writes an approval, an audit record, and a delivery within milliseconds; the dashboard reloads once. */
const burstWindow = Duration.millis(100)

/**
 * One change per resource in a burst, naming every record the burst named.
 * A change that named none means the whole resource, so the merged one does too.
 */
const coalesce = (burst: Iterable<GatewayResourceChange>): ReadonlyArray<GatewayResourceChange> => {
  const merged = new Map<GatewayResource, ReadonlySet<string> | undefined>()
  for (const change of burst) {
    const known = merged.has(change.resource) ? merged.get(change.resource) : new Set<string>()
    merged.set(
      change.resource,
      known === undefined || change.ids === undefined ? undefined : new Set([...known, ...change.ids])
    )
  }
  return [...merged].map(([resource, ids]) => ({ resource, ...whenPresentMap("ids", ids, (set) => [...set]) }))
}

const toolRouteKey = ({ connection, tool }: Pick<ProfileToolInput, "connection" | "tool">): string =>
  `${connectionRefKey(connection)}\u0000${tool}`

export const AdministrativeLayer = HttpApiBuilder.group(GatewayApi, "administrative", (handlers) =>
  Effect.gen(function* () {
    const store = yield* GatewayStoreService
    const integrations = yield* Integrations
    const blobs = yield* BlobStore
    const config = yield* GatewayConfig
    const events = yield* GatewayEvents
    const ownedApprovalRule = Effect.fnUntraced(function* (id: ApprovalRuleId) {
      const tenantId = yield* requireTenant
      const rule = yield* capture(store.findApprovalRule(id))
      const profile = rule === undefined ? undefined : yield* capture(store.findProfileById(tenantId, rule.profileId))
      if (rule === undefined || profile === undefined) return yield* new NotFound({ resource: "approval-rule", id })
      return rule
    })
    const withDeliveries = Effect.fnUntraced(function* (tenantId: TenantId, approvals: ReadonlyArray<PendingApproval>) {
      const deliveries = yield* capture(
        store.listApprovalDeliveries(
          tenantId,
          approvals.map((approval) => approval.id)
        )
      )
      const deliveriesOf = Map.groupBy(deliveries, (delivery) => delivery.approvalId)
      return approvals.map((approval) => ({
        ...withoutReply(approval),
        deliveries: deliveriesOf.get(approval.id) ?? []
      }))
    })
    const requireProfile = Effect.fnUntraced(function* (tenantId: TenantId, id: ProfileId) {
      const profile = yield* capture(store.findProfileById(tenantId, id))
      if (profile === undefined) return yield* new NotFound({ resource: "profile", id })
      return profile
    })
    const liveProfile = Effect.fnUntraced(function* (tenantId: TenantId, id: ProfileId) {
      const profile = yield* requireProfile(tenantId, id)
      if (profile.revokedAt !== null) return yield* new ProfileRevoked({ profile: profile.name })
      return profile
    })
    const freeName = Effect.fnUntraced(function* (tenantId: TenantId, name: string, self?: ProfileId) {
      const trimmed = name.trim()
      if (trimmed.length === 0) return yield* new InvalidInput({ field: "name", problem: "a profile needs a name" })
      const taken = yield* capture(store.findProfileByName(tenantId, trimmed))
      if (taken !== undefined && taken.id !== self) {
        return yield* new AlreadyExists({ resource: "profile", id: trimmed })
      }
      return trimmed
    })
    /** One row per route, each naming an org tool the gateway still reaches or a delegation template. */
    const checkedTools = Effect.fnUntraced(function* (tools: ReadonlyArray<ProfileToolInput>) {
      const catalog = new Set((yield* capture(catalogProfileTools(integrations))).map(toolRouteKey))
      const routes = new Map<string, ProfileToolInput>()
      for (const entry of tools) {
        const key = toolRouteKey(entry)
        if (entry.connection.owner === "org" && !catalog.has(key)) {
          return yield* new NotFound({
            resource: "tool",
            id: `${entry.connection.integration}/${entry.connection.name}/${entry.tool}`
          })
        }
        routes.set(key, entry)
      }
      return [...routes.values()]
    })
    return handlers
      .handle("events", () =>
        Effect.map(requireTenant, (tenantId) =>
          Stream.unwrap(
            Effect.map(events.subscribe(tenantId), (changes) =>
              Stream.concat(
                Stream.make({ _tag: "Connected" as const }),
                Stream.merge(
                  changes.pipe(
                    Stream.groupedWithin(64, burstWindow),
                    Stream.flatMap((burst) => Stream.fromIterable(coalesce(burst))),
                    Stream.map((change) => ({ _tag: "Changed" as const, ...change }))
                  ),
                  Stream.map(Stream.tick(heartbeatInterval), () => ({ _tag: "Heartbeat" as const }))
                )
              )
            )
          )
        )
      )
      .handle("overview", () =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const [counts, connections, recentActivity] = yield* Effect.all([
            capture(store.overviewCounts(tenantId)),
            tenantConnections(tenantId),
            capture(
              store.listAudit(tenantId, {
                limit: PositiveInt.make(5),
                offset: NonNegativeInt.make(0)
              })
            )
          ])
          return { ...counts, connections: connections.length, recentActivity }
        })
      )
      .handle("listSubjects", () =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          return { subjects: yield* capture(store.listSubjects(tenantId)) }
        })
      )
      .handle("createSubject", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const id = request.payload.id ?? (yield* newSubjectId)
          if ((yield* capture(store.findSubjectById(id))) !== undefined) {
            return yield* new AlreadyExists({ resource: "subject", id })
          }
          return yield* capture(store.createSubject({ id, tenantId }))
        })
      )
      .handle("listProfiles", () =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const [profiles, grants, counts] = yield* Effect.all([
            capture(store.listProfiles(tenantId)),
            capture(store.listOAuthGrants(tenantId)),
            capture(store.profileCounts(tenantId))
          ])
          const countsOf = new Map(counts.map(({ profileId, ...held }) => [profileId, held]))
          return {
            profiles: profiles.map((profile) => ({
              profile,
              ...(countsOf.get(profile.id) ?? { tools: 0, approvalTools: 0, keys: 0 }),
              applications: grants.filter((grant) => grant.profileId === profile.id && grant.revokedAt === null).length
            })),
            ...whenPresent("gatewayUrl", config.dashboardUrl?.()),
            ...whenPresent("mcpUrl", config.mcpUrl?.())
          }
        })
      )
      .handle("createProfile", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const body = request.payload
          const name = yield* freeName(tenantId, body.name)
          const source = body.copyFrom === undefined ? undefined : yield* requireProfile(tenantId, body.copyFrom)
          const tools =
            body.tools !== undefined
              ? yield* checkedTools(body.tools)
              : source === undefined
                ? []
                : yield* capture(store.listProfileTools(source.id))
          return yield* capture(
            store.createProfile({
              id: yield* newProfileId,
              tenantId,
              name,
              tools,
              capabilities: body.capabilities ?? source?.capabilities ?? [],
              ...whenPresent("approvalMethod", body.approvalMethod ?? source?.approvalMethod),
              ...whenPresent(
                "approvalGroupWindowMinutes",
                body.approvalGroupWindowMinutes ?? source?.approvalGroupWindowMinutes
              ),
              ...whenPresent("includeNewTools", body.includeNewTools ?? source?.includeNewTools),
              approvalExpiryMinutes:
                body.approvalExpiryMinutes === undefined ? source?.approvalExpiryMinutes : body.approvalExpiryMinutes,
              ...whenPresent("subjects", body.subjects ?? source?.subjects),
              ...whenPresent(
                "destinationIds",
                source === undefined ? undefined : yield* capture(store.listProfileApprovalDestinationIds(source.id))
              )
            })
          )
        })
      )
      .handle("renameProfile", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const profile = yield* liveProfile(tenantId, request.params["id"])
          const name = yield* freeName(tenantId, request.payload.name, profile.id)
          return yield* capture(store.renameProfile(tenantId, profile.id, name))
        })
      )
      .handle("updateProfileSettings", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const profile = yield* liveProfile(tenantId, request.params["id"])
          const settings = request.payload
          return yield* capture(
            store.updateProfileSettings(tenantId, profile.id, {
              ...settings,
              approvalExpiryMinutes:
                settings.approvalExpiryMinutes === undefined
                  ? profile.approvalExpiryMinutes
                  : settings.approvalExpiryMinutes,
              subjects: settings.subjects ?? profile.subjects
            })
          )
        })
      )
      .handle("profileTools", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const profile = yield* requireProfile(tenantId, request.params["id"])
          const subject = yield* callerSubject
          // The page shows what is stored at once, and hears of changes as events.
          yield* capture(refreshProfileTools(store, integrations, profile.id, { subject }))
          return {
            tools: yield* capture(
              listEffectiveTools(store, profile.id, { schemas: request.query["schemas"], integrations, subject })
            )
          }
        })
      )
      .handle("replaceProfileTools", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const profile = yield* liveProfile(tenantId, request.params["id"])
          const tools = yield* checkedTools(request.payload.tools)
          const subject = yield* callerSubject
          const listed = yield* capture(listEffectiveTools(store, profile.id, { integrations, subject }))
          const shown = new Set([...listed, ...tools].map(toolRouteKey))
          // Whoever sends the list never saw the tools their connection stopped offering, so those keep their decision.
          const unseen = (yield* capture(store.listProfileTools(profile.id))).filter(
            (tool) => !shown.has(toolRouteKey(tool))
          )
          const saved = yield* capture(store.replaceProfileTools(profile.id, [...tools, ...unseen]))
          return { tools: saved.filter((tool) => shown.has(toolRouteKey(tool))) }
        })
      )
      .handle("listApprovalRules", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const profile = yield* requireProfile(tenantId, request.params["id"])
          return { rules: yield* capture(store.listApprovalRules(profile.id)) }
        })
      )
      .handle("updateApprovalRule", (request) =>
        Effect.gen(function* () {
          const rule = yield* ownedApprovalRule(request.params["id"])
          const problem = patternProblem(request.payload)
          if (problem !== undefined) return yield* new InvalidInput({ field: "pattern", problem })
          return yield* capture(store.updateApprovalRule(rule.id, request.payload))
        })
      )
      .handle("deleteApprovalRule", (request) =>
        Effect.gen(function* () {
          const rule = yield* ownedApprovalRule(request.params["id"])
          yield* capture(store.deleteApprovalRule(rule.id))
          return { deleted: true as const }
        })
      )
      .handle("listApprovalDestinations", () =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          return { destinations: yield* capture(store.listApprovalDestinations(tenantId)) }
        })
      )
      .handle("createApprovalDestination", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const url = parseDestination(request.payload.url, httpsOnlyUrlPolicy)
          if (url === undefined)
            return yield* new InvalidInput({
              field: "url",
              problem: "a webhook URL must be a public HTTPS URL without embedded credentials"
            })
          const name = request.payload.name
          const existing = yield* capture(store.listApprovalDestinations(tenantId))
          if (existing.some((destination) => destination.name === name))
            return yield* new AlreadyExists({ resource: "approval-destination", id: name })
          const signingSecret = yield* generateApprovalSigningSecret
          const destination = yield* capture(
            store.createApprovalDestination({
              id: yield* newApprovalDestinationId,
              tenantId,
              name,
              url: url.toString(),
              signingSecret
            })
          )
          return { destination, signingSecret }
        })
      )
      .handle("deleteApprovalDestination", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          yield* capture(store.deleteApprovalDestination(tenantId, request.params["id"]))
          return { deleted: true as const }
        })
      )
      .handle("getProfileApprovalDestinations", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const profile = yield* requireProfile(tenantId, request.params["id"])
          return { destinationIds: yield* capture(store.listProfileApprovalDestinationIds(profile.id)) }
        })
      )
      .handle("replaceProfileApprovalDestinations", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const profile = yield* liveProfile(tenantId, request.params["id"])
          const available = yield* capture(store.listApprovalDestinations(tenantId))
          const selected = new Set(request.payload.destinationIds)
          if (available.filter((destination) => selected.has(destination.id)).length !== selected.size) {
            return yield* new InvalidInput({
              field: "destinationIds",
              problem: "one or more approval destinations do not belong to this tenant"
            })
          }
          return {
            destinationIds: yield* capture(
              store.replaceProfileApprovalDestinations(tenantId, profile.id, [...selected])
            )
          }
        })
      )
      .handle("issueKey", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const profile = yield* liveProfile(tenantId, request.params["id"])
          const name = request.payload.name.trim()
          if (name.length === 0)
            return yield* new InvalidInput({ field: "name", problem: "name the key after the app that will use it" })
          const issuer = yield* callerSubject
          const own = issuer !== undefined && profileActsFor(profile, issuer) ? issuer : null
          const subject = request.payload.subject === undefined ? own : request.payload.subject
          if (subject !== null && subject !== own) {
            const known = yield* capture(store.findSubjectById(subject))
            if (known === undefined || known.tenantId !== tenantId) {
              return yield* new NotFound({ resource: "subject", id: subject })
            }
            if (!profileActsFor(profile, subject)) {
              return yield* new InvalidInput({ field: "subject", problem: `the profile does not act for ${subject}` })
            }
          }
          const key = yield* generateApiKey
          yield* capture(
            store.addApiKey({
              id: key.id,
              profileId: profile.id,
              name,
              hash: key.hash,
              ...whenPresent("subjectId", subject ?? undefined)
            })
          )
          return { id: key.id, profileId: profile.id, name, subject, secret: key.secret }
        })
      )
      .handle("listKeys", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const profile = yield* requireProfile(tenantId, request.params["id"])
          const keys = yield* capture(store.listApiKeys(profile.id))
          return {
            keys: keys.map((key) => ({
              id: key.id,
              profileId: key.profileId,
              name: key.name,
              subject: key.subjectId,
              createdAt: key.createdAt,
              lastUsedAt: key.lastUsedAt,
              revokedAt: key.revokedAt
            }))
          }
        })
      )
      .handle("revokeKey", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const keyId = request.params["id"]
          const revoked = yield* capture(store.revokeApiKey(tenantId, keyId))
          if (!revoked) return yield* new NotFound({ resource: "api-key", id: keyId })
          return { revoked: true as const, key: keyId }
        })
      )
      .handle("revokeProfile", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const profile = yield* requireProfile(tenantId, request.params["id"])
          if (tenantId === defaultTenantId && config.signInProfiles?.includes(profile.name) === true)
            return yield* new InvalidInput({
              field: "profile",
              problem: `the gateway signs this machine in with ${profile.name}, so it cannot be revoked`
            })
          yield* capture(store.revokeProfile(tenantId, profile.id))
          const cancelled = yield* capture(store.cancelApprovalsForProfile(profile.id))
          return { revoked: true as const, cancelledApprovals: cancelled.length }
        })
      )
      .handle("listApprovals", () =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          return {
            approvals: yield* withDeliveries(tenantId, yield* capture(store.listApprovals(tenantId, "pending")))
          }
        })
      )
      .handle("listDecidedApprovals", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const { limit, offset, status } = request.query
          const approvals = yield* capture(
            store.listDecidedApprovals(tenantId, { limit, offset, ...whenPresent("status", status) })
          )
          return {
            approvals: yield* withDeliveries(tenantId, approvals),
            total: yield* capture(store.countDecidedApprovals(tenantId, status)),
            limit,
            offset
          }
        })
      )
      .handle("approve", (request) =>
        Effect.gen(function* () {
          return yield* capture(
            approveApproval(
              { store, integrations, retentionDays: config.retentionDays },
              {
                tenantId: yield* requireTenant,
                id: request.params["id"],
                decidedBy: yield* decidedBy,
                ...whenPresent("arguments", request.payload.arguments)
              }
            )
          )
        })
      )
      .handle("decideApprovals", (request) =>
        Effect.gen(function* () {
          return yield* capture(
            decideApprovals(
              { store, integrations, retentionDays: config.retentionDays },
              {
                tenantId: yield* requireTenant,
                ids: request.payload.ids,
                verdict: request.payload.verdict,
                decidedBy: yield* decidedBy,
                remember: request.payload.remember ?? false
              }
            )
          )
        })
      )
      .handle("deny", (request) =>
        Effect.gen(function* () {
          return yield* capture(
            denyApproval(store, {
              tenantId: yield* requireTenant,
              id: request.params["id"],
              decidedBy: yield* decidedBy
            })
          )
        })
      )
      .handle("refreshDrift", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const slug = request.query["integration"]
          const slugs =
            slug === undefined ? (yield* capture(integrations.listIntegrations())).map((entry) => entry.slug) : [slug]
          const reports: Array<DriftReport> = []
          for (const integration of slugs) {
            reports.push(
              yield* capture(refreshIntegrationSnapshot({ store: store, integrations }, integration, tenantId))
            )
          }
          return { reports }
        })
      )
      .handle("maintenance", () =>
        Effect.gen(function* () {
          const report = yield* capture(runMaintenance(store, blobs))
          yield* capture(
            deliverDueApprovalNotifications({
              store,
              ...whenPresent("dashboardUrl", config.dashboardUrl?.())
            })
          )
          return report
        })
      )
      .handle("audit", (request) =>
        Effect.gen(function* () {
          const tenantId = yield* requireTenant
          const query = request.query
          const filter = {
            ...whenPresent("profileId", query["profileId"]),
            ...whenPresent("alias", query["alias"]),
            ...whenPresent("tool", query["tool"]),
            ...whenPresent("outcome", query["outcome"]),
            ...whenPresent("since", query["since"])
          }
          const limit = query["limit"]
          const offset = query["offset"]
          return {
            records: yield* capture(store.listAudit(tenantId, { ...filter, limit, offset })),
            total: yield* capture(store.countAudit(tenantId, filter)),
            limit,
            offset
          }
        })
      )
      .handle("auditedCall", (request) =>
        Effect.gen(function* () {
          const { id } = request.params
          const call = yield* capture(store.getAudit(yield* requireTenant, id))
          return call ?? (yield* new NotFound({ resource: "audit-record", id }))
        })
      )
  })
)
