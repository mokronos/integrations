import type { ContentBlock, GetPromptResult, McpServer, Prompt } from "@modelcontextprotocol/server"
import { Effect } from "effect"
import { whenPresent } from "@integragents/contracts"
import type { FilledPrompt, PromptBlock, PromptEntry } from "@integragents/contracts"
import { annotationsOf } from "./mcp-results.ts"
import { wireContents } from "./mcp-resources.ts"
import type { ResourceRun } from "./mcp-resources.ts"
import { inRounds } from "./mcp-rounds.ts"
import { getProfilePrompt, listProfilePrompts } from "./prompts.ts"
import { profileConnections } from "./resources.ts"
import type { Reach } from "./resources.ts"

const wirePrompt = ({ meta, arguments: declared, icons, ...prompt }: PromptEntry): Prompt => ({
  ...prompt,
  ...whenPresent("arguments", declared === undefined ? undefined : [...declared]),
  ...whenPresent(
    "icons",
    icons?.map(({ sizes, ...icon }) => ({
      ...icon,
      ...whenPresent("sizes", sizes === undefined ? undefined : [...sizes])
    }))
  ),
  ...whenPresent("_meta", meta)
})

const wireBlock = ({ annotations, meta, ...block }: PromptBlock): ContentBlock => ({
  ...(block.type === "resource" ? { ...block, resource: wireContents(block.resource) } : block),
  ...whenPresent("annotations", annotationsOf(annotations)),
  ...whenPresent("_meta", meta)
})

const wireFilled = ({ meta, description, messages }: FilledPrompt): GetPromptResult => ({
  ...whenPresent("description", description),
  messages: messages.map(({ role, content }) => ({ role, content: wireBlock(content) })),
  ...whenPresent("_meta", meta)
})

/** Serves the prompts of every connection the profile has a tool on, read from their servers when asked for. */
export const servePrompts = (server: McpServer, run: ResourceRun, reach: Reach): void => {
  server.server.registerCapabilities({ prompts: { listChanged: true } })
  server.server.setRequestHandler("prompts/list", (_request, context) =>
    run(
      profileConnections(reach).pipe(
        Effect.flatMap(listProfilePrompts),
        Effect.map((prompts) => ({ prompts: prompts.map(wirePrompt) }))
      ),
      context
    )
  )
  server.server.setRequestHandler("prompts/get", ({ params }, context) =>
    run(
      profileConnections(reach).pipe(
        Effect.flatMap((connections) =>
          inRounds(reach, context, { method: "prompts/get", params: [params.name, params.arguments ?? {}] }, (answer) =>
            getProfilePrompt(connections, params.name, params.arguments ?? {}, answer).pipe(Effect.map(wireFilled))
          )
        )
      ),
      context
    )
  )
}
