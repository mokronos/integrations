---
name: integrations
description: Use the `i` (integrations) CLI to find, connect, and call external APIs and MCP servers. Use when you need a tool from an outside service (Linear, GitHub, Gmail, Slack, any OpenAPI/MCP endpoint) and don't already have a working call for it.
---

# integrations (`i`)

`i` calls tools on connected services through a gateway that holds the
credentials. Output is compact JSON, and `next` names the command to run next.

```bash
i tools <service>                  # its tools; --filter <text> narrows
i schema <alias> <tool>            # arguments, and the fields of a result
i execute <alias> <tool> '<json>'  # {"status":"succeeded","result":…}
i integrations                     # which services exist, if you don't know
```

- Copy the alias from `i tools`. Never guess an alias, tool name or argument.
- Read the schema only of tools you will call, all in one step.
- In `returns`, `?` marks fields that can be missing: guard them, as in
  `(.labels // [])[]`. Without `returns`, look at one small result first.
- For every page of a list, add `--pages <argument>=<cursor path in the result>`,
  as in `--pages after=pageInfo.endCursor`, or `--pages page` for page numbers.
  It prints one JSON line per page: `… | jq -s '[.[].result.items[]]'`.
  `--max-pages` stops early.
- When steps don't need your judgement in between, write one script around
  `i execute` and `jq`, and print only what you need.

## When you need more

Read a file when its case comes up, not before:

- [references/connect.md](references/connect.md): the service is missing or not
  connected, needs OAuth, a login or a key, or `i` reaches no gateway.
- [references/approvals.md](references/approvals.md): a tool is listed under
  `needsApproval`, or an answer is not `succeeded`.
- [references/scripts.md](references/scripts.md): a script that writes data, may
  run again, or runs unattended.
- [references/files.md](references/files.md): sending or receiving files, server
  resources and skills, MCP Apps.

`i <command> --help` lists every flag.
