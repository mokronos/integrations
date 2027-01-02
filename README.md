# integrations

`integrations` is an agent-facing gateway for discovering external APIs,
holding their credentials, deciding per profile which tools an agent may call
and which calls wait for a human, and executing those calls.

The gateway is the only component that sees credentials. Each app an agent runs
in gets its own API key (or OAuth grant) for a profile and invokes logical
`{ alias, tool }` addresses through the HTTP API or MCP.

## Quickstart

Install from GitHub and start the local gateway:

```bash
curl -fsSL https://raw.githubusercontent.com/mokronos/integrations/main/install.sh | sh
i gateway install
```

Add the integrations skill globally to your agent:

```bash
npx skills add https://github.com/mokronos/integrations/tree/main/.agents/skills/integrations -g
```

Start a new agent session and ask it to use an integration. For example:

```bash
Check my open linear issues
```

The skill teaches the agent to discover, connect, inspect, and call integrations
directly with `i`.

## Where the gateway runs

`i` is a client for the gateway, so a gateway must be running. Pick one of:

- **Local (recommended).** `i gateway install` registers and starts the gateway as a
  per-user service on Linux or macOS, so it survives reboots and `i` finds it
  with no configuration. Use `i gateway start -d` instead to run it only
  for the current session.
- **Self-hosted.** Run the Docker image or the same binary on a server to share
  one gateway across machines or a team. See [Self-hosting](#self-hosting).
- **Embedded.** Run the gateway core in-process on your application's own
  database. See [Embedding](#embedding).

`apps/host-cloudflare/` also runs the gateway on Cloudflare Workers. It is
experimental: the local and self-hosted paths are the ones to rely on.

## Sending files

A call names a file in its arguments, the same way for MCP and OpenAPI, and the
gateway sends the content: as base64 to an MCP server, as a file to an HTTP API
that takes one. `i` uploads a local file named as
`{"@integrations/file":"./report.pdf"}`. Other clients send it to
`POST /v1/blobs` and give the `uri` they get back as the argument. The same works
for the `uri` of a file that another call returned; an MCP client gets images and
audio up to 2 MB inline instead, without one. The gateway keeps files for 7 days,
and a call can carry 16 MB of them as base64.

## OpenAPI (legacy)

The gateway connects MCP servers. It can still add a plain HTTP API by the URL
of its OpenAPI 3 or Google Discovery document, but that is a legacy feature and
unsupported. It covers the basics: operations that take JSON, a form or a file.

All of it lives in `packages/integrations/src/openapi/`, and the rest of the
gateway imports only its `index.ts`, so that it can be removed once the services
that matter have an MCP server.

## Dashboard

Open the optional control plane with:

```bash
i gateway dashboard
```

The installer requires curl and tar. It downloads the latest standalone binary
for Linux or macOS, verifies its SHA-256 checksum, and installs `i`
under `~/.local/bin`. Git, Bun, npm, and a source checkout are not required.
Override the destination with `INTEGRATIONS_BIN_DIR`.

Re-run the same command to upgrade. To pin a release:

```bash
curl -fsSL https://raw.githubusercontent.com/mokronos/integrations/main/install.sh \
  | sh -s -- --version v0.2.0
```

To remove it, stop the gateway, deregister its service, and delete `i`
and the executable:

```bash
i gateway uninstall
```

Add `--purge` to also delete every connection and credential in
`~/.integrations`.

`i` mirrors the public TypeScript client: agents can discover integrations,
manage connections, inspect schemas, invoke their profile's tools, and poll
their own approvals. `i gateway` runs a gateway on this machine and administers
one: profiles, keys, the activity log and maintenance.

`i` only calls the gateway's API, and the gateway alone decides what the
credential behind a call may do. On the machine the gateway runs on, `i` uses
the key in `~/.integrations/gateway.json`, which can provision connections but
not administer anything. To administer from a shell, run `i login` and approve
it for a profile with the `administer_gateway` capability, such as `local`.
Approving or denying a call always takes a person in the dashboard.
For a remote gateway, see [Self-hosting](#self-hosting).

State defaults to `~/.integrations`; set `INTEGRATIONS_HOME` to use another
directory.

## Self-hosting

A gateway bound beyond loopback takes its master key, which seals every stored
credential, only from `INTEGRATIONS_MASTER_KEY`. Keep it outside the data
directory and its backups. Put the gateway behind a TLS-terminating reverse
proxy; `INTEGRATIONS_PUBLIC_URL` is the URL users and OAuth providers reach it
at.

### Outbound requests

The gateway only fetches public HTTPS destinations on a user's behalf (OAuth
discovery and tokens, MCP servers, legacy OpenAPI specs and calls, approval webhooks),
plus plain HTTP to loopback. Private, link-local and internal addresses are
refused, including names that resolve to them and redirects that lead to them.
To reach an internal service, list its origin, comma-separated, in
`INTEGRATIONS_URL_ALLOWED_ORIGINS` (for example `http://nas.lan:8080`). An
origin whose host starts with `*.` covers every name below that domain, on its
scheme and port only: `https://*.int.example.com` lets the gateway reach the
internal services of a zone you control over HTTPS. Set
`INTEGRATIONS_URL_ALLOW_LOOPBACK_HTTP=false` to refuse loopback too.

### Docker

```bash
cd docker
cp .env.example .env    # set INTEGRATIONS_MASTER_KEY and INTEGRATIONS_PUBLIC_URL
docker compose up -d
```

To build this checkout instead of pulling, run
`BUN_VERSION=$(cat ../.bun-version) docker compose up -d --build`.

The image is `ghcr.io/mokronos/integrations` (`latest`, `nightly`, or a
version). State lives in the `/data` volume. Probe `GET /v1/health`, or run
`i gateway health [--url <gateway>]`, which the image uses as its `HEALTHCHECK`.

### Binary

Install as above, then:

```bash
export INTEGRATIONS_MASTER_KEY="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
INTEGRATIONS_PUBLIC_URL=https://integrations.example.com i gateway start --host 0.0.0.0
```

### First sign-in

The first account to sign up in the dashboard, at the public URL, claims the
gateway. Create a profile there and enable its tools. Then, on an agent's
machine, log in and approve the code for that profile:

```bash
i login --url https://integrations.example.com
```

A machine nobody can approve a login for takes a key instead, issued on the
profile's page, in `INTEGRATIONS_URL` and `INTEGRATIONS_API_KEY`.

Signing up then closes. `INTEGRATIONS_ALLOW_SIGNUP=true` keeps it open; every
account created that way gets its own profiles and approvals, but services and
shared accounts belong to the whole gateway, so open it only to people who may
use those.

Anything other than loopback exposes the gateway, and with it every credential
it holds, to whoever can reach the port. Keep it behind TLS and a network you
trust.

## Surfaces

| Path                      | Purpose                                                                                      |
| ------------------------- | -------------------------------------------------------------------------------------------- |
| `packages/gateway-core/`  | Gateway domain, persistence, policy, and execution                                           |
| `packages/gateway-api/`   | Typed HTTP API, handlers, and server assembly                                                |
| `packages/integrations/`  | MCP catalog, connections, and tool invocation                                                |
| `packages/contracts/`     | Shared vocabulary and wire contracts                                                         |
| `packages/observability/` | Trace file, console logs, and OTLP export for every process                                  |
| `apps/cli/`               | `i`, the command line for agents, which also runs and administers a gateway                  |
| `apps/ts/`                | `@integragents/client`: what `i` does, for scripts an agent writes                           |
| `apps/web/`               | Browser control plane                                                                        |
| `apps/host-cloudflare/`   | Experimental Cloudflare host: a Worker and a SQLite Durable Object, provisioned with Alchemy |

`packages/` holds the libraries the gateway is built from; `apps/` holds what
runs against it or hosts it.

`VISION.md` records product direction.

## Connecting MCP servers

Any remote MCP server connects by its URL: current ones (2026-07-28), those of
the 2025 revisions, and HTTP+SSE. The gateway finds out how each one signs in.

| The server takes            | How the account connects                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| OAuth, any client           | Sign in. The gateway names its client metadata document as the client ID, or registers itself           |
| OAuth, only apps you create | Create an app at the provider with the redirect URI shown, enter its client ID and secret, then sign in |
| A bearer token              | `i connect <service> --template bearer --credential-env TOKEN`                                          |
| A key in other headers      | `i connect <service> --template headers --credential-values X-API-Key=KEY_VARIABLE`                     |
| Nothing                     | It is connected as soon as it is added                                                                  |

The dashboard offers the same choices. `packages/gateway-api/test/connections`
connects to 24 popular servers this way in CI, from adding the URL to calling a
tool, refreshing the token and losing the grant. What a server answers to someone
signed out is recorded from the real one; `bun run scripts/record-mcp-servers.ts [name...]`
records it again. What happens behind the sign-in follows each provider's
documentation and is simulated.

OpenAPI documents and Google Discovery documents can still be added, with their
basics only: this is not an officially supported way to connect a service.

## Development

```bash
git clone https://github.com/mokronos/integrations.git
cd integrations
bun install
bun run check          # format check, lint, typecheck, test boundary
bun run test
bun run build
bun run build:control-plane
```

`bun run format` applies the formatter (`.oxfmtrc.json`).

Run `i` from source with:

```bash
bun run apps/cli/src/main.ts --help
bun run apps/cli/src/main.ts gateway start
```

Install this checkout's `i` with:

```bash
bun run install:local
```

It is compiled into `apps/cli/dist`, as a release is: re-run
`bun run install:local` after changing the sources or moving the checkout.

After changing sources, hand the machine to the working tree in one step:

```bash
bun run refresh
```

That reinstalls `i`, stops the gateway that is running —
service unit or one started by hand — and starts one from these sources on
the same port. A gateway keeps the modules Bun loaded at startup, so one left
running across a change serves the older wire shape to newly started clients.

### Secrets from 1Password

Optional; a plain `.env` keeps working. Copy `.env.local.op.example` or
`.env.deploy.op.example` without the `.example` suffix, point the `op://`
references at your vault, and prefix a command with `bun run with:local` or
`bun run with:deploy`, which run it under `op run`.

### Debugging

Every gateway and CLI process appends its finished spans to
`~/.integrations/logs/{gateway,cli}.trace.ndjson`. A failed request reports its
trace id, and `jq` finds everything that request did. See
[`packages/observability/README.md`](packages/observability/README.md) for the
record shape, queries, and OTLP export.

## Packages

The packages are published to npm under the `@integragents` scope:
`contracts`, `observability`, `integrations`, `gateway-core`, `gateway-api`,
`client` and `cli`. One release publishes all of them under the same version, so
they are installed as a set.

```bash
bun add @integragents/gateway-core
```

Nightlies are published under the `nightly` dist-tag and never become `latest`,
so `bun add @integragents/client@nightly` is the only way to reach
one. Every release also attaches the packed tarballs and their checksums to the
GitHub release, which is what to read when a published version has to be
audited or mirrored.

## Embedding

An application that owns its process and database does not need the HTTP
API to reach the gateway. `gatewayCoreLayer` from
`@integragents/gateway-core` provides the store, the integration
host, and OAuth sessions as Effect services on whatever `SqlClient` the
application supplies. From there `listEffectiveTools` returns an agent's tools
with schemas and `invokeAsProfile` executes under the same decision, approval,
and audit path the `/v1/execute` route uses. The core and the host export
their Drizzle schemas under `./schema`, so the application's migration
pipeline can carry the gateway's tables; pass `migrate: false` and the gateway
trusts the tables are there.

The packages to embed are `@integragents/contracts`,
`@integragents/integrations` and `@integragents/gateway-core`. They
run on Node or Bun and declare `effect`, `@effect/sql-libsql`, `drizzle-orm`
and `@libsql/client` as peer dependencies, so the application holds the one
copy of each. Pass `publicUrlOf` and serve `GET /v1/oauth/callback` yourself;
without a public URL, OAuth needs the loopback authorizer that only the Bun
host in `@integragents/gateway-api` provides.

### Hosts that run agents durably

An application that runs agents on a durable harness, re-running a tool call
after a crash, pausing while an approval is pending, and resuming days later,
uses these parts of the embedding API. All of them come from
`@integragents/gateway-core` unless noted.

- **Idempotency keys.** `invokeAsProfile(dependencies, { ..., idempotencyKey })`
  (and `idempotencyKey` on `POST /v1/execute`, `i execute --idempotency-key`)
  names one call across its retries. The gateway keeps its outcome per tenant,
  profile and key: a repeat gets the stored outcome, or the same pending
  approval and then its decision, and never runs again. A repeat that names
  another tool or other arguments is refused as `invalid`. A keyed call gets
  its own approval, so two deliberate identical calls stay distinct; calls
  without a key are still deduplicated by their arguments. A key whose first
  call never recorded an outcome answers `failed` rather than running again.
- **Hearing about decisions.** `gatewayCoreLayer({ onApprovalDecided })` is told
  of every call that stops waiting, however it was decided: approved in the
  dashboard, over the API or in an MCP client, saved as always approve, denied,
  expired, cancelled with its profile, decided by a reviewer, or settled after
  an interrupted execution. It carries the tenant, profile, approval id, status,
  who decided, and the outcome a caller would collect. Profiles' webhook
  destinations get the same moment as a signed `approval.decided` event. The
  event bus and `/v1/events` name the approval ids that changed. The hook runs
  after the decision is stored, so a host that must not miss one also reads
  `store.listApprovals` when it starts.
- **Interrupted executions.** An approved call whose execution outlives
  `executionLease` (an hour by default) without recording a result is settled
  by maintenance as failed with an unknown outcome. It is never run again.
- **Approval expiry and subjects per profile.** A profile's
  `approvalExpiryMinutes` sets how long its calls wait; `null` waits until
  someone decides. `subjects: "any" | SubjectId[]` limits whom it may act for:
  keys are issued and logins approved only for those, and a call for anyone
  else is denied and audited.
- **Host tools.** `registerHostIntegration({ store, integrations, definition })`
  catalogs tools the host runs itself (name, description, input schema,
  `readOnly`/`destructive`/`idempotent` hints, a `handler`), on one org
  connection that holds no credential. `gatewayCoreLayer({ hostTools })` takes
  the executor (`HostTools` from `@integragents/integrations`), which receives the
  handler, arguments, and the call's tenant, profile, subject, approval and
  idempotency key. Profiles, decisions, approvals and audit treat them like
  any other tool.
- **A reviewer.** The `ApprovalReviewer` service, passed to `gatewayCoreLayer`
  (where `coreInvokeDependencies()` picks it up), as `reviewer` in
  `InvokeDependencies`, or to the HTTP handler, is asked
  about every new call that asks: `approve` runs it at once, `deny` refuses it,
  both recorded as decided by `reviewer:<name>`; `escalate`, or a failing
  reviewer, leaves it to a human.
- **Editing before approving.** `approveApproval(dependencies, { tenantId, id,
  decidedBy, arguments })` (and `POST /v1/approvals/:id/approve` with
  `{ "arguments": … }`) runs replacement arguments
  once they pass the tool's input schema; the approval keeps both.
- **Tool hints.** `listEffectiveTools` reports `readOnly`, `destructive` and
  `idempotent` for each tool, from MCP annotations, the HTTP method of an
  OpenAPI operation, or a host tool's definition. Read-only tools default to
  running without asking.

```ts
const core = gatewayCoreLayer({
  encryption,
  blobs: BlobStore.sqlLayer,
  migrate: false,
  hostTools: { execute: (call) => runInSandbox(call.handler, call.arguments, call.context.subject) },
  reviewer: { name: "policy", review: (request) => judge(request) },
  onApprovalDecided: (decided) => resumeAgentWaitingOn(decided.approvalId, decided.outcome)
})

// A program running on `core`; the dependencies carry the reviewer given above.
const invoke = Effect.gen(function* () {
  return yield* invokeAsProfile(yield* coreInvokeDependencies(), {
    profile,
    origin,
    alias,
    tool,
    arguments: input,
    subject,
    idempotencyKey: IdempotencyKey.make(`${runId}/${callId}`)
  })
})
```

## Delegated access

An account belongs to the person who connected it, unless they share it. Its
tools go by the service and the account, such as `gmail__private__send_email`,
and act for whoever calls: a profile enables them once, and everyone who uses
the profile reaches their own account of that name. An account shared with
everybody on the gateway is marked in the name:
`shared__gmail__team__send_email`. A service without a login has one account,
which everybody uses, and needs neither: `openmeteo__forecast`.

Who calls is the person the caller's credential belongs to; no call names one. A
login through `i login` or an MCP client belongs to whoever approved it. An API
key belongs to the person who issued it, or to the subject it was issued for
(`POST /v1/profiles/:id/keys` with `subject`), which an administrator mirrors
from the application's own users through `POST /v1/subjects`; `"subject": null`
issues one for nobody. A credential for nobody sees shared accounts alone. An
embedding host that identifies its users itself passes the subject to
`invokeAsProfile`.

In the HTTP API, the owner of a shared account reads `org` and that of a
personal one `user:<subject>`.

The first call for a subject who has not connected yet does not fail. The
gateway starts the OAuth flow bound to that subject and answers
`authorization-required` with the session, including the URL to open. The
application shows it to the person, the provider redirects to the gateway's
callback, and the connection lands under `user:<subject>`. The same call then
runs. Because the binding happens when the flow starts, a leaked URL can only
ever finish that person's connection, never someone else's.

## Clients

The gateway's clients are for agents and the people supervising them, not a
developer SDK:

- `i` is how an agent discovers, connects, inspects and calls integrations from
  a shell.
- `@integragents/client` (`apps/ts/`) is the same surface for JavaScript and
  TypeScript: an agent writes a script against it when one command at a time is
  not enough, for example to chain calls or reshape their results. Tools that
  agents run, such as [`wf`](https://github.com/mokronos/wf), use it the same
  way. It speaks only the versioned HTTP API and holds no integration logic.
- `i gateway` is for the people who run a gateway: its lifecycle on this machine,
  and profiles, keys and maintenance for a login that may administer it.

An application that wants the gateway inside its own process embeds
`gateway-core` instead; see [Embedding](#embedding).

MCP clients connect to the Streamable HTTP endpoint at `/mcp` and send their
gateway API key as a bearer token, or authorize through MCP OAuth and pick a
profile. What the server advertises depends on the profile's settings, made in
the dashboard. Calls are attributed to the key or OAuth application and to
the name the MCP client reports about itself.

**Tools.** The server lists every tool the profile enables, named
`<service>__<account>__<tool>` as described under
[Delegated access](#delegated-access). Searching them, loading them on demand and
composing them in code is the app's work, and the gateway offers no tools for
it. An app that loads every tool into the conversation is not a good fit.

**What passes through.** A tool's answer reaches the client as its server gave
it: content, structured content, `_meta`, and the same for a call that failed.
So do the server's instructions, its prompts (named like tools), its resources
and resource templates, its skills, the progress of a running call, and the
questions a 2026-07-28 server asks. Three things change on the way: files over
2 MB become links to the gateway's copy, output schemas over 64 KB are left out,
and a server of an older protocol version that asks something in the middle of a
call is told that nobody can answer.

Claude Code cuts a server's instructions after 4,096 characters. Have it read
them in full (v2.1.280 or later) in `~/.claude/settings.json`:

```json
{ "env": { "CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH": "16384" } }
```

**Events.** A server that declares the MCP Events extension
(`io.modelcontextprotocol/events`) can tell a client what happened, such as a new
message. The gateway offers these events to its own clients, named like tools
and limited to the connections the profile reaches. A client polls for them or
keeps a stream open, however the server delivers them: the gateway polls it, or,
for events the server only sends to a webhook, subscribes a webhook of its own and
keeps what arrives for a week. The server has to reach that webhook, so these events
need a gateway with a public `https` address; one on your own machine leaves them
out. Events that a server only streams are left out too.

An app that only takes webhooks, as ChatGPT does, subscribes with one
(`events/subscribe`), over any protocol version. The gateway checks that the
address wants the events, signs each one, and tries again when the app fails to
take it. An event from a server that sends webhooks goes on at once; one from a
server the gateway polls waits for the next round, a minute on your own machine
and five on Cloudflare. A subscription ends when the app stops renewing it, or
loses access.

**Connecting services.** A profile that holds `provision_connections` also gets
`search_services` and `connect_service`. An agent that lacks a service finds it,
asks to connect it, and its user signs in through the browser; the new tools
then join the app's list. The account is the user's own unless the agent asks for
a shared one. The agent never carries a credential: a service that takes a key
sends the user to the dashboard to enter it. A connection some other profile
made is not the agent's to take either; its user has to allow it there.

**The `i` command.** An MCP app that acts for a person also gets `set_up_cli`. It
answers with the commands that install `i` and log it in to the same profile,
with a code that works once within ten minutes, so an agent with a shell sets it
up without asking anybody. That login is listed beside the app it came from, as
`i (<app>)`, and is revoked there. An administrator's profile gets no such tool:
a person approves that login.

**Tools that change.** The gateway keeps each server's tool list and asks for it
again when an agent uses one that has gone stale: after the time the server
named in `ttlMs` (at least a minute, at most a day), or 10 minutes when it named
none. A server nobody uses is not asked. An agent that lists its tools waits up
to 3 seconds for the answers; a slower server's changes reach it as
`tools/list_changed`, as do those a server announces during a call. A tool its
server dropped leaves the list. A tool it added joins the profiles with "Take new
tools automatically" on: read-only ones run, the rest ask, and one you turned off
stays off.
