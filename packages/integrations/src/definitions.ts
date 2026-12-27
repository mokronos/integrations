import { isJsonObject, isJsonString, objectEntries, property } from "@integragents/contracts"
import type { Json, JsonObject } from "@integragents/contracts"

export type Definitions = Readonly<Record<string, Json>>

export const definitionPointer = "#/$defs/"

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
export const referenceReader = (pointer: string) => {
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

const reached = (
  referencesOf: (schema: Json) => ReadonlySet<string>,
  schema: Json,
  definitionOf: (name: string) => Json | undefined
) => {
  const found: Record<string, Json> = {}
  const pending = [...referencesOf(schema)]
  while (pending.length > 0) {
    const name = pending.pop()
    if (name === undefined || Object.hasOwn(found, name)) continue
    const definition = definitionOf(name)
    if (definition === undefined) continue
    found[name] = definition
    for (const next of referencesOf(definition)) if (!Object.hasOwn(found, next)) pending.push(next)
  }
  return found
}

const definitionIn =
  (definitions: Definitions) =>
  (name: string): Json | undefined =>
    Object.hasOwn(definitions, name) ? definitions[name] : undefined

/** Puts beside a schema every one of these definitions that it reaches; a definition it brings itself wins. */
export const completeWith = (definitions: Definitions) => {
  const referencesOf = referenceReader(definitionPointer)
  const shared = definitionIn(definitions)
  return (schema: Json): Json => {
    if (!isJsonObject(schema)) return schema
    const own = ownDefinitions(schema)
    const ownDefinition = definitionIn(own)
    const root = withoutOwnDefinitions(schema)
    const complete = { ...own, ...reached(referencesOf, root, (name) => ownDefinition(name) ?? shared(name)) }
    return Object.keys(complete).length === 0 ? schema : { ...objectEntries(root), $defs: complete }
  }
}

export interface SharedDefinitions {
  readonly definitions: Definitions
  readonly schemas: ReadonlyArray<Json | undefined>
}

const same = (left: Json, right: Json): boolean => left === right || JSON.stringify(left) === JSON.stringify(right)

/**
 * Takes out of each schema the definitions it has in common with the others, so
 * each is kept once. `completeWith` puts them back.
 */
export const shareDefinitions = (schemas: ReadonlyArray<Json | undefined>): SharedDefinitions => {
  const definitions: Record<string, Json> = {}
  const shared = definitionIn(definitions)
  const referencesOf = referenceReader(definitionPointer)
  const separate = (schema: Json | undefined): Json | undefined => {
    if (schema === undefined) return undefined
    const own = ownDefinitions(schema)
    const names = Object.keys(own)
    if (names.length === 0) return schema
    const root = withoutOwnDefinitions(schema)
    // A definition nothing refers to by name could not be found again.
    if (Object.keys(reached(referencesOf, root, definitionIn(own))).length !== names.length) return schema
    const different: Record<string, Json> = {}
    for (const [name, definition] of Object.entries(own)) {
      const known = shared(name)
      if (known === undefined) definitions[name] = definition
      else if (!same(known, definition)) different[name] = definition
    }
    return Object.keys(different).length === 0 ? root : { ...objectEntries(root), $defs: different }
  }
  return { schemas: schemas.map(separate), definitions }
}
