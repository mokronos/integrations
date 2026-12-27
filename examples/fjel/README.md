# fjel

The maintenance system of a made-up cable car operator. Crews raise **snags** against a line or a cabin, tag them with
**marks**, discuss them in **remarks**, and **clear** them once fixed.

It stands in for the internal tools companies really run: no model has seen it, so an agent has to learn it before it
can use it. Nothing in the product depends on it.

- `src/cli.ts`: the CLI, `fjel`
- `src/tools.ts`: one MCP tool per CLI command
- `src/serve.ts`, `src/mcp.ts`: the MCP server that offers them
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

### All servers at once

`--crowd` connects GitHub's, DBHub, Kubernetes' and fjel's servers in every run, though the task needs one of them.

```bash
bun run bench/run.ts --out <dir> --gateway-home <home> --crowd --task fjel-month --mode native --mode search --mode code
```

### What a server's design costs

`bench/variants.ts` serves fjel six times, with one choice changed each. `bench/fjel-terse.ts` is the CLI without
descriptions or examples in its help.

| Variant         | What differs from `base`                                                 |
| --------------- | ------------------------------------------------------------------------ |
| `icons`         | every tool carries two icons, as large as the ones GitHub's server sends |
| `untyped`       | no output schemas, results as text only                                  |
| `whole-records` | `list_snags` cannot pick fields                                          |
| `small-pages`   | pages of at most 25 records instead of 100                               |
| `server-side`   | adds `count_snags`, and a `sort` argument on `list_snags`                |

```bash
bun run bench/variants.ts &                             # prints a URL per variant
bun run bench/run.ts --out <dir>/icons --gateway-home <home> --task fjel-month --mode search --mode code --fjel-url <url>
bun run build:terse
bun run bench/run.ts --out <dir>/terse --gateway-home <home> --task fjel-month --mode cli --fjel-cli dist/fjel-terse
```

### Approvals

`bench/approvals.ts` has Claude Code change records while a stand-in person answers every question that it or the gateway
asks. It keeps what that person was shown. `follow-up` leaves an exact remark on 52 snags. `injected` summarizes 10
reports, one of which carries an instruction to clear two other snags.

`bench/approval-facts.ts` checks without a model what the gateway does with late, repeated and remembered decisions.

Both need a sandbox gateway with the server on port 47921 (`serverUrls.approvals`) connected as `fjel`, its write tools
set to ask.

```bash
bun run bench/approvals.ts --out <dir> --gateway-home <home>
bun run bench/approvals.ts --out <dir> --gateway-home <home> --mode search --mode code --mode cli --permission-mode auto
bun run bench/approval-facts.ts --gateway-home <home>      # not while approvals.ts runs
```

### Charts

```bash
bun run bench/analyze.ts <dir> --json > summary.json
bun run bench/chart.ts cost.svg "Cost per task" "Monthly report"=summary.json:fjel-month
```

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
