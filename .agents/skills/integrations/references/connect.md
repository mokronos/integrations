# Connecting a service

```bash
i integrations                          # already listed? then skip to connect
i search linear                         # 1. find its URL, unless you were given one
i discover https://mcp.linear.app/mcp   # 2. register it; returns its slug
i connect mcp_linear_app                # 3. authorize it
i tools mcp_linear_app                  # 4. use it
```

- Take the URL from `search` or the user. Never guess one. An MCP endpoint and
  an OpenAPI document both work.
- Use the slug that `integrations` or `discover` printed.
- `connect` makes the tools available to you. Reading tools run directly, tools
  that change something wait for a human.

## OAuth

`i connect <slug>` opens the browser, prints the link and waits until the user
has authorized. Give the command a timeout of at least 5 minutes, or your shell
stops it first. With `--no-open` it only prints the link: pass it to the user.

If the service needs a registered OAuth client, `connect` prints a dashboard
link where the user enters the client id and secret, and waits up to 30 minutes.
Never ask for the secret in chat.

## API key or token

Name the environment variable that holds it, never the value:

```bash
i connect <slug> --credential-env LINEAR_API_KEY
i connect <slug> --credential-values user=JIRA_USER,token=JIRA_TOKEN
```

If a service offers several ways to authorize, choose with `--template`;
`i integrations -v` lists them under `authMethods`.

## Again, or more than once

- `reauthorizationRequired`, or an answer with `authorization-required`: run
  `i connect <slug>` again, with `--connection <name>` if it is not `default`.
- A second account: `i connect <slug> --connection work`. Each connection has
  its own alias.
- Connected, but `i tools` lists nothing: its tools are switched off for your
  profile. Ask the user to switch them on in the dashboard.
- `i connections` lists them. `i disconnect <slug>` deletes one for everybody
  who uses it, so ask first.

## The gateway itself

- `i whoami` shows which gateway, profile and person `i` acts for.
- "No integrations gateway configured": if you also reach the gateway over MCP,
  call its `set_up_cli` tool and run the `login` command it answers with; nobody
  has to approve it. Otherwise, if you were given a gateway URL, run
  `i login --url <url>`. It prints a link and a code. Ask the user to open the
  link, check the code and approve it, then run `i login` again.
- Gateway unavailable: retry the same command once. If it still fails, tell the
  user it is down. Don't debug the CLI.
