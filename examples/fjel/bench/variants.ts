/**
 * Serves fjel with one design choice changed each, to measure what the choice costs an agent.
 *
 *   bun run bench/variants.ts    prints a URL per variant for run.ts --fjel-url, until it is stopped
 */
import { Effect, Schema } from "effect"
import { Snag, SnagFilter } from "../src/domain.ts"
import { Ropeway } from "../src/ropeway.ts"
import { serve, type ServeOptions } from "../src/serve.ts"
import { listTool, tools, toolsWith, type Tool } from "../src/tools.ts"
import { Variant, variantPorts } from "./endpoints.ts"

const CountQuestion = Schema.Struct({
  ...SnagFilter.fields,
  by: Schema.Literals(["mark", "state", "line"]).annotate({ description: "What to group by" })
})
const decodeCountQuestion = Schema.decodeUnknownEffect(CountQuestion)

const countSnags: Tool = {
  name: "count_snags",
  description: "Count the snags that match, in total and per mark, state or line, most common first",
  readOnly: true,
  input: CountQuestion,
  output: Schema.Struct({
    total: Schema.Int,
    groups: Schema.Array(Schema.Struct({ value: Schema.String, count: Schema.Int }))
  }),
  run: (input) =>
    Effect.gen(function* () {
      const { by, ...filter } = yield* decodeCountQuestion(input)
      const ropeway = yield* Ropeway
      const snags = yield* ropeway.snags(filter)
      const counts = new Map<string, number>()
      for (const value of snags.flatMap((snag) => (by === "mark" ? snag.marks : [snag[by]]))) {
        counts.set(value, (counts.get(value) ?? 0) + 1)
      }
      return {
        total: snags.length,
        groups: [...counts].toSorted((left, right) => right[1] - left[1]).map(([value, count]) => ({ value, count }))
      }
    })
}

const sortedSnags = listTool({
  name: "list_snags",
  description: "List snags, the defects that crews or telemetry raised",
  filter: Schema.Struct({
    ...SnagFilter.fields,
    sort: Schema.optionalKey(
      Schema.Literals(["newest", "most_remarks"]).annotate({ description: "Which snags come first (default newest)" })
    )
  }),
  item: Snag,
  load: (ropeway, { sort = "newest", ...filter }) =>
    Effect.map(ropeway.snags(filter), (snags) =>
      sort === "newest" ? snags : snags.toSorted((left, right) => right.remarks - left.remarks)
    )
})

/** As large as the two icons GitHub's MCP server puts on every tool. */
const icon = (theme: "light" | "dark") => ({
  src: `data:image/png;base64,${Buffer.from(
    Uint8Array.from({ length: 900 }, (_, index) => Math.imul(index + 7, 2_654_435_761) >>> 24)
  ).toString("base64")}`,
  mimeType: "image/png",
  theme
})

const variants = {
  base: { tools },
  icons: { tools, icons: [icon("light"), icon("dark")] },
  untyped: { tools, typedResults: false },
  "whole-records": { tools: toolsWith({ maximumPage: 100, selectable: false }) },
  "small-pages": { tools: toolsWith({ maximumPage: 25, selectable: true }) },
  "server-side": { tools: [sortedSnags, countSnags, ...tools.filter((tool) => tool.name !== sortedSnags.name)] }
} satisfies Record<Variant, Omit<ServeOptions, "port">>

for (const variant of Variant.literals) {
  console.log(`${variant.padEnd(14)} ${serve({ ...variants[variant], port: variantPorts[variant] })}`)
}
