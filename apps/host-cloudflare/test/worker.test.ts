import { createHash } from "node:crypto"
import { once } from "node:events"
import { createServer } from "node:http"
import { expect, vi } from "@effect/vitest"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Test from "@alchemy.run/test/Vitest"
import { Effect, Option, Schema } from "effect"
import { blobHandleKey, IntegrationDiscovery } from "@integragents/contracts"
import Stack from "../alchemy.run.ts"

// Local development never calls Cloudflare, but Alchemy still resolves an account before planning.
process.env["CLOUDFLARE_ACCOUNT_ID"] ??= "0".repeat(32)
process.env["CLOUDFLARE_API_TOKEN"] ??= "local"

const exported: Array<string> = []
let collectorAnswers = true
const collector = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: async (request) => {
    exported.push(await request.text())
    return collectorAnswers ? new Response() : new Promise<Response>(() => {})
  }
})
process.env["OTEL_EXPORTER_OTLP_ENDPOINT"] = `http://127.0.0.1:${collector.port}`
process.env["OTEL_TRACES_EXPORTER"] = "otlp"

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Cloudflare.providers(),
  dev: true,
  sidecar: false
})

const stack = beforeAll(deploy(Stack), { timeout: 180_000 }).pipe(
  Effect.flatMap(Schema.decodeUnknownEffect(Schema.Struct({ url: Schema.String })))
)
afterAll(destroy(Stack).pipe(Effect.andThen(Effect.sync(() => void collector.stop(true)))), { timeout: 60_000 })

const Created = Schema.Struct({ id: Schema.String })
const Key = Schema.Struct({ secret: Schema.String })
const StoredBlob = Schema.Struct({ [blobHandleKey]: Schema.String, bytes: Schema.Number })
const Served = Schema.Struct({ port: Schema.Number })
const EnabledTools = Schema.Struct({
  tools: Schema.Array(Schema.Struct({ alias: Schema.String, tool: Schema.String }))
})
const Outcome = Schema.Struct({ status: Schema.String })
const Downloaded = Schema.Struct({ result: StoredBlob })
const Revoked = Schema.Struct({ cancelledApprovals: Schema.Number })
const Destination = Schema.Struct({ destination: Schema.Struct({ id: Schema.String }) })
const Assigned = Schema.Struct({ destinationIds: Schema.Array(Schema.String) })
const Metadata = Schema.Struct({ token_endpoint: Schema.String })

const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, response: Response) =>
  Effect.promise(() => response.json()).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema)))

/** Decodes a success; anything else fails the test with what the worker said. */
const answered = <S extends Schema.Top & { readonly DecodingServices: never }>(schema: S, response: Response) =>
  response.ok
    ? decode(schema, response)
    : Effect.flatMap(
        Effect.promise(() => response.text()),
        (text) => Effect.die(new Error(`${response.status}: ${text}`))
      )

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

const requestSignup = (url: string) =>
  Effect.promise(() =>
    fetch(`${url}/v1/auth/signup`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `${crypto.randomUUID()}@example.com`, password: "correct-horse-battery" })
    })
  )

/** The gateway's one account, posting JSON. */
const operator = beforeAll(
  Effect.gen(function* () {
    const { url } = yield* stack
    const signup = yield* requestSignup(url)
    expect(signup.status).toBe(201)
    const session = {
      cookie: signup.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0])
        .join("; "),
      origin: url
    }
    return {
      url,
      post: <S extends Schema.Top & { readonly DecodingServices: never }>(
        schema: S,
        path: string,
        body: typeof Schema.Json.Type
      ) =>
        Effect.promise(() =>
          fetch(`${url}${path}`, {
            method: "POST",
            headers: { ...session, "content-type": "application/json" },
            body: JSON.stringify(body)
          })
        ).pipe(Effect.flatMap((response) => answered(schema, response)))
    }
  })
)

/** Larger than several rows of the blob store. */
const recording = new Uint8Array(9 * 1024 * 1024).map((_, index) => index % 251)

