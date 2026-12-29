import { simulateAuthorizationServer } from "./authorization-server.ts"
import type { AuthorizationBehavior, SimulatedAuthorizationServer } from "./authorization-server.ts"
import { mcpEndpoint } from "./mcp-endpoint.ts"
import type { Dialect } from "./mcp-endpoint.ts"
import { answer, readRecording, recordedAuthorizationServer } from "./recording.ts"

export interface ServiceBehavior extends AuthorizationBehavior {
  readonly speaks: Dialect
  /** What it does for someone signed out: everything, listing its tools, or nothing. */
  readonly signedOut?: "everything" | "listing"
  /** The headers of an API key it takes as well. */
  readonly key?: Readonly<Record<string, string>>
}

export interface SimulatedService {
  readonly endpoint: string
  /** The gateway's way out: the real service's addresses, answered here. Anything else it asks for fails the test. */
  readonly connect: (url: URL, init: RequestInit) => Promise<Response>
  /** Whether a request to `url` is this service's to answer. */
  readonly owns: (url: URL) => boolean
  readonly authorization: SimulatedAuthorizationServer | undefined
}

const anonymous = "someone signed out"

/** A popular MCP server as its recording shows it to someone signed out, and as `behavior` says from there on. */
export const simulateService = (
  name: string,
  behavior: ServiceBehavior,
  fetchDocument: (url: string) => Promise<Response>
): SimulatedService => {
  const recording = readRecording(name)
  const endpoint = new URL(recording.endpoint)
  const authorization = simulateAuthorizationServer(recording, behavior, fetchDocument)
  const serve = mcpEndpoint(name, behavior.speaks)
  const key = Object.entries(behavior.key ?? {})
  const underEndpoint = (url: URL) =>
    url.origin === endpoint.origin &&
    (url.pathname === endpoint.pathname || url.pathname === `${endpoint.pathname}/message`)

  /** Whom a request to the MCP endpoint acts for, or undefined when it has to sign in first. */
  const callerOf = (request: Request, rpc: string | undefined): string | undefined => {
    if (key.length > 0 && key.every(([header, value]) => request.headers.get(header) === value)) return "the API key"
    const presented = request.headers.get("authorization")
    if (presented !== null) {
      return authorization?.opens(presented.replace(/^Bearer /, "")) === true ? "the signed-in account" : undefined
    }
    if (behavior.signedOut === "everything") return anonymous
    return behavior.signedOut === "listing" && rpc !== "tools/call" ? anonymous : undefined
  }

  const server = recordedAuthorizationServer(recording)
  const addresses = [
    ...recording.exchanges.map((exchange) => exchange.url),
    server?.authorization_endpoint,
    server?.token_endpoint,
    server?.registration_endpoint
  ].filter((address) => address !== undefined)
  const hosts = new Set(addresses.map((address) => new URL(address).host))
  const owns = (url: URL) => hosts.has(url.host)

  const connect = async (url: URL, init: RequestInit): Promise<Response> => {
    const request = new Request(url, init)
    if (underEndpoint(url)) {
      const text = request.method === "POST" ? await request.clone().text() : ""
      const rpc = /"method"\s*:\s*"([^"]+)"/.exec(text)?.[1]
      const caller = callerOf(request, rpc)
      const refused = recording.exchanges.filter(
        (exchange) => exchange.url === recording.endpoint && exchange.method === request.method
      )
      // A server that rejects a protocol version it does not know does so before it asks who is there.
      const recorded =
        refused.find((exchange) => exchange.rpc === rpc) ??
        refused.find(({ rpc: said }) => said === "initialize") ??
        refused[0]
      if (caller !== undefined) return serve(request, caller)
      return recorded === undefined || recorded.status < 400
        ? new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer error="invalid_token"' } })
        : answer(recorded)
    }
    const authorized = await authorization?.answers(request)
    if (authorized !== undefined) return authorized
    const document = recording.exchanges.find(
      (exchange) => exchange.method === request.method && new URL(exchange.url).href === url.href
    )
    if (document !== undefined) return answer(document)
    if (owns(url)) return new Response("Not found", { status: 404 })
    throw new Error(`The gateway reached for ${request.method} ${url.href}, which ${name} has nothing to do with`)
  }

  return { endpoint: recording.endpoint, connect, owns, authorization }
}
