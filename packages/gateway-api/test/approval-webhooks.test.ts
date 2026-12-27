import { describe, expect, it } from "@effect/vitest"
import { Effect, Schedule } from "effect"
import type { SqlClient } from "effect/sql"
import { testServices } from "./fixtures.ts"
import { aliasForConnection, defaultTenantId, newApprovalDestinationId } from "./gateway.ts"
import type { GatewayHandlerOptions } from "./gateway.ts"
import { connection, mcpClient, setup } from "./http-support.ts"

/** A destination that takes a delivery and answers it only once `release` is called. */
const heldDestination = Effect.acquireRelease(
  Effect.sync(() => {
    const arrived = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        arrived.resolve()
        await released.promise
        return new Response("ok")
      }
    })
    return { url: server.url.href, arrived: arrived.promise, release: released.resolve, server }
  }),
  ({ server }) => Effect.sync(() => void server.stop(true))
)

const asking = Effect.fnUntraced(function* (options: Pick<GatewayHandlerOptions, "errorCapture"> = {}) {
  const destination = yield* heldDestination
  const gateway = yield* setup({ decision: "require_approval", ...options })
  const { id } = yield* gateway.store.createApprovalDestination({
    id: yield* newApprovalDestinationId,
    tenantId: defaultTenantId,
    name: "phone",
    url: destination.url,
    signingSecret: "igs_secret"
  })
  yield* gateway.store.replaceProfileApprovalDestinations(defaultTenantId, gateway.profile.id, [id])
  const execute = gateway.call("POST", "/v1/execute", {
    body: { alias: aliasForConnection(connection), tool: "sendEmail", arguments: { to: "a@b.c" } }
  })
  return { ...gateway, destination, execute }
})

const deliveriesIn = (sql: SqlClient.SqlClient) =>
  sql.unsafe<{ id: string; status: string; attempts: number; next_attempt_at: number | null }>(
    "SELECT id, status, attempts, next_attempt_at FROM gateway_approval_delivery"
  )

const delivered = (sql: SqlClient.SqlClient) =>
  deliveriesIn(sql).pipe(
    Effect.repeat({
      until: (deliveries) => deliveries.every((delivery) => delivery.status === "delivered"),
      schedule: Schedule.spaced("5 millis")
    })
  )

describe("approval webhooks", () => {
  it.live("a call on /v1/execute answers before its webhook does, and the delivery still settles", () =>
    Effect.gen(function* () {
      const { destination, execute, sql } = yield* asking()

      const answer = yield* execute
      yield* Effect.promise(() => destination.arrived)

      expect(answer.body["status"]).toBe("pending")
      expect(yield* deliveriesIn(sql)).toMatchObject([{ status: "pending", attempts: 0 }])
      destination.release()
      expect(yield* delivered(sql)).toHaveLength(1)
    }).pipe(Effect.provide(testServices))
  )

  it.live("a tool call over MCP answers before its webhook does, and the delivery still settles", () =>
    Effect.gen(function* () {
      const { destination, handle, key, sql } = yield* asking()
      const client = yield* mcpClient(handle, key.secret)

      const answer = yield* Effect.promise(() =>
        client.callTool({ name: "user___sebastian___gmail___work__sendEmail", arguments: { to: "a@b.c" } })
      )
      yield* Effect.promise(() => destination.arrived)

      expect(answer.structuredContent).toMatchObject({ status: "pending" })
      expect(yield* deliveriesIn(sql)).toMatchObject([{ status: "pending", attempts: 0 }])
      destination.release()
      expect(yield* delivered(sql)).toHaveLength(1)
    }).pipe(Effect.provide(testServices))
  )

  it.live("a storage failure under a delivery is reported and leaves the call pending", () =>
    Effect.gen(function* () {
      const reported = Promise.withResolvers<string | undefined>()
      const { execute, sql } = yield* asking({
        errorCapture: { captureException: (_cause, { operation }) => Effect.sync(() => reported.resolve(operation)) }
      })
      yield* sql.unsafe(
        "CREATE TRIGGER broken BEFORE UPDATE ON gateway_approval_delivery BEGIN SELECT RAISE(ABORT, 'broken'); END"
      )

      const answer = yield* execute

      expect([answer.status, answer.body["status"]]).toEqual([200, "pending"])
      expect(yield* Effect.promise(() => reported.promise)).toBe("claimDueApprovalDeliveries")
    }).pipe(Effect.provide(testServices))
  )

  it.live("disposing in the middle of a delivery cuts it off and leaves it to be claimed again", () =>
    Effect.gen(function* () {
      const reported: Array<string | undefined> = []
      const { destination, dispose, execute, sql, store } = yield* asking({
        errorCapture: { captureException: (_cause, { operation }) => Effect.sync(() => reported.push(operation)) }
      })
      yield* execute
      yield* Effect.promise(() => destination.arrived)

      yield* Effect.promise(dispose)

      const [interrupted] = yield* deliveriesIn(sql)
      expect(interrupted).toMatchObject({ status: "pending", attempts: 0 })
      const afterLease = new Date((interrupted?.next_attempt_at ?? 0) + 1)
      expect(yield* store.claimDueApprovalDeliveries(afterLease, 10)).toMatchObject([{ id: interrupted?.id }])
      expect(reported).toEqual([])
    }).pipe(Effect.provide(testServices))
  )
})
