import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { GatewayMetadata, gatewayVersion } from "@integragents/contracts"
import { gatewayConfigPath, readGatewayConfig } from "@integragents/contracts/gateway-config"
import {
  Alias,
  defaultTenantId,
  generateApiKey,
  newApprovalId,
  ToolName,
  unattributedOrigin
} from "@integragents/gateway-core"
import { localAgentProfileName, localProfileName, serveGateway } from "../src/index.ts"
import { nativeConnect } from "@integragents/integrations/native-egress"
import { temporaryDirectory, testEncryption, testServices } from "./fixtures.ts"
import { profileWithKey } from "./http-support.ts"

const services = Layer.merge(testServices, FetchHttpClient.layer)

const gatewayAt = (home: string, options: Partial<Parameters<typeof serveGateway>[0]> = {}) =>
  Effect.acquireRelease(
    Effect.promise(() => serveGateway({ home, port: 0, connect: nativeConnect, ...options })),
    (running) => Effect.promise(() => running.stop())
  )
const gatewayOn = (hostname: string) =>
  Effect.flatMap(temporaryDirectory("gateway-serve-"), (home) =>
    gatewayAt(home, { hostname, encryption: testEncryption })
  )
const gateway = gatewayOn("127.0.0.1")

/** What the gateway takes for a request of its own dashboard, opened on this machine. */
const asDashboard = { "sec-fetch-site": "same-origin" }

