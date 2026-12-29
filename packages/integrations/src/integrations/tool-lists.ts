import { Context, Effect } from "effect"
import type { ToolName, ToolSummary } from "@integragents/contracts"
import { CatalogStore } from "../catalog/store.ts"
import type { ConnectionReference } from "../catalog/store.ts"
import type { Tool } from "../tool.ts"
import { toToolSummary } from "./views.ts"

/** A connection whose tools are no longer what they were; none are left once it is removed. */
export interface ToolsChange {
  readonly connection: ConnectionReference
  readonly before: ReadonlyArray<ToolName>
  readonly after: ReadonlyArray<ToolSummary>
}

/** Told of every change to a connection's tools before whoever caused it goes on. */
export const ToolsListener = Context.Reference<(change: ToolsChange) => Effect.Effect<void>>(
  "@integragents/integrations/ToolsListener",
  { defaultValue: () => () => Effect.void }
)

/** What a connection's tools are, apart from when they were captured, comparable as one string. */
const listingOf = (tools: ReadonlyArray<Tool>): string =>
  JSON.stringify(tools.map((tool) => ({ ...tool, capturedAt: 0 })))

/** The one way a connection's tools change in the catalog. */
export const toolLists = Effect.gen(function* () {
  const store = yield* CatalogStore
  const changed = yield* ToolsListener

  const held = ({ owner, integration, name }: ConnectionReference) =>
    store.listTools({ owner, integration, connection: name })

  const announcing = Effect.fnUntraced(function* <E>(connection: ConnectionReference, write: Effect.Effect<void, E>) {
    const before = yield* held(connection)
    yield* write
    const after = yield* held(connection)
    if (listingOf(before) === listingOf(after)) return
    yield* changed({
      connection: { owner: connection.owner, integration: connection.integration, name: connection.name },
      before: before.map((tool) => toToolSummary(tool).name),
      after: after.map(toToolSummary)
    })
  })

  return {
    replace: (connection: ConnectionReference, tools: ReadonlyArray<Tool>) =>
      announcing(connection, store.replaceTools(connection, tools)),
    removeConnection: (connection: ConnectionReference) => announcing(connection, store.removeConnection(connection))
  }
})

export type ToolLists = Effect.Success<typeof toolLists>
