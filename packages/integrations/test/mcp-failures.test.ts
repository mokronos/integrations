import { describe, expect, it } from "@effect/vitest"
import { property } from "@integragents/contracts"
import { freePort, loopbackServer } from "@integragents/contracts/test-fixtures"
import { Effect, Option } from "effect"
import type { McpError } from "../src/errors.ts"
import { McpClient } from "../src/mcp/client.ts"
import { complete, decodeRequest, discovered, listTools, probe, server, services } from "./support/mcp-server.ts"
import type { JsonRpcRequest } from "./support/mcp-server.ts"

const tool = { name: "create_payment", inputSchema: { type: "object", properties: {} } }

const modernAnswer = (request: JsonRpcRequest, callTool: (id: JsonRpcRequest["id"]) => Response): Response => {
  switch (request.method) {
    case "server/discover":
      return discovered(request.id, "Payments", { tools: { listChanged: false } })
    case "tools/list":
      return Response.json({ jsonrpc: "2.0", id: request.id, result: { ...complete, tools: [tool] } })
    case "tools/call":
      return callTool(request.id)
    default:
      return new Response(null, { status: 202 })
  }
}

const serve = Effect.fnUntraced(function* (
  handle: (request: Request, body: Option.Option<JsonRpcRequest>) => Response
) {
  const userAgents: Array<string | null> = []
  let calls = 0
  const origin = yield* loopbackServer(async (request) => {
    if (!new URL(request.url).pathname.startsWith("/.well-known/")) {
      userAgents.push(request.headers.get("user-agent"))
    }
    const body = request.method === "POST" ? decodeRequest(await request.text()) : Option.none()
    if (Option.exists(body, (found) => found.method === "tools/call")) calls++
    return handle(request, body)
  })
  return { endpoint: `${origin}/mcp`, userAgents, toolCalls: () => calls }
})

const modern = (callTool: (id: JsonRpcRequest["id"]) => Response) =>
  serve((request, body) =>
    request.method !== "POST" || Option.isNone(body)
      ? new Response(null, { status: request.method === "POST" ? 202 : 405 })
      : modernAnswer(body.value, callTool)
  )

/**
 * A server that only speaks the 2024-11-05 HTTP+SSE transport: POST to the
 * endpoint is refused, GET opens the event stream, and answers arrive on it.
 */
