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

export interface SharedDefinitions {
  readonly definitions: Definitions
  /** Each schema, and whether it left definitions out for `completeWith` to put back. */
  readonly schemas: ReadonlyArray<{ readonly schema: Json | undefined; readonly shares: boolean }>
}

const same = (left: Json, right: Json): boolean => left === right || JSON.stringify(left) === JSON.stringify(right)

/** Takes out of each schema the definitions it has in common with the others, so each is kept once. */
export const shareDefinitions = (schemas: ReadonlyArray<Json | undefined>): SharedDefinitions => {
  const referencesOf = referenceReader(definitionPointer)
  const candidates = new Map<string, Json>()
  for (const schema of schemas) {
    for (const [name, definition] of Object.entries(ownDefinitions(schema ?? null))) {
      if (!candidates.has(name)) candidates.set(name, definition)
    }
  }
  const definitions = new Map<string, Json>()
  const separate = (schema: Json | undefined) => {
    const whole = { schema, shares: false }
    if (schema === undefined) return whole
    const own = new Map(Object.entries(ownDefinitions(schema)))
    if (own.size === 0) return whole
    const root = withoutOwnDefinitions(schema)
    // Unless it reaches exactly what it brought, putting definitions back would make it a different schema.
    const complete = reached(referencesOf, root, (name) => own.get(name) ?? candidates.get(name))
    if (complete.size !== own.size || [...complete.keys()].some((name) => !own.has(name))) return whole
    const different: Array<readonly [string, Json]> = []
    for (const [name, definition] of own) {
      const candidate = candidates.get(name)
      if (candidate !== undefined && same(candidate, definition)) definitions.set(name, candidate)
      else different.push([name, definition])
    }
    return {
      schema: different.length === 0 ? root : { ...objectEntries(root), $defs: Object.fromEntries(different) },
      shares: true
    }
  }
  return { schemas: schemas.map(separate), definitions: Object.fromEntries(definitions) }
}
