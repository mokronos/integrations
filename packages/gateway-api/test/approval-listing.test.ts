import { describe, expect, it } from "@effect/vitest"
import { Clock, Effect, Schema } from "effect"
import { testServices } from "./fixtures.ts"
import { aliasForConnection, defaultTenantId, newApprovalDestinationId, newApprovalId, ToolName } from "./gateway.ts"
import type { ApprovalId, Caller } from "./gateway.ts"
import { connection, setup } from "./http-support.ts"

const noCaller: Caller = {
  apiKeyId: null,
  oauthGrantId: null,
  oauthApplicationId: null,
  credentialName: null,
  agent: null
}

const Listed = Schema.Struct({
  approvals: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      status: Schema.String,
      deliveries: Schema.Array(Schema.Struct({ approvalId: Schema.String, destinationName: Schema.String }))
    })
  )
})
const decodeListed = Schema.decodeUnknownSync(Listed)
const decodePage = Schema.decodeUnknownSync(
  Schema.Struct({ ...Listed.fields, total: Schema.Number, limit: Schema.Number, offset: Schema.Number })
)
const idsOf = (listed: typeof Listed.Type) => listed.approvals.map((approval) => approval.id)

/** A gateway whose clock stands still, so every approval made in it has the same timestamp. */
const gatewayWithApprovals = Effect.gen(function* () {
  const { call, store, profile } = yield* setup({ capabilities: ["administer_gateway"] })
  const destination = yield* store.createApprovalDestination({
    id: yield* newApprovalDestinationId,
    tenantId: defaultTenantId,
    name: "phone",
    url: "https://notify.example/approvals",
    signingSecret: "igs_secret"
  })
  yield* store.replaceProfileApprovalDestinations(defaultTenantId, profile.id, [destination.id])

  const freeze = Effect.gen(function* () {
    const id = yield* newApprovalId
    yield* store.createApproval({
      id,
      tenantId: defaultTenantId,
      profileId: profile.id,
      caller: noCaller,
      alias: aliasForConnection(connection),
      tool: ToolName.make("sendEmail"),
      arguments: { to: id },
      groupWindowMinutes: 0,
      expiresAt: new Date((yield* Clock.currentTimeMillis) + 86_400_000)
    })
    return id
  })
  const settle = (id: ApprovalId) =>
    store.settleApproval({
      tenantId: defaultTenantId,
      id,
      status: "denied",
      decidedBy: "me",
      result: null,
      error: null
    })
  const freezeMany = (count: number) => Effect.all(Array.from({ length: count }, () => freeze))
  return {
    call,
    settle,
    freezeMany,
    decideMany: (count: number) => Effect.tap(freezeMany(count), (ids) => Effect.forEach(ids, settle)),
    waiting: Effect.map(call("GET", "/v1/approvals"), ({ body }) => decodeListed(body)),
    decided: (query: string) =>
      Effect.map(call("GET", `/v1/approvals/decided?${query}`), ({ body }) => decodePage(body))
  }
})

describe("listing approvals", () => {
  it.effect("answers every waiting call at once, and none that were decided", () =>
    Effect.gen(function* () {
      const { decideMany, freezeMany, waiting } = yield* gatewayWithApprovals
      yield* decideMany(3)
      const pending = yield* freezeMany(120)

      const listed = yield* waiting
      expect(idsOf(listed).sort()).toEqual([...pending].sort())
      for (const approval of listed.approvals) {
        expect(approval.deliveries).toEqual([{ approvalId: approval.id, destinationName: "phone" }])
      }
    }).pipe(Effect.provide(testServices))
  )

  it.effect("answers decided calls a page at a time, each once even when their timestamps are equal", () =>
    Effect.gen(function* () {
      const { decideMany, decided, freezeMany } = yield* gatewayWithApprovals
      yield* freezeMany(1)
      expect(yield* decided("limit=2")).toEqual({ approvals: [], total: 0, limit: 2, offset: 0 })

      const one = yield* decideMany(1)
      expect(idsOf(yield* decided("limit=2"))).toEqual(one)

      const two = [...one, ...(yield* decideMany(1))]
      expect(idsOf(yield* decided("limit=2")).sort()).toEqual([...two].sort())
      expect(yield* decided("limit=2&offset=2")).toEqual({ approvals: [], total: 2, limit: 2, offset: 2 })

      const three = [...two, ...(yield* decideMany(1))]
      const pages = [yield* decided("limit=2"), yield* decided("limit=2&offset=2")]
      expect(pages.map((page) => [page.approvals.length, page.total])).toEqual([
        [2, 3],
        [1, 3]
      ])
      expect(pages.flatMap(idsOf).sort()).toEqual([...three].sort())
      for (const approval of pages.flatMap((page) => page.approvals)) {
        expect(approval.deliveries).toEqual([{ approvalId: approval.id, destinationName: "phone" }])
      }

      yield* decideMany(50)
      const { approvals, total } = yield* decided("")
      expect([approvals.length, total]).toEqual([50, 53])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("skips no decided call when another one is decided between two pages", () =>
    Effect.gen(function* () {
      const { decideMany, decided, freezeMany, settle } = yield* gatewayWithApprovals
      const waiting = yield* freezeMany(8)
      const before = yield* decideMany(8)

      const read = new Set<string>()
      for (let offset = 0, total = Infinity; offset < total; offset += 3) {
        const page = yield* decided(`limit=3&offset=${offset}`)
        for (const id of idsOf(page)) read.add(id)
        total = page.total
        const next = waiting.pop()
        if (next !== undefined) yield* settle(next)
      }
      expect(before.filter((id) => !read.has(id))).toEqual([])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("filters decided calls by status, and refuses a page it cannot read the way the audit trail does", () =>
    Effect.gen(function* () {
      const { call, decideMany, decided } = yield* gatewayWithApprovals
      yield* decideMany(2)
      expect((yield* decided("status=denied&limit=1")).total).toBe(2)
      expect((yield* decided("status=approved")).total).toBe(0)

      for (const query of ["limit=abc", "limit=0", "limit=1.5", "offset=-1", "offset=nope"]) {
        const refused = yield* call("GET", `/v1/approvals/decided?${query}`)
        expect(refused.status).toBe(400)
        expect(refused).toEqual(yield* call("GET", `/v1/audit?${query}`))
      }
      expect((yield* call("GET", "/v1/approvals/decided?status=pending")).status).toBe(400)
    }).pipe(Effect.provide(testServices))
  )
})
