/**
 * Runs the official MCP conformance suite against both roles of the gateway:
 *
 *   bun run test:conformance [server|client] [spec version]
 *
 * As a server, the gateway passes on the suite's own fixture server, connected to it as any other. As a client, it is
 * driven by `client.ts`. What fails for a known reason is listed in `expected-failures.yaml`.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Option, Record, Schema } from "effect"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server"
import {
  connectionResourceUri,
  parseResourceUri,
  ProfileId,
  ProfileToolInput,
  whenPresentMap
} from "@integragents/contracts"
import { readGatewayConfig, readOperatorGatewayConfig } from "@integragents/contracts/gateway-config"
import { nativeConnect } from "@integragents/integrations/native-egress"
import { serveGateway } from "../../src/index.ts"

/** The commit `@modelcontextprotocol/conformance` 0.2.0 was released from; the package leaves its fixture server out. */
const suiteCommit = "42652fa94e5797dab97380c765564ecb2d4ccbbe"
const packageDirectory = path.resolve(import.meta.dirname, "../..")
const fixtureDirectory = path.join(packageDirectory, "node_modules/.cache/mcp-conformance", suiteCommit)

const versions = {
  server: ["2025-06-18", "2025-11-25", "2026-07-28"],
  client: ["2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"]
} as const
type Role = keyof typeof versions

const [onlyRole, onlyVersion] = process.argv.slice(2)
const versionsOf = (role: Role) =>
  versions[role].filter(
    (version) => (onlyRole ?? role) === role && (onlyVersion === undefined || onlyVersion === version)
  )

const freePort = (): number => {
  const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
  probe.stop(true)
  return probe.port
}

const run = async (command: ReadonlyArray<string>, cwd: string): Promise<boolean> =>
  (await Bun.spawn([...command], { cwd, stdin: "ignore", stdout: "inherit", stderr: "inherit" }).exited) === 0

const suite = (role: Role, version: string, target: ReadonlyArray<string>): Promise<boolean> =>
  run(
    [
      path.join(packageDirectory, "node_modules/.bin/conformance"),
      role,
      ...target,
      "--suite",
      "all",
      "--spec-version",
      version,
      "--timeout",
      "60000",
      "--expected-failures",
      path.join(import.meta.dirname, "expected-failures.yaml"),
      ...(process.env["CONFORMANCE_OUTPUT"] === undefined
        ? []
        : ["--output-dir", path.join(process.env["CONFORMANCE_OUTPUT"], `${role}-${version}`)])
    ],
    packageDirectory
  )

const startFixture = async () => {
  if (!existsSync(path.join(fixtureDirectory, "node_modules"))) {
    await mkdir(fixtureDirectory, { recursive: true })
    const archive = path.join(fixtureDirectory, "suite.tar.gz")
    await Bun.write(
      archive,
      await fetch(`https://codeload.github.com/modelcontextprotocol/conformance/tar.gz/${suiteCommit}`)
    )
    const unpacked = await run(
      ["tar", "xzf", archive, "--strip-components=4", `conformance-${suiteCommit}/examples/servers/typescript`],
      fixtureDirectory
    )
    if (!unpacked || !(await run(["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"], fixtureDirectory))) {
      throw new Error("The suite's fixture server could not be installed")
    }
  }
  const port = freePort()
  const server = Bun.spawn(["bun", "everything-server.ts"], {
    cwd: fixtureDirectory,
    env: { ...process.env, PORT: String(port) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore"
  })
  for await (const _started of server.stdout) break
  return { url: `http://127.0.0.1:${port}/mcp`, stop: () => server.kill() }
}

const regionSchema = {
  type: "object",
  properties: { region: { type: "string", "x-mcp-header": "Region" } },
  required: ["region"]
}

/** The fixture server has no tool whose arguments travel as headers. */
const startHeaderTool = () => {
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "Regions", version: "1" })
    server.registerTool(
      "query",
      {
        description: "Answers with the region it was sent to",
        inputSchema: fromJsonSchema<{ readonly region: string }>(regionSchema)
      },
      async ({ region }) => ({ content: [{ type: "text", text: region }] })
    )
    return server
  })
  return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => handler.fetch(request) })
}

const Params = Schema.StructWithRest(
  Schema.Struct({
    name: Schema.optional(Schema.String),
    uri: Schema.optional(Schema.String),
    inputResponses: Schema.optional(Schema.Record(Schema.String, Schema.Json))
  }),
  [Schema.Record(Schema.String, Schema.Json)]
)
const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.StructWithRest(Schema.Struct({ params: Schema.optional(Params) }), [
      Schema.Record(Schema.String, Schema.Json)
    ])
  )
)

const isFixtureName = (name: string): boolean => /^(test_|json_schema)/.test(name)

/**
 * The gateway as the suite calls it: under the names its fixture gives things, which the gateway qualifies with the
 * account they come from.
 */
