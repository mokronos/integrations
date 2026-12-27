import { describe, expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { compileSpec, previewOf, resolveServer } from "../src/openapi/compile.ts"
import {
  convertGoogleDiscovery,
  googleDiscoveryFetchUrl,
  isGoogleDiscoveryUrl
} from "../src/openapi/google-discovery.ts"
import { isJsonObject, property, type Json } from "@integragents/contracts"

const spec = JSON.stringify({
  openapi: "3.0.3",
  info: { title: "Example", version: "2", description: "An example" },
  servers: [{ url: "/api/v2" }],
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer" }
    },
    schemas: {
      Node: {
        type: "object",
        required: ["label"],
        properties: {
          label: { type: "string" },
          children: { type: "array", items: { $ref: "#/components/schemas/Node" } }
        }
      },
      Unused: { type: "object", properties: { ignored: { type: "string" } } }
    }
  },
  paths: {
    "/trees/{treeId}/nodes": {
      get: {
        operationId: "listNodes",
        parameters: [
          { name: "treeId", in: "path", required: true, schema: { type: "string" } },
          { name: "depth", in: "query", schema: { type: "integer" } },
          { name: "X-Trace", in: "header", schema: { type: "string" } }
        ],
        responses: {
          "200": {
            description: "ok",
            content: {
              "application/json": {
                schema: { type: "array", items: { $ref: "#/components/schemas/Node" } }
              }
            }
          }
        }
      },
      post: {
        operationId: "addNode",
        parameters: [{ name: "treeId", in: "path", required: true, schema: { type: "string" } }],
        requestBody: {
          required: true,
          content: {
            "application/json": { schema: { $ref: "#/components/schemas/Node" } }
          }
        },
        responses: { "201": { description: "created" } }
      }
    }
  }
})

