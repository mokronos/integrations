import { fromJsonSchema, inputRequired } from "@modelcontextprotocol/server"
import type { InputRequest, InputRequiredResult, ServerContext } from "@modelcontextprotocol/server"
import { Effect, Option, Schema } from "effect"
import { InputResponses, InvalidInput, whenPresent } from "@integragents/contracts"
import type { CryptoServices, InputAnswer, InputRequests, IntegrationError, Json } from "@integragents/contracts"
import { GatewayStoreService, openRound, sealRound, toGatewayError } from "@integragents/gateway-core"
import type { InputAsked } from "@integragents/integrations"
import type { McpCaller } from "./mcp-tools.ts"
import type { Reach } from "./resources.ts"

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

/** Every request under its prefixed key, or nothing when one of them cannot be shown in the modes of `elicitation`. */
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

/** An upstream server's input requests ride under their own prefix, apart from the gateway's own keys. */
export const upstreamInputPrefix = "upstream/"

/**
 * An upstream's question as the client gets it; the SDK refuses a client that did not declare what a request needs, by
 * the capability it lacks. Nothing for a request no client of the gateway is asked.
 */
export const relayedRound = (inputRequests: InputRequests, requestState: string): Option.Option<InputRequiredResult> =>
  Option.map(relayedRequests(inputRequests, { form: true, url: true }, upstreamInputPrefix), (relayed) =>
    inputRequired({ inputRequests: relayed, requestState })
  )

const decodeInputResponses = Schema.decodeUnknownOption(InputResponses)

/** The client's answers to what went out under `prefix`, keyed the way the upstream server keyed them. */
export const relayedAnswers = (responses: ServerContext["mcpReq"]["inputResponses"], prefix: string): InputResponses =>
  Object.fromEntries(
    Object.entries(Option.getOrElse(decodeInputResponses(responses), (): InputResponses => ({}))).flatMap(
      ([key, value]) => (key.startsWith(prefix) ? [[key.slice(prefix.length), value]] : [])
    )
  )

/** Whether the request comes from a 2026-07-28 client, the only ones that take a question for an answer. */
export const isModern = (context: ServerContext): boolean => context.mcpReq.envelope !== undefined

const decodeRequestState = Schema.decodeUnknownOption(Schema.String)

/** The state a request hands back, which says that it continues a round. */
export const requestStateOf = (context: ServerContext): string | undefined =>
  Option.getOrUndefined(decodeRequestState(context.mcpReq.requestState()))

/** One round of a prompt or resource request: its server's question goes to the client, whose answer continues it. */
export const inRounds = <A, R>(
  { profile, subject }: Reach,
  context: ServerContext,
  request: { readonly method: string; readonly params: Json },
  round: (answer: InputAnswer | undefined) => Effect.Effect<A, IntegrationError | InputAsked, R>
): Effect.Effect<A | InputRequiredResult, IntegrationError, R | GatewayStoreService | CryptoServices> =>
  Effect.gen(function* () {
    const store = yield* GatewayStoreService
    const call = { profileId: profile.id, target: request.method, arguments: [subject ?? null, request.params] }
    const requestState = requestStateOf(context)
    const opened = requestState === undefined ? undefined : yield* openRound(store, requestState, call)
    if (opened !== undefined && Option.isNone(opened)) {
      return yield* new InvalidInput({ field: "requestState", problem: "it does not belong to this request" })
    }
    const answer =
      opened === undefined
        ? undefined
        : {
            inputResponses: relayedAnswers(context.mcpReq.inputResponses, upstreamInputPrefix),
            ...whenPresent("requestState", opened.value.upstream)
          }
    return yield* round(answer).pipe(
      Effect.catchTag("InputAsked", (asked) =>
        Effect.gen(function* () {
          const { inputRequests, requestState: upstream } = asked.round
          const state = yield* sealRound(store, call, { approval: null, approvalId: undefined, upstream })
          const relayed = isModern(context) ? relayedRound(inputRequests, state) : Option.none()
          return yield* Option.match(relayed, {
            onNone: () => Effect.fail(toGatewayError(asked)),
            onSome: Effect.succeed
          })
        })
      )
    )
  })