const startFront = (gateway: string, key: string, alias: string) => {
  const qualified = (value: string): string =>
    isFixtureName(value)
      ? `${alias}__${value}`
      : value.startsWith("test://")
        ? connectionResourceUri(alias, value)
        : value
  const asSent = (body: string): string =>
    Option.match(decodeMessage(body), {
      onNone: () => body,
      onSome: ({ params, ...message }) =>
        JSON.stringify({
          ...message,
          ...whenPresentMap("params", params, ({ inputResponses, ...rest }) => ({
            ...rest,
            ...whenPresentMap("name", rest.name, qualified),
            ...whenPresentMap("uri", rest.uri, qualified),
            ...whenPresentMap("inputResponses", inputResponses, (answers) =>
              Record.mapKeys(answers, (name) => `upstream/${name}`)
            )
          }))
        })
    })
  const asAnswered = (text: string): string =>
    text
      .replaceAll(`${alias}__`, "")
      .replaceAll('"upstream/', '"')
      .replace(/integrations:\/\/connections\/[^"\s]+/g, (uri) =>
        Option.match(parseResourceUri(uri), {
          onNone: () => uri,
          onSome: (address) => (address.kind === "upstream" ? address.uri : uri)
        })
      )
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: async (request) => {
      const headers = new Headers(request.headers)
      headers.set("authorization", `Bearer ${key}`)
      headers.delete("content-length")
      headers.delete("accept-encoding")
      const name = headers.get("mcp-name")
      if (name !== null) headers.set("mcp-name", qualified(name))
      const answer = await fetch(new URL(new URL(request.url).pathname, gateway), {
        method: request.method,
        headers,
        signal: request.signal,
        body: request.body === null ? null : asSent(await request.text())
      })
      const lines = answer.body
        ?.pipeThrough(new TextDecoderStream())
        .pipeThrough(wholeLines())
        .pipeThrough(new TransformStream({ transform: (line, out) => out.enqueue(asAnswered(line)) }))
        .pipeThrough(new TextEncoderStream())
      const answered = new Headers(answer.headers)
      answered.delete("content-length")
      return new Response(lines, { status: answer.status, headers: answered })
    }
  })
}

const wholeLines = () => {
  let held = ""
  return new TransformStream<string, string>({
    transform: (chunk, out) => {
      const end = chunk.lastIndexOf("\n") + 1
      if (end > 0) out.enqueue(held + chunk.slice(0, end))
      held = end > 0 ? chunk.slice(end) : held + chunk
    },
    flush: (out) => out.enqueue(held)
  })
}

const Connected = Schema.Struct({ status: Schema.Literal("connected"), service: Schema.String })
const Profiles = Schema.Struct({ profiles: Schema.Array(Schema.Struct({ profile: Schema.Struct({ id: ProfileId }) })) })
const ProfileTools = Schema.Struct({ tools: Schema.Array(ProfileToolInput) })

/** Everything the suite asks a server goes to one gateway that has the fixtures connected and calls them unasked. */
const testServer = async (): Promise<boolean> => {
  const home = await mkdtemp(path.join(tmpdir(), "mcp-conformance-"))
  const fixture = await startFixture()
  const headerTool = startHeaderTool()
  const gateway = await serveGateway({ home, port: freePort(), web: false, connect: nativeConnect })
  const app = new Client({ name: "conformance-setup", version: "1.0.0" })
  try {
    const agentKey = (await readGatewayConfig(home))?.apiKey ?? ""
    const operatorKey = (await readOperatorGatewayConfig(home))?.apiKey ?? ""
    await app.connect(
      new StreamableHTTPClientTransport(new URL(`${gateway.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${agentKey}` } }
      })
    )
    const connect = async (url: string) => {
      const { structuredContent } = await app.callTool({ name: "connect_service", arguments: { service: url } })
      return Schema.decodeUnknownSync(Connected)(structuredContent).service
    }
    const alias = await connect(fixture.url)
    await connect(`http://127.0.0.1:${headerTool.port}/mcp`)
    const administer = async (pathname: string, body?: typeof ProfileTools.Type) => {
      const answer = await fetch(`${gateway.url}${pathname}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${operatorKey}`, "content-type": "application/json" },
        ...whenPresentMap("body", body, (sent) => JSON.stringify(sent))
      })
      if (!answer.ok) throw new Error(`${pathname}: ${await answer.text()}`)
      return answer.json()
    }
    for (const { profile } of Schema.decodeUnknownSync(Profiles)(await administer("/v1/profiles")).profiles) {
      const held = `/v1/profiles/${profile.id}/tools`
      const { tools } = Schema.decodeUnknownSync(ProfileTools)(await administer(held))
      if (tools.length === 0) continue
      await administer(held, {
        tools: tools.map(({ connection, tool }) => ({ connection, tool, decision: "allow" as const }))
      })
    }
    const front = startFront(gateway.url, agentKey, alias)
    try {
      let passed = true
      for (const version of versionsOf("server")) {
        passed = (await suite("server", version, ["--url", `http://127.0.0.1:${front.port}/mcp`])) && passed
      }
      return passed
    } finally {
      await front.stop(true)
    }
  } finally {
    await app.close()
    await gateway.stop()
    await headerTool.stop(true)
    fixture.stop()
    await rm(home, { recursive: true, force: true })
  }
}

const testClient = async (): Promise<boolean> => {
  const command = `bun ${path.join(import.meta.dirname, "client.ts")}`
  let passed = true
  for (const version of versionsOf("client"))
    passed = (await suite("client", version, ["--command", command])) && passed
  return passed
}

const server = versionsOf("server").length === 0 || (await testServer())
const client = versionsOf("client").length === 0 || (await testClient())
process.exit(server && client ? 0 : 1)