describe("gateway service", { concurrent: true }, () => {
  it.live("binds to loopback and answers health", () =>
    Effect.gen(function* () {
      const running = yield* gateway

      expect(running.url).toMatch(/^http:\/\/127\.0\.0\.1:/)
      expect((yield* HttpClient.get(`${running.url}/v1/health`)).status).toBe(200)

      const response = yield* HttpClient.get(`${running.url}/v1/metadata`)
      const metadata = Schema.decodeUnknownSync(GatewayMetadata)(yield* response.json)
      expect(metadata.gatewayVersion).toBe(gatewayVersion)
      expect(response.headers["cache-control"]).toBe("no-store")
    }).pipe(Effect.provide(services))
  )

  it.live("keeps a key that cannot administer for the agents on this machine, and none that can", () =>
    Effect.gen(function* () {
      const running = yield* gateway

      const config = yield* Effect.promise(() => readGatewayConfig(running.service.home))
      expect(config?.port).toBe(running.port)
      expect(config?.apiKey).toMatch(/^igk_/)

      const operator = yield* running.service.store.findProfileByName(defaultTenantId, localProfileName)
      const agent = yield* running.service.store.findProfileByName(defaultTenantId, localAgentProfileName)
      expect(operator?.capabilities).toEqual(["provision_connections", "administer_gateway"])
      expect(agent?.capabilities).toEqual(["provision_connections"])
      expect(operator?.includeNewTools).toBe(true)
      expect(agent?.includeNewTools).toBe(true)

      const denied = yield* HttpClient.get(`${running.url}/v1/profiles`, {
        headers: { authorization: `Bearer ${config?.apiKey ?? ""}` }
      })
      expect(denied.status).toBe(403)
      const allowed = yield* HttpClient.get(`${running.url}/v1/profiles`, {
        headers: asDashboard
      })
      expect(allowed.status).toBe(200)
    }).pipe(Effect.provide(services))
  )

  it.live("replaces its own key on a restart, and leaves alone the key an app was given", () =>
    Effect.gen(function* () {
      const home = yield* temporaryDirectory("gateway-restart-")
      const started = gatewayAt(home, { encryption: testEncryption })
      const appKey = yield* generateApiKey
      const ownKey = yield* Effect.scoped(
        Effect.gen(function* () {
          const { store } = (yield* started).service
          const agent = yield* store.findProfileByName(defaultTenantId, localAgentProfileName)
          if (agent === undefined) throw new Error("the gateway made no agent profile")
          yield* store.addApiKey({ id: appKey.id, profileId: agent.id, name: "Claude Code", hash: appKey.hash })
          return (yield* Effect.promise(() => readGatewayConfig(home)))?.apiKey ?? ""
        })
      )

      const { url } = yield* started
      const statusWith = (secret: string) =>
        Effect.map(
          HttpClient.get(`${url}/v1/whoami`, { headers: { authorization: `Bearer ${secret}` } }),
          ({ status }) => status
        )
      expect(yield* statusWith(appKey.secret)).toBe(200)
      expect(yield* statusWith(ownKey)).toBe(401)
    }).pipe(Effect.provide(services))
  )

  it.live("tells clients on this machine the address it answers at, whichever it is bound to", () =>
    Effect.gen(function* () {
      for (const [hostname, address] of [
        ["127.0.0.2", "127.0.0.2"],
        ["::1", "[::1]"],
        ["0.0.0.0", "127.0.0.1"]
      ] as const) {
        const running = yield* gatewayOn(hostname)
        const config = yield* Effect.promise(() => readGatewayConfig(running.service.home))
        const url = `http://${address}:${running.port}`
        expect([running.url, config?.url]).toEqual([url, url])
        expect((yield* HttpClient.get(`${url}/v1/health`)).status).toBe(200)
      }
    }).pipe(Effect.provide(services))
  )

  it.live("refuses to revoke the profiles it signs in with itself", () =>
    Effect.gen(function* () {
      const running = yield* gateway
      for (const name of [localProfileName, localAgentProfileName]) {
        const profile = yield* running.service.store.findProfileByName(defaultTenantId, name)
        const refused = yield* HttpClient.post(`${running.url}/v1/profiles/${profile?.id ?? ""}/revoke`, {
          headers: { ...asDashboard, origin: running.url }
        })
        expect(refused.status).toBe(400)
        expect(yield* refused.json).toMatchObject({ _tag: "InvalidInput", field: "profile" })
        const kept = yield* running.service.store.findProfileByName(defaultTenantId, name)
        expect(kept?.revokedAt).toBeNull()
      }
    }).pipe(Effect.provide(services))
  )

  it.live("writes the config file as a credential, not world-readable", () =>
    Effect.gen(function* () {
      const running = yield* gateway
      const fs = yield* FileSystem.FileSystem

      const info = yield* Effect.orDie(fs.stat(gatewayConfigPath(running.service.home)))

      expect(Number(info.mode) & 0o777).toBe(0o600)
    }).pipe(Effect.provide(services))
  )

  it.live("beyond loopback, takes its master key only from the environment", () =>
    Effect.gen(function* () {
      const home = yield* temporaryDirectory("gateway-exposed-")
      const fs = yield* FileSystem.FileSystem

      const refused = yield* Effect.flip(
        Effect.tryPromise(() => serveGateway({ home, hostname: "0.0.0.0", port: 0, connect: nativeConnect }))
      )

      expect(String(refused.cause)).toContain("INTEGRATIONS_MASTER_KEY is required")
      expect(yield* Effect.orDie(fs.exists(`${home}/gateway.key`))).toBe(false)
    }).pipe(Effect.provide(services))
  )

  it.live("the control plane's own page is authenticated, a page on another site is not", () =>
    Effect.gen(function* () {
      const running = yield* gateway

      const ownPage = yield* HttpClient.get(`${running.url}/v1/profiles`, {
        headers: asDashboard
      })
      expect(ownPage.status).toBe(200)

      const elsewhere = yield* HttpClient.get(`${running.url}/v1/profiles`, {
        headers: { "sec-fetch-site": "cross-site", origin: "https://evil.example.com" }
      })
      expect(elsewhere.status).toBe(401)
    }).pipe(Effect.provide(services))
  )

  it.live("an explicit key wins over the ambient one", () =>
    Effect.gen(function* () {
      const running = yield* gateway
      const { key } = yield* profileWithKey(running.service.store, "sandbox", [])

      const response = yield* HttpClient.get(`${running.url}/v1/profiles`, {
        headers: { ...asDashboard, authorization: `Bearer ${key.secret}` }
      })

      expect(response.status).toBe(403)
    }).pipe(Effect.provide(services))
  )

  it.live(
    "keeps a request open for longer than the ten seconds Bun gives an idle one",
    () =>
      Effect.gen(function* () {
        const running = yield* gateway
        const store = running.service.store
        const agent = yield* store.findProfileByName(defaultTenantId, localAgentProfileName)
        const config = yield* Effect.promise(() => readGatewayConfig(running.service.home))
        const approval = yield* store.createApproval({
          tenantId: defaultTenantId,
          id: yield* newApprovalId,
          profileId: agent?.id ?? (yield* Effect.die("no local agent profile")),
          caller: unattributedOrigin.caller,
          alias: Alias.make("sandbox"),
          tool: ToolName.make("deploy"),
          arguments: {},
          expiresAt: null,
          groupWindowMinutes: 0
        })

        const response = yield* HttpClient.get(`${running.url}/v1/approvals/${approval.id}?wait=13`, {
          headers: { authorization: `Bearer ${config?.apiKey ?? ""}` }
        })

        expect(response.status).toBe(200)
        expect(yield* response.json).toMatchObject({ status: "pending" })
      }).pipe(Effect.provide(services)),
    30_000
  )
})
