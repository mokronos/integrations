import { isJsonObject, isJsonString } from "@integragents/contracts"
import type { Json } from "@integragents/contracts"

export const multipartType = /^multipart\/form-data\b/i
export const urlEncodedType = /^application\/x-www-form-urlencoded\b/i

const takesFile = "Takes the integrations://blobs/… URI of a file the gateway holds."

/** The body of an operation that takes a file and nothing else. */
export const fileBody = { type: "string", description: `${takesFile} Any other text is sent as it is.` } satisfies Json

const isBinary = (schema: Json): boolean =>
  isJsonObject(schema) && schema["type"] === "string" && schema["format"] === "binary"

/**
 * A schema that says how to send a file wherever it asked for binary text, which JSON cannot carry. A file is then
 * named by text, so it no longer excludes the other text that a `oneOf` offers beside it.
 */
export const withFiles = (schema: Json): Json => {
  if (Array.isArray(schema)) return schema.map(withFiles)
  if (!isJsonObject(schema)) return schema
  return isBinary(schema)
    ? {
        type: "string",
        description: [schema["description"] ?? "", takesFile]
          .filter((text) => isJsonString(text) && text !== "")
          .join(" ")
      }
    : Object.fromEntries(
        Object.entries(schema).map(([key, value]) => [
          key === "oneOf" && Array.isArray(value) && value.some(isBinary) ? "anyOf" : key,
          withFiles(value)
        ])
      )
}
