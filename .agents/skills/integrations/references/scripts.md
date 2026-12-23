# Scripts that write, or run more than once

## Idempotency keys

Give every writing call its own key, the same one each time the script runs:

```bash
i execute --idempotency-key "october-report/snag-1482" <alias> <tool> '<json>'
```

- The same key again returns the first outcome, or its pending approval. It
  never runs a second time.
- The same key with other arguments is refused. A new key is a new call, so two
  equal calls on purpose need two keys.

## Rerunning after an approval

With keys, a script needs no polling: run it, let the user approve, run it again
unchanged. Finished calls return their stored outcome and the rest continues.

Without a key, only the first identical call after the decision returns the
stored result. The one after that is a new call.

## Reliable scripts

- `i execute` exits non-zero when a call fails or is denied, but 0 when it is
  `pending`. Check `.status == "succeeded"` before you use `.result`.
- Follow the pages: look for a cursor or page argument in the schema, and
  compare what you collected with the total.
- Pass long arguments with `--file args.json`.
- Exit code 4 means wait and retry. Codes 2 and 3 fail the same way again.
