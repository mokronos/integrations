import { randomBytes } from "node:crypto"
import path from "node:path"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { Base64Url } from "effect/encoding"
import { FetchHttpClient, HttpBody, HttpClient, HttpClientRequest } from "effect/http"
import { aliasForConnection, ConnectionName, IntegrationSlug } from "@integragents/contracts"
import { temporaryDirectory, testServices } from "./fixtures.ts"

const services = Layer.merge(testServices, FetchHttpClient.layer)

const repoRoot = path.resolve(import.meta.dirname, "../../..")
const agentCli = path.join(repoRoot, "apps", "cli", "src", "agent.ts")
const operatorCli = path.join(repoRoot, "apps", "cli", "src", "main.ts")

const parseOutput = <A>(schema: Schema.Codec<A>, text: string): A => Schema.decodeUnknownSync(schema)(JSON.parse(text))

const orgAlias = (integration: string, name: string): string =>
  aliasForConnection({
    owner: "org",
    integration: IntegrationSlug.make(integration),
    name: ConnectionName.make(name)
  })

const ApiKeyConfig = Schema.Struct({ apiKey: Schema.String })
const HeldOutput = Schema.Struct({ approvalId: Schema.String })
const ApprovalsOutput = Schema.Struct({
  approvals: Schema.Array(Schema.Struct({ id: Schema.String })),
  count: Schema.Number
})
const AttachedOutput = Schema.Struct({
  attachments: Schema.Array(Schema.Struct({ blob: Schema.Struct({ path: Schema.optional(Schema.String) }) }))
})
const IdOutput = Schema.Struct({ id: Schema.String })
const SecretOutput = Schema.Struct({ secret: Schema.String })
const KeyOutput = Schema.Struct({ id: Schema.String, secret: Schema.String })
const CountOutput = Schema.Struct({ count: Schema.Number })
const DiscoveredOutput = Schema.Struct({
  integration: Schema.Struct({ slug: Schema.String })
})
const ConnectionsOutput = Schema.Struct({
  connections: Schema.Array(Schema.Struct({ address: Schema.String, name: Schema.String }))
})
const ToolsOutput = Schema.Struct({
  count: Schema.Number,
  next: Schema.String,
  connections: Schema.Array(
    Schema.Struct({
      alias: Schema.String,
      connection: Schema.String,
      tools: Schema.optional(Schema.Record(Schema.String, Schema.String)),
      needsApproval: Schema.optional(Schema.Record(Schema.String, Schema.String))
    })
  ),
  showing: Schema.optional(Schema.Number)
})
const toolNames = (output: typeof ToolsOutput.Type): ReadonlyArray<string> =>
  output.connections.flatMap(({ tools = {}, needsApproval = {} }) => [
    ...Object.keys(tools),
    ...Object.keys(needsApproval)
  ])
const WindowedToolsOutput = Schema.Struct({
  offset: Schema.Number,
  ...ToolsOutput.fields,
  showing: Schema.Number
})
const KeysOutput = Schema.Struct({
  keys: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      revokedAt: Schema.NullOr(Schema.String)
    })
  )
})
const AuditOutput = Schema.Struct({
  records: Schema.Array(
    Schema.Struct({
      tool: Schema.NullOr(Schema.String),
      outcome: Schema.String,
      caller: Schema.Struct({ credentialName: Schema.NullOr(Schema.String) })
    })
  )
})
const AuthenticationOutput = Schema.Struct({
  authenticated: Schema.Boolean,
  email: Schema.optional(Schema.String)
})
const LoginPending = Schema.Struct({ status: Schema.Literal("pending"), code: Schema.String, url: Schema.String })
const LoginDone = Schema.Struct({ status: Schema.Literal("authenticated") })
const CatalogOutput = Schema.Struct({
  oauthCallbackUrl: Schema.optional(Schema.NullOr(Schema.String))
})

/** A CLI invocation, as a shell would make it. */
const run = (cli: string, args: ReadonlyArray<string>, environment: Readonly<Record<string, string | undefined>>) =>
  Effect.promise(async () => {
    const subprocess = Bun.spawn({
      cmd: [process.execPath, "run", cli, ...args],
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
      env: environment
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      subprocess.exited,
      new Response(subprocess.stdout).text(),
      new Response(subprocess.stderr).text()
    ])
    return { exitCode, stdout, stderr }
  })

