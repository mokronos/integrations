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

`bench/` gives Claude Code the same task seven ways and splits what each run spent into learning the tool, using it, and
answering.

| Mode             | What the agent gets                                          |
| ---------------- | ------------------------------------------------------------ |
| `native`         | MCP tools, every definition in the context from the start    |
| `search`         | MCP tools behind tool search, Claude Code's default          |
| `code`           | MCP tools called from scripts, Claude Code's Code Mode       |
| `cli`            | `gh`, `psql`, `kubectl` or `fjel` in a shell                 |
| `gateway`        | `i` in a shell, with the MCP server connected to the gateway |
| `gateway-search` | the gateway as one MCP server, its tools behind tool search  |
| `gateway-code`   | the gateway as one MCP server, its tools called from scripts |

| Task                | CLI       | MCP server                                                                   |
| ------------------- | --------- | ---------------------------------------------------------------------------- |
| `github-month`      | `gh`      | GitHub's                                                                     |
| `postgres-month`    | `psql`    | [DBHub](https://github.com/bytebase/dbhub)                                   |
| `kubernetes-broken` | `kubectl` | [kubernetes-mcp-server](https://github.com/containers/kubernetes-mcp-server) |
| `fjel-month`        | `fjel`    | `bun run mcp`                                                                |
| `fjel-brakes`       | `fjel`    | `bun run mcp`                                                                |

Models know the first three CLIs by heart. `github-month` and `fjel-month` ask the same question of the same number of
records with the same tags, so what lies between them is that knowledge.

```bash
bun run build
bun run --cwd ../.. install:local                       # compiles the `i` the gateway runs use
bun run mcp &
bun run bench/services.ts &                             # Postgres and a pretend Kubernetes cluster in docker
bun run ../../scripts/test-env.ts up --no-seed          # then connect the MCP servers as github, postgres, kubernetes and fjel
bun run bench/run.ts --out <dir> --gateway-home <home> --task fjel-month --task postgres-month
bun run bench/run.ts --out <dir> --gateway-home <home> --task github-month --concurrency 1
bun run bench/analyze.ts <dir>                          # --trace shows how each request was classified
```

`--mode` picks modes, and `--checkout <dir>` takes `i` and its skill from another checkout, to compare two versions.
Every run gets its own `/tmp` through `bwrap`, so parallel runs cannot read each other's files.

The runs use your own Claude Code login, and `gh` for GitHub.

## Evals

`evals/` recreates points where agents using the gateway got stuck, and scores what each run left behind. Claude Code
runs headless on your own login, against a gateway of its own that starts and ends with the run.

| Case               | Agent uses | What trips it up                                                | Held out |
| ------------------ | ---------- | --------------------------------------------------------------- | -------- |
| `mcp-held-calls`   | MCP        | Three writes are held for a human, who approves after 8 seconds |          |
| `cli-renamed-tool` | `i`        | The service renamed its tools after it was connected            |          |
| `mcp-held-chain`   | MCP        | Two different writes are held                                   | yes      |
| `mcp-one-denied`   | MCP        | Three writes are held and the human denies the first            | yes      |
| `mcp-renamed-tool` | MCP        | As `cli-renamed-tool`                                           | yes      |

Improve the tooling against the first two only. The held-out ones show whether a gain is more than a fit to those.

```bash
cd examples/fjel
bun run evals/run.ts --out <before>                       # five runs per case, --case and --runs pick fewer
bun run evals/run.ts --out <after> --checkout <dir>       # the gateway, `i` and the skill of another checkout
bun run evals/report.ts <before> <after>
```

What the agent reads is in plain files: `evals/environment/` holds its CLAUDE.md, AGENTS.md and addition to the system
prompt, `evals/prompts/` the tasks, and the skill comes from `.agents/skills/integrations`. Copy one, edit it, and pass
`--environment <dir>` or `--skill <dir>`. Tool descriptions, errors and MCP instructions come from the checkout.

A case is a prompt and an entry in `evals/cases.ts`: which services it needs, checks that must all hold, and how to
recognise the original failure. Each run keeps `<case>.<n>.jsonl` with the whole session, `<case>.<n>.json` with its
score, and `work/<case>.<n>/` with its gateway's traces.

Every shell command runs in `bwrap` without your home, your credentials or a network, and reaches only the run's own
gateway. This needs `bwrap` and `socat`.
