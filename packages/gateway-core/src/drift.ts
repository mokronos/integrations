import type { Integrations, StorageError } from "@integragents/integrations"
import { isJsonObject, objectEntries } from "@integragents/contracts"
import type { CryptoServices, Json, Tool } from "@integragents/contracts"
import { IntegrationSlug, TenantId } from "./domain.ts"
import type { DriftEntry, ToolSnapshot } from "./domain.ts"
import { DateTime, Effect } from "effect"
import { sha256Hex } from "./keys.ts"
import type { ToolSnapshotStore, GatewayStoreError } from "./store/index.ts"

/** Stands for a tool's schemas. Tools of one connection share their definitions, so each is digested once. */
const schemaFingerprints = () => {
  const digests = new Map<Json, string>()
  const digestOf = Effect.fnUntraced(function* (definition: Json) {
    const known = digests.get(definition)
    if (known !== undefined) return known
    const digest = yield* sha256Hex(JSON.stringify(definition))
    digests.set(definition, digest)
    return digest
  })
  const outlineOf = Effect.fnUntraced(function* (schema: Json | undefined) {
    if (schema === undefined || !isJsonObject(schema)) return schema ?? null
    const { $defs, ...own } = schema
    const definitions = yield* Effect.forEach(
      Object.entries(objectEntries($defs ?? null)).toSorted(([left], [right]) => (left < right ? -1 : 1)),
      ([name, definition]) => Effect.map(digestOf(definition), (digest) => [name, digest])
    )
    return [own, definitions]
  })
  return (tool: Pick<Tool, "inputSchema" | "outputSchema">) =>
    Effect.all([outlineOf(tool.inputSchema), outlineOf(tool.outputSchema)]).pipe(
      Effect.flatMap((outline) => sha256Hex(JSON.stringify(outline)))
    )
}

export const diffSnapshots = (
  previous: ReadonlyArray<ToolSnapshot>,
  current: ReadonlyArray<ToolSnapshot>
): ReadonlyArray<DriftEntry> => {
  const key = (snapshot: ToolSnapshot): string =>
    `${snapshot.integration}\u0000${snapshot.connection}\u0000${snapshot.tool}`
  const before = new Map(previous.map((snapshot) => [key(snapshot), snapshot]))
  const after = new Map(current.map((snapshot) => [key(snapshot), snapshot]))
  const entries: Array<DriftEntry> = []

  for (const [identity, snapshot] of after) {
    const existing = before.get(identity)
    if (existing === undefined) {
      entries.push({
        kind: "added",
        integration: snapshot.integration,
        connection: snapshot.connection,
        tool: snapshot.tool
      })
      continue
    }
    if (existing.fingerprint !== null && existing.fingerprint !== snapshot.fingerprint) {
      entries.push({
        kind: "changed",
        integration: snapshot.integration,
        connection: snapshot.connection,
        tool: snapshot.tool
      })
    }
  }

  for (const [identity, snapshot] of before) {
    if (after.has(identity)) continue
    entries.push({
      kind: "removed",
      integration: snapshot.integration,
      connection: snapshot.connection,
      tool: snapshot.tool
    })
  }

  return entries
}

export type ToolCatalogReader = Pick<Integrations["Service"], "listTools">

export type DriftReport = {
  readonly integration: string
  readonly entries: ReadonlyArray<DriftEntry>
  readonly checkedAt: Date
  readonly baseline: boolean
  readonly tools: number
}

export const refreshIntegrationSnapshot = Effect.fn("Drift.refreshIntegrationSnapshot")(function* (
  dependencies: {
    readonly store: ToolSnapshotStore
    readonly integrations: ToolCatalogReader
  },
  integration: string,
  tenantId: TenantId
): Effect.fn.Return<DriftReport, StorageError | GatewayStoreError, CryptoServices> {
  const slug = IntegrationSlug.make(integration)
  const checkedAt = yield* DateTime.nowAsDate
  const tools = yield* dependencies.integrations.listTools({ integration: slug })
  const fingerprintOf = schemaFingerprints()
  const current = yield* Effect.forEach(tools, (tool) =>
    Effect.map(fingerprintOf(tool), (fingerprint): ToolSnapshot => ({
      integration: slug,
      connection: tool.connection,
      tool: tool.name,
      fingerprint,
      syncedAt: checkedAt
    }))
  )
  const previous = yield* dependencies.store.listToolSnapshots(tenantId, slug)
  const baseline = previous.length === 0
  const entries = baseline ? [] : diffSnapshots(previous, current)
  yield* dependencies.store.putToolSnapshots(tenantId, current)
  yield* dependencies.store.forgetToolSnapshots(
    tenantId,
    entries
      .filter((entry) => entry.kind === "removed")
      .map((entry) => ({
        integration: slug,
        connection: entry.connection,
        tool: entry.tool
      }))
  )
  return { integration, entries, checkedAt, baseline, tools: current.length }
})
