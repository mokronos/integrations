import { makeGatewayEvents } from "@integragents/gateway-core"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { whenPresent } from "@integragents/contracts"
import { createGatewayHandler, defaultTenantId, generateApiKey, newProfileId } from "./gateway.ts"
import type { GatewayStore } from "./gateway.ts"
import { stubIntegrationsContext } from "./stubs.ts"
import { gatewayStore, testServices } from "./fixtures.ts"

const JsonBody = Schema.Record(Schema.String, Schema.Json)

const bodyOf = (response: Response) =>
  Effect.map(
    Effect.promise(() => response.json()),
    Schema.decodeUnknownSync(JsonBody)
  )

describe("gateway traffic shaping", () => {
  const keyFor = Effect.fnUntraced(function* (store: GatewayStore, name: string) {
    const profile = yield* store.createProfile({
      id: yield* newProfileId,
      tenantId: defaultTenantId,
      name,
      capabilities: ["provision_connections", "administer_gateway"],
      tools: []
    })
    const key = yield* generateApiKey
    yield* store.addApiKey({ id: key.id, profileId: profile.id, name, hash: key.hash })
    return key
  })

  const setup = Effect.fnUntraced(function* (
    options: {
      readonly addressLimit?: number
      readonly principalLimit?: number
      readonly maxBodyBytes?: number
    } = {}
  ) {
    const store = yield* gatewayStore("gateway-limits-")
    const key = yield* keyFor(store, "local")

    const { handle } = createGatewayHandler({
      events: yield* makeGatewayEvents,
      httpClient: FetchHttpClient.layer,
      integrationServices: stubIntegrationsContext(),
      store,
      retentionDays: 30,
      oauth: {
        start: () => Effect.die(new Error("not used")),
        provideClient: () => Effect.sync((): undefined => undefined),
        get: () => Effect.sync((): undefined => undefined),
        authorizeByState: () => Effect.sync((): undefined => undefined),
        captureTools: (session) => Effect.succeed(session),
        completeByState: () => Effect.sync((): undefined => undefined),
        latest: () => Effect.succeed(undefined),
        stop: () => Effect.void
      },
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
      const neighbour = yield* keyFor(store, "neighbour")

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
