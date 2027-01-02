/** The skill this gateway serves over MCP: how to use its MCP tools, and when to reach for `i`. */
export const integrationsMcpSkill = `---
name: integrations-mcp
description: Use the integrations gateway's MCP tools to find, authorize, and call external services (Linear, GitHub, Gmail, Slack, any MCP server). Use when a task needs an outside service and this MCP server is connected.
---

# Integrations gateway over MCP

This server is a gateway. It holds every credential, and its profile decides
which tools you may call and which wait for a human. You never see a
credential, and you never approve a call yourself.

## Your tools

Every enabled tool is an MCP tool of its own; call it directly. Its name says
whose account it uses:

- \`gmail__work__send_email\`: your user's own account \`work\` at Gmail.
- \`shared__gmail__team__send_email\`: the account \`team\`, which everybody on
  this gateway uses.
- \`openmeteo__forecast\`: a service with only one account.

Prompts are named the same way.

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
yourself. The account you connect is your user's own, called \`private\`. For a
second one, name it with \`account\`. Set \`shared\` only when your user wants
everybody on the gateway to use the account.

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
them with \`resources/read\`, or give a link that starts with
\`integrations://blobs/\` to another tool, as the argument that takes the
content. The resources each connection's server offers are
listed alongside them, and its templates tell you how to address more.

## The \`i\` command

If you also have a shell, \`i\` calls the same tools from it. Call tools over MCP
as usual, and use \`i\` when:

- a tool needs a local file: name its path in the argument that takes the
  content, base64 included, and \`i\` sends it. Never paste a file's content
  into a call yourself.
- a file a tool returns has to land on disk.
- steps need none of your judgement in between: chain them or repeat them in
  one script, and print only what you need.

\`\`\`bash
i execute <alias> <tool> '{"filename":"report.xlsx","data":{"@integrations/file":"./report.xlsx"}}'
i execute <alias> <tool> '<json>' --out ./invoice.pdf
\`\`\`

The alias is what stands before the tool in its name here: \`gmail__work\` in
\`gmail__work__send_email\`. \`i tools <service>\` and \`i schema <alias> <tool>\`
show the same tools as this server.

To set it up:

1. \`i whoami\`. If it names this gateway, you are done. If it names another one,
   ask your user before you switch it.
2. Call \`set_up_cli\` and run the commands it answers with: \`install\` only if
   \`i\` is missing, then \`login\`. Your user has nothing to do. The login code
   works once and for ten minutes; call the tool again for another.

Without \`set_up_cli\`, run \`i login --url <gateway>\` with the origin of this
server's URL. It prints a link and a code: ask your user to open the link, check
the code and approve it, then run \`i login\` again.
`