/** An API on this machine that needs no credentials, whose operations all answer with `recording`. */
const apiOf = (operations: number) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const names = Array.from({ length: operations }, (_, index) => `note${index}`)
      const server = createServer((request, response) => {
        if (request.url !== "/openapi.json") {
          response.setHeader("content-type", "application/octet-stream")
          response.end(recording)
          return
        }
        response.setHeader("content-type", "application/json")
        response.end(
          JSON.stringify({
            openapi: "3.0.3",
            info: { title: "Notes", version: "1" },
            servers: [{ url: "/" }],
            paths: Object.fromEntries(
              names.map((name) => [
                `/${name}`,
                {
                  get: {
                    operationId: name,
                    parameters: [{ name: "page", in: "query", schema: { type: "integer" } }],
                    responses: { 200: { description: "ok" } }
                  }
                }
              ])
            )
          })
        )
      }).listen(0, "127.0.0.1")
      await once(server, "listening")
      return server
    }),
    (server) => Effect.sync(() => server.close())
  ).pipe(
    Effect.flatMap((server) => Schema.decodeUnknownEffect(Served)(server.address())),
    Effect.map(({ port }) => `http://127.0.0.1:${port}/openapi.json`)
  )

test(
  "signup closes once the gateway has its account",
  Effect.gen(function* () {
    const { url } = yield* operator
    expect((yield* requestSignup(url)).status).toBe(403)
  })
)

test(
  "connects a service with many tools and enables all of them on a profile",
  Effect.gen(function* () {
    const { url, post } = yield* operator
    const { tools } = yield* post(IntegrationDiscovery, "/v1/integrations/discover", {
      url: yield* apiOf(120),
      slug: "many"
    })
    expect(tools).toHaveLength(120)

    const profile = yield* post(Created, "/v1/profiles", {
      name: "many tools",
      tools: tools.map(({ name }) => ({
        connection: { owner: "org", integration: "many", name: "default" },
        tool: name,
        decision: "allow"
      }))
    })
    const key = yield* post(Key, `/v1/profiles/${profile.id}/keys`, { name: "many tools app" })
    const enabled = yield* Effect.promise(() =>
      fetch(`${url}/v1/tools`, { headers: { authorization: `Bearer ${key.secret}` } })
    )
    expect((yield* answered(EnabledTools, enabled)).tools.map(({ tool }) => tool).toSorted()).toEqual(
      tools.map(({ name }) => String(name)).toSorted()
    )
  }),
  { timeout: 60_000 }
)

test(
  "keeps a binary answer larger than one stored piece whole until the caller downloads it",
  Effect.gen(function* () {
    const { url, post } = yield* operator
    yield* post(IntegrationDiscovery, "/v1/integrations/discover", { url: yield* apiOf(1), slug: "recordings" })
    const profile = yield* post(Created, "/v1/profiles", {
      name: "listens",
      tools: [
        { connection: { owner: "org", integration: "recordings", name: "default" }, tool: "note0", decision: "allow" }
      ]
    })
    const key = yield* post(Key, `/v1/profiles/${profile.id}/keys`, { name: "listens app" })
    const headers = { authorization: `Bearer ${key.secret}`, "content-type": "application/json" }
    const enabled = yield* Effect.promise(() => fetch(`${url}/v1/tools`, { headers }))
    const alias = (yield* answered(EnabledTools, enabled)).tools[0]?.alias

    const executed = yield* Effect.promise(() =>
      fetch(`${url}/v1/execute`, {
        method: "POST",
        headers,
        body: JSON.stringify({ alias, tool: "note0", arguments: {} })
      })
    )
    const { result: blob } = yield* answered(Downloaded, executed)
    expect(blob.bytes).toBe(recording.length)

    const downloaded = yield* Effect.promise(() => fetch(`${url}/v1/blobs/${blob[blobHandleKey]}`, { headers }))
    const bytes = new Uint8Array(yield* Effect.promise(() => downloaded.arrayBuffer()))
    expect(sha256(bytes)).toBe(sha256(recording))
  }),
  { timeout: 60_000 }
)

test(
  "revoking a profile settles every call that waits on it, however many",
  Effect.gen(function* () {
    const { url, post } = yield* operator
    yield* post(IntegrationDiscovery, "/v1/integrations/discover", { url: yield* apiOf(1), slug: "asking" })
    const profile = yield* post(Created, "/v1/profiles", {
      name: "asks first",
      tools: [
        {
          connection: { owner: "org", integration: "asking", name: "default" },
          tool: "note0",
          decision: "require_approval"
        }
      ]
    })
    const key = yield* post(Key, `/v1/profiles/${profile.id}/keys`, { name: "asks first app" })
    const headers = { authorization: `Bearer ${key.secret}`, "content-type": "application/json" }
    const enabled = yield* Effect.promise(() => fetch(`${url}/v1/tools`, { headers }))
    const alias = (yield* answered(EnabledTools, enabled)).tools[0]?.alias

    const outcomes = yield* Effect.forEach(
      Array.from({ length: 101 }, (_, page) => page),
      (page) =>
        Effect.promise(() =>
          fetch(`${url}/v1/execute`, {
            method: "POST",
            headers,
            body: JSON.stringify({ alias, tool: "note0", arguments: { page } })
          })
        ).pipe(Effect.flatMap((response) => answered(Outcome, response))),
      { concurrency: 8 }
    )
    expect(new Set(outcomes.map(({ status }) => status))).toEqual(new Set(["pending"]))

    expect(yield* post(Revoked, `/v1/profiles/${profile.id}/revoke`, {})).toEqual({ cancelledApprovals: 101 })
  }),
  { timeout: 60_000 }
)

