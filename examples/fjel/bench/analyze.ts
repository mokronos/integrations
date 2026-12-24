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
import { Option, Schema } from "effect"
import { Mode, TaskId, tasks } from "./tasks.ts"

/** Claude Sonnet 5.5 list prices, in dollars per token. */
const price = { cacheWrite: 4e-6, cacheRead: 0.1e-6, output: 10e-6 }

/** What a session opens with when it has no MCP servers, measured on Claude Code 2.1.357. */
const harnessPrompt = 19_603

const Phase = Schema.Literals(["start", "learn", "failed", "work", "answer"])
type Phase = typeof Phase.Type

const Block = Schema.Struct({
  type: Schema.String,
  name: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  input: Schema.optionalKey(Schema.Json),
  content: Schema.optionalKey(Schema.Json),
  is_error: Schema.optionalKey(Schema.Boolean)
})
type Block = typeof Block.Type

const Entry = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      type: Schema.Literal("assistant"),
      timestamp: Schema.String,
      message: Schema.Struct({
        id: Schema.String,
        content: Schema.Array(Block),
        usage: Schema.Struct({
          input_tokens: Schema.Int,
          cache_creation_input_tokens: Schema.Int,
          cache_read_input_tokens: Schema.Int,
          output_tokens: Schema.Int
        })
      })
    }),
    Schema.Struct({
      type: Schema.Literal("user"),
      timestamp: Schema.String,
      message: Schema.Struct({ content: Schema.Union([Schema.String, Schema.Array(Block)]) })
    })
  ])
)
const decodeEntry = Schema.decodeUnknownOption(Entry)

interface Request {
  readonly id: string
  readonly calls: Array<Block>
  readonly results: Array<Block>
  text: string
  context: number
  output: number
  endedAt: number
}

const requestsIn = (transcript: string) => {
  const requests: Array<Request> = []
  let startedAt = 0
  for (const line of transcript.split("\n")) {
    const entry = Option.getOrUndefined(decodeEntry(line))
    if (entry === undefined) continue
    const at = Date.parse(entry.timestamp)
    const current = requests.at(-1)
    if (entry.type === "user") {
      if (current === undefined) startedAt = startedAt === 0 ? at : startedAt
      else if (entry.message.content instanceof Array) {
        current.results.push(...entry.message.content)
        current.endedAt = at
      }
      continue
    }
    const { id, content, usage } = entry.message
    const context = usage.input_tokens + usage.cache_creation_input_tokens + usage.cache_read_input_tokens
    if (context === 0) continue
    const existing = requests.find((candidate) => candidate.id === id)
    const request = existing ?? { id, calls: [], results: [], text: "", context, output: 0, endedAt: at }
    if (existing === undefined) requests.push(request)
    request.output = Math.max(request.output, usage.output_tokens)
    request.endedAt = Math.max(request.endedAt, at)
    for (const block of content) {
      if (block.type === "tool_use") request.calls.push(block)
      if (block.type === "text") request.text += block.text ?? ""
    }
  }
  return { startedAt, requests }
}

const Bash = Schema.Struct({ command: Schema.String })
const File = Schema.Struct({ file_path: Schema.String })
const Script = Schema.Struct({ code: Schema.String })

const skillFile = /\.claude\/skills\//
const looksThingsUp =
  /\.claude\/skills\/|--help\b|\bhelp\b|\bi (?:tools|schema|integrations|connections|whoami|search|discover)\b|\\d|information_schema|\bsearch_objects\b|\bapi-resources\b/
const usesTool = /(?:^|[\s(`$])(?:gh|fjel|i|psql|kubectl) [-a-z]/

const isLearning = (call: Block): boolean => {
  if (call.name === "ToolSearch" || call.name === "Skill") return true
  if (call.name === "REPL") {
    return Option.exists(
      Schema.decodeUnknownOption(Script)(call.input),
      ({ code }) =>
        (code.includes("searchTools") && !code.includes("mcp__")) ||
        (code.includes("search_objects") && !code.includes("execute_sql"))
    )
  }
  if (call.name === "Read") {
    return Option.exists(Schema.decodeUnknownOption(File)(call.input), ({ file_path }) => skillFile.test(file_path))
  }
  if (call.name?.endsWith("search_objects") === true) return true
  if (call.name !== "Bash") return false
  return Option.exists(Schema.decodeUnknownOption(Bash)(call.input), ({ command }) => {
    const steps = command.split(/[;\n|]|&&/).filter((step) => usesTool.test(step) || looksThingsUp.test(step))
    return steps.length > 0 && steps.every((step) => looksThingsUp.test(step))
  })
}

const failureText = /^error: |"error":\{"_tag"|^unknown (?:flag|command)|command not found|Missing required argument/m

const hasFailed = ({ results }: Request): boolean =>
  results.some(
    (result) =>
      result.is_error === true ||
      failureText.test(
        JSON.stringify(result.content ?? "")
          .replaceAll("\\n", "\n")
          .replaceAll('\\"', '"')
          .replace(/^"/, "")
      )
  )

const phaseOf = (request: Request, isLast: boolean): Phase => {
  if (isLast) return "answer"
  if (hasFailed(request)) return "failed"
  const calls = request.calls.filter((call) => call.name !== "Poll")
  return calls.length > 0 && calls.every(isLearning) ? "learn" : "work"
}

interface Spent {
  dollars: number
  seconds: number
  tokens: number
  requests: number
}

const nothing = (): Spent => ({ dollars: 0, seconds: 0, tokens: 0, requests: 0 })

const phasesOf = (transcript: string) => {
  const { startedAt, requests } = requestsIn(transcript)
  const spent = { start: nothing(), learn: nothing(), failed: nothing(), work: nothing(), answer: nothing() }
  const steps = requests.map((request, index) => {
    const previous = requests[index - 1]
    const next = requests[index + 1]
    const phase = phaseOf(request, next === undefined)
    const added = next === undefined ? 0 : Math.max(0, next.context - request.context)
    if (previous === undefined) {
      spent.start.tokens = request.context - harnessPrompt
      spent.start.dollars = spent.start.tokens * price.cacheWrite
    }
    const into = spent[phase]
    into.requests += 1
    into.tokens += added
    into.seconds += (request.endedAt - (previous?.endedAt ?? startedAt)) / 1000
    into.dollars +=
      added * price.cacheWrite +
      request.output * price.output +
      (previous === undefined ? 0 : previous.context * price.cacheRead)
    return { phase, request }
  })
  return {
    spent,
    steps,
    answer: requests.at(-1)?.text ?? "",
    peak: Math.max(...requests.map(({ context }) => context))
  }
}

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

const mean = (values: ReadonlyArray<number>): number =>
  values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length)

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
      totals: group.map((run) => ({
        dollars: Phase.literals.reduce((sum, phase) => sum + run.spent[phase].dollars, 0),
        seconds: Phase.literals.reduce((sum, phase) => sum + run.spent[phase].seconds, 0)
      })),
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
