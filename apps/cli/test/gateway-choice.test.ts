import { writeFileSync } from "node:fs"
import path from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { temporaryDirectory, testServices } from "./fixtures.ts"
import { runCli, stubGateway } from "./stub-gateway.ts"

const unset = { INTEGRATIONS_URL: undefined, INTEGRATIONS_API_KEY: undefined }

/** A gateway with nothing on it that notes which credentials it was called with. */
const emptyGateway = (callers: Array<string | null>) =>
  stubGateway((request) => {
    const { pathname } = new URL(request.url)
    if (pathname !== "/v1/integrations") return new Response("", { status: 404 })
    callers.push(request.headers.get("authorization"))
    return Response.json({ integrations: [], oauthCallbackUrl: "http://localhost/callback" })
  })

const saveLocalGateway = (home: string, url: string) =>
  writeFileSync(path.join(home, "gateway.json"), JSON.stringify({ port: 1, url, apiKey: "igk_local" }))

describe("which gateway a CLI talks to", { concurrent: true }, () => {
  it.live("is never another one than INTEGRATIONS_URL names", () =>
    Effect.gen(function* () {
      const callers: Array<string | null> = []
      const local = yield* emptyGateway(callers)
      const selected = yield* emptyGateway(callers)
      const home = yield* temporaryDirectory("integrations-cli-")
      saveLocalGateway(home, local)

      const refused = yield* runCli("i", ["integrations"], selected, {
        home,
        environment: { INTEGRATIONS_API_KEY: undefined }
      })
      expect(callers).toEqual([])
      expect(refused.stderr).toContain(`i login --url ${selected}`)
      expect(refused.exitCode).toBe(2)

      const sameOne = yield* runCli("i", ["integrations"], local, {
        home,
        environment: { INTEGRATIONS_API_KEY: undefined }
      })
      expect(sameOne.exitCode, sameOne.stderr).toBe(0)
      expect(callers).toEqual(["Bearer igk_local"])
    }).pipe(Effect.provide(testServices))
  )

  it.live("can be a remote one for i gateway dashboard", () =>
    Effect.gen(function* () {
      const url = yield* stubGateway(() => Response.json({ ok: true }))

      const opened = yield* runCli("i", ["gateway", "dashboard", "--print"], url)

      expect(opened.stdout.trim(), opened.stderr).toBe(url)
    }).pipe(Effect.provide(testServices))
  )
})

describe("i login", { concurrent: true }, () => {
  /** A gateway whose authorization server hands out a code that lasts `lifetime` seconds and answers every poll alike. */
  const authorizationServer = (lifetime: number, error: string, description?: string) =>
    stubGateway((request) => {
      const { origin, pathname } = new URL(request.url)
      switch (pathname) {
        case "/.well-known/oauth-authorization-server":
          return Response.json({
            issuer: origin,
            token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`,
            device_authorization_endpoint: `${origin}/device`
          })
        case "/register":
          return Response.json({ client_id: "client" }, { status: 201 })
        case "/device":
          return Response.json({
            device_code: "device",
            user_code: "ABCD",
            verification_uri: `${origin}/oauth/device`,
            expires_in: lifetime,
            interval: 1
          })
        case "/token":
          return Response.json({ error, error_description: description }, { status: 400 })
        default:
          return new Response("", { status: 404 })
      }
    })

  it.live("refuses a URL that is none as a mistake in the command", () =>
    Effect.gen(function* () {
      const refused = yield* runCli("i", ["login", "--url", "gateway"], "", { environment: unset })

      expect(refused.stderr).toContain("gateway is not a URL")
      expect(refused.exitCode).toBe(2)
    }).pipe(Effect.provide(testServices))
  )

  it.live("--wait fails when nobody approves the code in time", () =>
    Effect.gen(function* () {
      const url = yield* authorizationServer(2, "authorization_pending")
      const waited = yield* runCli("i", ["login", "--url", url, "--wait"], url, { environment: unset })

      expect(JSON.parse(waited.stdout)).toMatchObject({ status: "pending", code: "ABCD" })
      expect(waited.stderr).toContain("Nobody approved")
      expect(waited.exitCode).toBe(2)
    }).pipe(Effect.provide(testServices))
  )

  it.live("passes on why the authorization server refused", () =>
    Effect.gen(function* () {
      const url = yield* authorizationServer(60, "invalid_client", "This client was removed")
      const refused = yield* runCli("i", ["login", "--url", url, "--wait"], url, { environment: unset })

      expect(refused.stderr).toContain("This client was removed")
      expect(refused.stderr).not.toContain("expired")
    }).pipe(Effect.provide(testServices))
  )
})
