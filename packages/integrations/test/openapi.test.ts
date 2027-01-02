import { describe, expect, it } from "@effect/vitest"
import { randomBytes } from "node:crypto"
import { Clock, Effect, Layer, Schema, Stream } from "effect"
import { SqlClient } from "effect/sql"
import {
  BlobHandle,
  blobHandleKey,
  BlobId,
  blobResourceUri,
  connectionAddress,
  ConnectionName,
  IntegrationSlug,
  property,
  whenPresent
} from "@integragents/contracts"
import type { Json, ToolAddress } from "@integragents/contracts"
import { loopbackServer } from "@integragents/contracts/test-fixtures"
import { AuthTemplateSlug } from "../src/catalog/ids.ts"
import { CatalogStore } from "../src/catalog/store.ts"
import { classify } from "../src/classify.ts"
import { Egress } from "../src/egress/egress.ts"
import { defaultUrlPolicy } from "../src/egress/url-policy.ts"
import { Integrations } from "../src/integrations.ts"
import { jsonSchemaIssues } from "../src/json-schema.ts"
import { integrationLayer, temporarySqlLayer } from "../src/runtime.ts"
import { openApiAuthMethods } from "../src/openapi/auth-methods.ts"
import { compileDocument } from "../src/openapi/compile.ts"
import { BlobStore } from "../src/storage/blobs.ts"
import { connectionCredentialKey, CredentialStore, encodeTokens } from "../src/storage/credentials.ts"
import { Database } from "../src/storage/database.ts"
import { createEncryption } from "../src/storage/encryption.ts"

const encryption = createEncryption(randomBytes(32))

const services = integrationLayer({ encryption, blobs: BlobStore.temporaryLayer }).pipe(
  Layer.provideMerge(CredentialStore.sqlLayer(encryption)),
  Layer.provideMerge(Database.layer),
  Layer.provideMerge(Layer.merge(temporarySqlLayer, Egress.layer(defaultUrlPolicy)))
)

const pets = IntegrationSlug.make("pets")
const work = ConnectionName.make("work")

const petsDocument = {
  openapi: "3.0.3",
  info: { title: "Pets", description: "Keeps pets.", version: "1" },
  servers: [{ url: "{base}/v1", variables: { base: { default: "" } } }],
  paths: {
    "/owners/{owner}/pets": {
      parameters: [{ $ref: "#/components/parameters/owner" }],
      get: {
        operationId: "listPets",
        summary: "List pets",
        parameters: [
          { name: "tags", in: "query", schema: { type: "array", items: { type: "string" } } },
          { name: "ids", in: "query", explode: false, schema: { type: "array", items: { type: "integer" } } },
          { name: "filter[status]", in: "query", schema: { type: "string", nullable: true } },
          { name: "X-Trace", in: "header", schema: { type: "string" } },
          { name: "Authorization", in: "header", required: true, schema: { type: "string" } }
        ],
        responses: { "200": { description: "ok" } }
      },
      post: {
        operationId: "addPet",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: "#/components/schemas/Pet" } } }
        },
        responses: { "200": { description: "ok" } }
      }
    },
    "/text": { get: { responses: { "200": { description: "ok" } } } },
    "/large": { get: { operationId: "large", responses: { "200": { description: "ok" } } } },
    "/photo": {
      get: { operationId: "photo", responses: { "200": { description: "ok" } } },
      put: {
        operationId: "uploadPhoto",
        requestBody: { required: true, content: { "image/*": { schema: { type: "string", format: "binary" } } } },
        responses: { "200": { description: "ok" } }
      }
    },
    "/album": {
      post: {
        operationId: "addToAlbum",
        requestBody: { content: { "multipart/form-data": { schema: { $ref: "#/components/schemas/Album" } } } },
        responses: { "200": { description: "ok" } }
      }
    },
    "/adopt": {
      post: {
        operationId: "adopt",
        requestBody: {
          content: {
            "application/x-www-form-urlencoded": {
              schema: { type: "object" },
              encoding: { home: { style: "deepObject", explode: true } }
            }
          }
        },
        responses: { "200": { description: "ok" } }
      }
    },
    "/gone": { delete: { operationId: "remove", responses: { "204": { description: "gone" } } } },
    "/broken": { get: { operationId: "broken", responses: { "200": { description: "ok" } } } }
  },
  components: {
    parameters: { owner: { name: "owner", in: "path", required: true, schema: { type: "string" } } },
    schemas: {
      Album: {
        type: "object",
        properties: {
          title: { type: "string" },
          photos: { type: "array", items: { type: "string", format: "binary" } },
          cover: { oneOf: [{ type: "string", format: "binary" }, { type: "string" }] }
        }
      },
      Pet: {
        type: "object",
        required: ["name"],
        properties: {
          name: { type: "string", examples: ["Rex"] },
          parent: { $ref: "#/components/schemas/Pet" }
        }
      }
    },
    securitySchemes: {
      bearer: { type: "http", scheme: "bearer" },
      basic: { type: "http", scheme: "basic" },
      headerKey: { type: "apiKey", in: "header", name: "X-Api-Key" },
      queryKey: { type: "apiKey", in: "query", name: "key" }
    }
  }
} satisfies Json

