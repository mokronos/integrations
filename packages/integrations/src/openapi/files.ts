import { blobHandleKey, isJsonObject, whenPresent } from "@integragents/contracts"
import type { Json } from "@integragents/contracts"

export const multipartType = /^multipart\/form-data\b/i
export const urlEncodedType = /^application\/x-www-form-urlencoded\b/i

const heldFile = {
  type: "object",
  description: "A file the gateway holds: the handle that an earlier result or an upload to POST /v1/blobs returned",
  properties: { [blobHandleKey]: { type: "string" } },
  required: [blobHandleKey],
  additionalProperties: false
} satisfies Json

/** The body of an operation that takes a file and nothing else. */
export const fileBody = {
  anyOf: [heldFile, { type: "string", description: "The content of a text file" }]
} satisfies Json

/** A schema that asks for a file wherever it asked for binary text, which JSON cannot carry. */
export const withFiles = (schema: Json): Json => {
  if (Array.isArray(schema)) return schema.map(withFiles)
  if (!isJsonObject(schema)) return schema
  return schema["type"] === "string" && schema["format"] === "binary"
    ? { ...heldFile, ...whenPresent("description", schema["description"]) }
    : Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, withFiles(value)]))
}
