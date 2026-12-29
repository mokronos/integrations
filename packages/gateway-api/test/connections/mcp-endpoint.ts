import { randomUUID } from "node:crypto"
import {
  createMcpHandler,
  fromJsonSchema,
  McpServer,
  WebStandardStreamableHTTPServerTransport
} from "@modelcontextprotocol/server"
import type { JSONRPCMessage, Transport } from "@modelcontextprotocol/server"
import { Schema } from "effect"

/**
 * What a server speaks once it lets someone in: `modern` is 2026-07-28 with the stateless fallback for older clients,
 * `sessions` 2025-era Streamable HTTP with an `Mcp-Session-Id`, `sse` the HTTP+SSE transport of 2024-11-05.
 */
export type Dialect = "modern" | "sessions" | "sse"

/** One server with one tool that says which credential the call arrived with. */
const serverFor = (service: string, credential: string): McpServer => {
  const server = new McpServer({ name: service, version: "1" }, { instructions: `Instructions of ${service}` })
  server.registerTool(
    "whoami",
    {
      description: `Who ${service} takes the caller for`,
      inputSchema: fromJsonSchema<{ readonly greeting?: string }>({
        type: "object",
        properties: { greeting: { type: "string" } }
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ greeting }) => ({ content: [{ type: "text", text: `${greeting ?? "hi"} ${credential}` }] })
  )
  return server
}

const parseMessage = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

/** The older transport: a GET opens the stream every answer arrives on, and names the address to POST to. */
const sseEndpoint = (service: string) => {
  const sessions = new Map<string, Transport>()
  return async (request: Request, credential: string): Promise<Response> => {
    const url = new URL(request.url)
    const session = url.searchParams.get("sessionId")
    if (request.method === "GET") {
      const id = randomUUID()
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start: async (controller) => {
          const event = (name: string, data: string) =>
            controller.enqueue(encoder.encode(`event: ${name}\ndata: ${data}\n\n`))
          const transport: Transport = {
            start: async () => event("endpoint", `${url.pathname}/message?sessionId=${id}`),
            send: async (message) => event("message", JSON.stringify(message)),
            close: async () => controller.close()
          }
          sessions.set(id, transport)
          await serverFor(service, credential).connect(transport)
        },
        cancel: () => void sessions.delete(id)
      })
      return new Response(stream, { headers: { "content-type": "text/event-stream" } })
    }
    const transport = session === null ? undefined : sessions.get(session)
    if (transport === undefined) return new Response(null, { status: 405, headers: { allow: "GET" } })
    // SAFETY: the client under test sends JSON-RPC, and the SDK's server checks every message it is handed.
    transport.onmessage?.(parseMessage(await request.text()) as JSONRPCMessage)
    return new Response("Accepted", { status: 202 })
  }
}

const sessionsEndpoint = (service: string) => {
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>()
  return async (request: Request, credential: string): Promise<Response> => {
    const id = request.headers.get("mcp-session-id")
    if (id !== null) {
      const known = sessions.get(id)
      return known === undefined
        ? Response.json(
            { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Session not found" } },
            { status: 404 }
          )
        : known.handleRequest(request)
    }
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: randomUUID,
      onsessioninitialized: (session) => void sessions.set(session, transport),
      onsessionclosed: (session) => void sessions.delete(session)
    })
    await serverFor(service, credential).connect(transport)
    return transport.handleRequest(request)
  }
}

export const mcpEndpoint = (
  service: string,
  dialect: Dialect
): ((request: Request, credential: string) => Promise<Response>) => {
  switch (dialect) {
    case "modern":
      return (request, credential) => createMcpHandler(() => serverFor(service, credential)).fetch(request)
    case "sessions":
      return sessionsEndpoint(service)
    case "sse":
      return sseEndpoint(service)
  }
}
