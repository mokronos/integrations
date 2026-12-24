import { fromJsonSchema, inputRequired } from "@modelcontextprotocol/server"
import type { InputRequest, ServerContext } from "@modelcontextprotocol/server"
import { Option, Schema } from "effect"
import { InputResponses } from "@integragents/contracts"
import type { InputRequests, Json } from "@integragents/contracts"
import type { McpCaller } from "./mcp-tools.ts"

/** An upstream server's input requests travel to the client under a prefix, beside the gateway's own. */

const UpstreamFormElicitation = Schema.Struct({
  method: Schema.Literal("elicitation/create"),
  params: Schema.Struct({
    mode: Schema.optional(Schema.Literal("form")),
    message: Schema.String,
    requestedSchema: Schema.Record(Schema.String, Schema.Json)
  })
})
const UpstreamUrlElicitation = Schema.Struct({
  method: Schema.Literal("elicitation/create"),
  params: Schema.Struct({ mode: Schema.Literal("url"), message: Schema.String, url: Schema.String })
})
const decodeUpstreamForm = Schema.decodeUnknownOption(UpstreamFormElicitation)
const decodeUpstreamUrl = Schema.decodeUnknownOption(UpstreamUrlElicitation)

/**
 * An upstream's request goes to the human only in a mode their client said it
 * can show. The SDK re-checks a form against what elicitation may ask.
 */
const relayedRequest = (request: Json, elicitation: McpCaller["elicitation"]): Option.Option<InputRequest> =>
  Option.orElse(
    Option.flatMap(
      Option.filter(decodeUpstreamForm(request), () => elicitation.form),
      ({ params }) =>
        Option.liftThrowable(() =>
          inputRequired.elicit({
            message: params.message,
            requestedSchema: fromJsonSchema<Record<string, Json>>(params.requestedSchema)
          })
        )()
    ),
    () =>
      Option.map(
        Option.filter(decodeUpstreamUrl(request), () => elicitation.url),
        ({ params }) => inputRequired.elicitUrl({ message: params.message, url: params.url })
      )
  )

/** Every request under its prefixed key, or nothing when the client cannot show one of them. */
export const relayedRequests = (
  requests: InputRequests,
  elicitation: McpCaller["elicitation"],
  prefix: string
): Option.Option<Record<string, InputRequest>> =>
  Option.map(
    Option.all(
      Object.entries(requests).map(([key, request]) =>
        Option.map(relayedRequest(request, elicitation), (relayed) => [`${prefix}${key}`, relayed] as const)
      )
    ),
    (relayed) => Object.fromEntries(relayed)
  )

const decodeInputResponses = Schema.decodeUnknownOption(InputResponses)

/** The client's answers to what went out under `prefix`, keyed the way the upstream server keyed them. */
export const relayedAnswers = (responses: ServerContext["mcpReq"]["inputResponses"], prefix: string): InputResponses =>
  Object.fromEntries(
    Object.entries(Option.getOrElse(decodeInputResponses(responses), (): InputResponses => ({}))).flatMap(
      ([key, value]) => (key.startsWith(prefix) ? [[key.slice(prefix.length), value]] : [])
    )
  )
