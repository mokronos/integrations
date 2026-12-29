# @integragents/integrations

One catalog of MCP endpoints, host integrations and, as a legacy, OpenAPI
documents, the connections that authorize them, and one way to call a tool. Wire
contracts and the shared vocabulary come from `@integragents/contracts`.

## Layout

| Directory         | Holds                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------- |
| `storage/`        | The two swappable seams: `Database` (rows) and `CredentialStore` (sealed secrets)     |
| `catalog/`        | What is installed — the row store, auth-method derivation, package-internal ids       |
| `mcp/`            | The MCP client, and reading its result envelope                                       |
| `openapi/`        | Legacy: reading an OpenAPI 3 or Google Discovery document, and calling its operations |
| `oauth/`          | Discovery, registration, PKCE, refresh                                                |
| `integrations.ts` | The one service where both halves meet: `Integrations`                                |
| `runtime.ts`      | Layer composition                                                                     |

## What it is built on

| Library                        | Does                                                                       |
| ------------------------------ | -------------------------------------------------------------------------- |
| `@modelcontextprotocol/client` | MCP transports and framing                                                 |
| `oauth4webapi`                 | OAuth 2.1 discovery, registration, PKCE and refresh, for every connection  |
| `@effect/sql-libsql`           | The SQLite driver behind the local host's `SqlClient`                      |
| `drizzle-orm`                  | Declares the tables; `drizzle-kit` turns them into the embedded migrations |

Persistence and credential sealing are ours.

## Storage

Every table lives on whatever `SqlClient` the host provides: the local host's
SQLite file, a Durable Object's SQLite storage, or the embedding application's own database. The
catalog tables are declared in `src/db/schema.ts` and applied through the
`integration_migration` ledger, or by the host's own migration pipeline when it
owns the schema. Credentials sit in the `credential` table sealed with the
host's master key, so a database dump is not a secret spill.

Blobs (binary or oversized response bodies) go to the
`BlobStore` the host picks: `BlobStore.fileLayer` keeps them on disk,
`BlobStore.sqlLayer` in the `blob` and `blob_chunk` tables of the same database.

## Host integrations

An embedding host can put tools it runs itself, such as running a command in a
user's sandbox, into the same catalog. `Integrations.registerHostIntegration`
takes a `HostIntegrationDefinition` (slug, name, tools with their input schema,
hints and `handler`) and catalogs it on one org connection with no credential;
registering again replaces the tools. Calling one goes to the `HostTools`
service the host provides, through `integrationLayer({ hostTools })`, with the
handler, the arguments and the `ToolCallContext` the caller passed to
`execute`. Without an executor the call fails with `ToolCallFailed`.

## Tool hints

Every tool carries `readOnly`, `destructive` and `idempotent`. MCP tools take
them from their annotations with MCP's defaults (a tool that writes may destroy
and is not safe to repeat); OpenAPI operations from their HTTP method; host
tools from their definition.

## MCP Events

A server that declares the MCP Events extension (`io.modelcontextprotocol/events`,
SEP-3415) lists the things that can happen upstream, and a client polls for
them or has them POSTed to a webhook. The gateway declares the extension on
every request; an embedding host turns events into triggers through
`Integrations`, with each connection's credential, egress and OAuth refresh,
the same path its tool calls take:

| Call                                                                               | Does                                                                                                                                                                                              |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `listEventTypes(filter?)`                                                          | The event types from the catalog. They are captured with a connection's tools, in the same session, and refreshed whenever its tools are; a failed `events/list` keeps what was there             |
| `pollEvents(connection, { name, arguments, cursor, maxEvents?, maxAgeMs? }, via?)` | Events since `cursor`. Start with `cursor: null` (from now), store the returned `cursor`, poll again at once while `hasMore`, otherwise after `nextPollMs`. `truncated` means events were skipped |
| `subscribeEvents(connection, { name, arguments, url, secret, cursor, ttlMs? })`    | One `events/subscribe` (webhook). Call it again with the same name, arguments and URL before `refreshBefore` to keep it; `ttlMs: null` asks for no expiry                                         |
| `unsubscribeEvents(connection, { name, arguments, url })`                          | One `events/unsubscribe`                                                                                                                                                                          |

`pollEvents` also reads the events a server only delivers to a webhook. The first
poll subscribes one; what the server sends is kept for a week, and the
subscription is renewed until nobody has polled for a week. `pollableEvents(delivery)`
says whether an event type can be read this way. For a type the server also lets
clients poll, `via: "webhook"` picks the inbox. The host provides three things:

- `eventDeliveriesUrl` in `integrationLayer`: a public `https` URL. Without it,
  these events are refused as `unsupported`.
- A route at `<eventDeliveriesUrl>/<id>` that hands each POST to
  `receiveEvents(id, request)` and returns its `response`. `arrived` names the
  event it brought, so that whoever waits for it can poll now.
- `sweepEvents()` every few minutes, which renews and ends subscriptions and
  drops old deliveries.

`gateway-core` and `gateway-api` do all three. To take deliveries yourself, call
`subscribeEvents` with a URL of your own. The MCP SDK has both halves in
`@modelcontextprotocol/client/ext/events`: `generateWebhookSecret` makes the
secret of a subscription, and `verifyWebhookRequest` checks a delivery's
signature and age. Answer an event's 2xx only once it is stored: the server
then stops retrying it.

A server's own refusal arrives as `EventsRefused`, whose `refusal`
(`not_found`, `forbidden`, `invalid_params`, `unsupported`,
`resource_exhausted`, `callback_endpoint`) says what to do next: list the
event types again and resubscribe on `not_found` or `unsupported`, stop on
`forbidden`. Streams (`events/stream`) are not read from upstream servers.
