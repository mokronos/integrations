import { ConnectionName, IntegrationSlug } from "@integragents/contracts"
import { Effect } from "effect"
import { captureOpenApiTools } from "../../src/catalog/capture.ts"
import { compileSpec } from "../../src/openapi/compile.ts"

/** Compiles a document and answers the HTTP tools a connection to it would hold. */
export const compileHttpTools = Effect.fnUntraced(function* (source: string, document: string) {
  const spec = yield* compileSpec(source, document)
  const tools = yield* captureOpenApiTools(
    { owner: "org", integration: IntegrationSlug.make("example"), connection: ConnectionName.make("default") },
    spec,
    0
  )
  const httpTool = (name: string) => {
    const tool = tools.find((candidate) => candidate.name === name)
    if (tool?.call.kind !== "http") throw new Error(`no HTTP tool ${name}`)
    return { ...tool, call: tool.call }
  }
  return { spec, httpTool }
})
