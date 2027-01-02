import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { temporaryDirectory, testServices } from "./fixtures.ts"
import { runCli, stubGateway, unreachableGateway } from "./stub-gateway.ts"

const noKeys = { INTEGRATIONS_URL: undefined, INTEGRATIONS_API_KEY: undefined }

describe("a failing command", { concurrent: true }, () => {
  it.live("is reported by the released executable as it is by the CLI", () =>
    Effect.gen(function* () {
      const failed = yield* runCli("standalone", ["gateway", "profiles"], unreachableGateway)

      expect(JSON.parse(failed.stderr)).toMatchObject({ error: { _tag: "GatewayUnavailable" } })
      expect(failed.exitCode).toBe(4)
    }).pipe(Effect.provide(testServices))
  )

  it.live("says a gateway it cannot log in to is unavailable, not that it offers no login", () =>
    Effect.gen(function* () {
      const broken = yield* stubGateway(() => new Response("down", { status: 503 }))
      for (const url of [unreachableGateway, broken]) {
        const login = yield* runCli("i", ["login", "--url", url], url, { environment: noKeys })
        expect(JSON.parse(login.stderr)).toMatchObject({ error: { _tag: "GatewayUnavailable", url } })
        expect(login.exitCode).toBe(4)
      }

      const without = yield* stubGateway(() => new Response("not found", { status: 404 }))
      const refused = yield* runCli("i", ["login", "--url", without], without, { environment: noKeys })
      expect(refused.stderr).toContain("offers no login")
      expect(refused.exitCode).toBe(2)
    }).pipe(Effect.provide(testServices))
  )

  it.live("says the gateway is unavailable when an expired login cannot be refreshed", () =>
    Effect.gen(function* () {
      const home = yield* temporaryDirectory("integrations-cli-")
      writeFileSync(
        path.join(home, "login.json"),
        JSON.stringify({
          url: unreachableGateway,
          issuer: unreachableGateway,
          clientId: "client",
          tokens: { access: "access", refresh: "refresh", expiresAt: 1 }
        })
      )
      const listed = yield* runCli("i", ["integrations"], unreachableGateway, { home, environment: noKeys })

      expect(JSON.parse(listed.stderr)).toMatchObject({ error: { _tag: "GatewayUnavailable" } })
      expect(listed.exitCode).toBe(4)
    }).pipe(Effect.provide(testServices))
  )
})

describe("the CLI trace", () => {
  it.live("names the subcommands and none of their arguments", () =>
    Effect.gen(function* () {
      const { home } = yield* runCli("i", ["gateway", "key", "profile", "hunter2secret"], unreachableGateway)
      const trace = readFileSync(path.join(home, "logs", "cli.trace.ndjson"), "utf8")

      expect(/"cli.command":"([^"]*)"/.exec(trace)?.[1]).toBe("gateway key")
      expect(trace.includes("hunter2secret")).toBe(false)
    }).pipe(Effect.provide(testServices))
  )
})