const petsYaml = `
openapi: 3.1.0
info: { title: Yaml pets, version: "1" }
paths:
  /pets/{id}:
    get:
      operationId: getPet
      parameters:
        - { name: id, in: path, required: true, schema: { type: [string, "null"] } }
      responses: { "200": { description: ok } }
`

const photo = new Uint8Array(100_000).map((_, index) => (index * 7) % 256)

const petsServer = loopbackServer(async (request) => {
  const url = new URL(request.url)
  switch (url.pathname) {
    case "/openapi.json":
      return Response.json(petsDocument)
    case "/openapi.yaml":
      return new Response(petsYaml)
    case "/page":
      return new Response("<html>Docs</html>", { headers: { "content-type": "text/html" } })
    case "/v1/text":
      return new Response("two pets")
    case "/v1/large":
      return new Response("pet,".repeat(30_000), { headers: { "content-type": "text/csv" } })
    case "/v1/album": {
      const form = await request.formData()
      return Response.json(
        await Promise.all(
          [...form].map(async ([name, value]) =>
            value instanceof File
              ? [name, value.name, value.type, (await value.arrayBuffer()).byteLength]
              : [name, value]
          )
        )
      )
    }
    case "/v1/photo":
      if (request.method === "PUT") {
        const bytes = new Uint8Array(await request.arrayBuffer())
        return Response.json({ type: request.headers.get("content-type"), intact: Buffer.from(bytes).equals(photo) })
      }
      return new Response(photo, { headers: { "content-type": "image/png" } })
    case "/v1/gone":
      return new Response(null, { status: 204 })
    case "/v1/broken":
      return Response.json({ error: { message: "The kennel is closed", code: 7 } }, { status: 409 })
    default:
      return Response.json({
        method: request.method,
        path: url.pathname,
        query: [...url.searchParams],
        trace: request.headers.get("x-trace"),
        authorization: request.headers.get("authorization"),
        apiKey: request.headers.get("x-api-key"),
        body: await request.text()
      })
  }
})

const connect = Effect.fnUntraced(function* (spec: string, template = "none", value?: string) {
  const host = yield* Integrations
  yield* host.addOpenApi({ spec, slug: pets })
  yield* host.createConnection({
    owner: "org",
    integration: pets,
    name: work,
    template: AuthTemplateSlug.make(template),
    ...whenPresent("value", value)
  })
})

const call = Effect.fnUntraced(function* (name: string, input: Json = {}) {
  const host = yield* Integrations
  const { address } = yield* host.describeTool({ integration: pets, name })
  const execution = yield* host.execute(address, input)
  return execution.kind === "complete" ? execution.result : yield* Effect.die(execution)
})

const decodeHandle = Schema.decodeUnknownEffect(BlobHandle)

