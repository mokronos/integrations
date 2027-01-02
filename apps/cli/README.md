# @integragents/cli

`i` is the command line of the integrations gateway. It mirrors the public
TypeScript client: an agent discovers integrations, manages connections, inspects
schemas, invokes its profile's tools, and polls its own approvals.

`i gateway` runs a gateway on this machine and administers one. What a command
may do is up to the credential `i` holds, which the gateway checks.

Install the latest standalone Linux or macOS release with curl and tar:

```bash
curl -fsSL https://raw.githubusercontent.com/mokronos/integrations/main/install.sh | sh
i gateway install
i gateway dashboard
```

Use `i gateway start -d` instead of `i gateway install` to run the gateway without registering
a per-user service. Re-run the installer to upgrade. The release contains the
Bun runtime, dependencies, and dashboard; Git, Bun, npm, and a source checkout
are not required.

Pin a release with `sh -s -- --version v0.2.0` after the pipe. Contributors can
clone the repository and run `bun install && bun run install:local`, which
compiles the checkout's `i`.

With Bun installed, the same CLI is also available from npm:

```bash
bun add -g @integragents/cli
```

Run `i --help` and `i gateway --help` for the full command surface.

## The local gateway

`i gateway start` runs the gateway and serves the browser control plane at the root of
the same port. It keeps the integration catalog, sealed credentials and the
gateway's own store (`gateway.sqlite`) in `INTEGRATIONS_HOME`, falling back to
`~/.integrations`.

`bun run build` builds the dashboard into this package's `web/` directory, so
the published package contains the complete local product; set
`INTEGRATIONS_WEB_DIR` to serve another build. `bun run refresh` at the
repository root builds that same artifact before restarting the local gateway.

Requests from the dashboard carry no API key.
`packages/gateway-api/src/http/loopback.ts` decides when such a request may
borrow the local operator profile's key, and documents what that defends
against and what it does not.
