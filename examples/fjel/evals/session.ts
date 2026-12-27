/** Reads what Claude Code printed with `--output-format stream-json`. */
import { Option, Schema } from "effect"

const Text = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })
const ToolUse = Schema.Struct({
  type: Schema.Literal("tool_use"),
  id: Schema.String,
  name: Schema.String,
  input: Schema.Json
})
const ToolResult = Schema.Struct({
  type: Schema.Literal("tool_result"),
  tool_use_id: Schema.String,
  content: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.Json)]))
})
const Message = Schema.Struct({
  type: Schema.Literals(["assistant", "user"]),
  message: Schema.Struct({ content: Schema.Union([Schema.String, Schema.Array(Schema.Json)]) })
})
const Finished = Schema.Struct({
  type: Schema.Literal("result"),
  result: Schema.optionalKey(Schema.String),
  total_cost_usd: Schema.Number
})
const Window = Schema.Struct({ utilization: Schema.Number })
const RateLimit = Schema.Struct({
  type: Schema.Literal("rate_limit_event"),
  rate_limit_info: Schema.Struct({
    status: Schema.String,
    unifiedWindows: Schema.optionalKey(Schema.Struct({ five_hour: Window, seven_day: Window }))
  })
})
const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Union([Message, Finished, RateLimit])))
const decodeToolUse = Schema.decodeUnknownOption(ToolUse)
const decodeToolResult = Schema.decodeUnknownOption(ToolResult)
const decodeText = Schema.decodeUnknownOption(Text)

const percent = (window: typeof Window.Type | undefined): string =>
  window === undefined ? "?" : `${Math.round(window.utilization * 100)}%`

export const readSession = (stream: string) => {
  const events = stream.split("\n").flatMap((line) => Option.toArray(decodeEvent(line)))
  const blocks = events.flatMap((event) =>
    (event.type === "assistant" || event.type === "user") && Array.isArray(event.message.content)
      ? event.message.content
      : []
  )
  const results = new Map(
    blocks.flatMap((block) =>
      Option.toArray(decodeToolResult(block)).map(({ tool_use_id, content = "" }) => [
        tool_use_id,
        Array.isArray(content)
          ? content
              .map((part) => Option.match(decodeText(part), { onNone: () => "", onSome: ({ text }) => text }))
              .join("\n")
          : String(content)
      ])
    )
  )
  const limits = events.flatMap((event) => (event.type === "rate_limit_event" ? [event.rate_limit_info] : []))
  const finished = events.findLast((event) => event.type === "result")
  return {
    calls: blocks.flatMap((block) =>
      Option.toArray(decodeToolUse(block)).map(({ id, name, input }) => ({
        name,
        input: JSON.stringify(input),
        output: results.get(id) ?? ""
      }))
    ),
    answer: finished?.result ?? "",
    dollars: finished?.total_cost_usd ?? 0,
    limited: limits.some(({ status }) => status === "rejected"),
    usage: {
      fiveHour: percent(limits.at(-1)?.unifiedWindows?.five_hour),
      sevenDay: percent(limits.at(-1)?.unifiedWindows?.seven_day)
    }
  }
}
