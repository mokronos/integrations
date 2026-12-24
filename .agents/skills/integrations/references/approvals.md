# Approvals and other answers

`i execute` answers with one `status`:

- `succeeded`: use `result`.
- `pending`: a human has to decide, see below.
- `denied`: a human or a rule refused. Report `reason`. Don't retry or work
  around it.
- `failed`: read `message`.
- `authorization-required`: give the user the link in `session`.
- `input-required`: the tool asks your user something, see below.

Errors go to stderr as JSON with a `hint`. Exit codes: 1 the gateway failed,
2 fix the command, 3 fix the credential, 4 retry later, 5 the service refused.

## Pending

Tell the user what waits, with `approvalUrl` if there is one. The gateway runs
the call itself once it is approved, so don't execute it again. Wait for it:

```bash
i approval <id> --wait    # returns once it is decided, or still pending after 110 s
```

`--timeout <seconds>` waits longer. `approved` carries `result` or `error`.
An approved call can still ask your user something: `input-required`, see
below. `denied` and `expired` never ran. If nobody decides in time, tell the user what
is still open and stop.

Several calls: send them all first, so the user can decide them together, then
wait for each one. Only wait in between when a call needs an earlier result.

You cannot approve calls yourself. Don't look for a way around it.

## Questions

`askUser` holds what the tool wants to know, `from` who asks. The user answers,
not you: tell them who asks and put every question to them, even if you think
you know the answer. For a `url`, give them the link and wait until they are
done there. Then finish the call, within 30 minutes:

```bash
i answer <id> '{"<question>":{"<field>":"<their answer>"}}'
i answer <id> --decline    # they don't want to; --cancel if they dismissed it
```
