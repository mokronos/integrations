import { isJsonObject, isJsonString } from "@integragents/contracts"
import type { Json } from "@integragents/contracts"

export const multipartType = /^multipart\/form-data\b/i
export const urlEncodedType = /^application\/x-www-form-urlencoded\b/i

const takesFile = "Takes the integrations://blobs/… URI of a file the gateway holds."

/** The body of an operation that takes a file and nothing else. */
export const fileBody = { type: "string", description: `${takesFile} Any other text is sent as it is.` } satisfies Json

/** A schema that says how to send a file wherever it asked for binary text, which JSON cannot carry. */
export const withFiles = (schema: Json): Json => {
  if (Array.isArray(schema)) return schema.map(withFiles)
  if (!isJsonObject(schema)) return schema
  return schema["type"] === "string" && schema["format"] === "binary"
    ? {
        type: "string",
        description: [schema["description"] ?? "", takesFile]
          .filter((text) => isJsonString(text) && text !== "")
          .join(" ")
      }
    : Object.fromEntries(Object.entries(schema).map(([key, value]) => [key, withFiles(value)]))
}