describe("compiling a specification", () => {
  it.effect("projects every operation without choking on a recursive schema", () =>
    Effect.gen(function* () {
      const compiled = yield* compileSpec("https://example.com/openapi.json", spec)
      expect(compiled.operations.map((operation) => operation.name)).toEqual(["addNode", "listNodes"])
      expect(Option.getOrNull(compiled.title)).toBe("Example")
    })
  )

  it.effect("keeps parameters and properties named like schema keywords", () =>
    Effect.gen(function* () {
      const named = {
        type: "object",
        required: ["example"],
        properties: { example: { type: "string", example: "x" }, nullable: { type: "boolean" } }
      }
      const compiled = yield* compileSpec(
        "https://example.com/openapi.json",
        JSON.stringify({
          openapi: "3.0.3",
          info: { title: "Words", version: "1" },
          paths: {
            "/words/{example}": {
              get: {
                operationId: "getWord",
                parameters: [{ name: "example", in: "path", required: true, schema: { type: "string" } }],
                responses: { "200": { description: "ok", content: { "application/json": { schema: named } } } }
              }
            }
          }
        })
      )
      const [word] = compiled.operations
      expect(word?.locations).toEqual({ example: "path" })
      expect(property(Option.getOrNull(word?.outputSchema ?? Option.none()), "properties")).toEqual({
        example: { type: "string" },
        nullable: { type: "boolean" }
      })
    })
  )

  it.effect("gives every operation a name of its own", () =>
    Effect.gen(function* () {
      const answer = { responses: { "200": { description: "ok" } } }
      const compiled = yield* compileSpec(
        "https://example.com/openapi.json",
        JSON.stringify({
          openapi: "3.0.3",
          info: { title: "Repeats", version: "1" },
          paths: {
            "/cats": { get: { operationId: "list", ...answer } },
            "/dogs": { get: { operationId: "list", ...answer } },
            "/a-b": { get: answer },
            "/a_b": { get: answer },
            "/a_b/": { get: answer }
          }
        })
      )
      expect(Object.fromEntries(compiled.operations.map(({ path, name }) => [path, name]))).toEqual({
        "/cats": "list",
        "/dogs": "get_dogs",
        "/a-b": "get_a_b",
        "/a_b": "get_a_b_2",
        "/a_b/": "get_a_b_3"
      })
    })
  )

  it.effect("calls a safe method read-only and nothing else", () =>
    Effect.gen(function* () {
      const compiled = yield* compileSpec("https://example.com/openapi.json", spec)
      const readOnly = new Map(compiled.operations.map((operation) => [operation.name, operation.readOnly]))
      expect(readOnly.get("listNodes")).toBe(true)
      expect(readOnly.get("addNode")).toBe(false)
    })
  )

  it.effect("flattens parameters into one object and records where each came from", () =>
    Effect.gen(function* () {
      const compiled = yield* compileSpec("https://example.com/openapi.json", spec)
      const list = compiled.operations.find((operation) => operation.name === "listNodes")
      expect(list?.locations).toEqual({
        treeId: "path",
        depth: "query",
        "X-Trace": "header"
      })
      const properties = property(list?.inputSchema ?? null, "properties")
      expect(Object.keys(isJsonObject(properties) ? properties : {}).toSorted()).toEqual(["X-Trace", "depth", "treeId"])
    })
  )

  it.effect("carries only the definitions a schema reaches", () =>
    Effect.gen(function* () {
      const compiled = yield* compileSpec("https://example.com/openapi.json", spec)
      const add = compiled.operations.find((operation) => operation.name === "addNode")
      const defs = property(add?.inputSchema ?? null, "$defs")
      expect(Object.keys(isJsonObject(defs) ? defs : {})).toEqual(["Node"])
    })
  )

  describe("what a tool returns", () => {
    const answers = (schema: Json) => ({
      responses: { "200": { description: "ok", content: { "application/json": { schema } } } }
    })
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` })
    const outputsOf = Effect.fnUntraced(function* (document: Json) {
      const compiled = yield* compileSpec("https://example.com/openapi.json", JSON.stringify(document))
      return new Map(compiled.operations.map(({ name, outputSchema }) => [name, Option.getOrNull(outputSchema)]))
    })

    it.effect("is nothing when a success only declares headers", () =>
      Effect.gen(function* () {
        const headers = { "ratelimit-limit": { schema: { type: "integer" } } }
        const outputs = yield* outputsOf({
          openapi: "3.0.3",
          info: { title: "Example", version: "1" },
          paths: {
            "/item": { delete: { operationId: "deleteItem", responses: { "204": { description: "gone", headers } } } }
          }
        })
        expect(outputs.get("deleteItem")).toBeNull()
      })
    )

    it.effect("keeps a union member's own alternatives when another operation returns the union", () =>
      Effect.gen(function* () {
        const kind = { type: "object", properties: { kind: { type: "string" } } }
        const outputs = yield* outputsOf({
          openapi: "3.0.3",
          info: { title: "Example", version: "1" },
          components: {
            schemas: {
              Circle: kind,
              Polygon: { oneOf: [ref("Triangle"), ref("Square")] },
              Figure: { oneOf: [ref("Circle"), ref("Polygon")], discriminator: { propertyName: "kind" } },
              Square: kind,
              Triangle: kind
            }
          },
          paths: {
            "/polygon": { get: { operationId: "getPolygon", ...answers(ref("Polygon")) } },
            "/figure": { get: { operationId: "getFigure", ...answers(ref("Figure")) } }
          }
        })
        const definitions = property(outputs.get("getPolygon") ?? null, "$defs")
        expect(property(property(definitions, "Polygon"), "oneOf")).toEqual([
          { $ref: "#/$defs/Triangle" },
          { $ref: "#/$defs/Square" }
        ])
      })
    )
  })

  it.effect("keeps a body that is a reference whole under its own property", () =>
    Effect.gen(function* () {
      const compiled = yield* compileSpec("https://example.com/openapi.json", spec)
      const add = compiled.operations.find((operation) => operation.name === "addNode")
      expect(Option.getOrNull(add?.bodyProperty ?? Option.none())).toBe("body")
      expect(add?.locations["body"]).toBe("body")
    })
  )

  it.effect("derives the auth methods the document declares", () =>
    Effect.gen(function* () {
      const compiled = yield* compileSpec("https://example.com/openapi.json", spec)
      expect(compiled.securitySchemes.map((entry) => entry.name)).toEqual(["bearerAuth"])
    })
  )
})

describe("resolving the server", () => {
  it.effect("resolves a relative server against where the document was fetched", () =>
    Effect.gen(function* () {
      const compiled = yield* compileSpec("https://example.com/openapi.json", spec)
      expect(
        Option.getOrNull(
          resolveServer(compiled, {
            baseUrl: Option.none(),
            specSource: Option.some("https://example.com/openapi.json")
          })
        )
      ).toBe("https://example.com/api/v2")
    })
  )

  it.effect("takes the root of where a document without servers was fetched", () =>
    Effect.gen(function* () {
      const source = "https://example.com/docs/openapi.json"
      const compiled = yield* compileSpec(
        source,
        JSON.stringify({ openapi: "3.1.0", info: { title: "Bare", version: "1" }, paths: {} })
      )
      expect(
        Option.getOrNull(resolveServer(compiled, { baseUrl: Option.none(), specSource: Option.some(source) }))
      ).toBe("https://example.com/")
    })
  )

  it.effect("prefers an operator's override over the document", () =>
    Effect.gen(function* () {
      const compiled = yield* compileSpec("https://example.com/openapi.json", spec)
      expect(
        Option.getOrNull(
          resolveServer(compiled, {
            baseUrl: Option.some("https://staging.example.com"),
            specSource: Option.some("https://example.com/openapi.json")
          })
        )
      ).toBe("https://staging.example.com")
    })
  )
})

describe("an operation that declares its own server", () => {
  /** Shaped after Google Drive, which bases its media uploads elsewhere. */
  const perOperation = JSON.stringify({
    openapi: "3.0.3",
    info: { title: "Drive-like", version: "3" },
    servers: [{ url: "https://www.googleapis.com/" }],
    paths: {
      "/about": {
        get: {
          operationId: "drive.about.get",
          servers: [{ url: "https://www.googleapis.com/drive/v3/" }],
          responses: { "200": { description: "ok" } }
        }
      },
      "/upload/drive/v3/files": {
        post: {
          operationId: "drive.files.createMedia",
          responses: { "200": { description: "ok" } }
        }
      },
      "/regional": {
        servers: [{ url: "https://eu.example.com" }],
        get: { operationId: "regional.get", responses: { "200": { description: "ok" } } }
      }
    }
  })

  const operationNamed = (
    compiled: { operations: ReadonlyArray<{ name: string; server: Option.Option<string> }> },
    name: string
  ) => Option.getOrNull(compiled.operations.find((operation) => operation.name === name)!.server)

  it.effect("takes the base the operation declares, not the document's", () =>
    Effect.gen(function* () {
      const compiled = yield* compileSpec("https://example.com/drive.json", perOperation)
      expect(operationNamed(compiled, "drive.about.get")).toBe("https://www.googleapis.com/drive/v3/")
    })
  )

  it.effect("inherits a base the path item declares", () =>
    Effect.gen(function* () {
      const compiled = yield* compileSpec("https://example.com/drive.json", perOperation)
      expect(operationNamed(compiled, "regional.get")).toBe("https://eu.example.com")
    })
  )

  it.effect("leaves an operation the document says nothing about to the integration", () =>
    Effect.gen(function* () {
      const compiled = yield* compileSpec("https://example.com/drive.json", perOperation)
      expect(operationNamed(compiled, "drive.files.createMedia")).toBeNull()
    })
  )
})

describe("previewing a specification", () => {
  it.effect("summarises without installing anything", () =>
    Effect.gen(function* () {
      const compiled = yield* compileSpec("https://example.com/openapi.json", spec)
      const preview = yield* previewOf(compiled)
      expect(preview.operationCount).toBe(2)
      expect(preview.servers).toEqual([{ url: "/api/v2", description: null }])
      expect(preview.securitySchemes[0]?.type).toBe("http")
    })
  )
})

describe("Google Discovery", () => {
  const discovery = JSON.stringify({
    kind: "discovery#restDescription",
    name: "gmail",
    version: "v1",
    title: "Gmail API",
    rootUrl: "https://gmail.googleapis.com/",
    servicePath: "gmail/v1/",
    auth: {
      oauth2: {
        scopes: { "https://www.googleapis.com/auth/gmail.send": { description: "Send" } }
      }
    },
    parameters: {
      alt: { type: "string", location: "query", enum: ["json", "media"] }
    },
    schemas: {
      Message: {
        id: "Message",
        type: "object",
        properties: {
          id: { type: "string" },
          raw: { type: "string", format: "byte" },
          payload: { $ref: "MessagePart" }
        }
      },
      MessagePart: {
        id: "MessagePart",
        type: "object",
        properties: {
          partId: { type: "string" },
          parts: { type: "array", items: { $ref: "MessagePart" } }
        }
      }
    },
    resources: {
      users: {
        resources: {
          messages: {
            methods: {
              send: {
                id: "gmail.users.messages.send",
                path: "users/{userId}/messages/send",
                httpMethod: "POST",
                description: "Sends a message.",
                parameters: {
                  userId: { type: "string", location: "path", required: true }
                },
                request: { $ref: "Message" },
                response: { $ref: "Message" },
                scopes: ["https://www.googleapis.com/auth/gmail.send"]
              }
            }
          }
        }
      }
    }
  })

  it("recognises the URLs that serve Discovery rather than OpenAPI", () => {
    expect(isGoogleDiscoveryUrl("https://www.googleapis.com/discovery/v1/apis/gmail/v1/rest")).toBe(true)
    expect(isGoogleDiscoveryUrl("https://petstore3.swagger.io/api/v3/openapi.json")).toBe(false)
  })

  it("fetches APIs the central directory does not list from their own host", () => {
    expect(googleDiscoveryFetchUrl("https://www.googleapis.com/discovery/v1/apis/analyticsdata/v1beta/rest")).toBe(
      "https://analyticsdata.googleapis.com/$discovery/rest?version=v1beta"
    )
    expect(googleDiscoveryFetchUrl("https://www.googleapis.com/discovery/v1/apis/gmail/v1/rest")).toBe(
      "https://www.googleapis.com/discovery/v1/apis/gmail/v1/rest"
    )
  })

  it.effect("converts into a document the same compilation path accepts", () =>
    Effect.gen(function* () {
      const converted = yield* convertGoogleDiscovery("gmail", discovery)
      const compiled = yield* compileSpec("gmail", converted)
      expect(Option.getOrNull(compiled.title)).toBe("Gmail API")
      expect(compiled.servers).toEqual([
        {
          url: "https://gmail.googleapis.com/gmail/v1",
          description: Option.none(),
          variables: {}
        }
      ])
      const send = compiled.operations.find((operation) => operation.name === "gmail.users.messages.send")
      expect(send).toBeDefined()
      expect(send?.readOnly).toBe(false)
      expect(send?.locations["userId"]).toBe("path")
    })
  )

  it.effect("keeps the request body callable, with its recursive schema intact", () =>
    Effect.gen(function* () {
      const converted = yield* convertGoogleDiscovery("gmail", discovery)
      const compiled = yield* compileSpec("gmail", converted)
      const send = compiled.operations.find((operation) => operation.name === "gmail.users.messages.send")!
      expect(send.locations["body"]).toBe("body")
      const defs: Json = property(send.inputSchema, "$defs")
      expect(Object.keys(isJsonObject(defs) ? defs : {}).toSorted()).toEqual(["Message", "MessagePart"])
      expect(property(property(property(defs, "Message"), "properties"), "id")).toEqual({ type: "string" })
      expect(Option.getOrNull(send.bodyProperty)).toBe("body")
    })
  )

  it.effect("derives OAuth with the scopes the method declares", () =>
    Effect.gen(function* () {
      const converted = yield* convertGoogleDiscovery("gmail", discovery)
      const compiled = yield* compileSpec("gmail", converted)
      const [scheme] = compiled.securitySchemes
      expect(scheme?.type).toBe("oauth2")
      expect(Option.getOrNull(scheme?.tokenUrl ?? Option.none())).toBe("https://oauth2.googleapis.com/token")
      expect(scheme?.scopes).toEqual(["https://www.googleapis.com/auth/gmail.send"])
    })
  )

  it.effect("keeps every method apart whose resource name spans path segments", () =>
    Effect.gen(function* () {
      const resourceName = { type: "string", location: "path", required: true, description: "The resource name." }
      const method = (id: string, path: string, flatPath: string, parameter: string) => ({
        id,
        path,
        flatPath,
        httpMethod: "GET",
        parameters: { [parameter]: resourceName }
      })
      const converted = yield* convertGoogleDiscovery(
        "chat",
        JSON.stringify({
          name: "chat",
          rootUrl: "https://chat.googleapis.com/",
          servicePath: "",
          resources: {
            spaces: {
              methods: {
                get: method("chat.spaces.get", "v1/{+name}", "v1/spaces/{spacesId}", "name"),
                message: method(
                  "chat.spaces.messages.get",
                  "v1/{+name}",
                  "v1/spaces/{spacesId}/messages/{messagesId}",
                  "name"
                ),
                query: method("chat.query", "queries/{+queryId}", "queries/{queriesId}", "queryId")
              }
            }
          }
        })
      )
      const compiled = yield* compileSpec("chat", converted)
      expect(compiled.operations.map(({ name, path, locations }) => [name, path, locations])).toEqual([
        ["chat.query", "/queries/{queryId}", { queryId: "path" }],
        ["chat.spaces.get", "/v1/spaces/{spacesId}", { spacesId: "path" }],
        [
          "chat.spaces.messages.get",
          "/v1/spaces/{spacesId}/messages/{messagesId}",
          { spacesId: "path", messagesId: "path" }
        ]
      ])
    })
  )

  it.effect("drops a global parameter the path does not mention", () =>
    Effect.gen(function* () {
      const converted = yield* convertGoogleDiscovery("gmail", discovery)
      const compiled = yield* compileSpec("gmail", converted)
      const send = compiled.operations.find((operation) => operation.name === "gmail.users.messages.send")!
      expect(send.locations["alt"]).toBe("query")
    })
  )
})
