# Files, resources, skills and apps

## Send a file

Put a local path where the tool expects the file; `i` uploads it:

```bash
i execute <alias> <tool> '{"file":{"@integrations/file":"./report.pdf"}}'
```

## Receive a file

Binary or large results are saved to disk. The result then holds a `path`
instead of the content. `--out <path>` chooses where, on `i execute` and on
`i approval <id>`; for several files it is a folder. Filter large files with `jq`
instead of reading them whole. Images and files a tool returns beside its result
are under `attachments`.

To pass a received file to the next call, use `{"@integrations/blob":"<id>"}`
from the result. It needs no download.

## Resources and skills of a server

```bash
i resources        # what connected servers offer to read
i resource <uri>   # read one
i skills           # instructions servers publish; read them with `i resource`
```

## MCP Apps

A result with `app` can be opened by the user from its link. What they do there
comes back with `i app <session>`.
