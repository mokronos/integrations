import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server"
import { Option, Schema } from "effect"
import { asJson } from "@integragents/contracts"
import type { Json } from "@integragents/contracts"

const decodeArguments = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/**
 * Advertises `schema` and leaves checking the arguments against it to the
 * gateway, which reports every failing path rather than the SDK's one line.
 */
export const checkedByGateway = (schema: Record<string, Json>): StandardSchemaWithJSON<Record<string, Json>> => ({
  "~standard": {
    version: 1,
    vendor: "integrations-gateway",
    jsonSchema: { input: () => schema, output: () => schema },
    validate: (value) =>
      Option.match(decodeArguments(value ?? {}), {
        onNone: () => ({ issues: [{ message: "Arguments must be a JSON object" }] }),
        onSome: (decoded) => ({ value: decoded })
      })
  }
})

/**
 * A source's own schema for what it returns, advertised as it declared it. The
 * gateway passes the upstream's answer on unchanged, so whether it fits is
 * the upstream's promise, not something to fail over here.
 */
export const declaredBySource = (schema: Record<string, Json>): StandardSchemaWithJSON<Json> => ({
  "~standard": {
    version: 1,
    vendor: "integrations-gateway",
    jsonSchema: { input: () => schema, output: () => schema },
    validate: (value) => ({ value: asJson(value ?? null) })
  }
})