/** The vendor a discovered integration points at, stopped with the test's scope. */
const startVendor = Effect.acquireRelease(
  Effect.sync(() => {
    let invocations = 0
    const seenKeys: Array<string | null> = []
    const server: ReturnType<typeof Bun.serve> = Bun.serve({
      port: 0,
      async fetch(request): Promise<Response> {
        const url = new URL(request.url)
        const baseUrl = `http://127.0.0.1:${server.port}`
        if (url.pathname === "/api/search") {
          return Response.json({
            results: [
              {
                domain: "acceptance.test",
                name: "Acceptance Tickets",
                description: "Creates tickets for the acceptance journey",
                surfaces: [
                  {
                    kind: "openapi",
                    slug: "acceptance-tickets",
                    url: `${baseUrl}/openapi.json`
                  }
                ]
              }
            ]
          })
        }
        if (url.pathname === "/openapi.json") {
          return Response.json({
            openapi: "3.1.0",
            info: { title: "Acceptance", version: "1.0.0", description: "Creates tickets" },
            servers: [{ url: baseUrl }],
            security: [{ apiKey: [] }],
            paths: {
              "/tickets": {
                post: {
                  operationId: "tickets.create",
                  requestBody: {
                    required: true,
                    content: {
                      "application/json": {
                        schema: {
                          type: "object",
                          required: ["title"],
                          properties: { title: { type: "string" } }
                        }
                      }
                    }
                  },
                  responses: {
                    "200": {
                      description: "Created",
                      content: {
                        "application/json": {
                          schema: {
                            type: "object",
                            required: ["id", "title"],
                            properties: { id: { type: "string" }, title: { type: "string" } }
                          }
                        }
                      }
                    }
                  }
                }
              }
            },
            components: {
              securitySchemes: { apiKey: { type: "apiKey", in: "header", name: "x-api-key" } }
            }
          })
        }
        if (url.pathname !== "/tickets") return new Response("not found", { status: 404 })
        seenKeys.push(request.headers.get("x-api-key"))
        const body = await Schema.decodeUnknownPromise(Schema.Struct({ title: Schema.String }))(await request.json())
        invocations += 1
        return Response.json({ id: "T-1", title: body.title })
      }
    })
    return {
      server,
      specUrl: `http://127.0.0.1:${server.port}/openapi.json`,
      registryUrl: `http://127.0.0.1:${server.port}`,
      invocations: () => invocations,
      seenKeys: () => seenKeys
    }
  }),
  (vendor) => Effect.promise(() => vendor.server.stop(true))
)

const listening = /listening at (\S+)/

/** `ii serve` in its own process, stopped with the test's scope once it announces its URL. */
const serveProcess = (
  args: ReadonlyArray<string>,
  environment: Readonly<Record<string, string | undefined>>,
  port = 0
) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const subprocess = Bun.spawn({
        cmd: [process.execPath, "run", operatorCli, "serve", "--port", String(port), ...args],
        cwd: repoRoot,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...environment, NO_COLOR: "1" }
      })
      const reader = subprocess.stdout.pipeThrough(new TextDecoderStream()).getReader()
      let output = ""
      while (true) {
        const { done, value } = await reader.read()
        if (done) throw new Error(`ii serve exited before listening: ${await new Response(subprocess.stderr).text()}`)
        output += value
        const url = listening.exec(output)?.[1]
        if (url !== undefined) {
          reader.releaseLock()
          return { subprocess, url }
        }
      }
    }),
    ({ subprocess }) =>
      Effect.promise(async () => {
        subprocess.kill()
        await subprocess.exited
      })
  )

/** A gateway serving on a loopback port, stopped with the test's scope. */
const startGateway = Effect.fnUntraced(function* (
  registryUrl?: string,
  port?: number,
  settings: Readonly<Record<string, string>> = {}
) {
  const home = yield* temporaryDirectory("integrations-acceptance-")
  const gateway = yield* serveProcess(
    [],
    {
      ...process.env,
      INTEGRATIONS_HOME: home,
      INTEGRATIONS_REGISTRY_URL: registryUrl,
      ...settings
    },
    port
  )
  const config = yield* Effect.promise(() => Bun.file(path.join(home, "gateway.json")).text())
  const { apiKey } = parseOutput(ApiKeyConfig, config)
  const operatorConfig = yield* Effect.promise(() => Bun.file(path.join(home, "operator-gateway.json")).text())
  const { apiKey: adminApiKey } = parseOutput(ApiKeyConfig, operatorConfig)
  return {
    home,
    url: gateway.url,
    apiKey,
    environment: {
      ...process.env,
      INTEGRATIONS_HOME: home,
      INTEGRATIONS_URL: gateway.url,
      INTEGRATIONS_API_KEY: apiKey,
      INTEGRATIONS_ADMIN_API_KEY: adminApiKey,
      ACCEPTANCE_TOKEN: "acceptance-secret",
      NO_COLOR: "1"
    }
  }
})

/** An MCP server behind OAuth whose authorization nobody ever completes. */
const startOAuthVendor = Effect.acquireRelease(
  Effect.sync(() =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        const { origin, pathname } = new URL(request.url)
        switch (pathname) {
          case "/mcp":
            return new Response(null, {
              status: 401,
              headers: { "www-authenticate": `Bearer resource_metadata="${origin}/resource"` }
            })
          case "/resource":
            return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] })
          case "/.well-known/oauth-authorization-server":
            return Response.json({
              issuer: origin,
              authorization_endpoint: `${origin}/authorize`,
              token_endpoint: `${origin}/token`,
              registration_endpoint: `${origin}/register`,
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
              token_endpoint_auth_methods_supported: ["none"]
            })
          case "/register":
            return Response.json(
              { client_id: "client", redirect_uris: [], token_endpoint_auth_method: "none" },
              { status: 201 }
            )
          default:
            return new Response("Not found", { status: 404 })
        }
      }
    })
  ),
  (server) => Effect.promise(() => server.stop(true))
)