const legacySse = (refusal: number) =>
  serve(
    (() => {
      const encoder = new TextEncoder()
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined
      const send = (event: string, data: string) =>
        stream?.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`))
      return (request: Request, body: Option.Option<JsonRpcRequest>) => {
        const url = new URL(request.url)
        if (url.pathname === "/mcp" && request.method === "GET") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                stream = controller
                send("endpoint", "/messages")
              }
            }),
            { headers: { "content-type": "text/event-stream" } }
          )
        }
        if (url.pathname !== "/messages" || Option.isNone(body)) {
          return new Response("no such endpoint", { status: refusal })
        }
        const message = body.value
        const result =
          message.method === "initialize"
            ? {
                protocolVersion: property(message.params ?? null, "protocolVersion") ?? "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: { name: "LegacySse", version: "1" }
              }
            : message.method === "tools/list"
              ? { tools: [tool] }
              : message.method === "tools/call"
                ? { content: [{ type: "text", text: "paid" }] }
                : undefined
        if (message.id !== undefined && result !== undefined) {
          send("message", JSON.stringify({ jsonrpc: "2.0", id: message.id, result }))
        }
        return new Response(null, { status: 202 })
      }
    })()
  )

/** A 2025-era server with sessions; `forget` drops them the way a restart does. */
const sessionful = Effect.fnUntraced(function* (unknownSession: (id: JsonRpcRequest["id"]) => Response) {
  const sessions = new Set<string>()
  const opened: Array<string> = []
  const served = yield* serve((request, body) => {
    if (request.method !== "POST" || Option.isNone(body)) return new Response(null, { status: 405 })
    const message = body.value
    if (message.method === "initialize") {
      const session = `session-${opened.length + 1}`
      opened.push(session)
      sessions.add(session)
      const result = {
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "Sessions", version: "1" }
      }
      return Response.json({ jsonrpc: "2.0", id: message.id, result }, { headers: { "mcp-session-id": session } })
    }
    if (!sessions.has(request.headers.get("mcp-session-id") ?? "")) return unknownSession(message.id)
    return message.method === "tools/call"
      ? Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: request.headers.get("authorization") ?? "anonymous" }] }
        })
      : new Response(null, { status: 202 })
  })
  return { ...served, opened, forget: () => sessions.clear() }
})

const callTool = (endpoint: string) =>
  Effect.flatMap(McpClient, (mcp) => mcp.callTool(server(endpoint), Option.none(), tool, {}))

describe("MCP upstream failures", () => {
  it.live("names the reason an HTTP status gives, and nothing from the body", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [() => Response, McpError["reason"]]> = [
        [() => new Response("secret body", { status: 401 }), "unauthorized"],
        [() => new Response("slow down", { status: 429 }), "rate_limited"],
        [() => new Response("slow down", { status: 403, headers: { "retry-after": "30" } }), "rate_limited"],
        [
          () =>
            new Response("no", {
              status: 403,
              headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="payments"' }
            }),
          "forbidden"
        ],
        [() => new Response("<html>boom</html>", { status: 502 }), "unavailable"]
      ]
      for (const [response, reason] of cases) {
        const { endpoint } = yield* serve(response)
        const failed = yield* Effect.flip(listTools(endpoint))
        expect(failed.reason).toBe(reason)
        expect(failed.detail).not.toMatch(/secret|slow down|boom|no$/)
      }
    }).pipe(Effect.provide(services))
  )

  it.live("names the scopes an insufficient_scope challenge asks for on a call", () =>
    Effect.gen(function* () {
      const { endpoint } = yield* modern(
        () =>
          new Response("no", {
            status: 403,
            headers: { "www-authenticate": 'Bearer error="insufficient_scope", scope="payments:write payments:read"' }
          })
      )
      const failed = yield* Effect.flip(callTool(endpoint))
      expect({ reason: failed.reason, requiredScopes: failed.requiredScopes }).toEqual({
        reason: "forbidden",
        requiredScopes: ["payments:write", "payments:read"]
      })
    }).pipe(Effect.provide(services))
  )

  it.live("hands a JSON-RPC refusal of tools/call back as the tool's own error", () =>
    Effect.gen(function* () {
      const { endpoint } = yield* modern((id) =>
        Response.json({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "currency must be one of: usd, eur" }
        })
      )

      expect(yield* callTool(endpoint)).toEqual({
        kind: "complete",
        result: { content: [{ type: "text", text: "currency must be one of: usd, eur" }], isError: true },
        declined: [],
        toolsChanged: false
      })
    }).pipe(Effect.provide(services))
  )

  it.live("hands a 4xx JSON refusal of tools/call back as the tool's own error", () =>
    Effect.gen(function* () {
      const { endpoint } = yield* modern(() =>
        Response.json({ error: { message: "stripe_context is required" } }, { status: 422 })
      )

      expect(yield* callTool(endpoint)).toEqual({
        kind: "complete",
        result: { content: [{ type: "text", text: "stripe_context is required" }], isError: true },
        declined: [],
        toolsChanged: false
      })
    }).pipe(Effect.provide(services))
  )

  it.live.each([400, 404, 405])("falls back to HTTP+SSE when a POST is answered %i, calling the tool once", (status) =>
    Effect.gen(function* () {
      const fixture = yield* legacySse(status)

      const listing = yield* listTools(fixture.endpoint)
      expect(listing.era).toBe("legacy")
      expect(listing.tools.map((found) => found.name)).toEqual(["create_payment"])

      expect(yield* callTool(fixture.endpoint)).toEqual({
        kind: "complete",
        result: { content: [{ type: "text", text: "paid" }] },
        declined: [],
        toolsChanged: false
      })
      expect(fixture.toolCalls()).toBe(1)
    }).pipe(Effect.provide(services))
  )

  it.live("tells why a server refused the connection, not that it has no HTTP+SSE either", () =>
    Effect.gen(function* () {
      const { endpoint } = yield* serve((request) =>
        request.method === "POST"
          ? Response.json({ message: "Pick a workspace first" }, { status: 400 })
          : new Response(null, { status: 405 })
      )
      const failed = yield* Effect.flip(callTool(endpoint))
      expect(failed.message).toContain("Pick a workspace first")
    }).pipe(Effect.provide(services))
  )

  it.live.each([
    ["nothing more", () => new Response(null, { status: 404 })],
    [
      "a JSON-RPC error",
      (id: JsonRpcRequest["id"]) =>
        Response.json({ jsonrpc: "2.0", id, error: { code: -32001, message: "Session not found" } }, { status: 404 })
    ]
  ] as const)("keeps a session for the next call, and replaces one the server forgot with a 404 and %s", ([, answer]) =>
    Effect.gen(function* () {
      const running = yield* sessionful(answer)
      const mcp = yield* McpClient
      const call = (token: string) =>
        mcp
          .callTool(
            { endpoint: running.endpoint, era: Option.some("legacy") },
            Option.some({ authorization: token }),
            tool,
            {}
          )
          .pipe(Effect.map((result) => JSON.stringify(result)))

      expect(yield* call("alice")).toContain("alice")
      expect(yield* call("alice")).toContain("alice")
      expect(running.opened).toHaveLength(1)

      expect(yield* call("bob")).toContain("bob")
      expect(running.opened).toHaveLength(2)

      running.forget()
      expect(yield* call("alice")).toContain("alice")
      expect(running.opened).toHaveLength(3)
    }).pipe(Effect.provide(services), Effect.scoped)
  )

  it.live("hears a server say during a call that its tools changed, once", () =>
    Effect.gen(function* () {
      let calls = 0
      const fixture = yield* serve((request, body) => {
        if (request.method !== "POST" || Option.isNone(body)) return new Response(null, { status: 405 })
        const { id, method } = body.value
        if (method === "initialize") {
          const result = {
            protocolVersion: "2025-06-18",
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: "Dynamic", version: "1" }
          }
          return Response.json({ jsonrpc: "2.0", id, result })
        }
        if (method !== "tools/call") return new Response(null, { status: 202 })
        const answers = [
          ...(++calls === 1 ? [{ jsonrpc: "2.0", method: "notifications/tools/list_changed" }] : []),
          { jsonrpc: "2.0", id, result: { content: [] } }
        ]
        return new Response(answers.map((answer) => `event: message\ndata: ${JSON.stringify(answer)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream" }
        })
      })
      const mcp = yield* McpClient
      const call = mcp.callTool({ endpoint: fixture.endpoint, era: Option.some("legacy") }, Option.none(), tool, {})
      expect([(yield* call).toolsChanged, (yield* call).toolsChanged]).toEqual([true, false])
    }).pipe(Effect.provide(services), Effect.scoped)
  )

  it.live("gives requests waiting on one server ids of their own", () =>
    Effect.gen(function* () {
      const ids = new Set<JsonRpcRequest["id"]>()
      const fixture = yield* modern((id) => {
        ids.add(id)
        return Response.json({ jsonrpc: "2.0", id, result: { ...complete, content: [] } })
      })
      yield* Effect.all([callTool(fixture.endpoint), callTool(fixture.endpoint)], { concurrency: "unbounded" })
      expect(ids.size).toBe(2)
    }).pipe(Effect.provide(services))
  )

  it.live("sends a User-Agent on the probe and every session request", () =>
    Effect.gen(function* () {
      const fixture = yield* modern((id) => Response.json({ jsonrpc: "2.0", id, result: { ...complete, content: [] } }))

      yield* probe(fixture.endpoint)
      yield* callTool(fixture.endpoint)

      expect(fixture.userAgents.length).toBeGreaterThan(1)
      expect(new Set(fixture.userAgents)).toEqual(new Set(["integrations-gateway"]))
    }).pipe(Effect.provide(services))
  )

  it.live.each([
    ["plain text", () => new Response("Invalid session ID", { status: 400 })],
    ["JSON of its own", () => Response.json({ error: "unknown method" }, { status: 400 })],
    ["a page", () => new Response("<html></html>", { headers: { "content-type": "text/html" } })]
  ] as const)("adds an older server that answers server/discover with %s", ([, answer]) =>
    Effect.gen(function* () {
      const { endpoint } = yield* serve((request, body) => {
        if (request.method !== "POST" || Option.isNone(body)) return new Response(null, { status: 404 })
        const { id, method } = body.value
        if (method === "server/discover") return answer()
        if (method !== "initialize") return new Response(null, { status: 202 })
        const result = {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "Older", version: "1" }
        }
        return Response.json({ jsonrpc: "2.0", id, result })
      })
      const found = yield* probe(endpoint)
      expect({ era: found.era, serverName: found.serverName }).toEqual({ era: "legacy", serverName: "Older" })
    }).pipe(Effect.provide(services))
  )

  it.live("does not add a protected server while its OAuth metadata is down", () =>
    Effect.gen(function* () {
      const { endpoint } = yield* serve((request) => {
        const { origin, pathname: path } = new URL(request.url)
        if (path.startsWith("/.well-known/oauth-protected-resource")) {
          return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] })
        }
        return new Response(null, { status: path === "/mcp" ? 401 : 503 })
      })
      const failed = yield* Effect.flip(probe(endpoint))
      expect(failed.reason).toBe("unavailable")
    }).pipe(Effect.provide(services))
  )

  it.live("adds a protected server that publishes no OAuth metadata", () =>
    Effect.gen(function* () {
      const { endpoint } = yield* serve(() => new Response(null, { status: 401 }))
      const found = yield* probe(endpoint)
      expect({ auth: found.requiresAuthentication, oauth: found.requiresOAuth }).toEqual({ auth: true, oauth: false })
    }).pipe(Effect.provide(services))
  )

  it.live("reports an unreachable server by host only", () =>
    Effect.gen(function* () {
      const port = yield* freePort
      const unreachable = `http://127.0.0.1:${port}/mcp?token=secret`

      const failed = yield* Effect.flip(listTools(unreachable))

      expect(failed.reason).toBe("network")
      expect(failed.detail).toBe(`could not reach 127.0.0.1:${port}`)
      expect(failed.message).toBe(`MCP server 127.0.0.1:${port}: could not reach 127.0.0.1:${port}`)
    }).pipe(Effect.provide(services))
  )
})
