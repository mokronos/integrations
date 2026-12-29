import { Schema } from "effect"
import { HttpMethod, ParameterLocation } from "@integragents/contracts"

export const WireLocation = Schema.Literals(["path", "query", "header", "cookie"])

export const CallParameter = Schema.Struct({
  argument: Schema.String,
  name: Schema.String,
  location: WireLocation,
  style: Schema.String,
  explode: Schema.Boolean,
  required: Schema.Boolean
})
export type CallParameter = typeof CallParameter.Type

const FieldEncoding = Schema.Struct({
  style: Schema.optional(Schema.String),
  explode: Schema.optional(Schema.Boolean)
})

export const HttpCall = Schema.Struct({
  kind: Schema.Literal("http"),
  method: HttpMethod,
  path: Schema.String,
  parameters: Schema.Array(CallParameter),
  locations: Schema.Record(Schema.String, ParameterLocation),
  contentType: Schema.optional(Schema.String),
  /** How a form body writes the fields that the document gives a style of their own. */
  encoding: Schema.optional(Schema.Record(Schema.String, FieldEncoding)),
  /** Overrides the integration's base URL when the document gave this operation one. */
  server: Schema.optional(Schema.String)
})
export type HttpCall = typeof HttpCall.Type