describe("an OpenAPI document", () => {
  it.live("is recognized by its URL, and its operations become tools", () =>
    Effect.gen(function* () {
      const origin = yield* petsServer
      expect(yield* classify(`${origin}/openapi.json`)).toMatchObject({ kind: "openapi", name: "Pets", slug: "pets" })
      yield* connect(`${origin}/openapi.json`, "bearer", "secret")

      const host = yield* Integrations
      const [integration] = yield* host.listIntegrations()
      expect(integration).toMatchObject({ kind: "openapi", name: "Pets", description: "Keeps pets." })
      expect(integration?.authMethods.map(({ template, kind }) => [template, kind])).toEqual([
        ["bearer", "header"],
        ["basic", "header"],
        ["headerKey", "apikey"],
        ["queryKey", "apikey"]
      ])

      const tools = new Map((yield* host.listTools({ integration: pets })).map((tool) => [String(tool.name), tool]))
      expect([...tools.keys()].toSorted()).toEqual([
        "addPet",
        "addToAlbum",
        "adopt",
        "broken",
        "get_text",
        "large",
        "listPets",
        "photo",
        "remove",
        "uploadPhoto"
      ])
      expect(tools.get("listPets")).toMatchObject({
        readOnly: true,
        inputSchema: {
          required: ["owner"],
          properties: {
            owner: { type: "string" },
            filter_status_: { type: ["string", "null"] },
            "X-Trace": { type: "string" }
          },
          additionalProperties: false
        }
      })
      expect(tools.get("addPet")).toMatchObject({
        readOnly: false,
        inputSchema: {
          required: ["owner", "body"],
          properties: { body: { $ref: "#/$defs/Pet" } },
          $defs: { Pet: { properties: { parent: { $ref: "#/$defs/Pet" } } } }
        }
      })
    }).pipe(Effect.provide(services), Effect.scoped)
  )

  it.live("may be YAML and base its operations on its own address", () =>
    Effect.gen(function* () {
      const origin = yield* petsServer
      yield* connect(`${origin}/openapi.yaml`)
      expect(yield* call("getPet", { id: "a/b c" })).toMatchObject({ path: "/pets/a%2Fb%20c" })
    }).pipe(Effect.provide(services), Effect.scoped)
  )

  it.live("that a URL does not serve is refused with the reason", () =>
    Effect.gen(function* () {
      const origin = yield* petsServer
      expect(yield* Effect.flip(classify(`${origin}/page`))).toMatchObject({
        _tag: "DiscoveryFailed",
        reason: "not-recognized",
        openapi: "it is neither an OpenAPI 3 nor a Google Discovery document"
      })
    }).pipe(Effect.provide(services), Effect.scoped)
  )
})

describe("the security schemes of an OpenAPI document", () => {
  it.each([
    ["an API key in a cookie", { type: "apiKey", in: "cookie", name: "session" }],
    ["digest authentication", { type: "http", scheme: "digest" }],
    [
      "an OAuth flow without a token endpoint",
      { type: "oauth2", flows: { implicit: { authorizationUrl: "https://a.example", scopes: {} } } }
    ]
  ])("offer nothing for %s", (_, scheme) => {
    expect(openApiAuthMethods([["scheme", scheme]]).map(({ kind }) => kind)).toEqual(["none"])
  })
})

