/**
 * The client the conformance suite drives: a whole gateway, asked by an MCP app to connect the scenario's server and
 * call its tools. The suite starts it with the server's URL as the last argument.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { Record, Schema } from "effect"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { asJson, whenPresentMap } from "@integragents/contracts"
import { readGatewayConfig, readOperatorGatewayConfig } from "@integragents/contracts/gateway-config"
import { nativeConnect } from "@integragents/integrations/native-egress"
import { serveGateway } from "../../src/index.ts"

const Arguments = Schema.Record(Schema.String, Schema.Json)
const Context = Schema.Struct({
  toolCalls: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, arguments: Arguments }))),
  client_id: Schema.optional(Schema.String),
  client_secret: Schema.optional(Schema.String)
})
const Service = Schema.Struct({
  status: Schema.String,
  service: Schema.String,
  url: Schema.optional(Schema.String),
  tools: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String })))
})
const decodeService = Schema.decodeUnknownSync(Service)
const decodeSession = Schema.decodeUnknownSync(
  Schema.Struct({ state: Schema.Struct({ authorizationUrl: Schema.String }) })
)

const serverUrl = process.argv.at(-1) ?? ""
const scenario = process.env["MCP_CONFORMANCE_SCENARIO"] ?? ""
const context = Schema.decodeUnknownSync(Schema.fromJsonString(Context))(process.env["MCP_CONFORMANCE_CONTEXT"] ?? "{}")

const freePort = (): number => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  probe.stop(true)
  return probe.port
}

const home = await mkdtemp(path.join(tmpdir(), "mcp-conformance-"))
const gateway = await serveGateway({ home, port: freePort(), web: false, connect: nativeConnect })
const agentKey = (await readGatewayConfig(home))?.apiKey ?? ""
const operatorKey = (await readOperatorGatewayConfig(home))?.apiKey ?? ""

/** The user at the authorization server, who approves at once and follows the redirect back to the gateway. */
const signIn = async (link: string): Promise<void> => {
  const setup = new URL(link).searchParams.get("setup")
  if (setup !== null) {
    const resumed = await fetch(`${gateway.url}/v1/connections/oauth/${setup}/client`, {
      method: "POST",
      headers: { authorization: `Bearer ${operatorKey}`, "content-type": "application/json" },
      body: JSON.stringify({ clientId: context.client_id, clientSecret: context.client_secret })
    })
    return signIn(decodeSession(await resumed.json()).state.authorizationUrl)
  }
  const approved = await fetch(link, { redirect: "manual" })
  const callback = new URL(approved.headers.get("location") ?? "")
  const landed = await fetch(`${gateway.url}${callback.pathname}${callback.search}`)
  if (!landed.ok) throw new Error(`The sign-in failed: ${await landed.text()}`)
}

/** Where the gateway's owner lets an app use an account, which nobody does here. */
const isDashboard = ({ origin, searchParams }: URL): boolean => origin === gateway.url && searchParams.has("allow")

const app = new Client(
  { name: "conformance-app", version: "1.0.0" },
  { capabilities: { elicitation: { form: {}, url: {} } }, versionNegotiation: { mode: "auto" } }
)
app.setRequestHandler("elicitation/create", async ({ params }) => {
  if (params.mode === "url" && isDashboard(new URL(params.url))) return { action: "decline" }
  if (params.mode === "url") await signIn(params.url)
  return { action: "accept", content: {} }
})

const call = async (name: string, input: typeof Arguments.Type) => {
  const result = await app.callTool({ name, arguments: input })
  console.log(name, JSON.stringify(result))
  return result
}
const connect = async () => {
  const { structuredContent } = await call("connect_service", { service: serverUrl })
  return decodeService(structuredContent)
}

/** What the app calls: the calls the scenario lists, without the nulls their schema refuses, else every tool once. */
const toolCalls = async (service: string) => {
  const prefix = `${service}__`
  const tools = (await app.listTools()).tools.filter(({ name }) => name.startsWith(prefix))
  const own = (name: string) => name.slice(name.lastIndexOf("__") + 2)
  const echoed = tools.find(({ name }) => own(name) === "json_schema_2020_12_tool")?.inputSchema
  return tools.flatMap(({ name }) => {
    const listed = context.toolCalls?.find((toolCall) => toolCall.name === own(name))
    if (context.toolCalls !== undefined && listed === undefined) return []
    const given = listed && Record.filter(listed.arguments, (value) => value !== null)
    return [{ name, input: given ?? { a: 2, b: 3, region: "eu", ...whenPresentMap("schema", echoed, asJson) } }]
  })
}

try {
  await app.connect(
    new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${agentKey}` } }
    })
  )
  const first = await connect()
  if (first.url !== undefined) await signIn(first.url)
  const settled = first.status === "connected" && first.tools?.length !== 0
  const { service, status } = settled ? first : await connect()
  if (status !== "connected" && status !== "declined") throw new Error(`The gateway could not connect ${serverUrl}`)
  const calls = status === "connected" ? await toolCalls(service) : []
  const results = await Promise.all(calls.map(({ name, input }) => call(name, input)))
  if (scenario.startsWith("auth/") && results.some(({ isError }) => isError === true)) {
    await connect()
    await Promise.all(calls.map(({ name, input }) => call(name, input)))
  }
} finally {
  await app.close()
  await gateway.stop()
  await rm(home, { recursive: true, force: true })
}