test(
  "every five minutes an overdue approval expires and its webhook is sent; the whole sweep runs once an hour",
  Effect.gen(function* () {
    const { url, post } = yield* operator
    const scheduled = (time: number) =>
      Effect.gen(function* () {
        exported.length = 0
        const query = new URLSearchParams({ cron: "*/5 * * * *", time: String(time) })
        const response = yield* Effect.promise(() => fetch(`${url}/cdn-cgi/local/scheduled?${query}`))
        expect(yield* Effect.promise(() => response.text())).toBe("ok")
        return yield* Effect.promise(() =>
          vi.waitFor(
            () => {
              const spans = exported.join("")
              expect(spans).toContain("Maintenance.scheduled")
              return spans
            },
            { timeout: 10_000 }
          )
        )
      })

    yield* post(IntegrationDiscovery, "/v1/integrations/discover", { url: yield* apiOf(1), slug: "overdue" })
    const profile = yield* post(Created, "/v1/profiles", {
      name: "expires",
      approvalExpiryMinutes: 1,
      tools: [
        {
          connection: { owner: "org", integration: "overdue", name: "default" },
          tool: "note0",
          decision: "require_approval"
        }
      ]
    })
    const key = yield* post(Key, `/v1/profiles/${profile.id}/keys`, { name: "expires app" })
    const headers = { authorization: `Bearer ${key.secret}`, "content-type": "application/json" }
    const enabled = yield* Effect.promise(() => fetch(`${url}/v1/tools`, { headers }))
    const alias = (yield* answered(EnabledTools, enabled)).tools[0]?.alias
    const execute = Effect.promise(async () => {
      const response = await fetch(`${url}/v1/execute`, {
        method: "POST",
        headers,
        body: JSON.stringify({ alias, tool: "note0", arguments: {} })
      })
      return response.text()
    })
    expect(yield* execute).toContain('"pending"')
    const { destination } = yield* post(Destination, "/v1/approval-destinations", {
      name: "receiver",
      url: "https://webhook.invalid/decided"
    })
    yield* post(Assigned, `/v1/profiles/${profile.id}/approval-destinations`, { destinationIds: [destination.id] })

    const nextHour = Math.ceil(Date.now() / 3_600_000) * 3_600_000
    const between = yield* scheduled(nextHour + 5 * 60_000)

    expect(between).not.toContain("Maintenance.run")
    expect(yield* execute).toContain("expired before a decision was recorded")
    expect(between).toContain("https://webhook.invalid/decided")
    expect(yield* scheduled(nextHour + 60 * 60_000)).toContain("Maintenance.run")
  }),
  { timeout: 60_000 }
)

test(
  "MCP clients discover the authorization server while dashboard routes stay with the dashboard",
  Effect.gen(function* () {
    const { url } = yield* stack
    const metadata = yield* Effect.promise(() => fetch(`${url}/.well-known/oauth-authorization-server`))
    expect((yield* decode(Metadata, metadata)).token_endpoint).toBe(`${url}/oauth/token`)

    const consent = yield* Effect.promise(() =>
      fetch(`${url}/oauth/consent?request=x`, { headers: { accept: "text/html", "sec-fetch-mode": "navigate" } })
    )
    expect(yield* Effect.promise(() => consent.text())).toContain('<div id="root">')
  }),
  { timeout: 30_000 }
)

test(
  "a request is answered without waiting for the collector its spans are sent to",
  Effect.gen(function* () {
    const { url } = yield* stack
    collectorAnswers = false
    const providers = yield* Effect.promise((signal) => fetch(`${url}/v1/auth/providers`, { signal })).pipe(
      Effect.timeoutOption("5 seconds")
    )
    expect(Option.map(providers, (response) => response.status)).toEqual(Option.some(200))
    yield* Effect.promise(() =>
      vi.waitFor(
        () =>
          expect(exported.filter((spans) => spans.includes("caller.kind")).join("")).toContain("/v1/auth/providers"),
        { timeout: 10_000 }
      )
    )
  }),
  { timeout: 30_000 }
)