describe("calling an OpenAPI operation", () => {
  it.live("puts its arguments where the document says", () =>
    Effect.gen(function* () {
      yield* connect(`${yield* petsServer}/openapi.json`, "bearer", "secret")

      expect(
        yield* call("listPets", {
          owner: "ann",
          tags: ["a", "b"],
          ids: [1, 2],
          filter_status_: "sold",
          "X-Trace": "t1"
        })
      ).toEqual({
        method: "GET",
        path: "/v1/owners/ann/pets",
        query: [
          ["tags", "a"],
          ["tags", "b"],
          ["ids", "1,2"],
          ["filter[status]", "sold"]
        ],
        trace: "t1",
        authorization: "Bearer secret",
        apiKey: null,
        body: ""
      })
      expect(yield* call("addPet", { owner: "ann", body: { name: "Rex" } })).toMatchObject({
        method: "POST",
        body: '{"name":"Rex"}'
      })
    }).pipe(Effect.provide(services), Effect.scoped)
  )

  it.live.each([
    ["basic", "ann:pass", { authorization: "Basic YW5uOnBhc3M=" }],
    ["basic", "YW5uOnBhc3M=", { authorization: "Basic YW5uOnBhc3M=" }],
    ["headerKey", "k1", { apiKey: "k1", authorization: null }],
    ["queryKey", "k1", { query: [["key", "k1"]], authorization: null }]
  ] as const)("carries a credential of the kind %s, given as %s", ([template, value, sent]) =>
    Effect.gen(function* () {
      yield* connect(`${yield* petsServer}/openapi.json`, template, value)
      expect(yield* call("listPets", { owner: "ann" })).toMatchObject(sent)
    }).pipe(Effect.provide(services), Effect.scoped)
  )

  it.live("answers with text, nothing, or a handle to what is binary or large", () =>
    Effect.gen(function* () {
      yield* connect(`${yield* petsServer}/openapi.json`, "bearer", "secret")
      expect(yield* call("get_text")).toBe("two pets")
      expect(yield* call("remove")).toBeNull()

      const blobs = yield* BlobStore
      const binary = yield* decodeHandle(yield* call("photo"))
      expect(binary).toMatchObject({ contentType: "image/png", bytes: photo.length })
      expect(yield* blobs.readAll(binary[blobHandleKey])).toEqual(photo)

      const large = yield* decodeHandle(yield* call("large"))
      expect(large).toMatchObject({ bytes: 120_000, preview: expect.stringMatching(/^pet,pet,/) })
      expect(yield* blobs.readAll(large[blobHandleKey])).toHaveLength(120_000)
    }).pipe(Effect.provide(services), Effect.scoped)
  )

  it.live("sends a file as the body or in a form, and a form without one", () =>
    Effect.gen(function* () {
      yield* connect(`${yield* petsServer}/openapi.json`, "bearer", "secret")
      const blobs = yield* BlobStore
      const { id } = yield* blobs.write({ contentType: "image/png", filename: "rex.png" }, Stream.succeed(photo))
      const file = blobResourceUri(id)

      expect(yield* call("uploadPhoto", { body: file })).toEqual({ type: "image/png", intact: true })
      expect(yield* call("addToAlbum", { body: { title: "Rex", photos: [file, file] } })).toEqual([
        ["title", "Rex"],
        ["photos", "rex.png", "image/png", photo.length],
        ["photos", "rex.png", "image/png", photo.length]
      ])
      const note = yield* blobs.write(
        { contentType: "text/plain", filename: undefined },
        Stream.succeed(new TextEncoder().encode("milk"))
      )
      expect(yield* call("addPet", { owner: "ann", body: { name: blobResourceUri(note.id) } })).toMatchObject({
        body: '{"name":"bWlsaw=="}'
      })
      expect(yield* call("adopt", { body: { pet: ["rex", "tom"], home: { garden: { size: 3 } } } })).toMatchObject({
        body: "pet=rex&pet=tom&home%5Bgarden%5D%5Bsize%5D=3"
      })
      expect(
        yield* Effect.flip(call("uploadPhoto", { body: blobResourceUri(BlobId.make("0".repeat(32))) }))
      ).toMatchObject({
        _tag: "InvalidInput",
        problem: expect.stringContaining("send it again")
      })
    }).pipe(Effect.provide(services), Effect.scoped)
  )

  it.live("takes a file or text where an operation offers either", () =>
    Effect.gen(function* () {
      yield* connect(`${yield* petsServer}/openapi.json`, "bearer", "secret")
      const host = yield* Integrations
      const { inputSchema } = yield* host.describeTool({ integration: pets, name: "addToAlbum" })

      for (const cover of ["a dog", blobResourceUri(BlobId.make("0".repeat(32)))]) {
        expect(jsonSchemaIssues(inputSchema, { body: { cover } })).toBeUndefined()
      }
    }).pipe(Effect.provide(services), Effect.scoped)
  )

  it.live("counts all files that one form carries as text against the same limit", () =>
    Effect.gen(function* () {
      yield* connect(`${yield* petsServer}/openapi.json`, "bearer", "secret")
      const blobs = yield* BlobStore
      const { id } = yield* blobs.write(
        { contentType: "image/png", filename: undefined },
        Stream.succeed(new Uint8Array(9 * 1024 * 1024))
      )
      const page = { data: blobResourceUri(id) }

      expect(yield* Effect.flip(call("addToAlbum", { body: { first: page, second: page } }))).toMatchObject({
        _tag: "InvalidInput",
        problem: expect.stringContaining("at most 16.0 MB fit")
      })
    }).pipe(Effect.provide(services), Effect.scoped)
  )

  it.live("explains what went wrong, without the credential", () =>
    Effect.gen(function* () {
      const origin = yield* petsServer
      yield* connect(`${origin}/openapi.json`, "queryKey", "hunter2")

      const refused = yield* Effect.flip(call("broken"))
      expect(refused).toMatchObject({
        _tag: "ToolCallFailed",
        reason: "rejected",
        upstreamStatus: 409,
        detail: `GET ${origin}/v1/broken: HTTP 409: The kennel is closed`,
        upstreamError: { error: { message: "The kennel is closed", code: 7 } }
      })
      expect(yield* Effect.flip(call("listPets", { ownr: "ann" }))).toMatchObject({
        _tag: "InvalidInput",
        issues: [{ path: "ownr" }]
      })
      expect(yield* Effect.flip(call("listPets"))).toMatchObject({ _tag: "InvalidInput", issues: [{ path: "owner" }] })
      expect(yield* Effect.flip(call("listPets", { owner: ".." }))).toMatchObject({
        _tag: "InvalidInput",
        issues: [{ path: "owner" }]
      })

      const sql = yield* SqlClient.SqlClient
      yield* sql`UPDATE integration SET base_url = 'http://127.0.0.1:1'`
      const unreachable = yield* Effect.flip(call("broken"))
      expect(unreachable).toMatchObject({ _tag: "ToolCallFailed", reason: "network" })
      expect(unreachable.message).toContain("127.0.0.1:1")
      expect(JSON.stringify([refused, unreachable])).not.toContain("hunter2")
    }).pipe(Effect.provide(services), Effect.scoped)
  )
})

