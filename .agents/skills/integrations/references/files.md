# Files, resources, skills and apps

## Send a file

Name a local file in the argument that takes its content. `i` uploads it, and the
gateway sends it in the form the tool needs:

```bash
i execute <alias> <tool> '{"filename":"report.pdf","data":{"@integrations/file":"./report.pdf"}}'
```

Pick the argument that wants the content (often base64), not one that wants a
link or a path. Text content, such as a page or a script, goes in as plain text.

## Receive a file

Binary or large results are saved to disk. The result then holds a `path`
instead of the content. `--out <path>` chooses where, on `i execute` and on
`i approval <id>`; for several files it is a folder. Filter large files with `jq`
instead of reading them whole. Images and files a tool returns beside its result
are under `attachments`.

To pass a received file to the next call, give its `uri` from the result
(`integrations://blobs/…`) as the argument. It needs no download.

## Resources and skills of a server

```bash
i resources        # what connected servers offer to read
i resource <uri>   # read one
i skills           # instructions servers publish; read them with `i resource`
```

## MCP Apps

A result with `app` can be opened by the user from its link. What they do there
comes back with `i app <session>`.
