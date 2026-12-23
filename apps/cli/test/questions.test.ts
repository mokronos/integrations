import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { acceptedResponses, answerTemplate } from "../src/questions.ts"

const requests = {
  who: {
    method: "elicitation/create",
    params: { message: "Your name?", requestedSchema: { type: "object", properties: { name: { type: "string" } } } }
  },
  terms: {
    method: "elicitation/create",
    params: { mode: "url", message: "Accept the terms", url: "https://example.com/terms" }
  }
}

describe("answering a tool's questions", () => {
  it.effect("fills in the forms and counts a link as opened", () =>
    Effect.gen(function* () {
      expect(answerTemplate(requests)).toBe('{"who":{}}')
      expect(yield* acceptedResponses(requests, { who: { name: "Ada" } })).toEqual({
        who: { action: "accept", content: { name: "Ada" } },
        terms: { action: "accept" }
      })
    })
  )

  it.effect("refuses an answer that leaves a form out or names a question nobody asked", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(acceptedResponses(requests, { name: { name: "Ada" } }))

      expect(failure.message).toContain('"who" has no answer')
      expect(failure.message).toContain('no question "name"')
    })
  )
})
