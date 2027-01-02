import { Validator } from "@cfworker/json-schema"
import type { OutputUnit, Schema as JsonSchemaDocument, SchemaDraft } from "@cfworker/json-schema"
import { isJsonObject, isJsonString, objectEntries, property } from "@integragents/contracts"
import type { Issue, Json, JsonObject } from "@integragents/contracts"
import { filesIn } from "./files.ts"

const draftOf = (schema: JsonObject): SchemaDraft => {
  const declared = property(schema, "$schema")
  if (!isJsonString(declared)) return "2020-12"
  if (declared.includes("2020-12")) return "2020-12"
  if (declared.includes("2019-09")) return "2019-09"
  if (declared.includes("draft-04")) return "4"
  return "7"
}

const asDocument = (schema: JsonObject): JsonSchemaDocument => ({ ...schema })

const segmentsOf = (instanceLocation: string): ReadonlyArray<string> =>
  instanceLocation
    .replace(/^#\/?/, "")
    .split("/")
    .filter((part) => part.length > 0)

const missingProperty = /required property "(.+)"/

const unacceptedProperty = /^Property "(.+)" does not match additional properties schema/

/** The unit's name for a property its object's schema closes the door on. */
const unacceptedIn = (unit: OutputUnit): string | undefined =>
  unit.keyword === "additionalProperties" ? unacceptedProperty.exec(unit.error)?.[1] : undefined

/** The properties declared beside the keyword a unit reports, unless the way there leads through a `$ref`. */
const acceptedBeside = (schema: JsonObject, unit: OutputUnit): ReadonlyArray<string> => {
  const owner = segmentsOf(unit.keywordLocation)
    .slice(0, -1)
    .reduce<Json | undefined>(
      (at, key) => (at !== undefined && isJsonObject(at) ? property(at, key) : undefined),
      schema
    )
  const declared = owner !== undefined && isJsonObject(owner) ? property(owner, "properties") : undefined
  return declared !== undefined && isJsonObject(declared) ? Object.keys(declared) : []
}

/** Where the problem is: a missing or unaccepted property is named by its own path, not by the object around it. */
const issueOf =
  (schema: JsonObject) =>
  (unit: OutputUnit): Issue => {
    const segments = segmentsOf(unit.instanceLocation)
    const missing = unit.keyword === "required" ? missingProperty.exec(unit.error)?.[1] : undefined
    if (missing !== undefined) return { path: [...segments, missing].join("."), message: "is required" }
    const unaccepted = unacceptedIn(unit)
    if (unaccepted !== undefined) {
      const accepted = acceptedBeside(schema, unit)
      return {
        path: [...segments, unaccepted].join("."),
        message: accepted.length === 0 ? "is not accepted" : `is not accepted; accepted are: ${accepted.join(", ")}`
      }
    }
    return { path: segments.length === 0 ? "(root)" : segments.join("."), message: unit.error }
  }

const textConstraints = new Set(["pattern", "format", "minLength", "maxLength"])

/** A property may have the name of a constraint; its schema is an object, where a constraint is text or a number. */
const isTextConstraint = (key: string, value: Json): boolean =>
  textConstraints.has(key) && (isJsonString(value) || Number.isFinite(value))

const withoutTextConstraints = (schema: Json): Json => {
  if (Array.isArray(schema)) return schema.map(withoutTextConstraints)
  if (!isJsonObject(schema)) return schema
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key, value]) => !isTextConstraint(key, value))
      .map(([key, value]) => [key, key === "enum" || key === "const" ? value : withoutTextConstraints(value)])
  )
}

/**
 * Where `value` fails `schema`, deepest places only and each once; nothing
 * when it fits, or when `schema` is not an object schema to check against.
 * A value that names files is not held to what its text has to look like,
 * which the content of a file decides and the tool checks.
 */
export const jsonSchemaIssues = (schema: Json | undefined, value: Json): ReadonlyArray<Issue> | undefined => {
  if (schema === undefined || !isJsonObject(schema)) return undefined
  const held = filesIn(value).length === 0 ? schema : withoutTextConstraints(schema)
  const result = new Validator(asDocument(objectEntries(held)), draftOf(schema), false).validate(value)
  if (result.valid) return undefined
  const unaccepted = new Set(
    result.errors.flatMap((unit) => {
      const name = unacceptedIn(unit)
      return name === undefined ? [] : [`${unit.instanceLocation}/${name}`]
    })
  )
  const errors = result.errors.filter((unit) => unit.keyword !== "false" || !unaccepted.has(unit.instanceLocation))
  const locations = errors.map((unit) => unit.instanceLocation)
  const seen = new Set<string>()
  return errors
    .filter(
      (unit) =>
        !locations.some((other) => other !== unit.instanceLocation && other.startsWith(`${unit.instanceLocation}/`))
    )
    .map(issueOf(schema))
    .filter((issue) => {
      const key = `${issue.path}: ${issue.message}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
}
