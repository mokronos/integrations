/** Where `services.ts` serves the Postgres and Kubernetes tasks. */
export const postgresUrl = "postgres://postgres:bench@127.0.0.1:47932/shop"
export const cluster = "http://127.0.0.1:47933"
export const serverUrls = {
  postgres: "http://127.0.0.1:47934/mcp",
  kubernetes: "http://127.0.0.1:47935/mcp"
} as const
