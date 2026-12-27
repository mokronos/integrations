import { createMcpHandler, fromJsonSchema, McpServer, type Icon } from "@modelcontextprotocol/server"
import { Effect, ManagedRuntime, Schema } from "effect"
import packageMetadata from "../package.json" with { type: "json" }
import { Ropeway } from "./ropeway.ts"
import { Row } from "./rows.ts"
import type { Tool } from "./tools.ts"

const jsonSchemaOf = (schema: Schema.Top) =>
  fromJsonSchema<Row>(
    Schema.decodeUnknownSync(Row)(Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" }).schema)
  )

export interface ServeOptions {
  readonly tools: ReadonlyArray<Tool>
  readonly port: number
  readonly icons?: Array<Icon>
  /** Whether tools declare what they return. */
  readonly typedResults?: boolean
}

/** Serves the tools on loopback; port 0 picks a free one. */
export const serve = ({ tools, port, icons = [], typedResults = true }: ServeOptions): string => {
  const registrations = tools.map((tool) => {
    const definition = {
      description: tool.description,
      inputSchema: jsonSchemaOf(tool.input),
      icons,
      annotations: { readOnlyHint: tool.readOnly, destructiveHint: false, openWorldHint: false }
    }
    return {
      name: tool.name,
      run: tool.run,
      definition: typedResults ? { ...definition, outputSchema: jsonSchemaOf(tool.output) } : definition
    }
  })

  const runtime = ManagedRuntime.make(Ropeway.layer)

  const handler = createMcpHandler(() => {
    const server = new McpServer(
      { name: "fjel", version: packageMetadata.version },
      {
        instructions:
          "Maintenance records of the Fjel cable cars. Crews raise snags against a line or a cabin, tag them with marks, " +
          "discuss them in remarks, and clear them once fixed."
      }
    )
    for (const { name, definition, run } of registrations) {
      server.registerTool(name, definition, (input) =>
        runtime.runPromise(
          run(input).pipe(
            Effect.map((result) => ({
              content: [{ type: "text" as const, text: JSON.stringify(result) }],
              structuredContent: typedResults ? result : undefined
            })),
            Effect.catch((failure) =>
              Effect.succeed({ content: [{ type: "text" as const, text: failure.message }], isError: true })
            )
          )
        )
      )
    }
    return server
  })

  const served = Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 255,
    fetch: (request) => handler.fetch(request)
  })
  return `http://127.0.0.1:${served.port}/mcp`
}
