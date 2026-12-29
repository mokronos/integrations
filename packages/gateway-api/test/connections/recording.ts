import { readFileSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"

const Exchange = Schema.Struct({
  method: Schema.Literals(["GET", "POST"]),
  url: Schema.String,
  rpc: Schema.optional(Schema.String),
  status: Schema.Number,
  headers: Schema.Record(Schema.String, Schema.String),
  body: Schema.optional(Schema.Json)
})
export type Exchange = typeof Exchange.Type

const Recording = Schema.fromJsonString(Schema.Struct({ endpoint: Schema.String, exchanges: Schema.Array(Exchange) }))
export type Recording = typeof Recording.Type

const Resource = Schema.Struct({
  resource: Schema.String,
  authorization_servers: Schema.Array(Schema.String),
  scopes_supported: Schema.optional(Schema.Array(Schema.String))
})

const AuthorizationServer = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  registration_endpoint: Schema.optional(Schema.String),
  scopes_supported: Schema.optional(Schema.Array(Schema.String)),
  token_endpoint_auth_methods_supported: Schema.optional(Schema.Array(Schema.String)),
  client_id_metadata_document_supported: Schema.optional(Schema.Boolean),
  authorization_response_iss_parameter_supported: Schema.optional(Schema.Boolean)
})
export type AuthorizationServer = typeof AuthorizationServer.Type

/** How a real server answered someone signed out, as `scripts/record-mcp-servers.ts` wrote it down. */
export const readRecording = (service: string): Recording =>
  Schema.decodeUnknownSync(Recording)(
    readFileSync(path.join(import.meta.dirname, "recordings", `${service}.json`), "utf8")
  )

export const answer = ({ status, headers, body }: Exchange): Response =>
  body === undefined ? new Response(null, { status, headers }) : Response.json(body, { status, headers })

const documents = <A>(recording: Recording, schema: Schema.Codec<A, A, never, never>): ReadonlyArray<A> => {
  const describes = Schema.is(schema)
  return recording.exchanges.flatMap(({ status, body }) => (status === 200 && describes(body) ? [body] : []))
}

export const recordedResource = (recording: Recording) => documents(recording, Resource)[0]

export const recordedAuthorizationServer = (recording: Recording) => documents(recording, AuthorizationServer)[0]
