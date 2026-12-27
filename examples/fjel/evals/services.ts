/** The shift planner, an invented service that renames its tools when told to, as vendors do between releases. */
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server"
import { Schema } from "effect"

const text = (value: Schema.Json) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }] })
const readOnly = { readOnlyHint: true, openWorldHint: false }

export const people = ["Aslaug Brekke", "Torvald Eide", "Mirja Koskela", "Iver Dalset", "Sunniva Lohne"]
const stations = ["BRU", "MOE", "SUN"]

export const shiftsOn = (date: string) =>
  Array.from({ length: 5 + (Number(date.slice(-2)) % 7) }, (_, index) => ({
    station: stations[index % stations.length] ?? "BRU",
    person: people[(index * 2) % people.length] ?? "Iver Dalset",
    from: index % 2 === 0 ? "06:00" : "14:00"
  }))

const names = {
  before: { shifts: "list_shifts", people: "list_people" },
  after: { shifts: "ListShifts", people: "ListPeople" }
} as const

const planner = (named: (typeof names)[keyof typeof names]) => () => {
  const server = new McpServer(
    { name: "planner", version: "1.0.0" },
    { instructions: "Shift plans of the cable car stations." }
  )
  server.registerTool(
    named.shifts,
    {
      description: "List the shifts planned for one day",
      annotations: readOnly,
      inputSchema: fromJsonSchema<{ readonly date: string }>({
        type: "object",
        properties: { date: { type: "string", description: "Day, such as 2026-12-24" } },
        required: ["date"]
      })
    },
    async ({ date }) => text({ shifts: shiftsOn(date) })
  )
  server.registerTool(
    named.people,
    {
      description: "List everybody who can be planned",
      annotations: readOnly,
      inputSchema: fromJsonSchema<Record<string, never>>({ type: "object", properties: {} })
    },
    async () => text({ people })
  )
  return server
}

export const serve = (port: number) => {
  let tools: keyof typeof names = "before"
  const handlers = {
    before: createMcpHandler(planner(names.before)),
    after: createMcpHandler(planner(names.after))
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 255,
    fetch: (request) => handlers[tools].fetch(request)
  })
  return {
    port,
    renameTools: () => {
      tools = "after"
    },
    stop: () => server.stop(true)
  }
}