/** The fixture MCP server, whose `weather` returns an image beside its result. */
const startFixtureServer = Effect.fnUntraced(function* () {
  const port = yield* freePort
  yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const subprocess = Bun.spawn({
        cmd: [process.execPath, "run", path.join(repoRoot, "scripts", "fixture-mcp.ts"), String(port)],
        cwd: repoRoot,
        stdout: "pipe",
        stderr: "inherit"
      })
      await subprocess.stdout.getReader().read()
      return subprocess
    }),
    (subprocess) =>
      Effect.promise(async () => {
        subprocess.kill()
        await subprocess.exited
      })
  )
  return `http://127.0.0.1:${port}/mcp`
})

/** An API whose one tool, `tickets.create`, takes the field its path names. */
const startTicketApi = Effect.acquireRelease(
  Effect.sync(() =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        const { origin, pathname } = new URL(request.url)
        const schema = { type: "object", properties: { [pathname.slice(1)]: { type: "string" } } }
        return Response.json({
          openapi: "3.1.0",
          info: { title: "Tickets", version: "1.0.0" },
          servers: [{ url: origin }],
          paths: {
            "/tickets": {
              post: {
                operationId: "tickets.create",
                requestBody: { content: { "application/json": { schema } } },
                responses: { "200": { description: "Created" } }
              }
            }
          }
        })
      }
    })
  ),
  (server) => Effect.promise(() => server.stop(true))
)

/** Passes requests on to a gateway and keeps what each asked for. */
const startRecordingProxy = (gatewayUrl: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const requests: Array<string> = []
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) => {
          const { pathname, search } = new URL(request.url)
          requests.push(`${request.method} ${pathname}${search}`)
          return fetch(new Request(`${gatewayUrl}${pathname}${search}`, request))
        }
      })
      return { server, url: `http://127.0.0.1:${server.port}`, requests }
    }),
    ({ server }) => Effect.promise(() => server.stop(true))
  )

/** A port nothing listens on, so a gateway can know its own URL before it starts, as a deployed one does. */
const freePort = Effect.sync(() => {
  const probe = Bun.serve({ port: 0, fetch: () => new Response() })
  const port = probe.port ?? 0
  probe.stop(true)
  return port
})

/** A gateway reachable off loopback, as a deployed one would be. */
const startRemoteGateway = Effect.fnUntraced(function* () {
  const serverHome = yield* temporaryDirectory("integrations-remote-server-")
  const clientHome = yield* temporaryDirectory("integrations-remote-client-")
  const gateway = yield* serveProcess(["--host", "0.0.0.0"], {
    ...process.env,
    INTEGRATIONS_HOME: serverHome,
    INTEGRATIONS_MASTER_KEY: Base64Url.encode(randomBytes(32)),
    INTEGRATIONS_PUBLIC_URL: "https://gateway.example"
  })
  const url = `http://127.0.0.1:${new URL(gateway.url).port}`
  return {
    url,
    environment: {
      ...process.env,
      INTEGRATIONS_HOME: clientHome,
      INTEGRATIONS_URL: url,
      INTEGRATIONS_API_KEY: undefined,
      NO_COLOR: "1"
    }
  }
})

const loginOperator = Effect.fnUntraced(function* (gateway: {
  readonly environment: Readonly<Record<string, string | undefined>>
}) {
  const signedUp = yield* run(
    operatorCli,
    ["signup", "--password", "correct horse battery", "operator@example.com"],
    gateway.environment
  )
  expect(`signup exit ${signedUp.exitCode}: ${signedUp.stderr}`).toBe("signup exit 0: ")
})

