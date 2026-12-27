import { ConnectionName, IntegrationSlug, ToolName } from "@integragents/contracts"
import { describe, expect, it } from "vitest"
import { groupsOf, type Row } from "../src/lib/tool-groups.ts"

const toolsOf = (integration: string, count: number, name = "default"): ReadonlyArray<Row> =>
  Array.from({ length: count }, (_, index) => ({
    key: `${integration}/${name}/${index}`,
    connection: {
      owner: "org",
      integration: IntegrationSlug.make(integration),
      name: ConnectionName.make(name)
    },
    tool: ToolName.make(`tool_${index}`),
    description: "",
    defaultDecision: "allow"
  }))

const matches = [...toolsOf("slack", 40), ...toolsOf("github", 70, "work"), ...toolsOf("github", 50, "home")]

const counts = (limit: number, revealed: ReadonlySet<string> = new Set()) =>
  groupsOf(matches, [], limit, revealed).map((group) => [
    group.slug,
    ...group.connections.map((connection) => `${connection.shown.length} of ${connection.rows.length}`)
  ])

describe("groupsOf", () => {
  it("shows the limit across all groups and still hands every match to a bulk change", () => {
    expect(counts(100)).toEqual([
      ["github", "70 of 70", "30 of 50"],
      ["slack", "0 of 40"]
    ])
  })

  it("shows a revealed group in full without taking rows from the others", () => {
    expect(counts(100, new Set(["slack"]))).toEqual([
      ["github", "70 of 70", "30 of 50"],
      ["slack", "40 of 40"]
    ])
  })
})
