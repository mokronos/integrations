import {
  connectionRefKey,
  type ConnectionRef,
  type IntegrationOverview,
  type ToolDecision,
  type ToolName
} from "@integragents/contracts"

export type Row = {
  readonly key: string
  readonly connection: ConnectionRef
  readonly tool: ToolName
  readonly description: string
  readonly defaultDecision: ToolDecision
}

type ConnectionGroup = {
  readonly key: string
  readonly connection: ConnectionRef
  /** Every row, which is what a bulk change applies to. */
  readonly rows: ReadonlyArray<Row>
  /** The rows to render. */
  readonly shown: ReadonlyArray<Row>
}

export type IntegrationGroup = {
  readonly slug: string
  readonly integration: IntegrationOverview | undefined
  readonly connections: ReadonlyArray<ConnectionGroup>
}

/** Shows the first `limit` rows, filling the groups in order, and all the rows of a `revealed` group. */
export const groupsOf = (
  rows: ReadonlyArray<Row>,
  integrations: ReadonlyArray<IntegrationOverview>,
  limit: number,
  revealed: ReadonlySet<string>
): ReadonlyArray<IntegrationGroup> => {
  const bySlug = new Map(integrations.map((integration) => [integration.slug, integration]))
  const groups = [...Map.groupBy(rows, (row) => row.connection.integration)]
    .map(([slug, entries]) => ({
      slug,
      integration: bySlug.get(slug),
      connections: [...Map.groupBy(entries, (row) => connectionRefKey(row.connection))].flatMap(
        ([key, connectionRows]) => {
          const [first] = connectionRows
          return first === undefined ? [] : [{ key, connection: first.connection, rows: connectionRows }]
        }
      )
    }))
    .sort((left, right) => (left.integration?.name ?? left.slug).localeCompare(right.integration?.name ?? right.slug))

  let left = limit
  return groups.map((group) => ({
    ...group,
    connections: group.connections.map((connection) => {
      const shown = revealed.has(group.slug) ? connection.rows : connection.rows.slice(0, left)
      left = Math.max(0, left - shown.length)
      return { ...connection, shown }
    })
  }))
}
