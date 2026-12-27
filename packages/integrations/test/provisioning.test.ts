import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import type { EndpointClassification } from "@integragents/contracts"
import { Integrations } from "../src/integrations.ts"
import { McpClient } from "../src/mcp/client.ts"
import { OpenApiInvoker } from "../src/openapi/invoke.ts"
import { installClassified } from "../src/provision.ts"
import { stubbedLayer } from "../src/runtime.ts"

const services = stubbedLayer(Layer.mergeAll(Layer.mock(McpClient)({}), Layer.mock(OpenApiInvoker)({})))

const classification: EndpointClassification = {
  kind: "mcp",
  endpoint: "https://gmailmcp.googleapis.com/mcp/v1",
  name: "Gmailmcp",
  slug: "gmailmcp",
  probe: {
    connected: true,
    requiresAuthentication: false,
    requiresOAuth: false,
    supportsDynamicRegistration: false,
    scopes: [],
    name: "Gmailmcp",
    slug: "gmailmcp",
    era: "modern",
    serverName: null,
    instructions: null
  }
}

const installed = Effect.gen(function* () {
  const integrations = yield* (yield* Integrations).listIntegrations()
  return integrations.map(({ slug, name, displayUrl }) => ({ slug: String(slug), name, displayUrl }))
})

describe("provisioning a discovered URL", () => {
  it.effect("installs under the name and slug the caller chose", () =>
    Effect.gen(function* () {
      const integration = yield* installClassified({ ...classification, slug: "gmail", name: "Gmail" })

      expect(String(integration.slug)).toBe("gmail")
      expect(yield* installed).toEqual([{ slug: "gmail", name: "Gmail", displayUrl: classification.endpoint }])
    }).pipe(Effect.provide(services))
  )

  it.effect("is idempotent for the URL already installed under that slug", () =>
    Effect.gen(function* () {
      yield* installClassified({ ...classification, name: "Gmail" })
      const again = yield* installClassified(classification)

      expect(again.name).toBe("Gmail")
      expect(yield* installed).toEqual([{ slug: "gmailmcp", name: "Gmail", displayUrl: classification.endpoint }])
    }).pipe(Effect.provide(services))
  )

  it.effect("refuses a name already taken by a different endpoint", () =>
    Effect.gen(function* () {
      const taken = { slug: "gmail", name: "Gmail" }
      yield* installClassified({ ...classification, ...taken, endpoint: "https://mail.example.com/mcp" })
      const refused = yield* Effect.flip(installClassified({ ...classification, slug: "gmail" }))

      expect(refused._tag).toBe("InvalidInput")
      expect(refused.message).toContain("https://mail.example.com/mcp")
      expect(yield* installed).toEqual([{ ...taken, displayUrl: "https://mail.example.com/mcp" }])
    }).pipe(Effect.provide(services))
  )
})
