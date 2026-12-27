import { Effect, Schema } from "effect"
import { GatewayError, NotFound } from "./errors.ts"
import type { PendingApproval, ToolDecision } from "./gateway.ts"
import { isJsonObject, isJsonString, property, stringEntries } from "./json.ts"
import type { Json } from "./json.ts"
import { whenPresent, whenPresentMap, whenTrue } from "./optional.ts"

export interface ListedTool {
  readonly alias: string
  readonly tool: string
  readonly connection: { readonly name: string }
  readonly decision: ToolDecision
  readonly description?: string | undefined
}

export interface DescribedTool extends ListedTool {
  readonly inputSchema?: Json | undefined
  readonly outputSchema?: Json | undefined
}

const longestSummary = 200
const longestOutline = 1500
const deepestOutline = 3

/** A tool's description down to its first sentence. */
export const summarize = (description: string): string => {
  const paragraph = (description.trim().split(/\n\s*\n/)[0] ?? "").replace(/\s+/g, " ")
  const sentence = /^.*?(?<!\b(?:e\.g|i\.e|etc|vs))[.!?](?=\s+["'`(\p{Lu}]|$)/u.exec(paragraph)?.[0] ?? paragraph
  return sentence.length <= longestSummary ? sentence : `${sentence.slice(0, longestSummary)}…`
}

const follow = (schema: Json, root: Json): Json => {
  const reference = property(schema, "$ref")
  if (!isJsonString(reference) || !reference.startsWith("#/")) return schema
  return reference
    .slice(2)
    .split("/")
    .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~"))
    .reduce(property, root)
}

const listOf = (schema: Json, key: string): ReadonlyArray<Json> => {
  const entries = property(schema, key)
  return Array.isArray(entries) ? entries : []
}

const alternativesOf = (schema: Json): ReadonlyArray<Json> => [...listOf(schema, "anyOf"), ...listOf(schema, "oneOf")]

const typesOf = (schema: Json): ReadonlyArray<string> => {
  const type = property(schema, "type")
  return isJsonString(type) ? [type] : stringEntries(type)
}

const isNull = (schema: Json): boolean => property(schema, "type") === "null"

const isNullable = (schema: Json, root: Json): boolean => {
  const resolved = follow(schema, root)
  return typesOf(resolved).includes("null") || alternativesOf(resolved).some(isNull)
}

/** `within` holds the references followed since the last level, which a schema that contains itself comes back to. */
const outlineWithin = (schema: Json, root: Json, levels: number, within: ReadonlyArray<Json> = []): string => {
  const reference = property(schema, "$ref")
  if (reference !== null && within.includes(reference)) return "…"
  const followed = reference === null ? within : [...within, reference]
  const resolved = follow(schema, root)
  const alternatives = alternativesOf(resolved).filter((alternative) => !isNull(alternative))
  if (alternatives.length > 0) {
    const outlines = alternatives.map((alternative) => outlineWithin(alternative, root, levels, followed))
    return [...new Set(outlines)].filter((outline) => outline.length > 0).join("|")
  }
  const fields = [resolved, ...listOf(resolved, "allOf").map((part) => follow(part, root))].flatMap((part) => {
    const properties = property(part, "properties")
    if (!isJsonObject(properties)) return []
    const required = property(part, "required")
    return Object.entries(properties).map(([name, field]) => ({
      name,
      field,
      optional: isNullable(field, root) || (Array.isArray(required) && !required.includes(name))
    }))
  })
  if (fields.length > 0) {
    if (levels === 0) return "{…}"
    const shown = fields.map(({ name, field, optional }) => {
      const nested = outlineWithin(field, root, levels - 1)
      return `${name}${optional ? "?" : ""}${nested.length === 0 ? "" : `:${nested}`}`
    })
    return `{${shown.join(",")}}`
  }
  const items = property(resolved, "items")
  if (items !== null) return `[${outlineWithin(items, root, levels, followed)}]`
  const values = property(resolved, "additionalProperties")
  if (isJsonObject(values)) return levels === 0 ? "{…}" : `{<key>:${outlineWithin(values, root, levels - 1) || "…"}}`
  return ""
}

/**
 * A result schema as the field names a script needs to pick a result apart,
 * such as `{total,items:[{id,cabin?}]}`; `?` marks what can be null or missing.
 * Schemas too long to show whole lose their deepest levels first.
 */
export const outlineSchema = (schema: Json): string => {
  for (let levels = deepestOutline; levels > 1; levels -= 1) {
    const outline = outlineWithin(schema, schema, levels)
    if (outline.length <= longestOutline) return outline || typesOf(schema).join("|")
  }
  return outlineWithin(schema, schema, 1)
}

/** The tool a caller named, or what there is instead: the tools of that connection, or the connections. */
export const locateTool = <T extends ListedTool>(
  tools: ReadonlyArray<T>,
  { alias, tool }: { readonly alias: string; readonly tool: string }
): Effect.Effect<T, NotFound> => {
  const held = tools.filter((candidate) => candidate.alias === alias)
  const found = held.find((candidate) => candidate.tool === tool)
  if (found !== undefined) return Effect.succeed(found)
  return Effect.fail(
    held.length === 0
      ? new NotFound({ resource: "connection", id: alias, known: [...new Set(tools.map((entry) => entry.alias))] })
      : new NotFound({ resource: "tool", id: `${alias}.${tool}`, known: namesOf(held) })
  )
}

/** What it takes to call one tool and read its answer. */
export const briefTool = (tool: DescribedTool) => ({
  ...whenPresent("description", tool.description),
  ...whenTrue(tool.decision === "require_approval", () => ({ needsApproval: true })),
  ...whenPresent("inputSchema", tool.inputSchema),
  ...whenPresentMap("returns", tool.outputSchema, outlineSchema)
})

const namesOf = (tools: ReadonlyArray<ListedTool>) => tools.map(({ tool }) => tool)

const summariesOf = (tools: ReadonlyArray<ListedTool>) =>
  Object.fromEntries(tools.map(({ tool, description = "" }) => [tool, summarize(description)]))

/**
 * Tools under the connection they are called through, those a human has to
 * approve apart from those that run directly. `summaries` adds what each does.
 */
export const briefTools = (tools: ReadonlyArray<ListedTool>, summaries: boolean) => {
  const show = summaries ? summariesOf : namesOf
  return [...Map.groupBy(tools, ({ alias }) => alias)].map(([alias, held]) => {
    const direct = held.filter(({ decision }) => decision === "allow")
    const gated = held.filter(({ decision }) => decision === "require_approval")
    return {
      alias,
      ...whenPresentMap("connection", held[0], ({ connection }) => connection.name),
      ...whenTrue(direct.length > 0, () => ({ tools: show(direct) })),
      ...whenTrue(gated.length > 0, () => ({ needsApproval: show(gated) }))
    }
  })
}

const encodeFailure = Schema.encodeSync(GatewayError)

/** Where a held call stands and what came of it, for the caller that proposed it. */
export const briefApproval = (approval: PendingApproval) => ({
  id: approval.id,
  status: approval.status,
  tool: approval.tool,
  ...whenPresent("editedArguments", approval.editedArguments),
  ...whenPresent("result", approval.result),
  ...whenTrue(approval.attachments.length > 0, () => ({ attachments: approval.attachments })),
  ...whenPresentMap("error", approval.failure, encodeFailure),
  ...whenTrue(approval.failure === null && approval.error !== null, () => ({ error: approval.error })),
  ...whenPresentMap("question", approval.question, ({ inputRequests }) => inputRequests),
  ...whenTrue(approval.status === "pending", () => ({ expiresAt: approval.expiresAt }))
})