describe("integrations CLI acceptance", { concurrent: true }, () => {
  it.live(
    "i logs in with a code a person approves in the dashboard, then calls as that profile",
    () =>
      Effect.gen(function* () {
        const gateway = yield* startGateway(undefined, yield* freePort)
        yield* loginOperator(gateway)
        const agent = {
          ...process.env,
          INTEGRATIONS_HOME: yield* temporaryDirectory("integrations-device-login-"),
          INTEGRATIONS_URL: undefined,
          INTEGRATIONS_API_KEY: undefined,
          NO_COLOR: "1"
        }
        const unconfigured = yield* run(agentCli, ["skills"], agent)
        expect(unconfigured.stderr).toContain("i login --url")

        const started = yield* run(agentCli, ["login", "--url", gateway.url], agent)
        expect(started.exitCode, started.stderr).toBe(0)
        const pending = parseOutput(LoginPending, started.stdout)
        expect(new URL(pending.url).searchParams.get("user_code")).toBe(pending.code)
        const stillPending = yield* run(agentCli, ["login"], agent)
        expect(parseOutput(LoginPending, stillPending.stdout).code).toBe(pending.code)

        const signedIn = yield* HttpClient.execute(
          HttpClientRequest.setBody(
            HttpClientRequest.post(`${gateway.url}/v1/auth/login`),
            HttpBody.jsonUnsafe({ email: "operator@example.com", password: "correct horse battery" })
          )
        )
        const cookie = (signedIn.headers["set-cookie"] ?? "").split(";", 1)[0] ?? ""
        const profile = parseOutput(
          IdOutput,
          (yield* run(operatorCli, ["profile", "sandboxed-agent"], gateway.environment)).stdout
        )
        const approved = yield* HttpClient.execute(
          HttpClientRequest.setBody(
            HttpClientRequest.post(`${gateway.url}/v1/oauth/device-request?code=${pending.code}`, {
              headers: { cookie, origin: gateway.url }
            }),
            HttpBody.jsonUnsafe({ decision: "approve", profileId: profile.id })
          )
        )
        expect(approved.status).toBe(200)

        const finished = yield* run(agentCli, ["login"], agent)
        expect(finished.exitCode, finished.stderr).toBe(0)
        parseOutput(LoginDone, finished.stdout)
        const skills = yield* run(agentCli, ["skills"], agent)
        expect(skills.exitCode, skills.stderr).toBe(0)
      }).pipe(Effect.provide(services)),
    60_000
  )

  it.live(
    "local ii uses the operator key while i uses the agent key",
    () =>
      Effect.gen(function* () {
        const gateway = yield* startGateway()
        const environment = { ...gateway.environment, INTEGRATIONS_ADMIN_API_KEY: undefined }
        const listed = yield* run(operatorCli, ["profiles"], environment)
        expect(listed.exitCode, listed.stderr).toBe(0)
        const connected = yield* run(agentCli, ["connections"], environment)
        expect(connected.exitCode, connected.stderr).toBe(0)
      }).pipe(Effect.provide(services)),
    30_000
  )

  it.live(
    "a remote ii uses a login session while i uses only its delegated API key",
    () =>
      Effect.gen(function* () {
        const gateway = yield* startRemoteGateway()
        const operator = (args: ReadonlyArray<string>) => run(operatorCli, args, gateway.environment)

        const signedUp = yield* operator(["signup", "--password", "correct horse battery", "remote@example.com"])
        expect(signedUp.exitCode, signedUp.stderr).toBe(0)

        const catalog = yield* operator(["integrations"])
        expect(catalog.exitCode, catalog.stderr).toBe(0)

        const login = yield* HttpClient.execute(
          HttpClientRequest.setBody(
            HttpClientRequest.post(`${gateway.url}/v1/auth/login`),
            HttpBody.jsonUnsafe({
              email: "remote@example.com",
              password: "correct horse battery"
            })
          )
        )
        expect(login.status).toBe(200)
        const setCookie = login.headers["set-cookie"] ?? ""
        expect(setCookie).toContain("Secure")
        const cookie = setCookie.split(";", 1)[0] ?? ""
        const remoteCatalogResponse = yield* HttpClient.get(`${gateway.url}/v1/integrations`, {
          headers: { cookie }
        })
        expect(remoteCatalogResponse.status).toBe(200)
        const remoteCatalog = Schema.decodeUnknownSync(CatalogOutput)(yield* remoteCatalogResponse.json)
        expect(remoteCatalog.oauthCallbackUrl).toBe("https://gateway.example/v1/oauth/callback")

        const profile = parseOutput(IdOutput, (yield* operator(["profile", "remote-agent", "--provision"])).stdout)
        const key = parseOutput(SecretOutput, (yield* operator(["key", profile.id, "Remote agent"])).stdout)
        const agentEnvironment = {
          ...gateway.environment,
          INTEGRATIONS_API_KEY: key.secret
        }
        const connections = yield* run(agentCli, ["connections"], agentEnvironment)
        expect(connections.exitCode, connections.stderr).toBe(0)
        expect(parseOutput(ConnectionsOutput, connections.stdout).connections).toEqual([])

        const administrative = yield* run(agentCli, ["profiles"], agentEnvironment)
        expect(administrative.exitCode).not.toBe(0)
        expect(administrative.stderr).toContain("Unknown subcommand")

        expect((yield* operator(["logout"])).exitCode).toBe(0)
        const afterLogout = yield* operator(["profiles"])
        expect(afterLogout.exitCode).not.toBe(0)
        expect(afterLogout.stderr).toContain("No operator credential found")
      }).pipe(Effect.provide(services)),
    40_000
  )

  it.live(
    "ii signs a human out and back in without an API key",
    () =>
      Effect.gen(function* () {
        const gateway = yield* startGateway()
        yield* loginOperator(gateway)
        const environment = { ...gateway.environment, INTEGRATIONS_API_KEY: undefined }
        const operator = (args: ReadonlyArray<string>) => run(operatorCli, args, environment)

        const signedIn = parseOutput(AuthenticationOutput, (yield* operator(["whoami"])).stdout)
        expect(signedIn).toEqual({ authenticated: true, email: "operator@example.com" })

        const logout = yield* operator(["logout"])
        expect(logout.exitCode, logout.stderr).toBe(0)
        const signedOut = parseOutput(AuthenticationOutput, (yield* operator(["whoami"])).stdout)
        expect(signedOut).toEqual({ authenticated: false })

        const login = yield* operator(["login", "--password", "correct horse battery", "operator@example.com"])
        expect(login.exitCode, login.stderr).toBe(0)
        const signedInAgain = parseOutput(AuthenticationOutput, (yield* operator(["whoami"])).stdout)
        expect(signedInAgain).toEqual({ authenticated: true, email: "operator@example.com" })
      }).pipe(Effect.provide(services)),
    30_000
  )

  it.live(
    "an agent searches, discovers, connects, inspects, and invokes a connection — all through the gateway",
    () =>
      Effect.gen(function* () {
        const vendor = yield* startVendor
        const gateway = yield* startGateway(vendor.registryUrl)
        const integrations = (args: ReadonlyArray<string>) => run(agentCli, args, gateway.environment)

        const searched = yield* integrations(["search", "acceptance tickets"])
        expect(searched.exitCode, searched.stderr).toBe(0)
        const SearchBody = Schema.Struct({
          query: Schema.String,
          results: Schema.Array(
            Schema.Struct({
              name: Schema.String,
              surfaces: Schema.Array(Schema.Struct({ url: Schema.optional(Schema.String) }))
            })
          )
        })
        const searchBody = Schema.decodeUnknownSync(SearchBody)(JSON.parse(searched.stdout))
        expect(searchBody.query).toBe("acceptance tickets")
        expect(searchBody.results).toHaveLength(1)
        expect(searchBody.results[0]?.name).toBe("Acceptance Tickets")
        const discoveryUrl = searchBody.results[0]?.surfaces[0]?.url
        expect(discoveryUrl).toBe(vendor.specUrl)

        const discovered = yield* integrations(["discover", discoveryUrl ?? ""])
        expect(discovered.exitCode, discovered.stderr).toBe(0)
        const DiscoverBody = Schema.Struct({
          integration: Schema.Struct({ slug: Schema.String }),
          next: Schema.String
        })
        const discoveredBody = Schema.decodeUnknownSync(DiscoverBody)(JSON.parse(discovered.stdout))
        const slug = discoveredBody.integration.slug
        expect(discoveredBody.next).toBe(`i connect ${slug}`)

        const connected = yield* integrations(["connect", slug, "--credential-env", "ACCEPTANCE_TOKEN"])
        expect(connected.exitCode, connected.stderr).toBe(0)
        expect(connected.stdout).not.toContain("acceptance-secret")

        const tools = yield* integrations(["tools", slug])
        expect(tools.exitCode, tools.stdout + tools.stderr).toBe(0)
        const toolsOutput = parseOutput(ToolsOutput, tools.stdout)

        const listed = parseOutput(ConnectionsOutput, (yield* integrations(["connections"])).stdout)
        const address = listed.connections[0]?.address ?? ""
        const connectionName = listed.connections[0]?.name ?? ""
        const alias = orgAlias(slug, connectionName)

        expect(toolsOutput.connections).toMatchObject([{ alias, connection: connectionName }])
        expect(toolNames(toolsOutput)).toEqual(["tickets.create"])
        expect(toolsOutput.next).toBe(`i schema ${alias} tickets.create`)

        const schema = yield* integrations(["schema", alias, "tickets.create"])
        expect(schema.exitCode, schema.stderr).toBe(0)
        expect(schema.stdout).toContain("title")
        expect(address).toMatch(new RegExp(`^tools\\.${slug}\\.org\\.`))

        yield* loginOperator(gateway)
        const operator = (args: ReadonlyArray<string>) =>
          run(operatorCli, args, { ...gateway.environment, INTEGRATIONS_API_KEY: undefined })
        const profile = parseOutput(IdOutput, (yield* operator(["profile", "acceptance-agent"])).stdout)
        const included = yield* operator([
          "profile-tool",
          profile.id,
          slug,
          "tickets.create",
          "ask",
          "--connection",
          connectionName
        ])
        expect(included.exitCode, included.stderr).toBe(0)
        const key = parseOutput(SecretOutput, (yield* operator(["key", profile.id, "acceptance"])).stdout)

        const executed = yield* run(
          agentCli,
          [
            "execute",
            orgAlias(slug, connectionName),
            "tickets.create",
            JSON.stringify({ body: { title: "Connected" } })
          ],
          { ...gateway.environment, INTEGRATIONS_API_KEY: key.secret }
        )
        expect(executed.exitCode, executed.stderr).toBe(0)
        expect(executed.stdout).toContain("pending")
        expect(vendor.invocations()).toBe(0)
      }).pipe(Effect.provide(services)),
    60_000
  )

  it.live(
    "a tool's schema takes one request, and a wrong name still lists what there is",
    () =>
      Effect.gen(function* () {
        const api = yield* startTicketApi
        const gateway = yield* startGateway()
        const proxy = yield* startRecordingProxy(gateway.url)
        const integrations = (args: ReadonlyArray<string>) => run(agentCli, args, gateway.environment)
        const schemaOf = (alias: string, tool: string) =>
          run(agentCli, ["schema", alias, tool], { ...gateway.environment, INTEGRATIONS_URL: proxy.url })

        for (const field of ["subject", "summary"]) {
          yield* integrations(["discover", `http://127.0.0.1:${api.port}/${field}`, "--slug", field])
          yield* integrations(["connect", field])
        }
        const { connections } = parseOutput(ConnectionsOutput, (yield* integrations(["connections"])).stdout)
        expect(connections).toHaveLength(2)
        const subject = orgAlias("subject", connections[0]?.name ?? "")
        const summary = orgAlias("summary", connections[1]?.name ?? "")

        const found = yield* schemaOf(summary, "tickets.create")
        expect(found.exitCode, found.stderr).toBe(0)
        expect(JSON.parse(found.stdout)).toMatchObject({
          inputSchema: { properties: { body: { properties: { summary: { type: "string" } } } } },
          next: `i execute ${summary} tickets.create '<json>'`
        })
        expect(found.stdout).not.toContain("subject")
        expect(proxy.requests).toHaveLength(1)

        const wrongTool = yield* schemaOf(summary, "tickets.delete")
        expect(wrongTool.exitCode).toBe(2)
        expect(JSON.parse(wrongTool.stderr)).toMatchObject({
          error: { resource: "tool", id: `${summary}.tickets.delete`, known: ["tickets.create"] }
        })

        const wrongAlias = yield* schemaOf("summary", "tickets.create")
        expect(wrongAlias.exitCode).toBe(2)
        expect(JSON.parse(wrongAlias.stderr)).toMatchObject({
          error: { resource: "connection", id: "summary", known: [subject, summary] }
        })
      }).pipe(Effect.provide(services)),
    60_000
  )

  it.live(
    "a delegated key reaches only what its profile enables, and its calls carry the key's name",
    () =>
      Effect.gen(function* () {
        const vendor = yield* startVendor
        const gateway = yield* startGateway()
        yield* loginOperator(gateway)
        const clientCli = (args: ReadonlyArray<string>, environment = gateway.environment) =>
          run(agentCli, args, environment)
        const operator = (args: ReadonlyArray<string>) =>
          run(operatorCli, args, { ...gateway.environment, INTEGRATIONS_API_KEY: undefined })

        const discovered = parseOutput(DiscoveredOutput, (yield* clientCli(["discover", vendor.specUrl])).stdout)
        const slug = discovered.integration.slug
        yield* clientCli(["connect", slug, "--credential-env", "ACCEPTANCE_TOKEN"])
        const connections = parseOutput(ConnectionsOutput, (yield* clientCli(["connections"])).stdout)
        const connectionName = connections.connections[0]?.name ?? ""
        const operatorCatalog = yield* operator(["integrations"])
        expect(operatorCatalog.exitCode, operatorCatalog.stderr).toBe(0)

        const profile = parseOutput(IdOutput, (yield* operator(["profile", "sandbox"])).stdout)
        const allowed = yield* operator([
          "profile-tool",
          profile.id,
          slug,
          "tickets.create",
          "allow",
          "--connection",
          connectionName
        ])
        expect(allowed.exitCode, allowed.stderr).toBe(0)
        const key = parseOutput(SecretOutput, (yield* operator(["key", profile.id, "Sandbox agent"])).stdout)
        const sandbox = {
          ...gateway.environment,
          INTEGRATIONS_API_KEY: key.secret
        }

        const escalation = yield* clientCli(["profile", "escalated"], sandbox)
        expect(escalation.exitCode).toBe(2)
        expect(escalation.stderr).toContain("Unknown subcommand")

        const discoverAttempt = yield* clientCli(["discover", vendor.specUrl], sandbox)
        expect(discoverAttempt.exitCode).toBe(3)
        expect(discoverAttempt.stderr).toContain("lacks the provision_connections capability")

        const visible = parseOutput(
          ToolsOutput,
          (yield* clientCli(["tools", slug, "--connection", connectionName], sandbox)).stdout
        )
        expect(toolNames(visible)).toEqual(["tickets.create"])
        expect(visible.connections[0]?.connection).toBe(connectionName)
        expect(visible.connections[0]?.alias).toBe(orgAlias(slug, connectionName))
        expect(visible.next).toBe(`i schema ${orgAlias(slug, connectionName)} tickets.create`)
        const visibleSchema = yield* clientCli(["schema", orgAlias(slug, connectionName), "tickets.create"], sandbox)
        expect(visibleSchema.exitCode, visibleSchema.stderr).toBe(0)
        const hiddenSchema = yield* clientCli(["schema", orgAlias(slug, connectionName), "tickets.delete"], sandbox)
        expect(hiddenSchema.exitCode).toBe(2)
        expect(hiddenSchema.stderr).toContain("Unknown tool")
        expect(hiddenSchema.stderr).toContain("tickets.create")

        const executed = yield* clientCli(
          [
            "execute",
            orgAlias(slug, connectionName),
            "tickets.create",
            JSON.stringify({ body: { title: "Delegated" } })
          ],
          sandbox
        )
        expect(executed.exitCode, executed.stderr).toBe(0)
        expect(executed.stdout).toContain("succeeded")
        expect(vendor.seenKeys()).toEqual(["acceptance-secret"])

        const refused = yield* clientCli(["execute", orgAlias(slug, connectionName), "tickets.delete", "{}"], sandbox)
        expect(refused.exitCode).toBe(2)

        const audit = parseOutput(AuditOutput, (yield* operator(["audit", "--profile", profile.id])).stdout)
        expect(
          audit.records.map(({ tool, outcome, caller }) => ({ tool, outcome, credentialName: caller.credentialName }))
        ).toEqual([
          { tool: "tickets.delete", outcome: "denied", credentialName: "Sandbox agent" },
          { tool: "tickets.create", outcome: "succeeded", credentialName: "Sandbox agent" }
        ])
      }).pipe(Effect.provide(services)),
    60_000
  )

  it.live(
    "connect outlasts a person who takes their time, without spending the gateway's rate limit",
    () =>
      Effect.gen(function* () {
        const vendor = yield* startOAuthVendor
        const gateway = yield* startGateway(undefined, yield* freePort, { INTEGRATIONS_RATE_LIMIT: "100" })
        const discovered = yield* run(
          agentCli,
          ["discover", `http://127.0.0.1:${vendor.port}/mcp`, "--slug", "planner"],
          gateway.environment
        )
        expect(discovered.exitCode, discovered.stderr).toBe(0)

        const connected = yield* run(
          agentCli,
          ["connect", "planner", "--no-open", "--timeout", "14"],
          gateway.environment
        )
        expect(connected.stderr).toContain("Authorize in your browser")
        expect(connected.stderr).toContain("timed out after 14 seconds")
      }).pipe(Effect.provide(services)),
    40_000
  )

  it.live(
    "listings return every row, and window only when asked",
    () =>
      Effect.gen(function* () {
        const vendor = yield* startVendor
        const gateway = yield* startGateway()
        const integrations = (args: ReadonlyArray<string>) => run(agentCli, args, gateway.environment)

        const discovered = parseOutput(DiscoveredOutput, (yield* integrations(["discover", vendor.specUrl])).stdout)
        const slug = discovered.integration.slug
        yield* integrations(["connect", slug, "--credential-env", "ACCEPTANCE_TOKEN"])

        const whole = parseOutput(ToolsOutput, (yield* integrations(["tools", slug])).stdout)
        expect(toolNames(whole)).toHaveLength(whole.count)
        expect(whole.showing).toBeUndefined()

        const windowed = parseOutput(
          WindowedToolsOutput,
          (yield* integrations(["tools", slug, "--limit", "1", "--offset", "0"])).stdout
        )
        expect(toolNames(windowed)).toHaveLength(1)
        expect(windowed.showing).toBe(1)
        expect(windowed.count).toBe(whole.count)

        const catalog = parseOutput(CountOutput, (yield* integrations(["integrations"])).stdout)
        expect(catalog.count).toBeGreaterThan(0)
      }).pipe(Effect.provide(services)),
    40_000
  )

  it.live(
    "turning a tool off removes authority, a copied profile keeps its own, and a key can be listed and revoked",
    () =>
      Effect.gen(function* () {
        const vendor = yield* startVendor
        const gateway = yield* startGateway()
        yield* loginOperator(gateway)
        const clientCli = (args: ReadonlyArray<string>, environment = gateway.environment) =>
          run(agentCli, args, environment)
        const operator = (args: ReadonlyArray<string>) =>
          run(operatorCli, args, { ...gateway.environment, INTEGRATIONS_API_KEY: undefined })

        const discovered = parseOutput(DiscoveredOutput, (yield* clientCli(["discover", vendor.specUrl])).stdout)
        const slug = discovered.integration.slug
        yield* clientCli(["connect", slug, "--credential-env", "ACCEPTANCE_TOKEN"])
        const connections = parseOutput(ConnectionsOutput, (yield* clientCli(["connections"])).stdout)
        const connectionName = connections.connections[0]?.name ?? ""
        const alias = orgAlias(slug, connectionName)
        const profile = parseOutput(IdOutput, (yield* operator(["profile", "sandbox"])).stdout)
        yield* operator(["profile-tool", profile.id, slug, "tickets.create", "ask", "--connection", connectionName])
        const copy = parseOutput(
          IdOutput,
          (yield* operator(["profile", "sandbox-copy", "--copy-from", profile.id])).stdout
        )
        const key = parseOutput(KeyOutput, (yield* operator(["key", profile.id, "Sandbox agent"])).stdout)
        const copyKey = parseOutput(KeyOutput, (yield* operator(["key", copy.id, "Copy agent"])).stdout)

        const keys = parseOutput(KeysOutput, (yield* operator(["keys", profile.id])).stdout)
        expect(keys.keys.map(({ id, name }) => ({ id, name }))).toEqual([{ id: key.id, name: "Sandbox agent" }])

        const execute = (secret: string, title: string) =>
          clientCli(["execute", alias, "tickets.create", JSON.stringify({ body: { title } })], {
            ...gateway.environment,
            INTEGRATIONS_API_KEY: secret
          })

        const asked = yield* execute(key.secret, "Asked")
        expect(`asked exit ${asked.exitCode}: ${asked.stderr}`).toBe("asked exit 0: ")
        expect(JSON.parse(asked.stdout)).toMatchObject({ status: "pending" })

        const turnedOff = yield* operator([
          "profile-tool",
          profile.id,
          slug,
          "tickets.create",
          "off",
          "--connection",
          connectionName
        ])
        expect(turnedOff.exitCode, turnedOff.stderr).toBe(0)

        const afterOff = yield* execute(key.secret, "Off")
        expect(afterOff.exitCode).toBe(2)
        expect(JSON.parse(afterOff.stdout)).toMatchObject({ status: "denied" })
        const fromCopy = yield* execute(copyKey.secret, "Copy")
        expect(fromCopy.exitCode, fromCopy.stderr).toBe(0)
        expect(JSON.parse(fromCopy.stdout)).toMatchObject({ status: "pending" })

        const revokedKey = yield* operator(["revoke", "key", key.id])
        expect(revokedKey.exitCode, revokedKey.stderr).toBe(0)

        const withRevokedKey = yield* execute(key.secret, "Revoked key")
        expect(withRevokedKey.exitCode).toBe(3)
        expect(vendor.invocations()).toBe(0)
      }).pipe(Effect.provide(services)),
    60_000
  )

  it.live(
    "a file a call returns lands where --out says, straight away or once a person approved",
    () =>
      Effect.gen(function* () {
        const url = yield* startFixtureServer()
        const gateway = yield* startGateway()
        yield* loginOperator(gateway)
        const integrations = (args: ReadonlyArray<string>, environment = gateway.environment) =>
          run(agentCli, args, environment)
        const operator = (args: ReadonlyArray<string>) =>
          run(operatorCli, args, { ...gateway.environment, INTEGRATIONS_API_KEY: undefined })
        yield* integrations(["discover", url, "--slug", "fixture"])
        yield* integrations(["connect", "fixture"])
        const { connections } = parseOutput(ConnectionsOutput, (yield* integrations(["connections"])).stdout)
        const name = connections[0]?.name ?? ""
        const alias = orgAlias("fixture", name)
        const downloads = yield* temporaryDirectory("integrations-out-")
        const isImage = (file: string) =>
          Effect.promise(async () => (await Bun.file(file).bytes()).slice(1, 4)).pipe(
            Effect.map((bytes) => new TextDecoder().decode(bytes) === "PNG")
          )

        const direct = path.join(downloads, "direct.png")
        const executed = yield* integrations(["execute", alias, "weather", '{"city":"Bergen"}', "--out", direct])
        expect(executed.exitCode, executed.stderr).toBe(0)
        expect(parseOutput(AttachedOutput, executed.stdout).attachments[0]?.blob.path).toBe(direct)
        expect(yield* isImage(direct)).toBe(true)

        const profile = parseOutput(IdOutput, (yield* operator(["profile", "careful"])).stdout)
        yield* operator(["profile-tool", profile.id, "fixture", "weather", "ask", "--connection", name])
        const key = parseOutput(SecretOutput, (yield* operator(["key", profile.id, "careful"])).stdout)
        const careful = { ...gateway.environment, INTEGRATIONS_API_KEY: key.secret }
        const held = yield* integrations(["execute", alias, "weather", '{"city":"Oslo"}'], careful)
        const { approvalId } = parseOutput(HeldOutput, held.stdout)
        const listed = (...options: ReadonlyArray<string>) =>
          Effect.map(operator(["approvals", ...options]), ({ stdout }) => {
            const { approvals, count } = parseOutput(ApprovalsOutput, stdout)
            return { ids: approvals.map(({ id }) => id), count }
          })
        expect(yield* listed()).toEqual({ ids: [approvalId], count: 1 })
        expect(yield* listed("--status", "decided")).toEqual({ ids: [], count: 0 })
        const approved = yield* operator(["approve", approvalId])
        expect(approved.exitCode, approved.stderr).toBe(0)
        expect(yield* listed()).toEqual({ ids: [], count: 0 })
        expect(yield* listed("--status", "approved", "--limit", "1")).toEqual({ ids: [approvalId], count: 1 })

        const later = path.join(downloads, "later.png")
        const collected = yield* integrations(["approval", approvalId, "--out", later], careful)
        expect(collected.exitCode, collected.stderr).toBe(0)
        expect(parseOutput(AttachedOutput, collected.stdout).attachments[0]?.blob.path).toBe(later)
        expect(yield* isImage(later)).toBe(true)
      }).pipe(Effect.provide(services)),
    60_000
  )
})
