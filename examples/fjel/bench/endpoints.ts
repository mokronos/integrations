import { Schema } from "effect"

/** Where `services.ts` serves the Postgres and Kubernetes tasks. */
export const postgresUrl = "postgres://postgres:bench@127.0.0.1:47932/shop"
export const cluster = "http://127.0.0.1:47933"
export const serverUrls = {
  postgres: "http://127.0.0.1:47934/mcp",
  kubernetes: "http://127.0.0.1:47935/mcp",
  approvals: "http://127.0.0.1:47921/mcp"
} as const

/** The versions of fjel `variants.ts` serves, each with one design choice changed. */
export const Variant = Schema.Literals(["base", "icons", "untyped", "whole-records", "small-pages", "server-side"])
export type Variant = typeof Variant.Type
export const variantPorts = {
  base: 47_940,
  icons: 47_941,
  untyped: 47_942,
  "whole-records": 47_943,
  "small-pages": 47_944,
  "server-side": 47_945
} as const satisfies Record<Variant, number>
