/**
 * The same records over MCP, one tool per CLI command.
 *
 *   bun run src/mcp.ts [port]
 */
import { serve } from "./serve.ts"
import { tools } from "./tools.ts"

console.log(`fjel MCP server at ${serve({ tools, port: Number(process.argv[2] ?? 47_920) })}`)