describe("OpenAPI tools captured by an earlier release", () => {
  const store = (address: ToolAddress, stored: Json) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* sql`UPDATE tool SET call = ${JSON.stringify(stored)}, output_shares = 1,
        output_schema = '{"$ref":"#/$defs/Pet"}' WHERE address = ${address}`
    })

  it.live("keep running", () =>
    Effect.gen(function* () {
      yield* connect(`${yield* petsServer}/openapi.json`, "bearer", "secret")
      const host = yield* Integrations
      const { address } = yield* host.describeTool({ integration: pets, name: "addPet" })
      const stored = {
        kind: "http",
        method: "post",
        path: "/owners/{owner}/pets",
        parameters: [
          { argument: "owner", name: "owner", location: "path", style: "simple", explode: false, required: true }
        ],
        locations: { owner: "path", body: "body" },
        bodyProperty: "body",
        contentType: "application/json"
      }

      yield* store(address, stored)
      expect(yield* call("addPet", { owner: "ann", body: { name: "Rex" } })).toMatchObject({ body: '{"name":"Rex"}' })
    }).pipe(Effect.provide(services), Effect.scoped)
  )
})

describe("an OpenAPI document of a Google API", () => {
  it("offers a parameter that every Google method declares only where one requires it", () => {
    const parameter = (required: boolean) => ({ name: "uploadType", in: "query", required, schema: { type: "string" } })
    const { tools } = compileDocument(
      {
        openapi: "3.1.0",
        servers: [{ url: "https://www.googleapis.com/" }],
        paths: {
          "/send": { post: { operationId: "send", parameters: [parameter(false)] } },
          "/upload/send": { post: { operationId: "sendMedia", parameters: [parameter(true)] } }
        }
      },
      "https://specs.example/gmail.json"
    )
    expect(tools.map(({ inputSchema }) => property(inputSchema ?? null, "required"))).toEqual([null, ["uploadType"]])
  })
})

