import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import { Clock, Duration, Effect, Option, Schedule, Schema, Stream } from "effect"
import { FetchHttpClient, HttpBody, HttpClient } from "effect/http"
import type { HttpClientResponse } from "effect/http"
import { webhookSecretPrefix } from "@integragents/contracts"
import type { EventCursor, EventOccurrence, JsonEncodable } from "@integragents/contracts"
import type { EventWebhook } from "../store/index.ts"

type Destination = Pick<EventWebhook, "id" | "url" | "secrets">

export class PostFailed extends Schema.TaggedError<PostFailed>()("PostFailed", {
  /** The categories MCP Events reports a callback's failure in. */
  reason: Schema.Literals(["connection_refused", "timeout", "http_4xx", "http_5xx", "challenge_failed"]),
  status: Schema.optional(Schema.Number)
}) {}

const patience = Duration.seconds(10)
const largestBody = 256 * 1024
const longestChallengeAnswer = 4 * 1024
/** A brief failure is over before the next look, which on some hosts is minutes away. */
const quickRetries = { schedule: Schedule.exponential("2 seconds", 4), times: 2 }

const signature = (secret: string, signed: string): string =>
  `v1,${createHmac("sha256", Buffer.from(secret.slice(webhookSecretPrefix.length), "base64"))
    .update(signed)
    .digest("base64")}`

/** One signed request, as Standard Webhooks has it. The gateway's egress decides what it may reach; redirects are refused. */
const post = <A>(
  { id, url, secrets }: Destination,
  webhookId: string,
  body: string,
  read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, PostFailed>
): Effect.Effect<A, PostFailed, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const now = yield* Clock.currentTimeMillis
    const timestamp = Math.floor(now / 1_000).toString()
    const { current, previous } = secrets
    const signing = previous !== undefined && previous.until > now ? [current, previous.secret] : [current]
    const response = yield* client
      .post(url, {
        headers: {
          "webhook-id": webhookId,
          "webhook-timestamp": timestamp,
          "webhook-signature": signing
            .map((secret) => signature(secret, `${webhookId}.${timestamp}.${body}`))
            .join(" "),
          "x-mcp-subscription-id": id
        },
        body: HttpBody.text(body, "application/json")
      })
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.mapError(() => new PostFailed({ reason: "connection_refused" }))
      )
    if (response.status >= 200 && response.status < 300) return yield* read(response)
    return yield* new PostFailed({
      reason: response.status >= 500 ? "http_5xx" : "http_4xx",
      status: response.status
    })
  }).pipe(
    Effect.timeout(patience),
    Effect.catchTag("TimeoutError", () => Effect.fail(new PostFailed({ reason: "timeout" })))
  )

const decodeEcho = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ challenge: Schema.String })))

const unread = () => Effect.void

const messageId = (type: string) => `msg_${type}_${randomBytes(16).toString("base64url")}`

const sameText = (left: string, right: string): boolean => {
  const digest = (text: string) => createHash("sha256").update(text).digest()
  return timingSafeEqual(digest(left), digest(right))
}

/** Has the endpoint echo a challenge, which shows that it wants what is about to be sent there. */
export const verifyEndpoint = Effect.fn("EventWebhooks.verify")(function* (destination: Destination) {
  const challenge = randomBytes(32).toString("base64url")
  const refused = new PostFailed({ reason: "challenge_failed" })
  return yield* post(
    destination,
    messageId("verification"),
    JSON.stringify({ type: "verification", challenge }),
    (response) =>
      response.stream.pipe(
        Stream.runFoldEffect(
          () => Buffer.alloc(0),
          (read, chunk) =>
            read.length + chunk.length > longestChallengeAnswer
              ? Effect.fail(refused)
              : Effect.succeed(Buffer.concat([read, chunk]))
        ),
        Effect.mapError(() => refused),
        Effect.flatMap((answer) => {
          const echoed = decodeEcho(answer.toString("utf8"))
          return Option.isSome(echoed) && sameText(echoed.value.challenge, challenge)
            ? Effect.void
            : Effect.fail(refused)
        })
      )
  )
})

/** An event's id travels in a header as well, so one that cannot is replaced by its hash in both places. */
const headerSafe = (eventId: string): string =>
  /^[\x21-\x7e]{1,255}$/.test(eventId) ? eventId : `evt_${createHash("sha256").update(eventId).digest("base64url")}`

/** What became of an event: taken, not wanted in this form, unwanted altogether, or to be sent again. */
export type Delivery = "delivered" | "refused" | "gone" | "failed"

export const sendEvent = Effect.fn("EventWebhooks.send")(function* (
  destination: Destination,
  name: string,
  { eventId: upstreamId, timestamp, data, meta }: EventOccurrence,
  cursor: EventCursor
): Effect.fn.Return<Delivery, never, HttpClient.HttpClient> {
  const eventId = headerSafe(upstreamId)
  const body = JSON.stringify({ eventId, name, timestamp, data, cursor, _meta: meta })
  if (Buffer.byteLength(body) > largestBody) {
    yield* Effect.logWarning("An event is too large for a webhook and was not sent")
    return "refused"
  }
  return yield* post(destination, eventId, body, unread).pipe(
    Effect.retry({ ...quickRetries, while: ({ status }) => status !== 410 && status !== 413 }),
    Effect.as("delivered" as const),
    Effect.catch(({ reason, status }) =>
      Effect.logInfo("An event webhook did not take an event").pipe(
        Effect.annotateLogs({ reason }),
        Effect.as(status === 410 ? ("gone" as const) : status === 413 ? ("refused" as const) : ("failed" as const))
      )
    )
  )
})

/** Tells the endpoint about the subscription itself. Not every client listens to these, so the answer does not matter. */
export const sendNotice = (
  destination: Destination,
  notice: { readonly type: "gap" | "terminated" } & { readonly [field: string]: JsonEncodable }
): Effect.Effect<void, never, HttpClient.HttpClient> =>
  Effect.ignore(post(destination, messageId(notice.type), JSON.stringify(notice), unread))
