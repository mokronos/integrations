# Approvals and other answers

`i execute` answers with one `status`:

- `succeeded`: use `result`.
- `pending`: a human has to decide, see below.
- `denied`: a human or a rule refused. Report `reason`. Don't retry or work
  around it.
- `failed`: read `message`.
- `authorization-required`: give the user the link in `session`.
- `input-required`: the tool asks a question first. Ask the user; `i` cannot
  send the answer yet.

Errors go to stderr as JSON with a `hint`. Exit codes: 1 the gateway failed,
2 fix the command, 3 fix the credential, 4 retry later, 5 the service refused.

## Pending

Tell the user what waits, with `approvalUrl` if there is one. The gateway runs
the call itself once it is approved, so don't execute it again. Wait in one
command, with a long timeout:

```bash
while i approval <id> | jq -e '.status | IN("pending", "executing")' >/dev/null; do sleep 15; done
i approval <id>
```

`approved` carries `result` or `error`. `denied` and `expired` never ran. If
nobody decides in time, tell the user what is still open and stop.

Several calls: send them all first, so the user can decide them together, then
wait for each one. Only wait in between when a call needs an earlier result.

You cannot approve calls yourself. Don't look for a way around it.
