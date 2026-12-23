import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, Result, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import {
  GatewayError,
  GatewayIncompatible,
  gatewayProtocolVersion,
  GatewayUnavailable,
  protocolVersionHeader,
  RateLimited
} from "@integragents/contracts"
import { makeGatewayClient } from "../src/index.ts"

const encodeRefusal = Schema.encodeSync(GatewayError)

/** A gateway that refuses its first `busyFor` calls as over the rate limit. */
const transportOf = (protocolVersion: number | "unavailable", busyFor = 0) => {
  let metadataRequests = 0
  let ran = 0
  const authenticatedRequests: Array<Headers> = []
  const implementation = async (
    input: Parameters<typeof globalThis.fetch>[0],
    init?: Parameters<typeof globalThis.fetch>[1]
  ): Promise<Response> => {
    const url = String(input)
    if (url.endsWith("/v1/metadata")) {
      metadataRequests += 1
      if (protocolVersion === "unavailable") throw new Error("connection refused")
      return Response.json({ ok: true, protocolVersion, gatewayVersion: "test" })
    }
    if (url.endsWith("/v1/connections")) {
      const headers = new Headers(init?.headers)
      authenticatedRequests.push(headers)
      const expected = Number(headers.get(protocolVersionHeader))
      if (protocolVersion !== "unavailable" && expected !== protocolVersion) {
        return Response.json(encodeRefusal(new GatewayIncompatible({ expected, received: protocolVersion })), {
          status: 426
        })
      }
      if (authenticatedRequests.length <= busyFor) {
        return Response.json(encodeRefusal(new RateLimited({ retryAfterSeconds: 30 })), {
          status: 429,
          headers: { "retry-after": "30" }
        })
      }
      ran += 1
      return Response.json({ connections: [] })
    }
    return Response.json({ error: "not found" }, { status: 404 })
  }
  return {
    fetch: Object.assign(implementation, { preconnect: globalThis.fetch.preconnect }),
    metadataRequests: () => metadataRequests,
    ran: () => ran,
    authenticatedRequests: () => authenticatedRequests
  }
}

/** A client talking to the given transport rather than the network. */
const withClient = <A, E>(
  transport: ReturnType<typeof transportOf>,
  url: string,
  use: (client: Effect.Success<ReturnType<typeof makeGatewayClient>>) => Effect.Effect<A, E>
): Effect.Effect<A, E> =>
  makeGatewayClient({ url, apiKey: "igk_test" }).pipe(
    Effect.flatMap(use),
    Effect.provide(FetchHttpClient.layer),
    Effect.provideService(FetchHttpClient.Fetch, transport.fetch)
  )

describe("gateway metadata", () => {
  it.effect("reports an unreachable gateway separately from protocol incompatibility", () =>
    Effect.gen(function* () {
      const transport = transportOf("unavailable")

      const result = yield* withClient(transport, "https://gateway.example", (client) =>
        Effect.all([Effect.result(client.metadata), Effect.result(client.metadata)])
      )

      for (const attempt of result) {
        expect(Result.isFailure(attempt)).toBe(true)
        const failure = Result.isFailure(attempt) ? attempt.failure : undefined
        expect(failure).toBeInstanceOf(GatewayUnavailable)
        expect(failure?.message).toContain("Gateway at https://gateway.example is unavailable")
      }
      expect(transport.metadataRequests()).toBe(2)
      expect(transport.authenticatedRequests()).toHaveLength(0)
    })
  )

  it.effect("a gateway that speaks another protocol refuses the call, and the client says which it needs", () =>
    Effect.gen(function* () {
      const transport = transportOf(gatewayProtocolVersion + 1)

      const attempt = yield* withClient(transport, "https://gateway.example", (client) =>
        Effect.result(client.provisioning.listConnections())
      )

      const failure = Result.isFailure(attempt) ? attempt.failure : undefined
      expect(failure).toBeInstanceOf(GatewayIncompatible)
      expect(failure).toMatchObject({ expected: gatewayProtocolVersion, received: gatewayProtocolVersion + 1 })
      expect(transport.ran()).toBe(0)
    })
  )

  it.effect("authenticates a call and makes no other request for it", () =>
    Effect.gen(function* () {
      const transport = transportOf(gatewayProtocolVersion)

      const listed = yield* withClient(transport, "https://gateway.example/", (client) =>
        client.provisioning.listConnections()
      )

      expect(listed.connections).toEqual([])
      expect(transport.metadataRequests()).toBe(0)
      expect(transport.authenticatedRequests()).toHaveLength(1)
      expect(transport.authenticatedRequests()[0]?.get("authorization")).toBe("Bearer igk_test")
    })
  )

  it.effect("waits as long as a rate-limited gateway asks, then makes the call again", () =>
    Effect.gen(function* () {
      const transport = transportOf(gatewayProtocolVersion, 1)

      const call = yield* Effect.forkChild(
        withClient(transport, "https://gateway.example", (client) => client.provisioning.listConnections())
      )
      yield* TestClock.adjust("29 seconds")
      expect(transport.ran()).toBe(0)
      yield* TestClock.adjust("1 second")

      expect((yield* Fiber.join(call)).connections).toEqual([])
      expect(transport.ran()).toBe(1)
    })
  )

  it.effect("gives up on a gateway that stays rate limited", () =>
    Effect.gen(function* () {
      const transport = transportOf(gatewayProtocolVersion, 100)

      const call = yield* Effect.forkChild(
        withClient(transport, "https://gateway.example", (client) =>
          Effect.result(client.provisioning.listConnections())
        )
      )
      yield* TestClock.adjust("5 minutes")

      const attempt = yield* Fiber.join(call)
      expect(Result.isFailure(attempt) ? attempt.failure : undefined).toBeInstanceOf(RateLimited)
      expect(transport.authenticatedRequests()).toHaveLength(3)
    })
  )
})
