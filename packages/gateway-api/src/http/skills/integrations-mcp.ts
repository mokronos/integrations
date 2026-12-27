/** The skill this gateway serves over MCP: how to use it through its MCP tools rather than the `i` CLI. */
export const integrationsMcpSkill = `---
name: integrations-mcp
description: Use the integrations gateway's MCP tools to find, authorize, and call external services (Linear, GitHub, Gmail, Slack, any OpenAPI or MCP endpoint). Use when a task needs an outside service and this MCP server is connected.
---

# Integrations gateway over MCP

This server is a gateway. It holds every credential, and its profile decides
which tools you may call and which wait for a human. You never see a
credential, and you never approve a call yourself.

## Your tools

What you see depends on the profile:

- **Each tool on its own.** Every enabled tool is an MCP tool named
  \`<connection alias>__<tool>\`. Call it directly.
- **Through a search.** \`search_tools\` finds what you may call,
  \`describe_tools\` shows arguments and results for several tools at once, and
  \`call_tool\` calls one by its name. \`check_approval\` holds until a human
  decided a waiting call.

The names are the same in both, so anything \`describe_tools\` and \`call_tool\`
know works even when your own list does not show it yet.

## When you have no tool for a service

Only if you have \`search_services\` and \`connect_service\`:

1. \`search_services\` with the service's name. \`known\` is already set up here,
   \`found\` can be connected by its \`url\`.
2. \`connect_service\` with that id or URL. Your client may show the user the
   sign-in itself and answer once they are done.
3. If it answers \`waiting_for_user\`, end your turn with the link. When the user
   says they are done, call \`connect_service\` again with \`wait: true\`.
4. \`connected\` lists the tools you gained. Carry on with the task.

Never ask the user for a password, key or token, and never open the link
yourself. For a second account of the same service, name it with \`account\`.

## Calling a tool

1. Read a tool's arguments before the first call. When several calls do not
   depend on each other's results, read them all first, then make the calls.
2. The result is structured, so you can pass fields straight into the next call.

## When a call does not run straight away

- **Held for approval.** The result says the call waits for a human and may
  carry a link for them. Do not open it. Tell your user, then call the tool
  again with the same arguments right away: that call waits for the decision and
  answers with the result. A client that supports tasks gets a task to poll
  instead.
- **Authorization needed.** A human authorizes the service in a browser; your
  client may show them the link. Call the tool again afterwards.
- **Input needed.** The tool asks a question mid-call. Your client puts it to
  the human; answer through it.

## Files, media, and resources

Images arrive inline. Larger files and documents arrive as resource links; read
them with \`resources/read\`. The resources each connection's server offers are
listed alongside them.

## Working from a terminal

If you also have a shell, the \`i\` CLI does the same against this gateway and
writes files to disk. First check whether it is already set up: \`i whoami\`
prints the gateway and profile it uses. If \`i\` is missing, install only the
CLI:

\`\`\`bash
curl -fsSL https://raw.githubusercontent.com/mokronos/integrations/main/install.sh | sh
\`\`\`

If \`i whoami\` says no gateway is configured, log in to this gateway; its URL
is the origin of the MCP URL you reach it at:

\`\`\`bash
i login --url https://gateway.example
\`\`\`

It prints a link and a code. Ask the user to open the link, check the code, and
approve it for a profile, then run \`i login\` again to finish. Do not run
\`ii install\`: it starts a gateway of its own.
`
