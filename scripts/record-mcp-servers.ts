/**
 * Records how popular MCP servers answer someone who has not signed in: the handshake, their Bearer challenge and
 * their OAuth metadata. `packages/gateway-api/test/connections` replays the recordings; run this again to see in the
 * diff what a service has changed.
 *
 *   bun run scripts/record-mcp-servers.ts [name...]
 */
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { Effect, Option, Schema } from "effect"

type Json = typeof Schema.Json.Type
const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

const endpoints = {
  airtable: "https://mcp.airtable.com/mcp",
  asana: "https://mcp.asana.com/v2/mcp",
  atlassian: "https://mcp.atlassian.com/v1/mcp",
  "atlassian-sse": "https://mcp.atlassian.com/v1/sse",
  cloudflare: "https://mcp.cloudflare.com/mcp",
  context7: "https://mcp.context7.com/mcp",
  deepwiki: "https://mcp.deepwiki.com/mcp",
  exa: "https://mcp.exa.ai/mcp",
  figma: "https://mcp.figma.com/mcp",
  github: "https://api.githubcopilot.com/mcp/",
  gmail: "https://gmailmcp.googleapis.com/mcp/v1",
  granola: "https://mcp.granola.ai/mcp",
  hubspot: "https://mcp.hubspot.com",
  huggingface: "https://huggingface.co/mcp",
  linear: "https://mcp.linear.app/mcp",
  "microsoft-learn": "https://learn.microsoft.com/api/mcp",
  miro: "https://mcp.miro.com/",
  monday: "https://mcp.monday.com/mcp",
  notion: "https://mcp.notion.com/mcp",
  sentry: "https://mcp.sentry.dev/mcp",
  slack: "https://mcp.slack.com/mcp",
  stripe: "https://mcp.stripe.com",
  supabase: "https://mcp.supabase.com/mcp",
  vercel: "https://mcp.vercel.com"
}

const directory = path.join(import.meta.dirname, "../packages/gateway-api/test/connections/recordings")
const clientInfo = { name: "integrations-gateway", version: "0" }
const kept = ["content-type", "www-authenticate", "location"]

interface Exchange {
  readonly method: string
  readonly url: string
  readonly rpc?: string
  readonly status: number
  readonly headers: Record<string, string>
  readonly body?: Json
}

const exchange = async (
  method: string,
  url: string,
  message?: { readonly rpc: string; readonly params: Json; readonly headers?: Record<string, string> }
): Promise<Exchange> => {
  const response = await fetch(url, {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
    headers: {
      "user-agent": clientInfo.name,
      accept: "application/json, text/event-stream",
      ...(message === undefined ? {} : { "content-type": "application/json", ...message.headers })
    },
    ...(message === undefined
      ? {}
      : { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: message.rpc, params: message.params }) })
  })
  // An answer to someone signed out is only kept as far as connecting depends on it.
  const describes = method === "GET" || response.status >= 400
  const text = describes ? await response.text() : ""
  await response.body?.cancel().catch(() => undefined)
  const body = Option.getOrUndefined(parseJson(text))
  return {
    method,
    url,
    ...(message === undefined ? {} : { rpc: message.rpc }),
    status: response.status,
    headers: Object.fromEntries([...response.headers].filter(([name]) => kept.includes(name))),
    ...(body === undefined ? {} : { body })
  }
}

const handshakes = [
  {
    rpc: "server/discover",
    params: {
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": clientInfo,
        "io.modelcontextprotocol/clientCapabilities": {}
      }
    },
    headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" }
  },
  { rpc: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo } }
]

const wellKnown = (address: string, document: string): ReadonlyArray<string> => {
  const { origin, pathname } = new URL(address)
  const suffix = pathname.replace(/\/$/, "")
  return [
    ...new Set([
      `${origin}/.well-known/${document}${pathname === "/" ? "" : pathname}`,
      `${origin}/.well-known/${document}${suffix}`
    ])
  ]
}

const isResource = Schema.is(Schema.Struct({ authorization_servers: Schema.Array(Schema.String) }))

const record = async (name: string, endpoint: string) => {
  const { origin } = new URL(endpoint)
  const exchanges = [
    ...(await Promise.all(handshakes.map((message) => exchange("POST", endpoint, message)))),
    await exchange("GET", endpoint)
  ]
  const advertised = exchanges.flatMap(
    ({ headers }) => /resource_metadata="?([^",\s]+)/.exec(headers["www-authenticate"] ?? "")?.[1] ?? []
  )
  const documents = new Set([
    ...advertised,
    ...wellKnown(endpoint, "oauth-protected-resource"),
    `${origin}/.well-known/oauth-protected-resource`
  ])
  const resources = await Promise.all([...documents].map((url) => exchange("GET", url)))
  const issuers = resources.flatMap(({ body }) => (isResource(body) ? body.authorization_servers : []))
  const servers = new Set(
    (issuers.length === 0 ? [endpoint, origin] : issuers).flatMap((issuer) => [
      ...wellKnown(issuer, "oauth-authorization-server"),
      ...wellKnown(issuer, "openid-configuration"),
      `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`
    ])
  )
  exchanges.push(...resources, ...(await Promise.all([...servers].map((url) => exchange("GET", url)))))
  writeFileSync(path.join(directory, `${name}.json`), `${JSON.stringify({ endpoint, exchanges }, null, 2)}\n`)
}

mkdirSync(directory, { recursive: true })
const wanted = process.argv.slice(2)
await Effect.runPromise(
  Effect.forEach(
    Object.entries(endpoints).filter(([name]) => wanted.length === 0 || wanted.includes(name)),
    ([name, endpoint]) => Effect.promise(() => record(name, endpoint)),
    { concurrency: 6, discard: true }
  )
)