describe("a Google Discovery document", () => {
  const send = "https://www.googleapis.com/auth/gmail.send"
  const gmail = loopbackServer(async (request) => {
    const url = new URL(request.url)
    if (url.pathname !== "/discovery") {
      return Response.json({
        path: url.pathname,
        query: [...url.searchParams],
        authorization: request.headers.get("authorization"),
        type: request.headers.get("content-type"),
        body: await request.text()
      })
    }
    const string = { type: "string" }
    const userId = { type: "string", location: "path", required: true, default: "me" }
    return Response.json({
      kind: "discovery#restDescription",
      title: "Gmail API",
      description: "Views and manages mail.",
      rootUrl: `${url.origin}/`,
      servicePath: "",
      parameters: { fields: { type: "string", location: "query" }, alt: { type: "string", location: "query" } },
      auth: { oauth2: { scopes: { [send]: { description: "Send email" } } } },
      schemas: {
        Message: { id: "Message", type: "object", properties: { raw: string, payload: { $ref: "MessagePart" } } },
        MessagePart: {
          id: "MessagePart",
          type: "object",
          properties: { parts: { type: "array", items: { $ref: "MessagePart" } } }
        }
      },
      resources: {
        users: {
          resources: {
            messages: {
              methods: {
                list: {
                  id: "gmail.users.messages.list",
                  path: "gmail/v1/users/{userId}/messages",
                  httpMethod: "GET",
                  parameters: { userId, labelIds: { type: "string", location: "query", repeated: true } }
                },
                send: {
                  id: "gmail.users.messages.send",
                  path: "gmail/v1/users/{userId}/messages/send",
                  httpMethod: "POST",
                  parameters: { userId },
                  request: { $ref: "Message" },
                  mediaUpload: {
                    accept: ["message/*"],
                    protocols: { simple: { path: "/upload/gmail/v1/users/{userId}/messages/send" } }
                  }
                }
              }
            },
            settings: {
              methods: {
                get: {
                  id: "gmail.users.settings.get",
                  path: "gmail/v1/{+name}",
                  flatPath: "gmail/v1/users/{usersId}/settings",
                  httpMethod: "GET",
                  parameters: { name: { type: "string", location: "path", required: true } }
                }
              }
            }
          }
        }
      }
    })
  })

  it.live("signs in with Google and offers its methods as tools", () =>
    Effect.gen(function* () {
      const host = yield* Integrations
      const origin = yield* gmail
      expect(yield* classify(`${origin}/discovery`)).toMatchObject({ kind: "openapi", name: "Gmail API" })
      yield* host.addOpenApi({ spec: `${origin}/discovery`, slug: pets })
      const [integration] = yield* host.listIntegrations()
      expect(integration?.authMethods).toMatchObject([
        {
          kind: "oauth",
          template: "oauth2",
          oauth: {
            authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
            tokenUrl: "https://oauth2.googleapis.com/token",
            scopes: [send]
          }
        }
      ])

      const connection = { owner: "org", integration: pets, name: work } as const
      const createdAt = yield* Clock.currentTimeMillis
      yield* (yield* CatalogStore).putConnection({
        ...connection,
        template: AuthTemplateSlug.make("oauth2"),
        provider: "oauth",
        oauthClient: "own-client",
        oauthClientOwner: "org",
        createdAt
      })
      yield* (yield* CredentialStore).set(
        connectionCredentialKey(connectionAddress({ owner: "org", integration: pets, connection: work })),
        encodeTokens({ accessToken: "google-token", expiresAt: createdAt + 3_600_000 })
      )
      const tools = yield* host.refreshConnection(connection)
      expect(tools.map(({ name }) => String(name)).toSorted()).toEqual([
        "gmail.users.messages.list",
        "gmail.users.messages.send",
        "gmail.users.messages.sendMedia",
        "gmail.users.settings.get"
      ])
      expect(tools.find(({ name }) => String(name) === "gmail.users.messages.send")?.inputSchema).toMatchObject({
        required: ["userId"],
        properties: { userId: { type: "string", default: "me" }, body: { $ref: "#/$defs/Message" } },
        $defs: {
          Message: { properties: { payload: { $ref: "#/$defs/MessagePart" } } },
          MessagePart: { properties: { parts: { items: { $ref: "#/$defs/MessagePart" } } } }
        }
      })

      expect(
        yield* call("gmail.users.messages.list", { userId: "me", labelIds: ["INBOX", "UNREAD"], fields: "messages/id" })
      ).toEqual({
        path: "/gmail/v1/users/me/messages",
        query: [
          ["fields", "messages/id"],
          ["labelIds", "INBOX"],
          ["labelIds", "UNREAD"]
        ],
        authorization: "Bearer google-token",
        type: null,
        body: ""
      })
      expect(yield* call("gmail.users.messages.send", { userId: "me", body: { raw: "SGk" } })).toMatchObject({
        path: "/gmail/v1/users/me/messages/send",
        body: '{"raw":"SGk"}'
      })
      expect(yield* call("gmail.users.messages.sendMedia", { userId: "me", body: "Subject: Hi" })).toMatchObject({
        path: "/upload/gmail/v1/users/me/messages/send",
        query: [["uploadType", "media"]],
        type: "message/rfc822",
        body: "Subject: Hi"
      })
      expect(yield* Effect.flip(call("gmail.users.messages.sendMedia", { userId: "..", body: "" }))).toMatchObject({
        _tag: "InvalidInput"
      })
      expect(yield* call("gmail.users.settings.get", { usersId: "me" })).toMatchObject({
        path: "/gmail/v1/users/me/settings"
      })
    }).pipe(Effect.provide(services), Effect.scoped)
  )
})
