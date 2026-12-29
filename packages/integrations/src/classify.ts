import { Effect, Option, Result } from "effect"
import type { HttpClient } from "effect/http"
import { DiscoveryFailed, serviceName, slugify } from "@integragents/contracts"
import type { EndpointClassification } from "@integragents/contracts"
import { withoutTypedCredentials } from "./errors.ts"
import type { McpError, SpecError } from "./errors.ts"
import { McpClient } from "./mcp/client.ts"
import { loadSpec } from "./openapi/document.ts"

const asMcp = Effect.fnUntraced(function* (url: string): Effect.fn.Return<EndpointClassification, McpError, McpClient> {
  const mcp = yield* McpClient
  const probe = yield* mcp.probe(url)
  return { kind: "mcp", endpoint: url, name: probe.name, slug: probe.slug, probe }
})

const asOpenApi = Effect.fnUntraced(function* (
  url: string
): Effect.fn.Return<EndpointClassification, SpecError, HttpClient.HttpClient> {
  const { title } = yield* loadSpec(url)
  const name = title ?? serviceName(new URL(url).hostname)
  return { kind: "openapi", endpoint: url, name, slug: Option.getOrElse(slugify(name), () => "api") }
})

/** Only http(s) URLs are probed; `host/path` or `host:port/path` is a URL with its scheme left out. */
const isHttpUrl = (url: string): boolean => {
  const protocol = URL.parse(url)?.protocol
  return protocol === "http:" || protocol === "https:"
}

export const classify = Effect.fn("Discovery.classify")(function* (url: string) {
  const reported = withoutTypedCredentials(url)
  if (!isHttpUrl(url)) {
    return yield* new DiscoveryFailed({
      url: reported,
      reason: url.includes("://") ? "unsupported-scheme" : "no-scheme"
    })
  }

  const mcp = yield* Effect.result(asMcp(url))
  if (Result.isSuccess(mcp)) return mcp.success
  // A host that could not be reached for MCP cannot serve an OpenAPI document either; asking it would wait again.
  if (mcp.failure.reason === "network" || mcp.failure.reason === "timeout") {
    return yield* new DiscoveryFailed({ url: reported, reason: "unreachable", mcp: mcp.failure.detail })
  }

  const openapi = yield* Effect.result(asOpenApi(url))
  if (Result.isSuccess(openapi)) return openapi.success

  return yield* new DiscoveryFailed({
    url: reported,
    reason: "not-recognized",
    mcp: mcp.failure.detail,
    openapi: openapi.failure.detail
  })
})
