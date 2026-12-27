/** Reads a recorded session: what each phase of it cost, and its answer. */
import { Option, Schema } from "effect"

/** Claude Sonnet 5.5 list prices, in dollars per token. */
const price = { cacheWrite: 4e-6, cacheRead: 0.1e-6, output: 10e-6 }

/** What a session opens with when it has no MCP servers, measured on Claude Code 2.1.357. */
const harnessPrompt = 19_603

export const Phase = Schema.Literals(["start", "learn", "failed", "work", "answer"])
export type Phase = typeof Phase.Type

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

export const phasesOf = (transcript: string) => {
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

export type Phases = ReturnType<typeof phasesOf>

export const totalOf = ({ spent }: Phases) => ({
  dollars: Phase.literals.reduce((sum, phase) => sum + spent[phase].dollars, 0),
  seconds: Phase.literals.reduce((sum, phase) => sum + spent[phase].seconds, 0)
})

export const mean = (values: ReadonlyArray<number>): number =>
  values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length)
