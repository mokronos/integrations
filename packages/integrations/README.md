# @integragents/integrations

One catalog of MCP endpoints and OpenAPI documents, the connections that
authorize them, and one way to call a tool. Wire contracts and the shared
vocabulary come from `@integragents/contracts`.

## Layout

| Directory         | Holds                                                                                |
| ----------------- | ------------------------------------------------------------------------------------ |
| `storage/`        | The two swappable seams: `Database` (rows) and `CredentialStore` (sealed secrets)    |
| `catalog/`        | What is installed — the row store, auth-method derivation, package-internal ids      |
| `mcp/`            | The MCP client, and reading its result envelope                                      |
| `openapi/`        | Compiling a document, building a request, invoking, Google Discovery, the spec cache |
| `oauth/`          | Discovery, registration, PKCE, refresh                                               |
| `integrations.ts` | The one service where both halves meet: `Integrations`                               |
| `runtime.ts`      | Layer composition                                                                    |

## What it is built on

| Library                        | Does                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------ |
| `@modelcontextprotocol/client` | MCP transports and framing                                                                 |
| `oauth4webapi`                 | OAuth 2.1 discovery, registration, PKCE and refresh, for MCP and OpenAPI connections alike |
| `oas`                          | Projects an OpenAPI operation's parameters and responses into JSON Schema                  |
| `oas-normalize`                | Parses, upconverts Swagger 2.0, and bundles a document                                     |
| `@effect/sql-libsql`           | The SQLite driver behind the local host's `SqlClient`                                      |
| `drizzle-orm`                  | Declares the tables; `drizzle-kit` turns them into the embedded migrations                 |

Request building, the Google Discovery converter, persistence and credential
sealing are ours.

## Storage

Every table lives on whatever `SqlClient` the host provides: the local host's
SQLite file or a Durable Object's SQLite storage. The catalog tables are
declared in `src/db/schema.ts` and applied through the `integration_migration`
ledger. Credentials sit in the `credential` table sealed with the
host's master key, so a database dump is not a secret spill.

Blobs (binary or oversized response bodies, and uploaded files) go to the
`BlobStore` the host picks: `BlobStore.fileLayer` keeps them on disk,
`BlobStore.sqlLayer` in the `blob` and `blob_chunk` tables of the same database.

## Tool hints

Every tool carries `readOnly`, `destructive` and `idempotent`. MCP tools take
them from their annotations with MCP's defaults (a tool that writes may destroy
and is not safe to repeat); OpenAPI operations from their HTTP method.
