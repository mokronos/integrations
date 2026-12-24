import { makeGatewayEvents } from "@integragents/gateway-core"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema, Tracer } from "effect"
import { FetchHttpClient } from "effect/http"
import { whenPresent, whenPresentMap } from "@integragents/contracts"
import { McpError, SpecError } from "@integragents/integrations"
import { recordingTracer } from "@integragents/observability"
import { createGatewayHandler, defaultTenantId, generateApiKey, GatewayStoreError, newProfileId } from "./gateway.ts"
import type { GatewayStore } from "./gateway.ts"
import { stubIntegrationsContext } from "./stubs.ts"
import { gatewayStore, testServices } from "./fixtures.ts"

const JsonBody = Schema.Record(Schema.String, Schema.Json)

const bodyOf = (response: Response) =>
  Effect.map(
    Effect.promise(() => response.json()),
    Schema.decodeUnknownSync(JsonBody)
  )

const driverFailure = "SQLITE_BUSY: database is locked at /srv/secrets/gateway.sqlite"

const setup = Effect.fnUntraced(function* (
  options: {
    readonly listProfilesFails?: boolean
    readonly unreachableUrl?: boolean
    readonly errorCapture?: (operation: string | undefined) => void
  } = {}
) {
  const store = yield* gatewayStore("gateway-failures-")
  const profile = yield* store.createProfile({
    id: yield* newProfileId,
    tenantId: defaultTenantId,
    name: "operator",
    capabilities: ["administer_gateway", "provision_connections"],
    tools: []
  })
  const key = yield* generateApiKey
  yield* store.addApiKey({ id: key.id, profileId: profile.id, name: "operator", hash: key.hash })

  const presented: GatewayStore =
    options.listProfilesFails === true
      ? {
          ...store,
          listProfiles: () =>
            Effect.fail(
              new GatewayStoreError({
                operation: "listProfiles",
                kind: "driver",
                cause: new Error(driverFailure)
              })
            )
        }
      : store

  const unreachable =
    options.unreachableUrl === true
      ? {
          mcp: {
            probe: (endpoint: string) =>
              Effect.fail(new McpError({ endpoint, reason: "network", detail: "fetch failed" }))
          },
          specs: {
            compileUrl: (url: string) => Effect.fail(new SpecError({ source: url, detail: "fetch failed" }))
          }
        }
      : {}

  const { handle } = createGatewayHandler({
    events: yield* makeGatewayEvents,
    httpClient: FetchHttpClient.layer,
    telemetry: Layer.succeed(
      Tracer.Tracer,
      recordingTracer(Tracer.nativeTracer, "gateway", () => {})
    ),
    integrationServices: stubIntegrationsContext({}, unreachable),
    store: presented,
    retentionDays: 30,
    ...whenPresentMap("errorCapture", options.errorCapture, (sink) => ({
      captureException: (_cause, context) => Effect.sync(() => sink(context.operation))
    })),
    oauth: {
      start: () => Effect.die(new Error("not used")),
      provideClient: () => Effect.sync((): undefined => undefined),
      get: () => Effect.sync((): undefined => undefined),
      authorizeByState: () => Effect.sync((): undefined => undefined),
      captureTools: (session) => Effect.succeed(session),
      completeByState: () => Effect.sync((): undefined => undefined),
      latest: () => Effect.succeed(undefined),
      stop: () => Effect.void
    }
  })

  const call = (method: string, pathname: string, body?: string) =>
    Effect.promise(() =>
      handle(
        new Request(`http://gateway.test${pathname}`, {
          method,
          headers: {
            authorization: `Bearer ${key.secret}`,
            ...whenPresent("content-type", body === undefined ? undefined : "application/json")
          },
          ...whenPresent("body", body)
        })
      )
    )

  return { call }
})

describe("failures nobody declared", () => {
  it.effect("answers in the gateway's own dialect, saying nothing about the database that broke", () =>
    Effect.gen(function* () {
      const { call } = yield* setup({ listProfilesFails: true })

      const response = yield* call("GET", "/v1/profiles")

      expect(response.status).toBe(500)
      const body = yield* Effect.promise(() => response.text())
      expect(JSON.parse(body)).toMatchObject({
        _tag: "GatewayFailure",
        message: "The gateway could not complete this request"
      })
      expect(body).not.toContain("SQLITE")
      expect(body).not.toContain("/srv/secrets")
    }).pipe(Effect.provide(testServices))
  )

  it.effect("tells the sink which operation rejected and hands the caller the request's trace id", () =>
    Effect.gen(function* () {
      const recorded: Array<string | undefined> = []
      const { call } = yield* setup({
        listProfilesFails: true,
        errorCapture: (operation) => {
          recorded.push(operation)
        }
      })

      const first = yield* bodyOf(yield* call("GET", "/v1/profiles"))
      const second = yield* bodyOf(yield* call("GET", "/v1/profiles"))

      expect(recorded).toEqual(["listProfiles", "listProfiles"])
      expect(first["traceId"]).toMatch(/^[0-9a-f]{32}$/)
      expect(second["traceId"]).not.toBe(first["traceId"])
    }).pipe(Effect.provide(testServices))
  )
})

describe("failures out at the far end", () => {
  it.effect("a URL that cannot be read is the caller's 422 saying it could not be reached, not the gateway's 500", () =>
    Effect.gen(function* () {
      const { call } = yield* setup({ unreachableUrl: true })

      const response = yield* call(
        "POST",
        "/v1/integrations/discover",
        JSON.stringify({ url: "https://127.0.0.1:9/openapi.json" })
      )

      expect(response.status).toBe(422)
      const body = yield* bodyOf(response)
      expect(body).toMatchObject({
        _tag: "DiscoveryFailed",
        url: "https://127.0.0.1:9/openapi.json",
        reason: "unreachable"
      })
      // Unreachable for MCP means unreachable: the gateway does not wait on the same host again for OpenAPI.
      expect([body["mcp"], body["openapi"]]).toEqual(["fetch failed", undefined])
    }).pipe(Effect.provide(testServices))
  )
})
