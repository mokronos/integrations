/**
 * Splits each recorded session into phases and prints what each phase cost.
 *
 *   bun run bench/analyze.ts <dir> [--json | --trace]
 *
 * One model request belongs to one phase, decided by what it asked for:
 *   start   what the mode loads before the first request, mostly tool definitions
 *   learn   finding out which tools exist and how to call them
 *   failed  attempts that came back as an error
 *   work    fetching and processing the records
 *   answer  the last request, which writes the answer
 *
 * Tokens a phase adds to the context are charged to it as a cache write, and re-reading the context for its request as
 * a cache read. Claude Code's own prompt is the same in every mode and left out. Every session is priced as if it began with a cold cache, so the order of the runs does not matter.
 */
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { mean, Phase, phasesOf, totalOf } from "./cost.ts"
import { Mode, TaskId, tasks } from "./tasks.ts"

const [directory, format] = process.argv.slice(2)
if (directory === undefined) throw new Error("name the directory the runs were written to")

const graders = {
  "github-month": tasks["github-month"].grader(),
  "postgres-month": tasks["postgres-month"].grader(),
  "kubernetes-broken": tasks["kubernetes-broken"].grader(),
  "fjel-month": tasks["fjel-month"].grader(),
  "fjel-brakes": tasks["fjel-brakes"].grader()
}

const runs = TaskId.literals.flatMap((task) =>
  Mode.literals.flatMap((mode) =>
    readdirSync(directory)
      .filter((file) => file.startsWith(`${task}.${mode}.`) && file.endsWith(".jsonl"))
      .toSorted()
      .map((file) => {
        const phases = phasesOf(readFileSync(path.join(directory, file), "utf8"))
        return { file, task, mode, correct: graders[task](phases.answer), ...phases }
      })
  )
)

const summary = TaskId.literals.flatMap((task) =>
  Mode.literals.flatMap((mode) => {
    const group = runs.filter((run) => run.task === task && run.mode === mode)
    if (group.length === 0) return []
    return {
      task,
      mode,
      runs: group.length,
      correct: group.filter((run) => run.correct).length,
      peak: Math.round(mean(group.map((run) => run.peak))),
      totals: group.map(totalOf),
      phases: Phase.literals.map((phase) => ({
        phase,
        dollars: mean(group.map((run) => run.spent[phase].dollars)),
        seconds: mean(group.map((run) => run.spent[phase].seconds)),
        tokens: mean(group.map((run) => run.spent[phase].tokens)),
        requests: mean(group.map((run) => run.spent[phase].requests))
      }))
    }
  })
)

if (format === "--json") {
  console.log(JSON.stringify(summary, null, 2))
} else if (format === "--trace") {
  for (const run of runs) {
    console.log(`\n${run.file} ${run.correct ? "correct" : "WRONG"}`)
    for (const { phase, request } of run.steps) {
      const calls = request.calls.map((call) => `${call.name} ${JSON.stringify(call.input)}`).join(" + ")
      console.log(
        `  ${phase.padEnd(6)} ${String(request.context).padStart(6)} +${request.output} ${calls.slice(0, 260)}`
      )
    }
  }
} else {
  console.log(
    "task              mode            right  cost     time   peak    learn $   learn s  learn+failed requests"
  )
  for (const row of summary) {
    const [, learn, failed] = row.phases
    console.log(
      [
        row.task.padEnd(17),
        row.mode.padEnd(14),
        ` ${row.correct}/${row.runs}  `,
        `$${mean(row.totals.map((total) => total.dollars)).toFixed(3)}`,
        `${mean(row.totals.map((total) => total.seconds)).toFixed(0)}s`.padStart(6),
        String(row.peak).padStart(7),
        `  $${((learn?.dollars ?? 0) + (failed?.dollars ?? 0)).toFixed(4)}`,
        `${((learn?.seconds ?? 0) + (failed?.seconds ?? 0)).toFixed(1)}s`.padStart(7),
        `  ${(learn?.requests ?? 0).toFixed(1)} + ${(failed?.requests ?? 0).toFixed(1)}`
      ].join(" ")
    )
  }
}
