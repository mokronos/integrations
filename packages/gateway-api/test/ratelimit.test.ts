import { makeGatewayEvents } from "@integragents/gateway-core"
import { describe, expect, it, vi } from "@effect/vitest"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { whenPresent } from "@integragents/contracts"
import { createGatewayHandler } from "./gateway.ts"
import { bodyOf, profileWithKey } from "./http-support.ts"
import { idleOAuthSessions, stubIntegrationsContext } from "./stubs.ts"
import { gatewayStore, testServices } from "./fixtures.ts"

describe("gateway traffic shaping", () => {
  const setup = Effect.fnUntraced(function* (
    options: {
      readonly addressLimit?: number
      readonly principalLimit?: number
      readonly maxBodyBytes?: number
    } = {}
  ) {
    const store = yield* gatewayStore("gateway-limits-")
    const { key } = yield* profileWithKey(store, "local", [])

    const { handle } = createGatewayHandler({
      events: yield* makeGatewayEvents,
      httpClient: FetchHttpClient.layer,
      integrationServices: stubIntegrationsContext(),
      store,
      retentionDays: 30,
      oauth: idleOAuthSessions,
      rateLimits: {
        addressPerMinute: options.addressLimit ?? 3,
        principalPerMinute: options.principalLimit ?? 1000
      },
      ...whenPresent("maxBodyBytes", options.maxBodyBytes)
    })

    const send = (request: Request) => Effect.promise(() => handle(request))
    const get = (pathname: string, secret?: string) =>
      send(
        new Request(`http://gateway.test${pathname}`, {
          headers: secret === undefined ? {} : { authorization: `Bearer ${secret}` }
        })
      )

    return { store, key, send, get }
  })

  it.effect("an address that exhausts its pre-auth bucket gets 429 with Retry-After", () =>
    Effect.gen(function* () {
      const { get } = yield* setup({ addressLimit: 2 })

      expect((yield* get("/v1/tools")).status).toBe(401)
      expect((yield* get("/v1/tools")).status).toBe(401)

      const refused = yield* get("/v1/tools")
      expect(refused.status).toBe(429)
      expect(refused.headers.get("retry-after")).toBe("60")
      expect(yield* bodyOf(refused)).toMatchObject({ _tag: "RateLimited", retryAfterSeconds: 60 })
    }).pipe(Effect.provide(testServices))
  )

  it.effect("a refused caller is told the seconds left in its minute, and is served again once they are over", () =>
    Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.useFakeTimers({ toFake: ["Date"] })),
        () => Effect.sync(() => vi.useRealTimers())
      )
      const { get, key } = yield* setup({ principalLimit: 1 })
      const start = Date.now()

      expect((yield* get("/v1/tools", key.secret)).status).toBe(200)
      vi.setSystemTime(start + 45_000)
      const refused = yield* get("/v1/tools", key.secret)
      expect(refused.status).toBe(429)
      expect(refused.headers.get("retry-after")).toBe("15")

      vi.setSystemTime(start + 60_000)
      expect((yield* get("/v1/tools", key.secret)).status).toBe(200)
      expect((yield* get("/v1/tools", key.secret)).status).toBe(429)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("a caller with a valid key has only its own limit, whatever others at its address do", () =>
    Effect.gen(function* () {
      const { get, key } = yield* setup({ addressLimit: 1, principalLimit: 3 })

      expect((yield* get("/v1/tools", "igk_wrong")).status).toBe(401)
      expect((yield* get("/v1/tools", "igk_wrong")).status).toBe(429)

      for (const _ of [1, 2, 3]) expect((yield* get("/v1/tools", key.secret)).status).toBe(200)
      expect((yield* get("/v1/tools", key.secret)).status).toBe(429)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("health stays reachable under load — it is what the monitor polls", () =>
    Effect.gen(function* () {
      const { get } = yield* setup({ addressLimit: 1 })

      expect((yield* get("/v1/health")).status).toBe(200)
      yield* get("/v1/tools")
      expect((yield* get("/v1/tools")).status).toBe(429)

      expect((yield* get("/v1/health")).status).toBe(200)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("one exhausted principal does not starve another", () =>
    Effect.gen(function* () {
      const { get, key, store } = yield* setup({ principalLimit: 2, addressLimit: 10_000 })
      const { key: neighbour } = yield* profileWithKey(store, "neighbour", [])

      expect((yield* get("/v1/tools", key.secret)).status).toBe(200)
      expect((yield* get("/v1/tools", key.secret)).status).toBe(200)
      expect((yield* get("/v1/tools", key.secret)).status).toBe(429)

      expect((yield* get("/v1/tools", neighbour.secret)).status).toBe(200)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("an oversized body is refused with 413 before any handler runs", () =>
    Effect.gen(function* () {
      const { key, send } = yield* setup({ maxBodyBytes: 16 })
      const body = JSON.stringify({ name: "x".repeat(64) })

      const response = yield* send(
        new Request("http://gateway.test/v1/profiles", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${key.secret}`,
            "content-length": String(Buffer.byteLength(body))
          },
          body
        })
      )

      expect(response.status).toBe(413)
      expect((yield* bodyOf(response))["_tag"]).toBe("PayloadTooLarge")
    }).pipe(Effect.provide(testServices))
  )
})
