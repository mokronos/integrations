import {
  profileConnectionRef,
  sameConnectionRef,
  type Connection,
  type IntegrationOverview,
  type ToolSummary
} from "@integragents/contracts"

/** The tools of one account. The overview lists those of people's accounts with the same name once, under one of their owners. */
export const connectionTools = (
  integration: IntegrationOverview,
  connection: Connection
): ReadonlyArray<ToolSummary> => {
  const reference = profileConnectionRef(connection.owner, connection.integration, connection.name)
  return integration.tools.filter((tool) =>
    sameConnectionRef(profileConnectionRef(tool.owner, tool.integration, tool.connection), reference)
  )
}
