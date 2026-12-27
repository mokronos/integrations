import { InvalidInput } from "@integragents/contracts"
import type { InvocationInvalid, Json } from "@integragents/contracts"
import { jsonSchemaIssues } from "@integragents/integrations"
import type { Integrations } from "@integragents/integrations"
import { Effect, Option } from "effect"
import type { Authorized } from "../domain.ts"
import { boundToolAddress } from "./execute.ts"

/**
 * Arguments are checked against the tool's declared input schema before a
 * human is asked to approve them, so a malformed call fails fast instead of at
 * the vendor. A tool without a usable object schema is not checked; the vendor
 * decides then.
 */
export const checkArguments = Effect.fn("Invocation.checkArguments")(function* (
  integrations: Integrations["Service"],
  authorization: Authorized,
  value: Json
): Effect.fn.Return<InvocationInvalid | undefined> {
  const tool = authorization.profileTool.tool
  const described = yield* integrations
    .describeTool(boundToolAddress(authorization.connection, tool))
    .pipe(Effect.option)
  if (Option.isNone(described)) return undefined
  const issues = jsonSchemaIssues(described.value.inputSchema, value)
  if (issues === undefined) return undefined
  const headline = issues[0]
  return {
    status: "invalid",
    error: new InvalidInput({
      field: "arguments",
      problem:
        headline === undefined
          ? `they do not match what ${tool} accepts`
          : `${tool} rejects them: ${headline.path}: ${headline.message}`,
      issues
    })
  }
})
