/**
 * Prints the scores of one or more result folders side by side.
 *
 *   bun run evals/report.ts <before> [<after> ...]
 *
 * A cell reads: runs passed, then shell or tool calls per run as mean (fewest to most).
 */
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { Schema } from "effect"
import { CaseId, caseOf } from "./cases.ts"
import { Result } from "./result.ts"

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Result))

interface Run {
  readonly round: string
  readonly result: Result
}

const folders = process.argv.slice(2).map((folder) => ({
  name: path.basename(folder),
  runs: readdirSync(folder)
    .filter((file) => /^[a-z-]+\.\d+\.json$/.test(file))
    .map((file): Run => ({
      round: file.split(".")[1] ?? "",
      result: decode(readFileSync(path.join(folder, file), "utf8"))
    }))
}))
if (folders.length === 0) throw new Error("name at least one result folder")

const mean = (values: ReadonlyArray<number>): number => values.reduce((sum, value) => sum + value, 0) / values.length
const percent = (runs: ReadonlyArray<Run>): number => 100 * mean(runs.map(({ result }) => Number(result.passed)))

const cell = (runs: ReadonlyArray<Run>): string => {
  if (runs.length === 0) return "-"
  const calls = runs.map(({ result }) => result.calls)
  const passed = runs.filter(({ result }) => result.passed).length
  return `${passed}/${runs.length}  ${mean(calls).toFixed(1)} (${Math.min(...calls)}-${Math.max(...calls)})`
}

/** The share that passed overall, and in the worst and the best round of runs. */
const score = (runs: ReadonlyArray<Run>): string => {
  if (runs.length === 0) return "-"
  const rounds = Object.values(Object.groupBy(runs, ({ round }) => round)).map((round) => percent(round ?? []))
  return `${percent(runs).toFixed(0)}% (${Math.min(...rounds).toFixed(0)}-${Math.max(...rounds).toFixed(0)}%)`
}

const row = (first: string, cells: ReadonlyArray<string>): void =>
  console.log(first.padEnd(24) + cells.map((text) => text.padEnd(26)).join(""))

row(
  "",
  folders.map(({ name }) => name)
)
for (const heldOut of [false, true]) {
  const ids = CaseId.literals.filter((id) => caseOf(id).heldOut === heldOut)
  for (const id of ids)
    row(
      id,
      folders.map(({ runs }) => cell(runs.filter(({ result }) => result.case === id)))
    )
  row(
    heldOut ? "HELD OUT" : "TUNED",
    folders.map(({ runs }) => score(runs.filter(({ result }) => ids.includes(result.case))))
  )
}
