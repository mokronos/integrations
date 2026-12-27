import { randomBytes } from "node:crypto"
import { mkdir, readdir, rm, stat } from "node:fs/promises"
import path from "node:path"
import { Clock, Duration, Effect, Option, Schema } from "effect"
import { InputRequests, NotFound, ToolName, whenPresent } from "@integragents/contracts"
import type { InputResponses, Json } from "@integragents/contracts"
import { integrationsHome } from "@integragents/contracts/gateway-config"
import { cliError, thrownMessage, type IntegrationsCliError } from "./connection.ts"

/** How long the gateway takes an answer to a tool's question. */
const lifetime = Duration.minutes(30)

export const QuestionId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}$/)).pipe(Schema.brand("QuestionId"))
export type QuestionId = typeof QuestionId.Type

/** A call that stopped to ask its user something, kept so that `i answer` can make it again with what they said. */
const OpenQuestion = Schema.Struct({
  alias: Schema.String,
  tool: ToolName,
  arguments: Schema.Json,
  inputRequests: InputRequests,
  requestState: Schema.String
})
export type OpenQuestion = typeof OpenQuestion.Type

const OpenQuestionJson = Schema.fromJsonString(OpenQuestion)
const encodeQuestion = Schema.encodeSync(OpenQuestionJson)
const decodeQuestion = Schema.decodeUnknownEffect(OpenQuestionJson)

const directory = () => path.join(integrationsHome(), "questions")
const fileOf = (id: QuestionId) => path.join(directory(), `${id}.json`)

const attempt = <A>(work: () => Promise<A>): Effect.Effect<A, IntegrationsCliError> =>
  Effect.tryPromise({ try: work, catch: (cause) => cliError(thrownMessage(cause)) })

const forgetExpired = Effect.gen(function* () {
  const oldest = (yield* Clock.currentTimeMillis) - Duration.toMillis(lifetime)
  yield* attempt(async () => {
    for (const name of await readdir(directory())) {
      const file = path.join(directory(), name)
      if ((await stat(file)).mtimeMs < oldest) await rm(file, { force: true })
    }
  })
})

export const keepQuestion = Effect.fn("Questions.keep")(function* (question: OpenQuestion) {
  const id = QuestionId.make(randomBytes(4).toString("hex"))
  yield* attempt(() => mkdir(directory(), { recursive: true, mode: 0o700 }))
  yield* forgetExpired
  yield* attempt(() => Bun.write(fileOf(id), encodeQuestion(question), { mode: 0o600 }))
  return id
})

export const readQuestion = Effect.fn("Questions.read")(function* (id: QuestionId) {
  const file = Bun.file(fileOf(id))
  if (!(yield* attempt(() => file.exists()))) return yield* new NotFound({ resource: "question", id })
  return yield* decodeQuestion(yield* attempt(() => file.text())).pipe(
    Effect.mapError(() => cliError(`${fileOf(id)} is not a question \`i\` wrote`))
  )
})

export const forgetQuestion = (id: QuestionId) => attempt(() => rm(fileOf(id), { force: true }))

const Form = Schema.Struct({ params: Schema.Struct({ message: Schema.String, requestedSchema: Schema.Json }) })
const Link = Schema.Struct({ params: Schema.Struct({ message: Schema.String, url: Schema.String }) })
const decodeForm = Schema.decodeUnknownOption(Form)
const decodeLink = Schema.decodeUnknownOption(Link)

/** A tool's requests as what to put to the user: a message with the fields to fill in, or with a link to open. */
export const questionsOf = (requests: InputRequests): Record<string, Json> =>
  Object.fromEntries(
    Object.entries(requests).map(([key, request]) => [
      key,
      Option.match(decodeForm(request), {
        onNone: () => Option.match(decodeLink(request), { onNone: () => request, onSome: ({ params }) => params }),
        onSome: ({ params }) => ({ message: params.message, schema: params.requestedSchema })
      })
    ])
  )

/** What `i answer` is run with: the fields of each form, and nothing for a link. */
export const answerTemplate = (requests: InputRequests): string =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(requests).flatMap(([key, request]) => (Option.isSome(decodeForm(request)) ? [[key, {}]] : []))
    )
  )

const Answers = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Json))
const decodeAnswers = Schema.decodeUnknownEffect(Answers)

/** The user's answers as the tool receives them. Every form needs one; a link counts as opened. */
export const acceptedResponses = Effect.fn("Questions.accept")(function* (
  requests: InputRequests,
  input: Json
): Effect.fn.Return<InputResponses, IntegrationsCliError> {
  const answers = yield* decodeAnswers(input).pipe(
    Effect.mapError(() => cliError(`Answer with an object of fields per question, such as ${answerTemplate(requests)}`))
  )
  const stray = Object.keys(answers).filter((key) => !(key in requests))
  const missing = Object.entries(requests).flatMap(([key, request]) =>
    Option.isSome(decodeForm(request)) && !(key in answers) ? [key] : []
  )
  if (stray.length > 0 || missing.length > 0) {
    return yield* cliError(
      [
        ...missing.map((key) => `The question "${key}" has no answer.`),
        ...stray.map((key) => `There is no question "${key}".`),
        `The questions are: ${Object.keys(requests).join(", ")}.`
      ].join(" ")
    )
  }
  return Object.fromEntries(
    Object.keys(requests).map((key) => [key, { action: "accept", ...whenPresent("content", answers[key]) }])
  )
})

export const refusedResponses = (requests: InputRequests, action: "decline" | "cancel"): InputResponses =>
  Object.fromEntries(Object.keys(requests).map((key) => [key, { action }]))
