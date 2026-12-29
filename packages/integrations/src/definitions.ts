import { isJsonObject, isJsonString, objectEntries, property } from "@integragents/contracts"
import type { Json, JsonObject } from "@integragents/contracts"

type Definitions = Readonly<Record<string, Json>>

const definitionPointer = "#/$defs/"

const collectReferencedNames = (pointer: string, value: Json, into: Set<string>): void => {
  if (Array.isArray(value)) {
    for (const entry of value) collectReferencedNames(pointer, entry, into)
    return
  }
  if (!isJsonObject(value)) return
  for (const [key, entry] of Object.entries(value)) {
    if (key === "$ref" && isJsonString(entry) && entry.startsWith(pointer)) {
      into.add(entry.slice(pointer.length))
      continue
    }
    collectReferencedNames(pointer, entry, into)
  }
}

const noNames: ReadonlySet<string> = new Set()

/** Reads the names a schema refers to under a pointer, each schema only once. */
const referenceReader = (pointer: string) => {
  const known = new WeakMap<JsonObject, ReadonlySet<string>>()
  return (schema: Json): ReadonlySet<string> => {
    if (!isJsonObject(schema)) return noNames
    const read = known.get(schema)
    if (read !== undefined) return read
    const names = new Set<string>()
    collectReferencedNames(pointer, schema, names)
    known.set(schema, names)
    return names
  }
}

const ownDefinitions = (schema: Json): Definitions => objectEntries(property(schema, "$defs"))

const withoutOwnDefinitions = (schema: Json): Json => {
  if (!isJsonObject(schema)) return schema
  const { $defs: _own, ...rest } = schema
  return rest
}

type DefinitionOf = (name: string) => Json | undefined

/** A server chooses these names, so they are looked up as a map's keys and never as properties. */
const definitionIn = (definitions: Definitions): DefinitionOf => {
  const known = new Map(Object.entries(definitions))
  return (name) => known.get(name)
}

const reached = (
  referencesOf: (schema: Json) => ReadonlySet<string>,
  schema: Json,
  definitionOf: DefinitionOf
): ReadonlyMap<string, Json> => {
  const found = new Map<string, Json>()
  const pending = [...referencesOf(schema)]
  while (pending.length > 0) {
    const name = pending.pop()
    if (name === undefined || found.has(name)) continue
    const definition = definitionOf(name)
    if (definition === undefined) continue
    found.set(name, definition)
    for (const next of referencesOf(definition)) if (!found.has(next)) pending.push(next)
  }
  return found
}

/** Puts beside a schema every one of these definitions that it reaches; a definition it brings itself wins. */
export const completeWith = (definitions: Definitions) => {
  const referencesOf = referenceReader(definitionPointer)
  const shared = definitionIn(definitions)
  return (schema: Json): Json => {
    if (!isJsonObject(schema)) return schema
    const own = definitionIn(ownDefinitions(schema))
    const root = withoutOwnDefinitions(schema)
    const complete = reached(referencesOf, root, (name) => own(name) ?? shared(name))
    return complete.size === 0 ? schema : { ...objectEntries(root), $defs: Object.fromEntries(complete) }
  }
}
