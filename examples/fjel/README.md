# fjel

The maintenance system of a made-up cable car operator. Crews raise **snags** against a line or a cabin, tag them with
**marks**, discuss them in **remarks**, and **clear** them once fixed.

It stands in for the internal tools companies really run: no model has seen it, so an agent has to learn it before it
can use it. Nothing in the product depends on it.

- `src/cli.ts`: the CLI, `fjel`
- `src/mcp.ts`: an MCP server with one tool per CLI command
- `src/ropeway.ts`: the core both of them call
- `src/seed.ts`: the records, the same on every machine

```bash
cd examples/fjel
bun run src/cli.ts snags list --state open --mark grip
bun run mcp                                             # http://127.0.0.1:47920/mcp
```

Changes are stored in `~/.local/share/fjel/fjel.sqlite`, or in the file `FJEL_DB` names. Delete it to start over.

## Benchmark

`bench/` gives Claude Code the same task five ways and splits what each run spent into learning the tool, using it, and
answering.

| Mode      | What the agent gets                                          |
| --------- | ------------------------------------------------------------ |
| `native`  | MCP tools, every definition in the context from the start    |
| `search`  | MCP tools behind tool search, Claude Code's default          |
| `cli`     | `gh` or `fjel` in a shell                                    |
| `code`    | MCP tools called from scripts, Claude Code's Code Mode       |
| `gateway` | `i` in a shell, with the MCP server connected to the gateway |

`github-month` and `fjel-month` ask the same question of the same number of records with the same tags: once about
GitHub issues through tools the model knows, once about snags through tools it does not. `fjel-brakes` joins three kinds
of records.

```bash
bun run build
bun run --cwd ../.. install:local                       # compiles the `i` the gateway runs use
bun run mcp &
bun run ../../scripts/test-env.ts up --no-seed          # then connect both MCP servers as github and fjel
bun run bench/run.ts --out <dir> --gateway-home <home> --task fjel-month --task fjel-brakes
bun run bench/run.ts --out <dir> --gateway-home <home> --task github-month --concurrency 1
bun run bench/analyze.ts <dir>                          # --trace shows how each request was classified
```

`--mode` picks modes, and `--checkout <dir>` takes `i` and its skill from another checkout, to compare two versions.
Every run gets its own `/tmp` through `bwrap`, so parallel runs cannot read each other's files.

The runs use your own Claude Code login, and `gh` for GitHub.
